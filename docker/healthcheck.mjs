/* global process, console, fetch, AbortSignal */
/**
 * Container healthcheck. It checks the process-level liveness of all three
 * supervised services and deliberately never calls /api/health, which
 * authenticates to the NVR and would spend the device's login budget.
 */
const checks = [
  { name: 'api', url: 'http://127.0.0.1:3000/healthz' },
  { name: 'web', url: 'http://127.0.0.1:3001/login' },
  { name: 'go2rtc', url: 'http://127.0.0.1:1984/api/streams' },
];

const failures = [];

for (const check of checks) {
  try {
    const response = await fetch(check.url, {
      signal: AbortSignal.timeout(4_000),
      cache: 'no-store',
    });
    if (!response.ok) failures.push(`${check.name}: HTTP ${response.status}`);
  } catch (error) {
    failures.push(`${check.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length > 0) {
  console.error(`unhealthy: ${failures.join('; ')}`);
  process.exit(1);
}

process.exit(0);
