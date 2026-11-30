import { PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { Problems } from './problem';

/** Validates a body or query with a zod schema and strips unknown keys. Schemas are shareable with the apps. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (!r.success) {
      throw Problems.validation(r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    return r.data;
  }
}
