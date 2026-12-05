import 'dotenv/config';
import { Telegraf } from 'telegraf';
import ytDlpWrapPkg from 'yt-dlp-wrap';
const YoutubeDlWrap = ytDlpWrapPkg.default;
import ffmpeg from 'fluent-ffmpeg';
import { promises as fs, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pLimit from 'p-limit';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works whether this file sits in src/ or at the project root.
const ROOT = existsSync(path.join(__dirname, 'package.json')) ? __dirname : path.join(__dirname, '..');

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN not found in .env');
  process.exit(1);
}

// Config
// Telegram's Bot API rejects uploads over 50MB. Stay under it with margin.
const TELEGRAM_LIMIT = 48 * 1024 * 1024;
// Files up to this size are sent in one piece.
const MAX_FILE_SIZE = 45 * 1024 * 1024;
// Target size of each part when a video has to be split.
const TARGET_PART_SIZE = 35 * 1024 * 1024;
const DOWNLOAD_DIR = path.join(ROOT, 'downloads');
const TEMP_DIR = path.join(ROOT, 'temp');
const CONCURRENT_DOWNLOADS = 2;

// An optional local Xray proxy gives yt-dlp a clean egress IP for YouTube,
// which blocks datacenter addresses. When XRAY_CONFIG_B64/XRAY_CONFIG is set,
// the bot starts Xray and sends yt-dlp through its local SOCKS5 listener.
const XRAY_CONFIG_B64 = (process.env.XRAY_CONFIG_B64 || '').trim();
const XRAY_CONFIG_INLINE = (process.env.XRAY_CONFIG || '').trim();
const XRAY_ENABLED = Boolean(XRAY_CONFIG_B64 || XRAY_CONFIG_INLINE);
const XRAY_SOCKS_PORT = Number(process.env.XRAY_SOCKS_PORT) || 10808;
const XRAY_SOCKS_URL = `socks5h://127.0.0.1:${XRAY_SOCKS_PORT}`;

// Proxy used for yt-dlp/ffmpeg downloads. Empty = connect directly.
const PROXY_URL = (
  process.env.YTDLP_PROXY_URL ??
  process.env.PROXY_URL ??
  (XRAY_ENABLED ? XRAY_SOCKS_URL : '')
).trim();
let PROXY_ARGS = PROXY_URL ? ['--proxy', PROXY_URL] : [];

// Proxy used for the Telegram connection itself. Empty = connect directly.
const TELEGRAM_PROXY_URL = (process.env.TELEGRAM_PROXY_URL || '').trim();

const JS_RUNTIME_ARGS = ['--js-runtimes', 'node'];

const BUNDLED_YTDLP = path.join(ROOT, 'bin', 'yt-dlp');
const BUNDLED_FFMPEG = path.join(ROOT, 'bin', 'ffmpeg');

// yt-dlp: env override, bundled binary, or download it on first run.
async function resolveYtdlp() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  if (existsSync(BUNDLED_YTDLP)) return BUNDLED_YTDLP;
  try {
    console.log('📥 Downloading yt-dlp...');
    await fs.mkdir(path.join(ROOT, 'bin'), { recursive: true });
    const res = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp', { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1_000_000) throw new Error(`unexpected size ${buf.length}`);
    await fs.writeFile(BUNDLED_YTDLP, buf);
    await fs.chmod(BUNDLED_YTDLP, 0o755).catch(() => {});
    console.log('✅ yt-dlp ready');
    return BUNDLED_YTDLP;
  } catch (e) {
    console.warn('⚠️ Could not fetch bundled yt-dlp, falling back to PATH:', e.message);
    return 'yt-dlp';
  }
}
const YTDLP_PATH = await resolveYtdlp();

const limit = pLimit(CONCURRENT_DOWNLOADS);

// Ensure directories exist
await fs.mkdir(DOWNLOAD_DIR, { recursive: true });
await fs.mkdir(TEMP_DIR, { recursive: true });

