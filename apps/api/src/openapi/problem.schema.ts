import { z } from 'zod';
import { apiSchema } from './contract';

/** RFC 9457 problem details, as rendered by ProblemFilter. */
export const ProblemSchema = apiSchema('Problem', 'response', z.object({
  type: z.string().describe('Documentation URL for this error type'),
  title: z.string(),
  status: z.number().int(),
  code: z.string().describe('Stable machine-readable error code. Branch on this, not on title or detail.'),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string().optional().describe('Quote this to support'),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional().describe('Field errors for VALIDATION_FAILED'),
}));
