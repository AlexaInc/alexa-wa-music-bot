#!/usr/bin/env node
/**
 * Install the pinned lunyx-dl v1.0.0 binary into ./bin, verifying the
 * published SHA-256 checksum (same approach as AlexaxMusic's
 * scripts/install_ytdlgo.sh for ytdlgo 1.0.0).
 *
 *   node scripts/install-lunyx.mjs [--force]          manual, strict (exit 1 on failure)
 *   node scripts/install-lunyx.mjs --postinstall      auto-download on `npm install`:
 *                                                     same download+verify, but a failure
 *                                                     (offline, blocked CDN…) only warns —
 *                                                     it must never fail `npm install` itself.
 *                                                     The bot's `!doctor` flags a missing
 *                                                     binary, and `npm run setup:lunyx`
 *                                                     re-runs this script in strict mode.
 *
 * Source: https://github.com/AlexaInc/lunyx-dl/releases/tag/v1.0.0
 * Assets: lunyx-dl-<os>-<arch>[.exe] + <asset>.sha256
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'v1.0.0';
const BASE = `https://github.com/AlexaInc/lunyx-dl/releases/download/${VERSION}`;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const binDir = path.join(root, 'bin');
const exeName = process.platform === 'win32' ? 'lunyx-dl.exe' : 'lunyx-dl';
const dest = path.join(binDir, exeName);
const POSTINSTALL = process.argv.includes('--postinstall');
const FORCE = process.argv.includes('--force');

class InstallError extends Error {}
function fail(message) {
  throw new InstallError(message);
}

function workingBinary() {
  if (!fs.existsSync(dest)) return false;
  const r = spawnSync(dest, ['--version'], { encoding: 'utf8', timeout: 15000 });
  return r.status === 0 && /lunyx/i.test(r.stdout || '');
}

async function main() {
  const osMap = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
  const archMap = { x64: 'amd64', arm64: 'arm64' };
  const osName = osMap[process.platform];
  const archName = archMap[process.arch];
  if (!osName || !archName) fail(`Unsupported platform ${process.platform}/${process.arch}`);
  const asset = `lunyx-dl-${osName}-${archName}${process.platform === 'win32' ? '.exe' : ''}`;

  // Already working? Nothing to do — this keeps `npm install` fast on
  // re-installs and makes the Docker build's explicit run a no-op.
  if (workingBinary() && !FORCE) {
    console.log(`${POSTINSTALL ? '[postinstall] ' : ''}lunyx-dl already installed at ${dest} (use --force to reinstall)`);
    return;
  }

  fs.mkdirSync(binDir, { recursive: true });
  const url = `${BASE}/${asset}`;
  const shaUrl = `${url}.sha256`;
  console.log(`${POSTINSTALL ? '[postinstall] ' : ''}Downloading ${url} …`);

  const binRes = await fetch(url, { redirect: 'follow' });
  if (!binRes.ok) fail(`Download failed: HTTP ${binRes.status}`);
  const bytes = Buffer.from(await binRes.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');

  const shaRes = await fetch(shaUrl, { redirect: 'follow' });
  if (!shaRes.ok) fail(`Checksum download failed: HTTP ${shaRes.status}`);
  const shaText = await shaRes.text();
  const expected = shaText.trim().split(/\s+/)[0].toLowerCase();
  if (digest !== expected) fail(`SHA-256 mismatch!\n  got      ${digest}\n  expected ${expected}`);
  console.log(`${POSTINSTALL ? '[postinstall] ' : ''}SHA-256 OK (${digest.slice(0, 16)}…)`);

  fs.writeFileSync(dest, bytes);
  if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);

  if (!workingBinary()) fail(`Installed binary does not run: ${dest}`);
  const v = spawnSync(dest, ['--version'], { encoding: 'utf8' });
  console.log(`${POSTINSTALL ? '[postinstall] ' : ''}Installed: ${dest} — ${(v.stdout || '').trim()}`);
  console.log('Next: npm run lunyx:login   (Google sign-in, once — or !ytlogin in chat)');
}

main().catch((e) => {
  if (POSTINSTALL) {
    // npm install must not fail because the 46MB binary couldn't download
    // (offline sandbox, corporate proxy, transient CDN error…). Warn loudly
    // and point at the manual, strict installer.
    console.warn(`[postinstall] ⚠ lunyx-dl auto-download failed: ${e.message}`);
    console.warn('[postinstall] YouTube playback needs it — re-run later with: npm run setup:lunyx');
    process.exit(0);
  }
  console.error(e.message);
  process.exit(1);
});