// Cookies: an explicit file, a base64 env blob, cookies.txt in the project root,
// or a browser profile on a local machine.
let cookieFile = process.env.YTDLP_COOKIES_FILE || '';
if (!cookieFile && process.env.YTDLP_COOKIES_B64) {
  cookieFile = path.join(TEMP_DIR, 'cookies.txt');
  await fs.writeFile(cookieFile, Buffer.from(process.env.YTDLP_COOKIES_B64, 'base64'));
}
if (!cookieFile && existsSync(path.join(ROOT, 'cookies.txt'))) {
  cookieFile = path.join(ROOT, 'cookies.txt');
}
const COOKIE_ARGS = process.env.COOKIES_FROM_BROWSER
  ? ['--cookies-from-browser', process.env.COOKIES_FROM_BROWSER]
  : cookieFile
    ? ['--cookies', cookieFile]
    : [];

// ffmpeg: prefer the bundled static binary, else the npm-provided static build.
let ffmpegPath = process.env.FFMPEG_PATH || (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : '');
if (!ffmpegPath) {
  try {
    const m = await import('@ffmpeg-installer/ffmpeg');
    ffmpegPath = (m && m.default && m.default.path) || (m && m.path) || '';
  } catch {
    ffmpegPath = '';
  }
}
if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
} else {
  console.warn('⚠️ ffmpeg not found yet (will retry per command if ffmpeg is installed later).');
}

// Initialize yt-dlp
const ytDlpWrap = new YoutubeDlWrap(YTDLP_PATH);

// Bot setup; Telegram goes direct unless TELEGRAM_PROXY_URL is set.
const botOptions = {
  // Safety net only: the text handler returns immediately and processes the
  // download in the background, so heavy files can take as long as they need.
  handlerTimeout: 6 * 60 * 60 * 1000,
  ...(TELEGRAM_PROXY_URL
    ? {
        telegram: {
          agent: /^socks/i.test(TELEGRAM_PROXY_URL)
            ? new SocksProxyAgent(TELEGRAM_PROXY_URL)
            : new HttpsProxyAgent(TELEGRAM_PROXY_URL)
        }
      }
    : {})
};
const bot = new Telegraf(BOT_TOKEN, botOptions);

console.log('🤖 Config:', {
  ytdlp: YTDLP_PATH,
  ffmpeg: ffmpegPath || '(PATH)',
  cookies: COOKIE_ARGS.length ? COOKIE_ARGS.join(' ') : 'none',
  ytdlpProxy: PROXY_URL || 'direct',
  telegramProxy: TELEGRAM_PROXY_URL || 'direct'
});

// User-specific download queues
const userQueues = new Map();

// URL detection regex
const YOUTUBE_REGEX = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})/gi;
const X_REGEX = /(?:twitter\.com|x\.com)\/\w+\/status\/(\d+)/gi;

function extractUrls(text) {
  const urls = [];
  const youtubeMatches = text.matchAll(YOUTUBE_REGEX);
  for (const match of youtubeMatches) {
    urls.push({ platform: 'youtube', url: match[0], id: match[1] });
  }
  const xMatches = text.matchAll(X_REGEX);
  for (const match of xMatches) {
    urls.push({ platform: 'x', url: match[0], id: match[1] });
  }
  return urls;
}

// YouTube frequently answers datacenter IPs with "Sign in to confirm you're not
// a bot". Different player clients have different levels of protection, so try
// the most permissive ones before giving up. The first client that works is
// reused for the actual download.
const YT_CLIENT_FALLBACKS = [
  ['--extractor-args', 'youtube:player_client=web_embedded'],
  [],
  ['--extractor-args', 'youtube:player_client=tv_simply'],
  ['--extractor-args', 'youtube:player_client=tv'],
  ['--extractor-args', 'youtube:player_client=android_vr'],
  ['--extractor-args', 'youtube:player_client=web_safari'],
  ['--extractor-args', 'youtube:player_client=mweb']
];

