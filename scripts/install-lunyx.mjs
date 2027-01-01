#!/usr/bin/env node
/**
 * Install the pinned lunyx-dl v1.0.0 binary into ./bin, verifying the
 * published SHA-256 checksum (same approach as AlexaxMusic's
 * scripts/install_ytdlgo.sh for ytdlgo 1.0.0).
 *
 *   node scripts/install-lunyx.mjs [--force]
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

const osMap = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
const archMap = { x64: 'amd64', arm64: 'arm64' };
const osName = osMap[process.platform];
const archName = archMap[process.arch];
if (!osName || !archName) {
  console.error(`Unsupported platform ${process.platform}/${process.arch}`);
  process.exit(1);
}
const asset = `lunyx-dl-${osName}-${archName}${process.platform === 'win32' ? '.exe' : ''}`;

function workingBinary() {
  if (!fs.existsSync(dest)) return false;
  const r = spawnSync(dest, ['--version'], { encoding: 'utf8', timeout: 15000 });
  return r.status === 0 && /lunyx/i.test(r.stdout || '');
}

if (workingBinary() && !process.argv.includes('--force')) {
  console.log(`lunyx-dl already installed at ${dest} (use --force to reinstall)`);
  process.exit(0);
}

fs.mkdirSync(binDir, { recursive: true });
const url = `${BASE}/${asset}`;
const shaUrl = `${url}.sha256`;
console.log(`Downloading ${url} …`);

const binRes = await fetch(url, { redirect: 'follow' });
if (!binRes.ok) {
  console.error(`Download failed: HTTP ${binRes.status}`);
  process.exit(1);
}
const bytes = Buffer.from(await binRes.arrayBuffer());
const digest = createHash('sha256').update(bytes).digest('hex');

const shaRes = await fetch(shaUrl, { redirect: 'follow' });
if (!shaRes.ok) {
  console.error(`Checksum download failed: HTTP ${shaRes.status}`);
  process.exit(1);
}
const shaText = await shaRes.text();
const expected = shaText.trim().split(/\s+/)[0].toLowerCase();
if (digest !== expected) {
  console.error(`SHA-256 mismatch!\n  got      ${digest}\n  expected ${expected}`);
  process.exit(1);
}
console.log(`SHA-256 OK (${digest.slice(0, 16)}…)`);

fs.writeFileSync(dest, bytes);
if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);

if (!workingBinary()) {
  console.error(`Installed binary does not run: ${dest}`);
  process.exit(1);
}
const v = spawnSync(dest, ['--version'], { encoding: 'utf8' });
console.log(`Installed: ${dest} — ${(v.stdout || '').trim()}`);
console.log('Next: npm run lunyx:login   (Google sign-in, once)');
