import type { NextConfig } from 'next';
import { join } from 'node:path';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';

const config: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ['@trekk/api-client', '@trekk/ui-web', '@trekk/tokens', '@trekk/domain'],
  poweredByHeader: false,
  // Container builds (infra/docker/web.Dockerfile) ship the standalone server; local runs keep 'next start'.
  ...(process.env.NEXT_OUTPUT === 'standalone' ? { output: 'standalone' as const, outputFileTracingRoot: join(__dirname, '..', '..') } : {}),
  // The browser talks to the API through this origin: no CORS, and cookies stay first-party.
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${API_URL}/v1/:path*` }];
  },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
        // Scripts and styles only from this site (Next.js still needs inline bootstrapping: nonces are a follow-up),
        // API calls only to this origin (/v1 is proxied), no plugins, no framing, forms post only here.
        {
          key: 'Content-Security-Policy',
          value: [
            "default-src 'self'", "script-src 'self' 'unsafe-inline'" + (process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"),
            "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:", "font-src 'self' data:", "connect-src 'self'",
            "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
          ].join('; '),
        },
        { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
      ],
    }];
  },
};

export default config;
