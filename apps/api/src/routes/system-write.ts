import type { FastifyInstance } from 'fastify';
import { type AuditStore, auditErrorFields } from '../audit/store.js';
import { ENDPOINTS } from '../isapi/endpoints.js';
import { IsapiNetworkError, IsapiTimeoutError } from '../isapi/errors.js';
import { asRecord, booleanValue, child, textValue } from '../isapi/xml.js';
import { probeNtp, validateNtpServerInput, type NtpProbeResult } from '../lib/ntp.js';
import type { SystemService } from '../lib/system.js';
import { canonicalTimezone, isAcceptedTimezone, timezoneOffsets } from '../lib/timezones.js';
import { bodyRecord, requireAdmin } from '../write/admin.js';
import { auditedWrite } from '../write/audited-write.js';
import { WriteVerificationError, type WriteClient } from '../write/update-isapi.js';

export interface SystemWriteDeps {
  client: WriteClient;
  audit: AuditStore;
  system: SystemService;
  /** Injectable for tests; defaults to the real UDP probe. */
  probeNtp?: (host: string, port: number) => Promise<NtpProbeResult>;
}

interface NtpWriteResult {
  ntp: { hostName: string; portNo: number; addressingType: string };
  hash: string;
}

/**
 * Time and network writes. Every write reads the full device document, changes
 * only the selected field, PUTs it once, verifies the read-back, and records one
 * audit row.
 */
export function registerSystemWriteRoutes(app: FastifyInstance, deps: SystemWriteDeps): void {
  app.put('/api/system/time/ntp', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const input = validateNtpServerInput(request.body);
    const ntp = await writeNtpServer(deps, session.userName, input);
    await writeTimeMode(deps, session.userName, 'NTP');
    deps.system.invalidate();

    return reply.send({
      ok: true,
      ntp: ntp.ntp,
      timeMode: 'NTP',
      hash: ntp.hash,
    });
  });

  app.post('/api/system/time/ntp/check', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const input = validateNtpServerInput(request.body);
    try {
      const probe = await (deps.probeNtp ?? probeNtp)(input.hostName, input.portNo);
      return reply.send({ ok: true, ...probe });
    } catch (error) {
      return reply.code(502).send({
        error: 'ntp_unreachable',
        message: error instanceof Error ? error.message : 'The NTP server did not respond.',
      });
    }
  });

  app.put('/api/system/time/zone', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const body = bodyRecord(request.body);
    const timeZone = typeof body.timeZone === 'string' ? body.timeZone.trim() : '';
    if (!timeZone || !isAcceptedTimezone(timeZone)) {
      return reply.code(400).send({
        error: 'invalid_timezone',
        message: 'Choose a supported time zone.',
      });
    }

    try {
      const result = await writeTimezone(deps, session.userName, timeZone);
      deps.system.invalidate();
      const root = asRecord(asRecord(result.after).Time);
      const clockSkewSeconds = localTimeSkewSeconds(result.before, result.after);
      return reply.send({
        ok: true,
        timeZone: textValue(child(root, 'timeZone')) ?? timeZone,
        localTime: textValue(child(root, 'localTime')) ?? null,
        clockOk: clockSkewSeconds === null ? null : Math.abs(clockSkewSeconds) <= 120,
        clockSkewSeconds,
      });
    } catch (error) {
      if (error instanceof WriteVerificationError) {
        return reply.code(502).send({
          error: 'write_verification_failed',
          message: 'The device accepted the time zone but did not report it back.',
        });
      }
      throw error;
    }
  });

  app.post('/api/system/reboot', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    // One-shot action, not a document write: there is no read-back because
    // the device goes away. Three honest outcomes:
    // - confirmed: the PUT was answered; the restart was accepted.
    // - unconfirmed: the request was dispatched (or timed out) and then
    //   the connection dropped — the expected shape of a restart taking
    //   effect, but never claimed as audited success.
    // - failure: nothing was dispatched (pre-dispatch network failure), or
    //   the device answered with a refusal.
    try {
      await deps.client.put(ENDPOINTS.reboot, '');
    } catch (error) {
      if (!isUnconfirmedRebootError(error)) {
        await deps.audit.record({
          userName: session.userName,
          action: 'system.reboot',
          target: ENDPOINTS.reboot,
          result: 'failure',
          ...auditErrorFields(error),
        });
        return reply.code(502).send({
          error: 'reboot_failed',
          rebooting: false,
          confirmed: false,
        });
      }
      await deps.audit.record({
        userName: session.userName,
        action: 'system.reboot',
        target: ENDPOINTS.reboot,
        result: 'failure',
        ...auditErrorFields(error),
        changes: [{ field: 'power', before: 'on', after: 'restarting-unconfirmed' }],
      });
      return reply.send({
        ok: true,
        rebooting: true,
        confirmed: false,
        connectionDropped: true,
      });
    }

    await deps.audit.record({
      userName: session.userName,
      action: 'system.reboot',
      target: ENDPOINTS.reboot,
      result: 'success',
      changes: [{ field: 'power', before: 'on', after: 'restarting' }],
    });
    return reply.send({ ok: true, rebooting: true, confirmed: true });
  });

  app.put('/api/system/network/upnp', async (request, reply) => {
    const session = requireAdmin(request, reply);
    if (!session) return reply;

    const body = bodyRecord(request.body);
    if (typeof body.enabled !== 'boolean') {
      return reply
        .code(400)
        .send({ error: 'invalid_request', message: 'enabled must be a boolean.' });
    }

    try {
      const result = await writeUpnp(deps, session.userName, body.enabled);
      deps.system.invalidate();
      const root = asRecord(asRecord(result.after).UPnP);
      return reply.send({
        ok: true,
        enabled: booleanValue(child(root, 'enabled')) ?? body.enabled,
      });
    } catch (error) {
      if (error instanceof WriteVerificationError) {
        return reply.code(502).send({
          error: 'write_verification_failed',
          message: 'The device accepted the UPnP change but did not report it back.',
        });
      }
      throw error;
    }
  });
}

