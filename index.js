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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works whether this file sits in src/ or at the project root.
const ROOT = existsSync(path.join(__dirname, 'package.json')) ? __dirname : path.join(__dirname, '..');

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('âŒ BOT_TOKEN not found in .env');
  process.exit(1);
}

// Config
const MAX_FILE_SIZE = 49 * 1024 * 1024; // 49MB (safe margin under 50MB)
const DOWNLOAD_DIR = path.join(ROOT, 'downloads');
const TEMP_DIR = path.join(ROOT, 'temp');
const CONCURRENT_DOWNLOADS = 2;

// Proxy used for yt-dlp/ffmpeg downloads. Empty = connect directly.
const PROXY_URL = (process.env.YTDLP_PROXY_URL ?? process.env.PROXY_URL ?? '').trim();
const PROXY_ARGS = PROXY_URL ? ['--proxy', PROXY_URL] : [];

// Proxy used for the Telegram connection itself. Empty = connect directly.
const TELEGRAM_PROXY_URL = (process.env.TELEGRAM_PROXY_URL || '').trim();

const JS_RUNTIME_ARGS = ['--js-runtimes', 'node'];

// yt-dlp: use the bundled binary if present, otherwise the one on PATH.
const BUNDLED_YTDLP = path.join(ROOT, 'bin', 'yt-dlp');
const YTDLP_PATH = process.env.YTDLP_PATH || (existsSync(BUNDLED_YTDLP) ? BUNDLED_YTDLP : 'yt-dlp');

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

// ffmpeg: prefer the bundled static binary (bin/ffmpeg), else whatever is on PATH.
const BUNDLED_FFMPEG = path.join(ROOT, 'bin', 'ffmpeg');
const ffmpegPath = process.env.FFMPEG_PATH || (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : '');
if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

// Initialize yt-dlp
const ytDlpWrap = new YoutubeDlWrap(YTDLP_PATH);

// Bot setup; Telegram goes direct unless TELEGRAM_PROXY_URL is set.
const botOptions = TELEGRAM_PROXY_URL
  ? {
      telegram: {
        agent: /^socks/i.test(TELEGRAM_PROXY_URL)
          ? new SocksProxyAgent(TELEGRAM_PROXY_URL)
          : new HttpsProxyAgent(TELEGRAM_PROXY_URL)
      }
    }
  : {};
const bot = new Telegraf(BOT_TOKEN, botOptions);

console.log('ðŸ¤– Config:', {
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

async function getVideoInfo(url) {
  try {
    const args = [...PROXY_ARGS, ...JS_RUNTIME_ARGS, ...COOKIE_ARGS, url];
    const info = await ytDlpWrap.getVideoInfo(args);
    return info;
  } catch (error) {
    console.error('Error getting video info:', error.message);
    throw new Error('Failed to get video info: ' + error.message);
  }
}

async function downloadVideo(url, outputPath, options = {}) {
  const args = [
    ...PROXY_ARGS,
    ...JS_RUNTIME_ARGS,
    ...COOKIE_ARGS,
    '-f', options.format || 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
    '-o', outputPath,
    '--no-playlist',
    '--merge-output-format', 'mp4',
    url
  ];

  if (options.maxHeight) {
    args.splice(2, 0, `--format-sort`, `res:${options.maxHeight}`);
  }

  try {
    await ytDlpWrap.execPromise(args);
    return outputPath;
  } catch (error) {
    console.error('Download error:', error);
    throw new Error('Download failed');
  }
}

async function splitVideo(inputPath, chunkSizeMB = 49) {
  const outputDir = path.join(TEMP_DIR, `split_${Date.now()}`);
  await fs.mkdir(outputDir, { recursive: true });

  const outputPattern = path.join(outputDir, 'part_%03d.mp4');
  const chunkSizeBytes = chunkSizeMB * 1024 * 1024;

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions([
        '-c copy',
        '-map 0',
        '-f segment',
        '-segment_time', '600', // 10 min segments as fallback
        '-segment_size', `${chunkSizeBytes}`,
        '-reset_timestamps 1'
      ])
      .output(outputPattern)
      .on('end', async () => {
        try {
          const files = await fs.readdir(outputDir);
          const parts = files
            .filter(f => f.endsWith('.mp4'))
            .sort()
            .map(f => path.join(outputDir, f));
          resolve(parts);
        } catch (e) {
          reject(e);
        }
      })
      .on('error', reject)
      .run();
  });
}

