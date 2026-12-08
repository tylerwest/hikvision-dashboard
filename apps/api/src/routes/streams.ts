import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';

export interface StreamsDocument {
  publicBase: string;
  whepPath: string;
  msePath: string;
  hlsPath: string;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The browser talks to go2rtc directly. An explicit GO2RTC_PUBLIC_URL wins;
 * otherwise derive `http://<request-host>:1984` from the Host the web layer
 * forwarded, so the same image works on any LAN address and published port.
 */
function requestOrigin(request: FastifyRequest): string | null {
  const host = headerValue(request.headers['x-forwarded-host']) ?? request.headers.host;
  if (!host) return null;
  const proto = headerValue(request.headers['x-forwarded-proto']) ?? 'http';
  return `${proto}://${host}`;
}

function publicGo2rtcBase(request: FastifyRequest, config: AppConfig): string {
  if (config.GO2RTC_PUBLIC_URL) return config.GO2RTC_PUBLIC_URL.replace(/\/+$/, '');

  const origin = requestOrigin(request);
  if (!origin) return 'http://localhost:1984';

  const hostname = origin.replace(/^https?:\/\//i, '').replace(/:\d+$/, '');
  const proto = origin.startsWith('https://') ? 'https' : 'http';
  return `${proto}://${hostname}:1984`;
}

export function registerStreamRoutes(app: FastifyInstance, config: AppConfig): void {
  app.get('/api/streams', async (request, reply) => {
    const body: StreamsDocument = {
      // The browser connects to go2rtc directly. Deployments may put a reverse
      // proxy in front of it and set GO2RTC_PUBLIC_URL to that same origin.
      publicBase: publicGo2rtcBase(request, config),
      whepPath: '/api/webrtc',
      msePath: '/api/stream.mp4',
      hlsPath: '/api/stream.m3u8',
    };
    reply.header('Cache-Control', 'private, max-age=60');
    return reply.send(body);
  });
}
