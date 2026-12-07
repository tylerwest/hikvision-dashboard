import Link from 'next/link';

export const metadata = {
  title: 'Offline · Hikvision Dashboard',
};

export default function OfflinePage() {
  return (
    <main className="page offline-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Offline</p>
          <h1>Dashboard offline</h1>
          <p className="muted">
            The app shell loaded from the service-worker cache. Device status, video, and recent
            events need the API and are unavailable until the connection returns.
          </p>
        </div>
      </div>

      <section className="panel empty-panel">
        <h2>Showing the cached shell only</h2>
        <p className="muted">
          API responses are deliberately never cached, so no device data or credentials are stored
          on this device.
        </p>
        <Link className="button primary" href="/">
          Retry the dashboard
        </Link>
      </section>
    </main>
  );
}