async function getVideoInfo(url) {
  const isYouTube = /youtube\.com|youtu\.be/i.test(url);
  const chains = isYouTube ? YT_CLIENT_FALLBACKS : [[]];
  let lastError;

  for (let i = 0; i < chains.length; i++) {
    const extra = chains[i];
    try {
      const args = [...PROXY_ARGS, ...JS_RUNTIME_ARGS, ...COOKIE_ARGS, ...extra, url];
      const info = await ytDlpWrap.getVideoInfo(args);
      if (extra.length) console.log(`✅ YouTube client #${i} worked: ${extra.join(' ')}`);
      return { info, extraArgs: extra };
    } catch (error) {
      lastError = error;
      const msg = String((error && error.message) || error);
      console.warn(`YouTube attempt ${i + 1}/${chains.length} failed: ${msg.slice(0, 300)}`);
      if (!/not a bot|Sign in to confirm|player response|HTTP Error 4|Video unavailable|unable to extract/i.test(msg)) {
        break;
      }
    }
  }

  throw new Error('Failed to get video info: ' + ((lastError && lastError.message) || 'unknown'));
}

async function downloadVideo(url, outputPath, options = {}) {
  const args = [
    ...PROXY_ARGS,
    ...JS_RUNTIME_ARGS,
    ...COOKIE_ARGS,
    ...(options.extraArgs || []),
    '-f', options.format || 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
    ...(options.maxHeight ? ['--format-sort', `res:${options.maxHeight}`] : []),
    '-o', outputPath,
    '--no-playlist',
    '--merge-output-format', 'mp4',
    url
  ];

  try {
    await ytDlpWrap.execPromise(args);
    return outputPath;
  } catch (error) {
    console.error('Download error:', error);
    throw new Error('Download failed');
  }
}

// ffmpeg's `segment` muxer has no size-based option (there is no
// `-segment_size`), so parts are cut by time. With `-c copy` the result is a
// pure stream copy and the bytes map to time almost linearly, so the segment
// length can be derived from the file size and the video duration.
function runSegment(inputPath, outputDir, segmentTimeSec, timeoutMs = 600000) {
  const outputPattern = path.join(outputDir, 'part_%03d.mp4');
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const cmd = ffmpeg(inputPath)
      .outputOptions([
        '-c', 'copy',
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-f', 'segment',
        '-segment_time', String(segmentTimeSec),
        '-segment_format', 'mp4',
        '-reset_timestamps', '1'
      ])
      .output(outputPattern)
      .on('end', () => finish())
      .on('error', (e) => finish(e));
    const timer = setTimeout(() => {
      try { cmd.kill('SIGKILL'); } catch {}
      finish(new Error('ffmpeg split timed out'));
    }, timeoutMs);
    cmd.run();
  });
}

async function collectParts(outputDir) {
  const files = (await fs.readdir(outputDir)).filter((f) => f.endsWith('.mp4')).sort();
  const parts = [];
  for (const f of files) {
    const p = path.join(outputDir, f);
    const st = await fs.stat(p);
    parts.push({ path: p, size: st.size });
  }
  return parts;
}

async function splitVideo(inputPath, durationSec) {
  const stats = await fs.stat(inputPath);
  const sizeMB = stats.size / 1024 / 1024;
  const targetMB = TARGET_PART_SIZE / 1024 / 1024;

  // Aim slightly under the target so keyframe boundaries don't push a part over.
  let segmentTime = 600;
  if (durationSec > 0) {
    segmentTime = Math.max(20, Math.floor((targetMB / sizeMB) * durationSec * 0.85));
  }

  let parts = [];
  let dir = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const outDir = path.join(TEMP_DIR, `split_${Date.now()}_${attempt}`);
    await fs.mkdir(outDir, { recursive: true });
    console.log(`✂️ Splitting ${sizeMB.toFixed(1)}MB into ~${targetMB}MB parts (segment ${segmentTime}s)`);
    await runSegment(inputPath, outDir, segmentTime);
    parts = await collectParts(outDir);
    if (!parts.length) {
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
      throw new Error('ffmpeg produced no parts');
    }
    const biggest = Math.max(...parts.map((p) => p.size));
    if (biggest <= TELEGRAM_LIMIT) {
      dir = outDir;
      break;
    }
    // A part came out too big for Telegram: shrink the window and retry.
    console.warn(`✂️ Part too big (${(biggest / 1024 / 1024).toFixed(1)}MB), retrying with ${Math.max(10, Math.floor(segmentTime / 2))}s`);
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    segmentTime = Math.max(10, Math.floor(segmentTime / 2));
  }

  if (!dir) {
    for (const p of parts) await fs.unlink(p.path).catch(() => {});
    throw new Error('نشد ویدیو را به بخش‌های زیر ۴۸ مگابایت تقسیم کنم');
  }

  console.log(`✂️ Split into ${parts.length} part(s): ${parts.map((p) => (p.size / 1024 / 1024).toFixed(1) + 'MB').join(', ')}`);
  return parts;
}

