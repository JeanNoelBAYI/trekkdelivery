/** Process lifecycle shared by the readiness probe and shutdown (main.ts). */
export const lifecycle = { draining: false };

/** Extra readiness checks from the process that owns the connections (Redis). Database is always checked. */
export type ReadinessCheck = () => Promise<boolean>;
export const READINESS_CHECKS = Symbol('READINESS_CHECKS');
