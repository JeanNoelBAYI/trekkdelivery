import { CallHandler, ExecutionContext, Inject, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { map, Observable } from 'rxjs';
import { ProblemError } from '../common/problem';
import { ENV, type Env } from '../config/env';
import { CONTRACT_KEY, type RouteContract } from './contract';

/**
 * Development and test only: a response that does not match its declared schema becomes a 500
 * (CONTRACT_VIOLATION), so tests catch documentation drift before the apps do.
 * Off in staging/production: never fail a real user over a documentation mismatch.
 */
@Injectable()
export class ResponseCheckInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Contract');
  private readonly enabled: boolean;

  constructor(private readonly reflector: Reflector, @Inject(ENV) env: Env) {
    this.enabled = env.CONTRACT_CHECK ? env.CONTRACT_CHECK === 'on' : env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const contract = this.reflector.get<RouteContract | undefined>(CONTRACT_KEY, ctx.getHandler());
    if (!this.enabled || !contract) return next.handle();
    return next.handle().pipe(map((body: unknown) => {
      const schema = contract.response.schema;
      if (!schema) {
        if (body !== undefined && body !== null) throw this.violation(contract, 'declared no body but returned one');
        return body;
      }
      const r = schema.safeParse(body);
      if (!r.success) throw this.violation(contract, r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
      return body;
    }));
  }

  private violation(c: RouteContract, detail: string): ProblemError {
    this.logger.error(`${c.operationId} response does not match its contract: ${detail}`);
    return new ProblemError(500, 'CONTRACT_VIOLATION', 'Response does not match the API contract', `${c.operationId}: ${detail}`);
  }
}
