/* global process, console */
/**
 * Create /data/go2rtc.yaml on first start and apply optional WebRTC candidates.
 *
 * - First start: write the credential-free built-in config.
 * - Later starts: keep the file (the API persists stream registrations in it).
 * - WEBRTC_CANDIDATES=<ip>:8555[,<ip>:8555] replaces the `webrtc.candidates`
 *   list in place, which is the usual fix when bridge networking hides the
 *   host's LAN address from browsers on other machines.
 */
import { chmod, readFile, writeFile } from 'node:fs/promises';

// The baseline config is generated here so the image ships no config file.
// api.origin is required: the dashboard calls go2rtc cross-origin from the
// Next.js app, and go2rtc sends no CORS header with its defaults.
const DEFAULT_CONFIG = `log:
  level: info
  format: text
  time: UNIXMS

api:
  listen: ':1984'
  origin: '*'

rtsp:
  listen: ':8554'

webrtc:
  listen: ':8555'
`;

const [target] = process.argv.slice(2);
if (!target) {
  console.error('usage: render-go2rtc.mjs <target>');
  process.exit(2);
}

async function ensureConfig() {
  try {
    return await readFile(target, 'utf8');
  } catch {
    await writeFile(target, DEFAULT_CONFIG, { encoding: 'utf8', mode: 0o600 });
    await chmod(target, 0o600);
    console.log(`render-go2rtc: created ${target} with the built-in config`);
    return DEFAULT_CONFIG;
  }
}

function stripCandidateBlock(content) {
  const output = [];
  let skipping = false;
  for (const line of content.split('\n')) {
    if (/^\s*candidates:\s*$/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/^\s+-\s*/.test(line)) continue;
      skipping = false;
    }
    output.push(line);
  }
  return output;
}

function insertCandidates(lines, candidates) {
  const rendered = ['  candidates:', ...candidates.map((value) => `    - ${value}`)];
  const listenIndex = lines.findIndex((line) => /^\s+listen:\s*['"]?:8555['"]?\s*$/.test(line));
  if (listenIndex === -1) {
    console.warn('render-go2rtc: no webrtc listen line; appending candidates at end');
    return [...lines, ...rendered, ''];
  }
  return [...lines.slice(0, listenIndex + 1), ...rendered, ...lines.slice(listenIndex + 1)];
}

let content = await ensureConfig();
const candidates = (process.env.WEBRTC_CANDIDATES ?? '')
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

if (candidates.length > 0) {
  const lines = insertCandidates(stripCandidateBlock(content), candidates);
  content = `${lines.join('\n').replace(/\n*$/, '')}\n`;
  // The rendered config carries the NVR password in RTSP URLs; keep it private.
  await writeFile(target, content, { encoding: 'utf8', mode: 0o600 });
  await chmod(target, 0o600);
  console.log(`render-go2rtc: candidates = ${candidates.join(', ')}`);
}
