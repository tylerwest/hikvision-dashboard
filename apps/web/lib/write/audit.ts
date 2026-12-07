import { apiFetch } from '../api';

export interface AuditChange {
  field: string;
  before: string | null;
  after: string | null;
}

export interface AuditEntry {
  id: string;
  ts: string;
  userName: string;
  action: string;
  target: string;
  requestSha256: string | null;
  afterSha256: string | null;
  statusCode: string | null;
  subStatusCode: string | null;
  result: 'success' | 'failure';
  errorCode: string | null;
  errorMessage: string | null;
  changes?: AuditChange[];
}

export interface AuditPage {
  items: AuditEntry[];
  total: number;
  shown: number;
  limit: number;
  offset: number;
}

export async function getAudit(limit = 50, offset = 0): Promise<AuditPage> {
  return apiFetch<AuditPage>(`/api/audit?limit=${limit}&offset=${offset}`);
}
