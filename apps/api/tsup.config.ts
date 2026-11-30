import { defineConfig } from 'tsup';

// tsup switches to SWC when emitDecoratorMetadata is on, which Nest DI needs.
// @trekk/domain is TypeScript source, so it is bundled in rather than required at runtime.
export default defineConfig({
  entry: ['src/main.ts'],
  format: ['cjs'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  noExternal: ['@trekk/domain'],
});
