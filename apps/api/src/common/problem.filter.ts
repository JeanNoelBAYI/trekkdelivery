import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ActorNotAllowedError, InvalidTransitionError } from '@trekk/domain';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import { PROBLEM_TYPE_BASE, ProblemBody, ProblemError } from './problem';
import { RequestContextStore } from './request-context';

/** Turns every thrown error into application/problem+json. Internal details never leak on 5xx. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Problem');

  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const body = toProblem(err);
    body.instance = req.originalUrl;
    const requestId = RequestContextStore.get()?.requestId ?? (req.headers['x-request-id'] as string | undefined);
    if (requestId) body.requestId = requestId;

    if (body.code === 'BUSY') {
      // Saturation, not a bug: one short line instead of a stack per request.
      this.logger.warn(`${requestId ?? '-'} busy: ${req.method} ${req.originalUrl}`);
      res.setHeader('Retry-After', '2');
    } else if (body.status >= 500) {
      this.logger.error(
        `${requestId ?? '-'} ${req.method} ${req.originalUrl}: ${err instanceof Error ? err.stack : String(err)}`,
      );
    }
    if (err instanceof ProblemError && err.headers) {
      for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    }
    res.status(body.status).type('application/problem+json').json(body);
  }
}

export function toProblem(err: unknown): ProblemBody {
  if (err instanceof ProblemError) return body(err.status, err.code, err.title, err.detail, err.errors);
  if (err instanceof ZodError) {
    return body(400, 'VALIDATION_FAILED', 'Request validation failed', undefined,
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  if (err instanceof InvalidTransitionError) return body(409, err.code, 'Action not allowed in the current state', err.message);
  if (err instanceof ActorNotAllowedError) return body(403, err.code, 'Not allowed for your role', err.message);
  if (err instanceof HttpException) {
    const status = err.getStatus();
    if (status === 404) return body(404, 'NOT_FOUND', 'Not found');
    if (status === 413) return body(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    if (status === 400) return body(400, 'BAD_REQUEST', 'Malformed request');
    return body(status, `HTTP_${status}`, err.message);
  }
  if (isSaturation(err)) return body(503, 'BUSY', 'We are very busy right now. Try again in a moment');
  return body(500, 'INTERNAL', 'Something went wrong on our side');
}

/** No free database connection in time (pool exhausted): the process is saturated, the client should retry. */
export function isSaturation(err: unknown): boolean {
  const m = err instanceof Error ? err.message : '';
  return /Unable to start a transaction in the given time|timeout exceeded when trying to connect|Timed out fetching a new connection/i.test(m);
}

function body(status: number, code: string, title: string, detail?: string, errors?: ProblemBody['errors']): ProblemBody {
  const b: ProblemBody = { type: PROBLEM_TYPE_BASE + code.toLowerCase().replace(/_/g, '-'), title, status, code };
  if (detail) b.detail = detail;
  if (errors?.length) b.errors = errors;
  return b;
}
