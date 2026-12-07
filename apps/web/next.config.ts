import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(packageRoot, '../..');

// Deployment-specific origins (the /api rewrite destination and the CSP media
// origin) are resolved per request in `proxy.ts`, so one build works on any
// host and port. Nothing site-specific may be baked in here.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  agentRules: false,
  // The container image ships the standalone server without the workspace
  // node_modules or a build toolchain.
  output: 'standalone',
  outputFileTracingRoot: workspaceRoot,
  async headers() {
    // Static headers only. The Content-Security-Policy is runtime-derived in
    // `proxy.ts` because its media origin depends on the request host.
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default nextConfig;
