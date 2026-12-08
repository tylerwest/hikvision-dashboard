import type { ReactNode } from 'react';

export interface StatCardProps {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone?: 'ok' | 'warning' | 'neutral';
  /** Long values such as a full device timestamp may wrap instead of clipping. */
  wrap?: boolean;
}

export function StatCard({ label, value, detail, tone = 'neutral', wrap = false }: StatCardProps) {
  return (
    <div className={`stat-card${tone === 'neutral' ? '' : ` stat-${tone}`}`}>
      <p className="stat-label">{label}</p>
      <p className={`stat-value${wrap ? ' stat-value-wrap' : ''}`}>{value}</p>
      {detail ? <p className="stat-detail">{detail}</p> : null}
    </div>
  );
}
