'use client';

import { setDeveloperTools, useDeveloperTools } from '@/lib/preferences';

/** Per-browser switch for the developer tools, starting with the Playback queue. */
export function DeveloperSettings() {
  const enabled = useDeveloperTools();

  return (
    <section className="panel" aria-labelledby="developers-title">
      <div className="panel-heading">
        <h2 id="developers-title">Developers</h2>
      </div>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setDeveloperTools(event.target.checked)}
        />
        Show developer tools
      </label>
      <p className="muted small">Adds the render queue to Playback.</p>
    </section>
  );
}
