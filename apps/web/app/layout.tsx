import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import { PwaRegister } from '@/components/shell/pwa-register';
import './globals.css';

export const metadata: Metadata = {
  title: 'Hikvision Dashboard',
  description: 'A modern, browser-native dashboard for the reference NVR.',
  robots: { index: false, follow: false },
  manifest: '/manifest.webmanifest',
  applicationName: 'Hikvision Dashboard',
  appleWebApp: { capable: true, title: 'HD NVR', statusBarStyle: 'black-translucent' },
  icons: {
    icon: ['/icon.svg', '/icons/icon-192.png'],
    apple: '/icons/icon-192.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#0b1120',
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
        <PwaRegister />
      </body>
    </html>
  );
}
