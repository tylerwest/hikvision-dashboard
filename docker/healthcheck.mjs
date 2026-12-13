/* global process, console, fetch, AbortSignal, URL */
/**
 * Container healthcheck. It checks the process-level liveness of all three
 * supervised services and deliberately never calls /api/health, which
 * authenticates to the NVR and would spend the device's login budget.
 *
 * Ports follow the image environment (PORT, WEB_PORT, and the port in
 * GO2RTC_URL) so a customised container is not reported unhealthy just for
 * changing them. Hosts always stay on loopback: this runs inside the
 * container, so a public host in GO2RTC_URL must never be probed directly.
 * Each check times out after 1.5s so the three serial checks fit inside
 * Docker's 6s healthcheck timeout and report the aggregated failures.
 */
function portFromValue(value, fallback) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

function go2rtcPort() {
  try {
    const url = new URL(process.env.GO2RTC_URL ?? '');
    return portFromValue(url.port, 1984);
  } catch {
    return 1984;
  }
}

const checks = [
  { name: 'api', url: `http://127.0.0.1:${portFromValue(process.env.PORT, 3000)}/healthz` },
  { name: 'web', url: `http://127.0.0.1:${portFromValue(process.env.WEB_PORT, 3001)}/login` },
  { name: 'go2rtc', url: `http://127.0.0.1:${go2rtcPort()}/api/streams` },
];

const failures = [];

for (const check of checks) {
  try {
    const response = await fetch(check.url, {
      signal: AbortSignal.timeout(1_500),
      cache: 'no-store',
    });
    // Consume the body so the socket closes cleanly instead of forcing exit.
    await response.arrayBuffer();
    if (!response.ok) failures.push(`${check.name}: HTTP ${response.status}`);
  } catch (error) {
    failures.push(`${check.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length > 0) {
  console.error(`unhealthy: ${failures.join('; ')}`);
  process.exitCode = 1;
}
