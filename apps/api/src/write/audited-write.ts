import type { AuditStore } from '../audit/store.js';
import { auditErrorFields } from '../audit/store.js';
import { diffAuditChanges } from '../audit/diff.js';
import { updateIsapi, type UpdateIsapiOptions, type UpdateIsapiResult } from './update-isapi.js';

export interface AuditedWriteOptions<T> extends UpdateIsapiOptions<T> {
  audit: AuditStore;
  userName: string;
  action: string;
  target: string;
}

/**
 * Run one write through the safe pipeline and log exactly one audit row,
 * whether it succeeds or fails. The audit never sees the request body.
 */
export async function auditedWrite<T>(
  options: AuditedWriteOptions<T>,
): Promise<UpdateIsapiResult<T>> {
  const { audit, userName, action, target, ...update } = options;

  try {
    const result = await updateIsapi(update);
    await audit.record({
      userName,
      action,
      target,
      requestSha256: result.hash,
      afterSha256: result.afterHash,
      result: 'success',
      changes: diffAuditChanges(result.before, result.after),
    });
    return result;
  } catch (error) {
    const fields = auditErrorFields(error);
    await audit.record({
      userName,
      action,
      target,
      result: 'failure',
      ...fields,
    });
    throw error;
  }
}