async function sendWithRetry(fn, maxRetries = 3, delayMs = 2000) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (error) {
      console.error(`Attempt ${i + 1}/${maxRetries} failed:`, error.message);
      if (i === maxRetries - 1) throw error;
      await new Promise(r => setTimeout(r, delayMs * (i + 1)));
    }
  }
}

async function sendVideoInParts(ctx, videoPath, fileName, caption) {
  const stats = await fs.stat(videoPath);
  
  if (stats.size <= MAX_FILE_SIZE) {
    // Small enough to send directly
    await sendWithRetry(() =>
      ctx.replyWithVideo(
        { source: videoPath },
        { caption, filename: fileName }
      )
    );
    return;
  }

  // Split and send parts
  await ctx.reply(`ðŸ“¦ ÙØ§ÛŒÙ„ ${(stats.size / 1024 / 1024).toFixed(1)}MB Ø§Ø³ØªØŒ Ø¯Ø± Ø­Ø§Ù„ ØªÙ‚Ø³ÛŒÙ… Ø¨Ù‡ Ø¨Ø®Ø´â€ŒÙ‡Ø§ÛŒ Û´Û¹ Ù…Ú¯Ø§Ø¨Ø§ÛŒØªÛŒ...`);
  
  const parts = await splitVideo(videoPath);
  
  for (let i = 0; i < parts.length; i++) {
    const partPath = parts[i];
    const partStats = await fs.stat(partPath);
    const partName = fileName.replace('.mp4', `_part${i + 1}.mp4`);
    
    await sendWithRetry(() =>
      ctx.replyWithVideo(
        { source: partPath },
        { 
          caption: `${caption}\n\nðŸ“Ž Ø¨Ø®Ø´ ${i + 1} Ø§Ø² ${parts.length} (${(partStats.size / 1024 / 1024).toFixed(1)}MB)`,
          filename: partName
        }
      )
    );
    
    // Clean up part after sending
    await fs.unlink(partPath).catch(() => {});
  }
  
  // Clean up split directory
  const splitDir = path.dirname(parts[0]);
  await fs.rmdir(splitDir).catch(() => {});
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
    await ctx.reply(`â³ Ø¯Ø± ØµÙ Ø¯Ø§Ù†Ù„ÙˆØ¯: Ù…ÙˆÙ‚Ø¹ÛŒØª ${position}`);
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
      await current.ctx.reply('âŒ Ø®Ø·Ø§ Ø¯Ø± Ø¯Ø§Ù†Ù„ÙˆØ¯: ' + error.message);
    }
    queue.shift();
    userQueues.set(userId, queue);
    
    if (queue.length > 0) {
      await queue[0].ctx.reply('ðŸš€ Ø´Ø±ÙˆØ¹ Ø¯Ø§Ù†Ù„ÙˆØ¯ Ø¨Ø¹Ø¯ÛŒ...');
    }
  }
  
  userQueues.delete(userId);
}

