import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not esbuild) so decorator metadata is emitted and Nest DI works in tests.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  // Each database test file runs its own in-process Postgres (PGlite, a large WASM heap): cap parallel workers.
  // global-setup.ts migrates once; every file starts from that snapshot.
  test: {
    include: ['test/**/*.test.ts'], setupFiles: ['test/setup.ts'], globalSetup: ['test/global-setup.ts'],
    maxWorkers: 3, minWorkers: 1, hookTimeout: 120_000,
  },
});
