#!/usr/bin/env node
/**
 * Install the pinned yt-dlp (+ deno) binaries into ./bin, verifying the
 * release SHA-256 checksums:
 *   - yt-dlp: SHA2-256SUMS from the yt-dlp GitHub release
 *   - deno:   <asset>.zip.sha256sum from the deno GitHub release
 *             (deno is yt-dlp's JavaScript runtime for YouTube challenge
 *             solving — without it some formats go missing)
 *
 *   node scripts/install-ytdlp.mjs [--force]          manual, strict for yt-dlp
 *                                                     (exit 1 on failure); deno is
 *                                                     best-effort (warn only)
 *   node scripts/install-ytdlp.mjs --postinstall      auto-download on `npm install`:
 *                                                     same download+verify, but failures
 *                                                     only warn — they must never fail
 *                                                     `npm install` itself. Re-run anytime
 *                                                     with: npm run setup:ytdlp
 *
 * Sources: https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12
 *          https://github.com/denoland/deno/releases/tag/v2.9.10
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const VERSION = '2026.12.12';
const BASE = `https://github.com/yt-dlp/yt-dlp/releases/download/${VERSION}`;
const DENO_VERSION = 'v2.9.10';
const DENO_BASE = `https://github.com/denoland/deno/releases/download/${DENO_VERSION}`;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const binDir = path.join(root, 'bin');
const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const dest = path.join(binDir, exeName);
const denoExeName = process.platform === 'win32' ? 'deno.exe' : 'deno';
const denoDest = path.join(binDir, denoExeName);
const POSTINSTALL = process.argv.includes('--postinstall');
const FORCE = process.argv.includes('--force');
const tag = POSTINSTALL ? '[postinstall] ' : '';

class InstallError extends Error {}
function fail(message) {
  throw new InstallError(message);
}

function workingBinary() {
  if (!fs.existsSync(dest)) return false;
  const r = spawnSync(dest, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const out = (r.stdout || '').trim();
  return r.status === 0 && /^\d{4}\.\d{2}\.\d{2}/.test(out);
}

function workingDeno() {
  if (!fs.existsSync(denoDest)) return false;
  const r = spawnSync(denoDest, ['--version'], { encoding: 'utf8', timeout: 15000 });
  return r.status === 0 && /^deno\s+\d/.test((r.stdout || '').trim());
}

// Candidate assets per platform/arch, most-specific first.
function assetCandidates() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'linux') return a === 'arm64' ? ['yt-dlp_linux_aarch64', 'yt-dlp_linux'] : ['yt-dlp_linux'];
  if (p === 'darwin') return a === 'arm64' ? ['yt-dlp_macos_arm64', 'yt-dlp_macos'] : ['yt-dlp_macos'];
  if (p === 'win32') return a === 'arm64' ? ['yt-dlp_arm64.exe', 'yt-dlp.exe'] : ['yt-dlp.exe'];
  fail(`Unsupported platform ${p}/${a}`);
}

function denoAsset() {
  const p = process.platform;
  const a = process.arch;
  const arch = a === 'arm64' ? 'aarch64' : 'x86_64';
  if (p === 'linux') return `deno-${arch}-unknown-linux-gnu.zip`;
  if (p === 'darwin') return `deno-${arch}-apple-darwin.zip`;
  if (p === 'win32') return `deno-${arch}-pc-windows-msvc.zip`;
  fail(`Unsupported platform ${p}/${a}`);
}

async function fetchBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) fail(`Download failed: HTTP ${res.status} (${url})`);
  return Buffer.from(await res.arrayBuffer());
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Extract one entry from a zip buffer via its central directory
 * (handles stored + deflate entries; deno release zips stay far below
 * ZIP64 limits). Throws InstallError on any structural problem.
 */
