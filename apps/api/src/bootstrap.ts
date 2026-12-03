import { ConsoleLogger, type INestApplication } from '@nestjs/common';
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
    // One JSON object per line outside development: CloudWatch filters and alarms read the level field.
    ...(opts.logger === false ? { logger: false } : env.NODE_ENV === 'production' || env.NODE_ENV === 'staging' ? { logger: new ConsoleLogger({ json: true, colors: false }) } : {}),
  });
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind the ALB: req.ip is the client, not the load balancer
  app.useBodyParser('json', { limit: '256kb' });
  // Security headers on every API answer (ASVS 14.4): JSON only, never framed, never cached (it carries
  // personal data and tokens), HTTPS pinned outside development. No CORS: browsers reach the API only through
  // the web app's own origin (/v1 is proxied), so cross-site pages cannot call it.
  const hsts = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
  app.use((_req: unknown, res: { setHeader(k: string, v: string): void }, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    if (hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.setGlobalPrefix('v1');

  const problems = auditRoutes(app);
  if (problems.length) {
    await app.close();
    throw new Error(`Route permission audit failed:\n${problems.map((p) => `  - ${p.route}: ${p.problem}`).join('\n')}`);
  }
  return app;
}
