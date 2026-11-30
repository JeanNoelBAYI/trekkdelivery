import type { NextConfig } from 'next';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';

const config: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ['@trekk/api-client', '@trekk/ui-web', '@trekk/tokens', '@trekk/domain'],
  poweredByHeader: false,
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
      ],
    }];
  },
};

export default config;