async function sendWithRetry(fn, maxRetries = 3, delayMs = 3000) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (error) {
      console.error(`Attempt ${i + 1}/${maxRetries} failed:`, error.message);
      if (i === maxRetries - 1) throw error;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
}

// Upload through Node's built-in fetch (undici) instead of Telegraf/node-fetch.
// Telegraf streams multipart bodies without a Content-Length, which some hosts
// (and Node 26) turn into "socket hang up" on larger uploads. undici sends a
// proper Content-Length and works reliably here.
async function telegramUpload(method, chatId, filePath, fileName, caption, field = 'video') {
  const buf = await fs.readFile(filePath);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption);
  if (method === 'sendVideo') form.append('supports_streaming', 'true');
  form.append(field, new Blob([buf], { type: 'video/mp4' }), fileName);

  // Give big parts enough time. ~8s per MB covers a ~10Mbit uplink.
  const sizeMB = buf.length / 1024 / 1024;
  const timeoutMs = Math.min(900000, 60000 + Math.ceil(sizeMB) * 8000);

  let res;
  try {
    res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`Telegram ${method} timeout after ${Math.round(timeoutMs / 1000)}s (${sizeMB.toFixed(1)}MB)`);
    }
    throw e;
  }

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Telegram ${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || res.status}`);
  return json;
}

async function sendOne(ctx, filePath, fileName, caption) {
  const chatId = ctx.chat.id;
  try {
    await sendWithRetry(() => telegramUpload('sendVideo', chatId, filePath, fileName, caption, 'video'));
  } catch (videoError) {
    console.error('sendVideo failed, falling back to sendDocument:', videoError.message);
    await sendWithRetry(() => telegramUpload('sendDocument', chatId, filePath, fileName, caption, 'document'));
  }
}

async function sendVideoInParts(ctx, videoPath, fileName, caption, durationSec) {
  const stats = await fs.stat(videoPath);

  if (stats.size <= MAX_FILE_SIZE) {
    await sendOne(ctx, videoPath, fileName, caption);
    return;
  }

  await ctx.reply(`📦 فایل ${(stats.size / 1024 / 1024).toFixed(1)}MB است، در حال تقسیم به بخش‌های هم‌اندازه...`);

  const parts = await splitVideo(videoPath, durationSec);

  for (let i = 0; i < parts.length; i++) {
    const { path: partPath, size } = parts[i];
    const partName = fileName.replace(/\.mp4$/i, `_part${i + 1}.mp4`);

    console.log(`📤 Sending part ${i + 1}/${parts.length} (${(size / 1024 / 1024).toFixed(1)}MB)`);

    await sendOne(
      ctx,
      partPath,
      partName,
      `${caption}\n\n📎 بخش ${i + 1} از ${parts.length} (${(size / 1024 / 1024).toFixed(1)}MB)`
    );

    await fs.unlink(partPath).catch(() => {});
  }

  const splitDir = path.dirname(parts[0].path);
  await fs.rm(splitDir, { recursive: true, force: true }).catch(() => {});
}

async function processDownload(ctx, url, platform) {
  const userId = ctx.from.id;
  const queue = userQueues.get(userId) || [];

  // Add to queue
  const task = { url, platform, ctx, timestamp: Date.now() };
  queue.push(task);
  userQueues.set(userId, queue);

  const position = queue.length;
  if (position > 1) {
    await ctx.reply(`⏳ در صف دانلود: موقعیت ${position}`);
    return;
  }

  // Process queue
  while (queue.length > 0) {
    const current = queue[0];
    try {
      await limit(async () => {
        await downloadAndSend(current.ctx, current.url, current.platform);
      });
    } catch (error) {
      console.error('Queue processing error:', error);
      await current.ctx.reply('❌ خطا در دانلود: ' + error.message);
    }
    queue.shift();
    userQueues.set(userId, queue);

    if (queue.length > 0) {
      await queue[0].ctx.reply('🚀 شروع دانلود بعدی...');
    }
  }

  userQueues.delete(userId);
}

async function downloadAndSend(ctx, url, platform) {
  const statusMsg = await ctx.reply('🔍 در حال دریافت اطلاعات ویدیو...');

  try {
    // Get video info first
    const { info, extraArgs } = await getVideoInfo(url);
    const title = info.title || 'video';
    const duration = info.duration || 0;
    // Telegram multipart uploads break on non-ASCII filenames (invalid header),
    // so the file sent over the wire always gets an ASCII name.
    const safeTitle = title
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 80) || 'video';
    const fileName = `${safeTitle}.mp4`;

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `⬇️ در حال دانلود: ${title}\n⏱ مدت زمان: ${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, '0')}`
    );

    // Download
    const outputPath = path.join(DOWNLOAD_DIR, `${Date.now()}_${fileName}`);
    await downloadVideo(url, outputPath, { maxHeight: 720, extraArgs });

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `✅ دانلود کامل شد، در حال ارسال...`
    );

    // Send
    await sendVideoInParts(ctx, outputPath, fileName, `📹 ${title}\n🔗 ${url}`, duration);

    // Cleanup
    await fs.unlink(outputPath).catch(() => {});
    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);

  } catch (error) {
    console.error('Download error:', error);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `❌ خطا: ${error.message}`
    );
  }
}

// Bot handlers
bot.start((ctx) => ctx.reply(
  '👋 سلام! من ربات دانلود ویدیو هستم.\n\n' +
  '📥 فقط لینک یوتیوب یا ایکس (توییتر) رو بفرستید.\n' +
  '🔗 لینک‌های پشتیبانی شده:\n' +
  '  • youtube.com/watch?v=...\n' +
  '  • youtu.be/...\n' +
  '  • youtube.com/shorts/...\n' +
  '  • x.com/user/status/...\n' +
  '  • twitter.com/user/status/...\n\n' +
  '📦 فایل‌های بزرگتر از ۲۵ مگابایت به صورت خودکار بخش‌بندی می‌شوند.'
));

bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  const urls = extractUrls(text);

  if (urls.length === 0) {
    await ctx.reply('❌ لینک معتبر یوتیوب یا ایکس پیدا نشد.');
    return;
  }

  // Do not await the download here. Telegraf runs the update handler with a
  // timeout and processes updates one by one; a long download/upload would hit
  // "Promise timed out after N milliseconds" and block every other message.
  // processDownload handles its own errors and per-user queuing.
  for (const { url, platform } of urls) {
    processDownload(ctx, url, platform).catch((err) => {
      console.error('Unhandled processDownload error:', err && (err.message || err));
    });
  }
});

// Error handling
bot.catch((err, ctx) => {
  console.error('Bot error:', err.message || err);
  if (err.response && err.response.description) {
    console.error('Telegram error:', err.response.description);
  }
  ctx.reply('⚠️ خطا: ' + (err.message || 'خطای داخلی')).catch(() => {});
});

// Altare (and most PaaS hosts) only finish a deploy switch after the app answers
// an HTTP health check. Without a listener the old container kept running next
// to the new one, so both polled Telegram and fought over getUpdates (409).
const HEALTH_PORT = Number(process.env.PORT) || 3000;
const healthServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('ok');
});
healthServer.on('error', (e) => console.warn('⚠️ Health server error:', e.message));
healthServer.listen(HEALTH_PORT, () => console.log(`🌐 Health server listening on :${HEALTH_PORT}`));

// Graceful shutdown
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

bot.on('polling_error', (err) => {
  console.error('Polling error:', err.message || err);
});

async function launchWithRetry(maxAttempts = 30) {
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await bot.launch();
      console.log('✅ Bot is running!');
      return;
    } catch (err) {
      const msg = String((err && err.message) || err);
      // During a redeploy the old container may still be polling. Wait for it
      // to stop instead of crashing the new one.
      if (msg.includes('409') && i < maxAttempts) {
        console.warn(`⚠️ 409 conflict (old instance still polling), retry ${i}/${maxAttempts} in 5s...`);
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      throw err;
    }
  }
}

const XRAY_BIN = path.join(ROOT, 'bin', 'xray');
const XRAY_CONFIG_PATH = path.join(TEMP_DIR, 'xray-config.json');
let xrayProc = null;

function waitForPort(host, port, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const socket = net.connect({ host, port });
      socket.setTimeout(2000);
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      const retry = () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`SOCKS port ${host}:${port} not ready after ${timeoutMs / 1000}s`));
        } else {
          setTimeout(attempt, 500);
        }
      };
      socket.once('error', retry);
      socket.once('timeout', retry);
    };
    attempt();
  });
}

async function startXray() {
  if (!XRAY_ENABLED) return;
  try {
    const config = XRAY_CONFIG_B64
      ? Buffer.from(XRAY_CONFIG_B64, 'base64').toString('utf8')
      : XRAY_CONFIG_INLINE;
    JSON.parse(config); // validate before spawning
    await fs.writeFile(XRAY_CONFIG_PATH, config);

    if (!existsSync(XRAY_BIN)) {
      console.warn('⚠️ XRAY_CONFIG is set but bin/xray is missing; using a direct connection');
      PROXY_ARGS = [];
      return;
    }

    const launch = () => {
      xrayProc = spawn(XRAY_BIN, ['run', '-c', XRAY_CONFIG_PATH], { stdio: ['ignore', 'pipe', 'pipe'] });
      xrayProc.stdout.on('data', (d) => process.stdout.write(`[xray] ${d}`));
      xrayProc.stderr.on('data', (d) => process.stderr.write(`[xray] ${d}`));
      xrayProc.on('exit', (code, signal) => {
        xrayProc = null;
        if (signal === 'SIGTERM' || signal === 'SIGKILL') return;
        console.warn(`⚠️ xray exited (${code ?? signal}); restarting in 3s`);
        setTimeout(launch, 3000);
      });
    };
    launch();

    await waitForPort('127.0.0.1', XRAY_SOCKS_PORT);
    console.log(`✅ Xray proxy ready (${XRAY_SOCKS_URL})`);
  } catch (e) {
    console.warn('⚠️ Xray proxy failed to start:', e.message);
    console.warn('⚠️ Falling back to a direct connection for yt-dlp');
    PROXY_ARGS = [];
    if (xrayProc) {
      try { xrayProc.kill('SIGTERM'); } catch {}
      xrayProc = null;
    }
  }
}

await startXray();

// Quick startup check so a broken proxy/YouTube path shows up in the logs
// immediately instead of waiting for the first user request.
async function selfTest() {
  if (!XRAY_ENABLED || !PROXY_ARGS.length) return;
  try {
    const agent = new SocksProxyAgent(XRAY_SOCKS_URL);
    const ip = await new Promise((resolve, reject) => {
      https
        .get('https://api.ipify.org', { agent, timeout: 20000 }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve(data.trim()));
        })
        .on('error', reject)
        .on('timeout', function () { this.destroy(new Error('timeout')); });
    });
    console.log('🧪 Proxy exit IP:', ip);
  } catch (e) {
    console.warn('🧪 Proxy check failed:', e.message);
  }
  try {
    const out = await ytDlpWrap.execPromise([
      ...PROXY_ARGS,
      ...JS_RUNTIME_ARGS,
      ...COOKIE_ARGS,
      '--skip-download',
      '--print',
      '%(title)s',
      '--extractor-args',
      'youtube:player_client=web_embedded',
      'https://youtu.be/WFP-1NjSagI'
    ]);
    console.log('🧪 YouTube self-test OK:', String(out).trim().slice(0, 120));
  } catch (e) {
    console.warn('🧪 YouTube self-test failed:', String((e && e.message) || e).slice(0, 400));
  }
}

await selfTest();

console.log('🤖 Bot starting...');
launchWithRetry().catch((err) => {
  console.error('Fatal launch error:', err.message || err);
  process.exit(1);
});
