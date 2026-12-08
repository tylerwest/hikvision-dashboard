import { snapshotFilename, type LiveChannel } from './streams';

/**
 * Fetch the proxied ISAPI snapshot and trigger a browser download. The device
 * URL and credentials never reach the page; `channel.snapshotUrl` is same-origin.
 */
export async function downloadSnapshot(channel: LiveChannel): Promise<string> {
  const response = await fetch(`${channel.snapshotUrl}?width=1920&height=1080`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(
      response.status === 404
        ? 'Channel is offline; no snapshot is available.'
        : `Snapshot failed with HTTP ${response.status}.`,
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('image/')) {
    throw new Error('The device did not return a JPEG image.');
  }

  const blob = await response.blob();
  const filename = snapshotFilename(channel.name);
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
  return filename;
}
