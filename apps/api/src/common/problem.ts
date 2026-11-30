/**
 * RFC 9457 problem details. `code` is the stable, machine-readable identifier
 * clients branch on. `title` and `detail` are for humans and may change.
 */
export interface FieldError {
  readonly path: string;
  readonly message: string;
}

export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  requestId?: string;
  errors?: FieldError[];
}

export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
    readonly errors?: FieldError[],
    /** Extra response headers, e.g. Retry-After. */
    readonly headers?: Readonly<Record<string, string>>,
  ) {
    super(detail ?? title);
    this.name = 'ProblemError';
  }
}

export const Problems = {
  validation: (errors: FieldError[]) =>
    new ProblemError(400, 'VALIDATION_FAILED', 'Request validation failed', undefined, errors),
  unauthenticated: (detail?: string) => new ProblemError(401, 'UNAUTHENTICATED', 'Authentication required', detail),
  forbidden: (detail?: string) => new ProblemError(403, 'FORBIDDEN', 'Not allowed', detail),
  tenantRequired: () => new ProblemError(400, 'TENANT_REQUIRED', 'Tenant could not be determined from the request'),
  tenantUnknown: () => new ProblemError(404, 'TENANT_UNKNOWN', 'Unknown tenant'),
  tenantSuspended: () => new ProblemError(403, 'TENANT_SUSPENDED', 'This service is currently unavailable'),
  tenantMismatch: () => new ProblemError(403, 'TENANT_MISMATCH', 'Token does not belong to this tenant'),
  notFound: (what = 'Resource') => new ProblemError(404, 'NOT_FOUND', `${what} not found`),
  rateLimited: (retryAfterSeconds: number) =>
    new ProblemError(429, 'RATE_LIMITED', 'Too many requests', `Retry after ${retryAfterSeconds} seconds`, undefined, {
      'Retry-After': String(retryAfterSeconds),
    }),
  idempotencyKeyRequired: () =>
    new ProblemError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required for this request'),
  idempotencyKeyInvalid: () =>
    new ProblemError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be 8 to 128 characters of [A-Za-z0-9_-]'),
  idempotencyKeyReused: () =>
    new ProblemError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request'),
  idempotencyInFlight: () =>
    new ProblemError(409, 'IDEMPOTENCY_IN_FLIGHT', 'A request with this Idempotency-Key is still being processed'),
} as const;

export const PROBLEM_TYPE_BASE = 'https://docs.trekk.delivery/problems/';