async function writeNtpServer(
  deps: SystemWriteDeps,
  userName: string,
  input: ReturnType<typeof validateNtpServerInput>,
): Promise<NtpWriteResult> {
  const fallback = {
    NTPServer: {
      '@_version': '1.0',
      id: '1',
      addressingType: input.addressingType,
      hostName: input.hostName,
      portNo: String(input.portNo),
    },
  };

  const result = await auditedWrite({
    client: deps.client,
    audit: deps.audit,
    userName,
    action: 'system.ntp.write',
    target: ENDPOINTS.ntpServer,
    path: ENDPOINTS.ntpServer,
    fallback,
    mutate: (document) => {
      const root = asRecord(asRecord(document).NTPServer);
      root.id = root.id ?? '1';
      root.addressingType = input.addressingType;
      root.hostName = input.hostName;
      root.portNo = String(input.portNo);
      return document;
    },
    verify: (after) => {
      const root = asRecord(asRecord(after).NTPServer);
      const savedHost = textValue(child(root, 'hostName'));
      const savedPort = Number(textValue(child(root, 'portNo')));
      return savedHost === input.hostName && savedPort === input.portNo;
    },
  });

  return { ntp: input, hash: result.afterHash };
}

async function writeTimeMode(deps: SystemWriteDeps, userName: string, mode: string) {
  return auditedWrite({
    client: deps.client,
    audit: deps.audit,
    userName,
    action: 'system.time.mode',
    target: ENDPOINTS.time,
    path: ENDPOINTS.time,
    mutate: (document) => {
      asRecord(asRecord(document).Time).timeMode = mode;
      return document;
    },
    verify: (after) => {
      const root = asRecord(asRecord(after).Time);
      return (textValue(child(root, 'timeMode')) ?? '').toUpperCase() === mode.toUpperCase();
    },
  });
}

async function writeTimezone(deps: SystemWriteDeps, userName: string, timeZone: string) {
  const expectedOffsets = timezoneOffsets(timeZone);

  return auditedWrite({
    client: deps.client,
    audit: deps.audit,
    userName,
    action: 'system.timezone.write',
    target: ENDPOINTS.time,
    path: ENDPOINTS.time,
    mutate: (document) => {
      asRecord(asRecord(document).Time).timeZone = timeZone;
      return document;
    },
    verify: (after) => {
      const root = asRecord(asRecord(after).Time);
      const savedZone = textValue(child(root, 'timeZone'));
      if (!savedZone || canonicalTimezone(savedZone) !== canonicalTimezone(timeZone)) return false;
      const localTime = textValue(child(root, 'localTime'));
      if (!localTime) return false;
      const offset = localOffsetMinutes(localTime);
      return offset === null || expectedOffsets.includes(offset);
    },
  });
}

async function writeUpnp(deps: SystemWriteDeps, userName: string, enabled: boolean) {
  return auditedWrite({
    client: deps.client,
    audit: deps.audit,
    userName,
    action: 'system.upnp.write',
    target: ENDPOINTS.upnp,
    path: ENDPOINTS.upnp,
    mutate: (document) => {
      asRecord(asRecord(document).UPnP).enabled = enabled ? 'true' : 'false';
      return document;
    },
    verify: (after) => {
      const root = asRecord(asRecord(after).UPnP);
      return booleanValue(child(root, 'enabled')) === enabled;
    },
  });
}

/**
 * Whether a failed reboot PUT is unconfirmed (dispatched, then lost)
 * rather than a proven failure. Timeouts are unconfirmed; network errors
 * defer to the client's dispatch classification, falling back to the
 * cause code on the wrapped error. Pre-dispatch failures (nothing sent)
 * and every answered refusal are failures.
 */
function isUnconfirmedRebootError(error: unknown): boolean {
  if (error instanceof IsapiTimeoutError) return true;
  if (!(error instanceof IsapiNetworkError)) return false;
  if (error.requestDispatched !== undefined) return error.requestDispatched;
  const causeCode =
    error.causeCode ??
    ((error.cause as { code?: unknown } | undefined)?.code as string | undefined);
  if (causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') {
    return false;
  }
  // No pre-dispatch evidence: a dropped connection at this point is the
  // device going away mid-request, so unconfirmed — never audited success.
  return true;
}

/** Offset in minutes east of UTC from an ISO local time like `...+07:00`. */
export function localOffsetMinutes(localTime: string): number | null {
  const match = localTime.match(/([+-])(\d{2}):(\d{2})$/);
  if (!match) return localTime.endsWith('Z') ? 0 : null;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function deviceLocalTime(document: unknown): number | null {
  const root = asRecord(asRecord(document).Time);
  const localTime = textValue(child(root, 'localTime'));
  if (!localTime) return null;
  const parsed = Date.parse(localTime);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * The reference firmware keeps the wall clock unchanged when only the zone
 * changes, so a zone switch can silently move the device an hour off. Compare
 * the local-time instants before and after; a correct zone change keeps the
 * same instant (plus the few seconds the write takes).
 */
function localTimeSkewSeconds(before: unknown, after: unknown): number | null {
  const from = deviceLocalTime(before);
  const to = deviceLocalTime(after);
  if (from === null || to === null) return null;
  return Math.round((to - from) / 1000);
}