function extractZipEntry(buf, wanted) {
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('zip: end of central directory not found');
  const cdCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < cdCount; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) fail('zip: bad central directory entry');
    const method = buf.readUInt16LE(off + 10);
    const compressedSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    if (name === wanted) {
      if (buf.readUInt32LE(localOffset) !== 0x04034b50) fail('zip: bad local file header');
      const lNameLen = buf.readUInt16LE(localOffset + 26);
      const lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      fail(`zip: unsupported compression method ${method} for ${name}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  fail(`zip: entry not found: ${wanted}`);
}

async function installYtdlp() {
  if (workingBinary() && !FORCE) {
    console.log(`${tag}yt-dlp already installed at ${dest} (use --force to reinstall)`);
    return;
  }
  fs.mkdirSync(binDir, { recursive: true });

  const sumsText = (await fetchBuffer(`${BASE}/SHA2-256SUMS`)).toString('utf8');
  const sums = new Map();
  for (const line of sumsText.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+(.+)$/i);
    if (m) sums.set(m[2].trim(), m[1].toLowerCase());
  }

  let lastError = null;
  for (const asset of assetCandidates()) {
    const expected = sums.get(asset);
    if (!expected) {
      lastError = new Error(`no checksum listed for ${asset}`);
      continue;
    }
    try {
      const url = `${BASE}/${asset}`;
      console.log(`${tag}Downloading ${url} …`);
      const bytes = await fetchBuffer(url);
      const digest = sha256Hex(bytes);
      if (digest !== expected) fail(`SHA-256 mismatch for ${asset}!\n  got      ${digest}\n  expected ${expected}`);
      console.log(`${tag}SHA-256 OK (${digest.slice(0, 16)}…)`);

      fs.writeFileSync(dest, bytes);
      if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
      if (!workingBinary()) fail(`Installed binary does not run: ${dest}`);
      const v = spawnSync(dest, ['--version'], { encoding: 'utf8' });
      console.log(`${tag}Installed: ${dest} — yt-dlp ${(v.stdout || '').trim()}`);
      console.log('Sign-in (when YouTube asks): set YT_COOKIES_URLS gist links in .env, then !ytcookies.');
      return;
    } catch (e) {
      lastError = e;
      if (e instanceof InstallError && /mismatch/.test(e.message)) throw e; // checksum failure is fatal, not a fallback case
    }
  }
  fail(lastError ? lastError.message : 'no usable yt-dlp asset for this platform');
}

async function installDeno() {
  if (workingDeno() && !FORCE) {
    console.log(`${tag}deno already installed at ${denoDest} (yt-dlp JS runtime)`);
    return;
  }
  fs.mkdirSync(binDir, { recursive: true });
  const asset = denoAsset();
  const url = `${DENO_BASE}/${asset}`;

  const sumText = (await fetchBuffer(`${url}.sha256sum`)).toString('utf8');
  const m = sumText.match(/([0-9a-f]{64})/i);
  if (!m) fail(`no SHA-256 found in ${asset}.sha256sum`);
  const expected = m[1].toLowerCase();

  console.log(`${tag}Downloading ${url} …`);
  const zip = await fetchBuffer(url);
  const digest = sha256Hex(zip);
  if (digest !== expected) fail(`SHA-256 mismatch for ${asset}!\n  got      ${digest}\n  expected ${expected}`);
  console.log(`${tag}SHA-256 OK (${digest.slice(0, 16)}…)`);

  const bytes = extractZipEntry(zip, denoExeName);
  fs.writeFileSync(denoDest, bytes);
  if (process.platform !== 'win32') fs.chmodSync(denoDest, 0o755);
  if (!workingDeno()) fail(`Installed deno does not run: ${denoDest}`);
  console.log(`${tag}Installed: ${denoDest} — deno ${DENO_VERSION} (yt-dlp JS runtime)`);
}

async function main() {
  await installYtdlp();
  try {
    await installDeno();
  } catch (e) {
    // deno only enables yt-dlp's JS challenge solving; the bot still runs
    // without it (some YouTube formats may be missing). Never fatal.
    console.warn(`${tag}⚠ deno install skipped (${e.message}).`);
    console.warn(`${tag}  yt-dlp will run without a JS runtime; re-run: npm run setup:ytdlp`);
  }
}

main().catch((e) => {
  if (POSTINSTALL) {
    console.warn(`${tag}⚠ yt-dlp auto-download failed: ${e.message}`);
    console.warn(`${tag}YouTube playback needs it — re-run later with: npm run setup:ytdlp`);
    process.exit(0);
  }
  console.error(e.message);
  process.exit(1);
});
