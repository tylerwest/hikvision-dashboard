import { RecentEvents } from '@/components/events/recent-events';

export default function EventsPage() {
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Events</h1>
          <p className="muted">Recent recording activity from the last few minutes.</p>
        </div>
      </div>

      <RecentEvents />
    </>
  );
}
