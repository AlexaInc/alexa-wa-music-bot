'use strict';
/** Small shared helpers (pure where possible, so they are unit-testable). */

/** "3:45" / "1:02:03" / "LIVE" -> seconds (0 for live/unknown). */
function parseDuration(str) {
  if (!str) return 0;
  const s = String(str).trim();
  if (/live/i.test(s)) return 0;
  const parts = s.split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** seconds -> "3:45" */
function formatDuration(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** "—●————" progress bar like AlexaxMusic's timer, `len` cells wide. */
function progressBar(playedSec, durationSec, len = 10) {
  if (!durationSec) return '◉' + '—'.repeat(len - 1);
  const pos = Math.min(len - 1, Math.max(0, Math.floor((playedSec / durationSec) * len)));
  return '—'.repeat(pos) + '◉' + '—'.repeat(len - pos - 1);
}

function uptimeText(sec) {
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function truncate(str, n) {
  str = String(str ?? '');
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function escMd(str) {
  // WhatsApp formatting chars: *bold* _italic_ ~strike~ `mono`
  return String(str ?? '').replace(/[*_~`]/g, '');
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Download semaphore: caps how many lunyx-dl processes run at once. */
class Semaphore {
  constructor(max) {
    this.max = Math.max(1, max);
    this.active = 0;
    this.waiters = [];
  }
  async acquire() {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise((res) => this.waiters.push(res));
    this.active++;
  }
  release() {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

module.exports = {
  parseDuration,
  formatDuration,
  progressBar,
  uptimeText,
  truncate,
  escMd,
  clamp,
  sleep,
  Semaphore,
};
