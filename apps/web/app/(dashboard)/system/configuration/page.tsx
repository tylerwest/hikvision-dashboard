'use client';

import Link from 'next/link';
import { ConfigurationPanel } from '@/components/system/configuration-panel';

export default function SystemConfigurationPage() {
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Configuration</h1>
        </div>
        <Link className="button subtle" href="/system">
          Back to system
        </Link>
      </div>

      <ConfigurationPanel />
    </>
  );
}
