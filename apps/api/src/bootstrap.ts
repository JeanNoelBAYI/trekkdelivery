import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule, type Adapters } from './app.module';
import type { Env } from './config/env';
import { auditRoutes } from './identity/route-audit';

/** Builds the HTTP app. Shared by main.ts and the tests so both exercise the same pipeline. */
export async function createApp(env: Env, adapters: Adapters, opts: { logger?: false } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env, adapters), {
    bodyParser: false, // re-registered below with an explicit size limit
    rawBody: true, // webhook signatures are computed over the exact bytes received
    abortOnError: false, // throw setup errors to the caller (main logs and exits) instead of process.abort()
    ...(opts.logger === false ? { logger: false } : {}),
  });
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind the ALB: req.ip is the client, not the load balancer
  app.useBodyParser('json', { limit: '256kb' });
  app.setGlobalPrefix('v1');

  const problems = auditRoutes(app);
  if (problems.length) {
    await app.close();
    throw new Error(`Route permission audit failed:\n${problems.map((p) => `  - ${p.route}: ${p.problem}`).join('\n')}`);
  }
  return app;
}
