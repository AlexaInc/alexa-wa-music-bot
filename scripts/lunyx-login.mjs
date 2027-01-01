#!/usr/bin/env node
/**
 * Interactive `lunyx-dl login` — Google OAuth device flow.
 * Opens google.com/device, enter the code shown, pick your Google account.
 * The session is then minted automatically on every lunyx-dl run.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const local = path.join(root, 'bin', process.platform === 'win32' ? 'lunyx-dl.exe' : 'lunyx-dl');
// Hardcoded project-local binary (auto-downloaded by postinstall) —
// same <project>/bin/lunyx-dl[.exe] location the bot itself uses.
const bin = local;

console.log(`Running: ${bin} login`);
console.log('Open https://www.google.com/device , enter the code, choose your Google account.\n');

const child = spawn(bin, ['login'], { stdio: 'inherit' });
child.on('error', (e) => {
  console.error(`Failed to start lunyx-dl (${e.message}). Install it first: npm run setup:lunyx`);
  process.exit(1);
});
child.on('close', (code) => process.exit(code ?? 1));
