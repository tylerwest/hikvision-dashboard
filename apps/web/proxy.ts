import { NextResponse, type NextRequest } from 'next/server';

/**
 * Next.js 16 calls this convention `proxy` (the old name was `middleware`).
 *
 * Two deployment-specific values are resolved per request so a single built
 * image works on any host and port:
 *
 * - the `/api/:path*` rewrite destination comes from `API_ORIGIN`;
 * - the CSP `connect-src`/`media-src` media origin comes from
 *   `GO2RTC_PUBLIC_URL`, or is derived from the request `Host` as
 *   `http://<host>:1984` when that variable is unset.
 *
 * It also redirects anonymous dashboard requests to the login page. That is a
 * fast path only; the API remains the authority and returns 401 for an expired
 * or unknown session cookie.
 */

const DEFAULT_API_ORIGIN = 'http://127.0.0.1:3000';
const DEFAULT_MEDIA_ORIGIN = 'http://localhost:1984';

function originOf(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  try {
    return new URL(value).origin;
  } catch {
    return fallback;
  }
}

function mediaOrigin(request: NextRequest): string {
  const configured = process.env.GO2RTC_PUBLIC_URL;
  if (configured) return originOf(configured, DEFAULT_MEDIA_ORIGIN);

  // Prefer the host the browser actually used so bridge networking, a chosen
  // host port, and a LAN address all work without extra configuration.
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (!host) return DEFAULT_MEDIA_ORIGIN;

  const hostname = host.replace(/:\d+$/, '');
  return `http://${hostname}:1984`;
}

function contentSecurityPolicy(request: NextRequest): string {
  const go2rtcOrigin = mediaOrigin(request);
  // The standalone container runs with NODE_ENV=production. `next dev` keeps
  // the React refresh runtime working because it needs eval.
  const isProduction = process.env.NODE_ENV === 'production';

  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isProduction ? '' : " 'unsafe-eval'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${go2rtcOrigin}`,
    `media-src 'self' blob: ${go2rtcOrigin}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function withSecurityHeaders(response: NextResponse, request: NextRequest): NextResponse {
  response.headers.set('Content-Security-Policy', contentSecurityPolicy(request));
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;

  // Browser requests to /api are proxied to the API at request time, keeping
  // the browser on one origin so the HttpOnly session cookie and CSRF token
  // work without CORS.
  if (pathname.startsWith('/api/')) {
    const apiOrigin = originOf(process.env.API_ORIGIN, DEFAULT_API_ORIGIN);
    // Forward the browser-facing host so the API can derive the go2rtc origin
    // for /api/streams without a per-site setting.
    const forwardedHeaders = new Headers(request.headers);
    if (!forwardedHeaders.has('x-request-id')) {
      forwardedHeaders.set('x-request-id', crypto.randomUUID());
    }
    forwardedHeaders.set('x-forwarded-host', request.headers.get('host') ?? request.nextUrl.host);
    forwardedHeaders.set('x-forwarded-proto', request.nextUrl.protocol.replace(':', ''));
    return withSecurityHeaders(
      NextResponse.rewrite(new URL(`${apiOrigin}${pathname}${search}`), {
        request: { headers: forwardedHeaders },
      }),
      request,
    );
  }

  // `/offline` is the service-worker shell, so it must stay reachable without a
  // session: the worker precaches it, and a logged-out browser still needs to
  // render it while the network is gone.
  if (
    pathname === '/login' ||
    pathname === '/setup' ||
    pathname === '/logout' ||
    pathname === '/offline'
  ) {
    return withSecurityHeaders(NextResponse.next(), request);
  }

  const sid = request.cookies.get('sid')?.value;
  if (sid) {
    return withSecurityHeaders(NextResponse.next(), request);
  }

  const loginUrl = request.nextUrl.clone();
  loginUrl.pathname = '/login';
  loginUrl.search = '';
  loginUrl.searchParams.set('next', `${pathname}${search}`);
  return withSecurityHeaders(NextResponse.redirect(loginUrl), request);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
