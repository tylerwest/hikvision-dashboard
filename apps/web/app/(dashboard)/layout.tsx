import type { ReactNode } from 'react';
import { Footer } from '@/components/shell/footer';
import { Header } from '@/components/shell/header';
import { HealthBanner } from '@/components/shell/health-banner';
import { SetupGate } from '@/components/shell/setup-gate';
import { Sidebar } from '@/components/shell/sidebar';

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <SetupGate>
      <div className="shell">
        <Sidebar />
        <div className="shell-body">
          <Header />
          <HealthBanner />
          <main className="page">{children}</main>
          <Footer />
        </div>
      </div>
    </SetupGate>
  );
}