async function downloadAndSend(ctx, url, platform) {
  const statusMsg = await ctx.reply('ðŸ” Ø¯Ø± Ø­Ø§Ù„ Ø¯Ø±ÛŒØ§ÙØª Ø§Ø·Ù„Ø§Ø¹Ø§Øª ÙˆÛŒØ¯ÛŒÙˆ...');
  
  try {
    // Get video info first
    const info = await getVideoInfo(url);
    const title = info.title || 'video';
    const duration = info.duration || 0;
    const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_').substring(0, 100);
    const fileName = `${safeTitle}.mp4`;
    
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `â¬‡ï¸ Ø¯Ø± Ø­Ø§Ù„ Ø¯Ø§Ù†Ù„ÙˆØ¯: ${title}\nâ± Ù…Ø¯Øª Ø²Ù…Ø§Ù†: ${Math.floor(duration/60)}:${String(duration%60).padStart(2,'0')}`
    );
    
    // Download
    const outputPath = path.join(DOWNLOAD_DIR, `${Date.now()}_${fileName}`);
    await downloadVideo(url, outputPath);
    
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `âœ… Ø¯Ø§Ù†Ù„ÙˆØ¯ Ú©Ø§Ù…Ù„ Ø´Ø¯ØŒ Ø¯Ø± Ø­Ø§Ù„ Ø§Ø±Ø³Ø§Ù„...`
    );
    
    // Send
    await sendVideoInParts(ctx, outputPath, fileName, `ðŸ“¹ ${title}\nðŸ”— ${url}`);
    
    // Cleanup
    await fs.unlink(outputPath).catch(() => {});
    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
    
  } catch (error) {
    console.error('Download error:', error);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `âŒ Ø®Ø·Ø§: ${error.message}`
    );
  }
}

// Bot handlers
bot.start((ctx) => ctx.reply(
  'ðŸ‘‹ Ø³Ù„Ø§Ù…! Ù…Ù† Ø±Ø¨Ø§Øª Ø¯Ø§Ù†Ù„ÙˆØ¯ ÙˆÛŒØ¯ÛŒÙˆ Ù‡Ø³ØªÙ….\n\n' +
  'ðŸ“¥ ÙÙ‚Ø· Ù„ÛŒÙ†Ú© ÛŒÙˆØªÛŒÙˆØ¨ ÛŒØ§ Ø§ÛŒÚ©Ø³ (ØªÙˆÛŒÛŒØªØ±) Ø±Ùˆ Ø¨ÙØ±Ø³ØªÛŒØ¯.\n' +
  'ðŸ”— Ù„ÛŒÙ†Ú©â€ŒÙ‡Ø§ÛŒ Ù¾Ø´ØªÛŒØ¨Ø§Ù†ÛŒ Ø´Ø¯Ù‡:\n' +
  '  â€¢ youtube.com/watch?v=...\n' +
  '  â€¢ youtu.be/...\n' +
  '  â€¢ youtube.com/shorts/...\n' +
  '  â€¢ x.com/user/status/...\n' +
  '  â€¢ twitter.com/user/status/...\n\n' +
  'ðŸ“¦ ÙØ§ÛŒÙ„â€ŒÙ‡Ø§ÛŒ Ø¨Ø²Ø±Ú¯ØªØ± Ø§Ø² Û´Û¹ Ù…Ú¯Ø§Ø¨Ø§ÛŒØª Ø¨Ù‡ ØµÙˆØ±Øª Ø®ÙˆØ¯Ú©Ø§Ø± Ø¨Ø®Ø´â€ŒØ¨Ù†Ø¯ÛŒ Ù…ÛŒâ€ŒØ´ÙˆÙ†Ø¯.'
));

bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  const urls = extractUrls(text);
  
  if (urls.length === 0) {
    await ctx.reply('âŒ Ù„ÛŒÙ†Ú© Ù…Ø¹ØªØ¨Ø± ÛŒÙˆØªÛŒÙˆØ¨ ÛŒØ§ Ø§ÛŒÚ©Ø³ Ù¾ÛŒØ¯Ø§ Ù†Ø´Ø¯.');
    return;
  }
  
  for (const { url, platform } of urls) {
    await processDownload(ctx, url, platform);
  }
});

// Error handling
bot.catch((err, ctx) => {
  console.error('Bot error:', err.message || err);
  if (err.response && err.response.description) {
    console.error('Telegram error:', err.response.description);
  }
  ctx.reply('âš ï¸ Ø®Ø·Ø§: ' + (err.message || 'Ø®Ø·Ø§ÛŒ Ø¯Ø§Ø®Ù„ÛŒ')).catch(() => {});
});

// Graceful shutdown
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

console.log('ðŸ¤– Bot starting...');
bot.launch().then(() => console.log('âœ… Bot is running!'));