import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(packageRoot, '../..');
const { version } = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
  version: string;
};

// Deployment-specific origins (the /api rewrite destination and the CSP media
// origin) are resolved per request in `proxy.ts`, so one build works on any
// host and port. Nothing site-specific may be baked in here.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // The /api rewrite proxy aborts a response after 30 s of upstream
    // inactivity by default. Recorded playback legitimately waits longer
    // than that for its first frame while the device's single recorded
    // slot clears after a preempted pass (see the API's slot-acquisition
    // window), so the proxy must outlast it.
    proxyTimeout: 200_000,
  },
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  agentRules: false,
  // Inlined at build time so the footer always matches package.json unless the
  // deployment explicitly overrides it.
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION ?? version,
  },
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
