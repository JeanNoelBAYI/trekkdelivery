import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { from, lastValueFrom, Observable } from 'rxjs';
import { toProblem } from '../common/problem.filter';
import { ProblemError, Problems, type ProblemBody } from '../common/problem';
import { RequestContextStore } from '../common/request-context';

export interface StoredResponse {
  status: number;
  body: unknown;
}

export type BeginResult =
  | { state: 'new' }
  | { state: 'in_flight' }
  | { state: 'mismatch' }
  | { state: 'done'; response: StoredResponse };

/**
 * Production: the `idempotency_keys` table (unique scope_key, 24 h TTL), written with
 * INSERT … ON CONFLICT DO NOTHING so two concurrent requests cannot both start.
 */
export interface IdempotencyStore {
  begin(scopeKey: string, requestHash: string, ttlSeconds: number, now: Date): Promise<BeginResult>;
  complete(scopeKey: string, response: StoredResponse): Promise<void>;
  /** Forget a key whose request failed on our side, so the client may retry it. */
  release(scopeKey: string): Promise<void>;
}

export const IDEMPOTENCY_STORE = Symbol('IDEMPOTENCY_STORE');
export const IDEMPOTENT_KEY = 'trekk:idempotent';
export const IDEMPOTENCY_TTL_SECONDS = 86_400;
const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Marks a mutating route as idempotent. With `required` (checkout, payments, refunds,
 * payouts, offer accept, status transitions) a missing header is a 400.
 */
export const Idempotent = (opts: { required: boolean } = { required: true }) => SetMetadata(IDEMPOTENT_KEY, opts);

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    @Inject(IDEMPOTENCY_STORE) private readonly store: IdempotencyStore,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const opts = this.reflector.get<{ required: boolean } | undefined>(IDEMPOTENT_KEY, context.getHandler());
    if (!opts) return next.handle();
    return from(this.run(context, next, opts.required));
  }

  private async run(context: ExecutionContext, next: CallHandler, required: boolean): Promise<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key) {
      if (required) throw Problems.idempotencyKeyRequired();
      return lastValueFrom(next.handle(), { defaultValue: undefined });
    }
    if (!KEY_FORMAT.test(key)) throw Problems.idempotencyKeyInvalid();

    const ctx = RequestContextStore.require();
    // Keys are scoped to tenant + caller + route, so one client's key can never replay another's response.
    const route = `${req.method} ${req.baseUrl}${(req.route as { path?: string } | undefined)?.path ?? req.path}`;
    const scopeKey = [ctx.tenant?.id ?? '-', ctx.principal?.userId ?? 'anon', route, key].join('|');
    const requestHash = createHash('sha256').update(`${req.method}\n${req.originalUrl}\n${canonicalJson(req.body ?? null)}`).digest('base64url');

    const begun = await this.store.begin(scopeKey, requestHash, IDEMPOTENCY_TTL_SECONDS, new Date());
    if (begun.state === 'in_flight') throw Problems.idempotencyInFlight();
    if (begun.state === 'mismatch') throw Problems.idempotencyKeyReused();
    if (begun.state === 'done') {
      res.setHeader('Idempotent-Replayed', 'true');
      const { status, body } = begun.response;
      if (status >= 400) {
        const b = body as ProblemBody;
        throw new ProblemError(status, b.code, b.title, b.detail, b.errors);
      }
      res.status(status);
      return body;
    }

    try {
      const body = await lastValueFrom(next.handle(), { defaultValue: undefined });
      await this.store.complete(scopeKey, { status: res.statusCode, body: body ?? null });
      return body;
    } catch (err) {
      const problem = toProblem(err);
      // Client errors are final for this key (retrying the same body gives the same answer).
      // Server errors release it so a retry can succeed.
      if (problem.status < 500) await this.store.complete(scopeKey, { status: problem.status, body: problem });
      else await this.store.release(scopeKey);
      throw err;
    }
  }
}
