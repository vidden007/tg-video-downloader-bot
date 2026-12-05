// Downloads the standalone binaries this bot needs into ./bin:
//   bin/yt-dlp  - latest yt-dlp release (~3 MB)
//   bin/ffmpeg  - static ffmpeg for linux x64 (~80 MB, only on linux)
//   bin/xray    - Xray-core for linux x64 (optional local proxy for YouTube)
//
// Runs automatically after `npm install` (postinstall) and never fails the
// install: if GitHub cannot be reached, the bot falls back to binaries on PATH.
import { chmod, mkdir, rename, stat, writeFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import AdmZip from 'adm-zip';

const root = process.cwd();
const binDir = join(root, 'bin');

const TARGETS = [
  {
    name: 'yt-dlp',
    url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
    minSize: 1_000_000,
    platforms: ['linux', 'win32', 'darwin']
  },
  {
    name: 'ffmpeg',
    url: 'https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-x64',
    minSize: 30_000_000,
    platforms: ['linux']
  }
];

async function present(dest, minSize) {
  try {
    return (await stat(dest)).size >= minSize;
  } catch {
    return false;
  }
}

async function fetchOne({ name, url, minSize, platforms }) {
  if (!platforms.includes(process.platform)) {
    console.log(`[${name}] skipped on ${process.platform}`);
    return;
  }
  const dest = join(binDir, name);
  if (await present(dest, minSize)) {
    console.log(`[${name}] already present`);
    return;
  }
  const tmp = dest + '.download';
  console.log(`[${name}] downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < minSize) throw new Error(`unexpected size ${buf.length}`);
  await writeFile(tmp, buf);
  await rename(tmp, dest);
  await chmod(dest, 0o755).catch(() => {});
  console.log(`[${name}] saved (${(buf.length / 1e6).toFixed(1)} MB)`);
  await unlink(tmp).catch(() => {});
}

async function fetchXray() {
  const dest = join(binDir, 'xray');
  if (await present(dest, 5_000_000)) {
    console.log('[xray] already present');
    return;
  }
  const url = 'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-64.zip';
  console.log(`[xray] downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = new AdmZip(buf);
  const entry = zip.getEntry('xray');
  if (!entry) throw new Error('xray binary not found in archive');
  const data = entry.getData();
  if (data.length < 5_000_000) throw new Error(`unexpected size ${data.length}`);
  const tmp = dest + '.download';
  await writeFile(tmp, data);
  await rename(tmp, dest);
  await chmod(dest, 0o755).catch(() => {});
  console.log(`[xray] saved (${(data.length / 1e6).toFixed(1)} MB)`);
}

async function main() {
  if (process.platform !== 'linux') {
    console.log('[binaries] only fetched on linux; local machines use PATH');
    return;
  }
  if (!existsSync(binDir)) await mkdir(binDir, { recursive: true });
  for (const target of TARGETS) {
    try {
      await fetchOne(target);
    } catch (err) {
      console.warn(`[${target.name}] download failed: ${err.message}`);
    }
  }
  try {
    await fetchXray();
  } catch (err) {
    console.warn(`[xray] download failed: ${err.message}`);
  }
}

main().catch((err) => console.warn('[binaries] error:', err.message));
