import { access } from 'node:fs/promises';
import { chromium } from 'playwright';

const configured = process.env.LOW_POLY_CHROMIUM_PATH;
const candidates = configured ? [configured] : [
  chromium.executablePath(),
  ...(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/chromium', '/usr/bin/google-chrome']),
];
let executable = null;
for (const candidate of candidates) {
  try {
    await access(candidate);
    executable = candidate;
    break;
  } catch {
    // An absent optional browser is reported by the diagnostic result.
  }
}
process.stdout.write(JSON.stringify({
  node: process.version, node_supported: Number(process.versions.node.split('.')[0]) >= 22,
  browser: executable, browser_found: Boolean(executable),
}));
