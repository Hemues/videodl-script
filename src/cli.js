#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import ProgressBar from 'progress';
import path from 'node:path';
import fs from 'node:fs';
import { VideoDownloader, uniqueFilepath } from './downloader.js';
import { VideoConverter } from './converter.js';
import { extractVideoInfo, listSupportedSites, listExtractors, getExtractor } from './extractors/index.js';
import { parseCookieFile, buildCookieHeader, buildFfmpegCookieString } from './cookies.js';
import { cfProtectedDownload } from './cf-solver.js';
import { ensureFFmpeg } from './ffmpeg-helper.js';
import { getFullHelp, getSupportedSitesHelp } from './help.js';
import { generateCookies, checkCookieExpiry, DEFAULT_COOKIE_FILE, DEFAULT_LOGIN_FILE } from './cookie-generator.js';
import { setPrivateUrlPolicy, assertPublicUrl } from './url-guard.js';
import { SOLVE_SUBCOMMAND } from './solver-sandbox.js';

const program = new Command();

// Package info — works both in dev (import.meta.url) and in compiled binary
let packageVersion = '1.0.0';
let buildTimestamp = '';
try {
  const packageJson = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
  );
  packageVersion = packageJson.version;
} catch {
  // In compiled binary the package.json may be embedded; version is baked in
  packageVersion = typeof __BUILD_VERSION__ !== 'undefined' ? __BUILD_VERSION__ : '1.0.0';
}
try {
  buildTimestamp = typeof __BUILD_TIMESTAMP__ !== 'undefined' ? __BUILD_TIMESTAMP__ : '';
} catch {
  buildTimestamp = '';
}
const fullVersion = buildTimestamp ? `${packageVersion} (${buildTimestamp})` : packageVersion;

program
  .name('videodl')
  .description('CLI video downloader and converter - inspired by Video DownloadHelper')
  .version(fullVersion)
  .addHelpText('beforeAll', () => getFullHelp(fullVersion))
  .helpOption('-h, --help', 'Show this help message and exit');

/**
 * Clean a URL by removing tracking/UTM query parameters.
 * This also defends against cmd.exe truncating at '&' chars.
 */
function cleanUrl(rawUrl) {
  try {
    const urlObj = new URL(rawUrl);
    const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_referrer'];
    for (const param of trackingParams) {
      urlObj.searchParams.delete(param);
    }
    return urlObj.toString();
  } catch {
    return rawUrl;
  }
}
/**
 * Default set of subtitle languages to download when the user does not
 * pass `--sub-lang` explicitly.
 *
 * Empty list means subtitles are disabled by default unless the user
 * explicitly opts in with --sub-lang / --sub-translate.
 */
const DEFAULT_SUB_LANGS = [];

/**
 * Language-code aliases. A track whose `languageCode` matches any alias
 * here counts as that language. Matching is case-insensitive.
 */
const LANG_ALIASES = {
  en:  ['en', 'en-us', 'en-gb', 'en-ca', 'en-au', 'en-in', 'eng'],
  hu:  ['hu', 'hu-hu', 'hun'],
};

/**
 * Language-name aliases. Used as a secondary match when the YouTube
 * `languageCode` doesn't line up with a requested short code but the
 * caption's display name does (e.g. a track tagged `iw` that's really
 * Hebrew, or a user-uploaded Hungarian track labelled "Magyar").
 * Matching is substring-based, case-insensitive.
 */
const LANG_NAMES = {
  en:  ['english'],
  hu:  ['hungarian', 'magyar'],
};

/**
 * Case-insensitive alias match — returns the native track for `code`
 * if any, looking at both the YouTube language code AND the display
 * name (to catch custom-labelled tracks like "Magyar").
 */
function findTrackByLang(subs, code) {
  if (!subs || !code) return null;
  const key = String(code).toLowerCase();
  const codeAliases = LANG_ALIASES[key] || [key];
  const nameNeedles = LANG_NAMES[key] || [];
  // Pass 1 — exact language-code alias.
  for (const [lang, sub] of Object.entries(subs)) {
    if (codeAliases.includes(String(lang).toLowerCase())) return { matchedLang: lang, sub };
  }
  // Pass 2 — display-name substring match.
  if (nameNeedles.length) {
    for (const [lang, sub] of Object.entries(subs)) {
      const name = String(sub?.name || '').toLowerCase();
      if (nameNeedles.some(n => name.includes(n))) return { matchedLang: lang, sub };
    }
  }
  return null;
}

/**
 * Resolve a subtitle entry's downloadable URL (handles both YouTube/Vimeo
 * style `formats.vtt` and yt-dlp style `url`).
 */
function subtitleUrl(sub, fmt = 'vtt') {
  if (sub?.formats && sub.formats[fmt]) return sub.formats[fmt];
  if (sub?.formats?.vtt) return sub.formats.vtt;
  return sub?.url || null;
}

/**
 * True when the user asked for subtitles (the default). Both
 * `--no-subtitle` and `--no-subtitles` disable the behaviour.
 */
function subtitlesEnabled(options) {
  return options.subtitle !== false && options.subtitles !== false;
}

/**
 * The track YouTube should translate FROM: English first (translations from
 * English read best and English is the language most tracks are authored
 * in), then any manual translatable track, then any translatable one.
 * Until 2.0.147 this was "the first track in list order", so a Chinese
 * video with an English track was translated to Hungarian from Chinese.
 */
function pickTranslateSource(deduped) {
  const tracks = Object.entries(deduped || {}).filter(([, s]) => s?.isTranslatable);
  if (!tracks.length) return Object.values(deduped || {})[0] || null;
  const enAliases = LANG_ALIASES.en;
  const isEn = ([lang]) => enAliases.includes(String(lang).toLowerCase());
  return (tracks.find(t => isEn(t) && !t[1].isAutoGenerated)
       || tracks.find(t => isEn(t))
       || tracks.find(t => !t[1].isAutoGenerated)
       || tracks[0])[1];
}

/**
 * download-json: tell the caller which requested subtitle languages exist
 * for nobody, and which tracks failed to download (a fallback is never
 * silent). `emit` is the JSON line writer.
 */
function reportSubtitleGaps(downloader, picks, videoInfo, options, emit) {
  if (!subtitlesEnabled(options)) return;
  const requested = parseRequestedLangs(options.subLang);
  const wanted = Array.isArray(requested) ? requested.slice() : [];
  if (options.subTranslate && !wanted.includes(options.subTranslate.toLowerCase())) wanted.push(options.subTranslate.toLowerCase());
  const got = new Set((picks || []).map(p => String(p.lang).toLowerCase()));
  const missing = wanted.filter(code => {
    const aliases = LANG_ALIASES[code] || [code];
    return ![...got].some(l => aliases.includes(l));
  });
  if (missing.length) {
    const has = Object.keys(videoInfo?.subtitles || {});
    emit({ status: 'warning', msg: `No subtitle for ${missing.join(', ')}: the video has ${has.length ? has.join(', ') : 'no subtitle tracks'} and no translation was possible` });
  }
  downloader.on('subtitle-failed', ({ lang, message }) => {
    emit({ status: 'warning', msg: `Subtitle ${lang} not downloaded: ${message}` });
  });
  downloader.on('subtitle-note', ({ lang, message }) => {
    emit({ status: 'warning', msg: `Subtitle ${lang}: ${message}` });
  });
}

/**
 * Parse the `--sub-lang` argument. Accepts:
 *   - `null` / missing      → the DEFAULT_SUB_LANGS list (none)
 *   - `"all"`               → sentinel string `"all"`
 *   - `"en"` / `"en,hu,de"` → array of lowercase codes
 */
function parseRequestedLangs(value) {
  if (!value) return DEFAULT_SUB_LANGS.slice();
  const trimmed = String(value).trim();
  if (!trimmed) return DEFAULT_SUB_LANGS.slice();
  if (trimmed.toLowerCase() === 'all') return 'all';
  return trimmed.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Normalize the per-language `videoInfo.subtitles` dictionary so that
 * for every language we keep at most one track, preferring a manually
 * authored track over an auto-generated (ASR / "kind: asr") one.
 */
function dedupeSubtitles(subs) {
  if (!subs || typeof subs !== 'object') return {};
  const out = {};
  for (const [lang, sub] of Object.entries(subs)) {
    if (!sub) continue;
    if (!sub.isAutoGenerated) out[lang] = sub;
  }
  for (const [lang, sub] of Object.entries(subs)) {
    if (!sub) continue;
    if (sub.isAutoGenerated && !out[lang]) out[lang] = sub;
  }
  return out;
}

/**
 * Resolve the list of subtitle downloads for a given videoInfo and the
 * current CLI options. Returns an array of `{url, lang, name}` entries
 * that the downloader knows how to fetch and embed via ffmpeg.
 *
 * Rules:
 *   - Disabled entirely when `--no-subtitle` / `--no-subtitles` is passed.
 *   - `--sub-translate <lang>` takes precedence over everything else:
 *     the source's first translatable track is machine-translated into
 *     <lang> and that single track is embedded.
 *   - `--sub-lang <code[,code,...]>` limits downloads to the given list,
 *     with per-language fallback: manual / official → auto-generated
 *     (ASR) → skip. Matching is case-insensitive and alias-aware (e.g.
 *     a track labelled "Magyar" counts as `hu`).
 *   - `--sub-lang all` downloads every detected native track and, unless
 *     `--no-sub-translate-missing` is passed, fills every translation
 *     language not already covered by a native track.
 *   - No `--sub-lang` (the default): subtitles are not downloaded.
 */
function resolveSubtitleDownloads(videoInfo, options) {
  if (!subtitlesEnabled(options)) return [];
  const rawSubs = videoInfo?.subtitles;
  if (!rawSubs || Object.keys(rawSubs).length === 0) return [];

  const manual = {};
  const asr = {};
  for (const [lang, sub] of Object.entries(rawSubs)) {
    if (!sub) continue;
    if (sub.isAutoGenerated) asr[lang] = sub; else manual[lang] = sub;
  }
  const deduped = dedupeSubtitles(rawSubs);
  const translateLang = options.subTranslate || null;
  const requested = parseRequestedLangs(options.subLang);

  const picks = [];
  const skipped = [];
  const seen = new Set();
  const addPick = (url, lang, name) => {
    if (!url || !lang || seen.has(lang)) return;
    seen.add(lang);
    picks.push({ url, lang, name });
  };

  // 1. Explicit auto-translate. Alone it yields that one translated track;
  //    together with a `--sub-lang` list it is one more language of that
  //    list (native first, translation only when no native track exists),
  //    so `--sub-lang en --sub-translate hu` keeps the English track.
  if (translateLang && (!Array.isArray(requested) || requested.length === 0)) {
    const source = pickTranslateSource(deduped);
    if (source?.isTranslatable) {
      const base = subtitleUrl(source, 'vtt');
      if (base) addPick(base + '&tlang=' + translateLang, translateLang, `${translateLang} (auto-translated)`);
    }
    return picks;
  }
  if (translateLang && Array.isArray(requested) && !requested.includes(translateLang.toLowerCase())) {
    requested.push(translateLang.toLowerCase());
  }

  // 2. `--sub-lang all` — every native track + translate-fill.
  if (requested === 'all') {
    for (const [lang, sub] of Object.entries(deduped)) {
      const u = subtitleUrl(sub, 'vtt');
      if (!u) continue;
      const label = sub.isAutoGenerated ? `${sub.name || lang} (auto-generated)` : (sub.name || lang);
      addPick(u, lang, label);
    }
    if (options.subTranslateMissing !== false) {
      const trLangs = Array.isArray(videoInfo?.translationLanguages) ? videoInfo.translationLanguages : [];
      const source = pickTranslateSource(deduped);
      const base = source?.isTranslatable ? subtitleUrl(source, 'vtt') : null;
      if (base && trLangs.length > 0) {
        for (const tl of trLangs) {
          const code = tl.code || tl.languageCode;
          if (!code || seen.has(code)) continue;
          addPick(base + '&tlang=' + code, code, `${tl.name || code} (auto-translated)`);
        }
      }
    }
    return picks;
  }

  // 3. Narrow request (explicit user-supplied list).
  //    Per-language fallback: manual / official → auto-generated (ASR) →
  //    auto-translate (if the source has a translatable track) → skip.
  const translateSource = pickTranslateSource(deduped);
  const translateBase = translateSource ? subtitleUrl(translateSource, 'vtt') : null;
  const translateLangs = Array.isArray(videoInfo?.translationLanguages) ? videoInfo.translationLanguages : [];

  /** True if `code` is listed in `translationLanguages` (alias-aware). */
  const isTranslationLanguageAvailable = (code) => {
    if (!translateBase) return false;
    if (!translateLangs.length) return true; // assume yes when list is missing
    const aliases = (LANG_ALIASES[code.toLowerCase()] || [code.toLowerCase()]).map(a => a.toLowerCase());
    const listed = translateLangs.some(tl => aliases.includes(String(tl.code || tl.languageCode || '').toLowerCase()));
    // Some extractors under-report translationLanguages; keep Hungarian fallback permissive.
    return listed || code.toLowerCase() === 'hu';
  };

  for (const code of requested) {
    // 3a. Manual / official match (alias-aware, also matches by display name).
    const m = findTrackByLang(manual, code);
    if (m) {
      const u = subtitleUrl(m.sub, 'vtt');
      if (u) { addPick(u, m.matchedLang, m.sub.name || m.matchedLang); continue; }
    }
    // 3b. Auto-generated (ASR) match.
    const a = findTrackByLang(asr, code);
    if (a) {
      const u = subtitleUrl(a.sub, 'vtt');
      if (u) { addPick(u, a.matchedLang, `${a.sub.name || a.matchedLang} (auto-generated)`); continue; }
    }
    // 3c. Auto-translate fallback — only if the language is known to be
    //     translatable by YouTube. Needs cookies to succeed (handled
    //     transparently by the downloader).
    if (translateBase && isTranslationLanguageAvailable(code)) {
      addPick(translateBase + '&tlang=' + code, code, `${code} (auto-translated)`);
      continue;
    }
    // 3d. Nothing available: recorded so the caller can say so (a fallback is never silent).
    skipped.push(code);
  }
  picks.skipped = skipped;
  return picks;
}

// Download command
program
  .command('download <url>')
  .description('Download a video from URL (supports xHamster and direct URLs)')
  .option('-o, --output <filename>', 'Output filename')
  .option('-d, --directory <path>', 'Output directory', './downloads')
  .option('-f, --format <quality>', 'Quality/format to download (e.g., 720p, 1080p, best, worst)', 'best')
  .option('-H, --header <header>', 'Add custom header (can be used multiple times)', collectHeaders, [])
  .option('--no-ssl-verify', 'Disable SSL certificate verification')
  .option('--proxy <url>', 'Use proxy server')
  .option('--no-base-url', 'Do not add base domain to filename (domain is added by default)')
  .option('--list-formats', 'List available formats without downloading')
  .option('--cookies <file>', 'Cookie file in Netscape/Mozilla format (like yt-dlp)')
  .option('--allow-private-urls', 'Allow private/LAN/loopback addresses (blocked by default; env VIDEODL_ALLOW_PRIVATE_URLS=1)')
  .option('--generate-cookies', 'Auto-regenerate cookies from logins.txt if they have expired')
  .option('--force-cookies', 'Force cookie regeneration even if cookies appear valid (use when server rejects session)')
  .option('--no-headless', 'Show browser window during cookie generation (allows manual CAPTCHA solving)')
  .option('--captcha-provider <id>', 'CAPTCHA solver provider: "wit" (free, wit.ai) or "2captcha" (paid); default: wit')
  .option('--captcha-key <key>', 'CAPTCHA API key / token (wit.ai server token or 2captcha key; or set env CAPTCHA_API_KEY)')
  .option('--logins <file>', 'Login-details file for cookie generation (default: logins/logins.txt)')
  .option('--no-subtitle', 'Do not download/embed subtitles (alias of --no-subtitles)')
  .option('--no-subtitles', 'Do not download/embed subtitles')
  .option('--sub-lang <langs>', 'Subtitle language code(s) to download, comma-separated (e.g., en, hu, en,hu,de). Use "all" for every detected track. Default: none')
  .option('--sub-translate <lang>', 'Auto-translate subtitles to this language code (e.g., hu for Hungarian)')
  .option('--no-sub-translate-missing', 'When --sub-lang all is used, do not fill missing languages via YouTube\'s auto-translate API (default: fill)')
  .option('--audio-lang <lang>', 'Audio language: specific code (en, de), "all" for all tracks (default: auto-detect)')
  .action(async (rawUrl, options) => {
    try {
      const url = cleanUrl(rawUrl);
      applyPrivateUrlPolicy(options);
      await assertPublicUrl(url, { label: 'URL' });
      const cookieFile = options.cookies || DEFAULT_COOKIE_FILE;
      const loginFile = options.logins || DEFAULT_LOGIN_FILE;

      // Parse cookies — use default path if not specified
      let cookies = null;
      const cookieFileExists = fs.existsSync(path.resolve(cookieFile));

      if (cookieFileExists) {
        try {
          cookies = parseCookieFile(cookieFile);
          console.log(chalk.gray(`🍪 Loaded ${cookies.length} cookies from ${cookieFile}`));
        } catch (e) {
          console.error(chalk.red(`Failed to load cookies: ${e.message}`));
          process.exit(1);
        }
      }

      // Check cookie expiry and auto-regenerate if --generate-cookies is set
      const expiryCheck = checkCookieExpiry(url, cookieFile);
      const forceRegen = !!options.forceCookies;
      if (expiryCheck.expired || forceRegen) {
        if (options.generateCookies || forceRegen) {
          // Auto-regenerate
          if (!fs.existsSync(path.resolve(loginFile))) {
            console.error(chalk.red(`\n✗ Cookie expired (${expiryCheck.reason}) but login file not found: ${loginFile}`));
            console.error(chalk.gray('  Create a logins.txt file with: loginPageUrl::username::password'));
            process.exit(1);
          }
          const regenReason = forceRegen && !expiryCheck.expired
            ? 'forced regeneration (--force-cookies)'
            : expiryCheck.reason;
          console.log(chalk.yellow(`🔄 Cookie refresh: ${regenReason} — regenerating...`));
          try {
            const genResult = await generateCookies(loginFile, cookieFile, {
              onlyIfExpired: false,
              verbose: false,
              headless: options.headless !== false,
              captchaProvider: options.captchaProvider,
              captchaKey: options.captchaKey,
            });

            // Check whether regeneration actually succeeded
            if (genResult.succeeded === 0) {
              console.error(chalk.yellow(`⚠ Cookie regeneration failed — login did not succeed.`));
              if (genResult.failed > 0) {
                console.error(chalk.gray('  The browser-based login was unable to obtain fresh cookies.'));
                console.error(chalk.gray('  Possible causes:'));
                console.error(chalk.gray('    • reCAPTCHA blocked the headless browser'));
                console.error(chalk.gray('    • Invalid username/password in logins.txt'));
                console.error(chalk.gray('    • Site UI changed (login form not found)'));
              }
              console.error(chalk.gray('  Continuing with expired cookies (trailer/preview may still be available)...'));
            } else {
              // Reload fresh cookies
              cookies = parseCookieFile(cookieFile);

              // Re-verify the cookie is actually fresh
              const recheck = checkCookieExpiry(url, cookieFile);
              if (recheck.expired) {
                console.error(chalk.yellow(`⚠ Cookie is still expired after regeneration: ${recheck.reason}`));
                console.error(chalk.gray('  Continuing with expired cookies (trailer/preview may still be available)...'));
              } else {
                console.log(chalk.green(`✓ Cookies refreshed (${cookies.length} cookies loaded)`));
              }
            }
          } catch (genErr) {
            console.error(chalk.yellow(`⚠ Cookie regeneration failed: ${genErr.message}`));
            console.error(chalk.gray('  Continuing with expired cookies (trailer/preview may still be available)...'));
          }
        } else if (expiryCheck.cookieName) {
          // No --generate-cookies flag — warn but continue (extractor may fall back to trailer)
          console.error(chalk.yellow(`⚠ Cookie has expired: ${expiryCheck.reason}`));
          console.error(chalk.gray('  Full video requires valid cookies. Trailer/preview may still work.'));
          console.error(chalk.gray('  Use --generate-cookies to auto-refresh, or manually update the cookie file.'));
          console.error(chalk.gray(`  Cookie file: ${cookieFile}`));
        }
        // If cookieName is null, no extractor registered — not a cookie-required site, continue normally
      }

      // Extract video info first
      console.log(chalk.blue('🔍 Extracting video information...'));
      console.log(chalk.gray(`URL: ${url}`));
      
      let videoInfo;
      let selectedFormat;
      let formatPair = null;
      
      try {
        videoInfo = await extractVideoInfo(url, { cookies });
        console.log(chalk.green(`✓ Found: ${videoInfo.title}`));
        console.log(chalk.gray(`  Extractor: ${videoInfo.extractor}`));

        // Playlist / channel URL — recursively download each entry by
        // re-invoking this same binary (download <entryUrl>) so each video
        // runs in a clean state.
        if (videoInfo._type === 'playlist' && Array.isArray(videoInfo.entries) && videoInfo.entries.length > 0) {
          const sanitizeDir = (t) => { let d = (t || 'playlist').replace(/[^\p{L}\p{N}\s\-_]/gu, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').trim() || 'playlist'; if (d.length > 80) d = d.substring(0, 80).replace(/_+$/, ''); return d; };
          const playlistDir = path.join(options.directory || './downloads', sanitizeDir(videoInfo.title));
          if (!fs.existsSync(playlistDir)) fs.mkdirSync(playlistDir, { recursive: true });
          console.log(chalk.cyan(`\n▶ Playlist: ${videoInfo.title} (${videoInfo.entries.length} videos)`));
          console.log(chalk.gray(`  Directory: ${playlistDir}\n`));

          const { spawn } = await import('child_process');
          const entries = videoInfo.entries;
          const limit = (options.playlistItems && /^\d+:\d+$/.test(options.playlistItems))
            ? (() => { const [s,e] = options.playlistItems.split(':').map(n => parseInt(n,10)); return { start: Math.max(1,s), end: e }; })()
            : { start: 1, end: entries.length };

          // Rebuild per-entry args from the current argv, swapping directory
          // and URL.  Skip the --playlist-items flag so nested playlists
          // don't re-apply the outer range.
          const rawArgs = process.argv.slice(2).filter(a => a !== 'download');
          const childArgs = [];
          for (let i = 0; i < rawArgs.length; i++) {
            const a = rawArgs[i];
            if (a === '-d' || a === '--directory') { i++; continue; }
            if (a.startsWith('-d=') || a.startsWith('--directory=')) continue;
            if (a === '--playlist-items') { i++; continue; }
            if (a.startsWith('--playlist-items=')) continue;
            // Drop the original URL argument (we'll pass each entry URL)
            if (a === url) continue;
            childArgs.push(a);
          }
          childArgs.push('-d', playlistDir);

          // Detect SEA binary (argv[0] == bundled node) vs `node cli.js`.
          const isSEA = process.argv[1] && !/\.(m?js|cjs)$/i.test(process.argv[1]);
          const spawnCmd = isSEA ? process.execPath : process.execPath;
          const spawnArgsPrefix = isSEA ? [] : [process.argv[1]];

          let ok = 0, failed = 0;
          for (let idx = 0; idx < entries.length; idx++) {
            const n = idx + 1;
            if (n < limit.start || n > limit.end) continue;
            const e = entries[idx];
            const entryUrl = e.url || e.webpage_url;
            if (!entryUrl) { console.log(chalk.yellow(`  [${n}/${entries.length}] Skipped: no URL`)); failed++; continue; }
            console.log(chalk.cyan(`\n━━━ [${n}/${entries.length}] ${e.title || entryUrl} ━━━`));
            const exit = await new Promise((resolve) => {
              const child = spawn(spawnCmd, [...spawnArgsPrefix, 'download', entryUrl, ...childArgs], {
                stdio: 'inherit',
              });
              child.on('exit', (code) => resolve(code ?? 1));
              child.on('error', () => resolve(1));
            });
            if (exit === 0) ok++; else { console.error(chalk.red(`  ✗ Entry exited with code ${exit}`)); failed++; }
          }
          console.log(chalk.green(`\n✓ Playlist complete: ${ok} downloaded, ${failed} failed\n`));
          if (failed > 0 && ok === 0) process.exit(1);
          return;
        }

        // Check if session is expired and no Premium formats — try cookie refresh
        const hasPremium = (videoInfo.formats || []).some(f => f.isPremium);
        if (!hasPremium && videoInfo.sessionExpired && cookies) {
          // When SAPISIDHASH auth data exists, the CDN often still honours
          // premium speed despite LOGGED_IN=false — skip cookie refresh and
          // only show an informational note.
          if (videoInfo.hasSapisidAuth) {
            console.log(chalk.gray(`ℹ YouTube LOGGED_IN=false but auth cookies present — premium speed may still work.`));
          } else {
            const loginFileExists = fs.existsSync(path.resolve(loginFile));
            if ((options.generateCookies || forceRegen) && loginFileExists) {
              console.log(chalk.yellow(`🔄 Session expired, no Premium formats — attempting cookie refresh...`));
              try {
                const genResult = await generateCookies(loginFile, cookieFile, {
                  onlyIfExpired: false,
                  verbose: false,
                  headless: options.headless !== false,
                  captchaProvider: options.captchaProvider,
                  captchaKey: options.captchaKey,
                });
                if (genResult.succeeded > 0) {
                  cookies = parseCookieFile(cookieFile);
                  console.log(chalk.green(`✓ Cookies refreshed — re-extracting...`));
                  videoInfo = await extractVideoInfo(url, { cookies });
                  console.log(chalk.green(`✓ Found: ${videoInfo.title}`));
                } else {
                  console.log(chalk.yellow(`⚠ Cookie refresh failed — continuing with standard formats`));
                }
              } catch (refreshErr) {
                console.log(chalk.yellow(`⚠ Cookie refresh failed: ${refreshErr.message}`));
              }
            } else if (cookies) {
              console.log(chalk.yellow(`⚠ YouTube session expired — Premium formats unavailable. Re-export cookies from your browser for Premium quality.`));
            }
          }
        }
        
        // List formats if requested
        if (options.listFormats) {
          console.log(chalk.cyan('\nAvailable formats:'));
          videoInfo.formats.forEach((fmt, idx) => {
            const type = (fmt.hasVideo && fmt.hasAudio) ? 'V+A' :
                         fmt.hasVideo ? 'V  ' : 'A  ';
            const res = fmt.height ? `${fmt.height}p`.padEnd(6) : '      ';
            const codec = [fmt.vcodec, fmt.acodec].filter(Boolean).join('+');
            const size = fmt.filesize ? `${(fmt.filesize / 1024 / 1024).toFixed(1)}MB` : '';
            const premium = fmt.isPremium ? chalk.yellow(' ★ Premium') : '';
            console.log(`  [${String(idx).padStart(2)}] ${type} ${res} ${fmt.quality.padEnd(10)} ${fmt.ext.padEnd(5)} ${codec.padEnd(20)} ${size}${premium}`);
          });
          const combined = videoInfo.formats.filter(f => f.hasVideo && f.hasAudio);
          const voCount = videoInfo.formats.filter(f => f.hasVideo && !f.hasAudio).length;
          const aoCount = videoInfo.formats.filter(f => !f.hasVideo && f.hasAudio).length;
          console.log(chalk.gray(`\n  ${combined.length} combined, ${voCount} video-only, ${aoCount} audio-only`));
          if (voCount > 0 && aoCount > 0) {
            console.log(chalk.green(`  ⚡ DASH merge available (video+audio downloaded separately = much faster)`));
          }          // Show subtitles if available
          if (videoInfo.subtitles && Object.keys(videoInfo.subtitles).length > 0) {
            console.log(chalk.cyan('\nAvailable subtitles (default: none; use --sub-lang <code> or --sub-lang all to download, --sub-translate <lang> for explicit translation, --no-subtitles to skip):'));
            for (const [lang, sub] of Object.entries(videoInfo.subtitles)) {
              const auto = sub.isAutoGenerated ? chalk.gray(' (auto-generated)') : '';
              console.log(`  ${lang}: ${sub.name}${sub.name.includes('auto-generated') ? '' : auto}`);
            }
            if (videoInfo.translationLanguages?.length > 0) {
              console.log(chalk.gray(`  + ${videoInfo.translationLanguages.length} auto-translation languages (use --sub-translate <lang> for a single translated track, or --sub-lang all to bulk-fetch)`));
            }
          }          return;
        }
        
        // Select format — try DASH merge first (much faster on YouTube)
        const extractor = (await import('./extractors/index.js')).getExtractor(url);
        formatPair = extractor.selectFormatPair(videoInfo.formats, options.format, options.audioLang || null);
        if (formatPair) {
          const isHlsPair = formatPair.video.protocol === 'hls' && formatPair.audio.protocol === 'hls';
          const vInfo = `${formatPair.video.quality} ${formatPair.video.vcodec || ''}`.trim();
          const aInfo = `${formatPair.audio.quality} ${formatPair.audio.acodec || ''}`.trim();
          const premiumLabel = formatPair.video.isPremium ? ' (Premium enhanced bitrate)' : '';
          if (isHlsPair) {
            const trackCount = formatPair.audioTracks ? formatPair.audioTracks.length : 1;
            const extLabel = trackCount > 1 ? '.mkv' : '.mp4';
            console.log(chalk.cyan(`⚡ HLS merge: ${vInfo}${premiumLabel} + ${trackCount} audio track(s) → ${extLabel}`));
            // Stash variant URLs so ffmpeg can open them as separate -i inputs.
            formatPair._hlsVideoUrl = formatPair.video.url;
            if (formatPair.audioTracks && formatPair.audioTracks.length > 1) {
              formatPair._hlsAudioUrls = formatPair.audioTracks.map(a => ({
                url: a.url, lang: a.audioTrackLang || null, name: a.audioTrackName || null,
              }));
            } else {
              formatPair._hlsAudioUrl = formatPair.audio.url;
            }
          } else {
            console.log(chalk.cyan(`⚡ DASH merge: ${vInfo}${premiumLabel} + ${aInfo} → .${formatPair.ext}`));
          }
          selectedFormat = formatPair.video; // for filename building
        } else {
          selectedFormat = extractor.selectFormat(videoInfo.formats, options.format);
          const premiumTag = selectedFormat.isPremium ? ' (Premium enhanced bitrate)' : '';
          console.log(chalk.cyan(`Selected format: ${selectedFormat.quality} (${selectedFormat.height}p)${premiumTag}`));
        }
        
      } catch (extractError) {
        // Check whether a site-specific extractor matched this URL.
        // If one did, the error is meaningful (e.g. missing cookies, expired
        // auth, scene not found) — do NOT fall back to a direct download
        // because that would just save an HTML page.
        const matchedExtractor = getExtractor(url);
        const isSiteSpecific = matchedExtractor && matchedExtractor.constructor.name !== 'DirectExtractor';

        if (isSiteSpecific) {
          console.error(chalk.red(`\n✗ ${matchedExtractor.name || 'Extractor'} error: ${extractError.message}`));

          // Give helpful hints for auth-required sites
          if (/cookie|auth|token|login|expired|401/i.test(extractError.message)) {
            console.error(chalk.gray('  Make sure you have valid cookies:'));
            console.error(chalk.gray(`    videodl download --cookies cookies/cookies.txt "${url}"`));
            console.error(chalk.gray('  Or auto-generate cookies from your login:'));
            console.error(chalk.gray(`    videodl download --generate-cookies "${url}"`));
          }
          process.exit(1);
        }

        // No site-specific extractor — genuine direct URL, try downloading as-is
        console.log(chalk.yellow(`⚠ Extraction failed, trying as direct URL...`));
        selectedFormat = { url: url };
        videoInfo = { title: 'video' };
      }

      console.log(chalk.blue('\n📥 Starting download...'));
      const downloader = new VideoDownloader({
        downloadFolder: options.directory
      });

      let progressBar;

      downloader.on('start', ({ filepath }) => {
        console.log(chalk.gray(`Saving to: ${filepath}`));
      });

      downloader.on('ffmpeg-download', (progress) => {
        if (progress.status === 'downloading' && progress.percent) {
          if (!progressBar) {
            console.log(chalk.yellow('📦 Downloading ffmpeg...'));
          }
          process.stdout.write(`\r${chalk.cyan('Downloading ffmpeg:')} ${progress.percent.toFixed(1)}%`);
        }
      });

      downloader.on('merge-phase', ({ phase, label }) => {
        if (progressBar) {
          progressBar = null;
          console.log();
        }
        console.log(chalk.blue(`  ${label}`));
      });

      downloader.on('progress', ({ downloaded, total, percent }) => {
        if (!progressBar && total > 0) {
          progressBar = new ProgressBar(
            chalk.cyan('  [:bar] :percent :etas'),
            {
              complete: '█',
              incomplete: '░',
              width: 40,
              total: 100
            }
          );
        }
        if (progressBar) {
          progressBar.update(percent / 100);
        }
      });

      downloader.on('complete', ({ filepath, size }) => {
        const sizeMB = (size / 1024 / 1024).toFixed(2);
        console.log(chalk.green(`\n✓ Download complete!`));
        console.log(chalk.gray(`File: ${filepath}`));
        console.log(chalk.gray(`Size: ${sizeMB} MB`));
      });

      downloader.on('error', ({ error }) => {
        console.error(chalk.red(`\n✗ Download failed: ${error.message}`));
      });

      // Sanitize filename: keep letters (including accented), digits and spaces
      const sanitizeFilename = (title) => {
        let name = title
          .replace(/[^\p{L}\p{N}\s]/gu, '') // Remove non-letter/non-digit chars, keep Unicode letters
          .replace(/\s+/g, '_')          // Replace spaces with underscores
          .replace(/_+/g, '_')           // Collapse multiple underscores
          .replace(/^_+|_+$/g, '')       // Trim underscores from start/end
          .trim() || 'video';            // Fallback to 'video' if empty
        // Truncate to prevent Windows MAX_PATH (260) overflow on network shares
        if (name.length > 150) name = name.substring(0, 150).replace(/_+$/, '');
        return name;
      };

      // Extract base domain from URL (e.g., xvideos.com, pornhub.com)
      const extractBaseDomain = (url) => {
        try {
          const urlObj = new URL(url);
          return urlObj.hostname.replace(/^www\./, ''); // Remove www. prefix
        } catch {
          return null;
        }
      };

      // HLS pair → mkv for multi-audio, mp4 for single, otherwise use formatPair or selectedFormat ext
      const ext = (formatPair && formatPair._hlsAudioUrls) ? 'mkv'
        : (formatPair && formatPair._hlsVideoUrl) ? 'mp4'
        : formatPair ? formatPair.ext
        : (selectedFormat.ext || 'mp4');

      // Build filename with base domain (by default, unless --no-base-url is specified)
      let filename;
      if (options.output) {
        // -o: expand %(title)s / %(ext)s / … and refuse anything leaving the directory
        filename = resolveOutputFilename(options.output, {
          title: videoInfo.title, ext,
          id: videoInfo.id || videoInfo.videoId,
          extractor: videoInfo.extractor,
          quality: selectedFormat && selectedFormat.quality,
        }, options.directory || './downloads');
      } else {
        const baseName = sanitizeFilename(videoInfo.title);
        // Add domain by default (baseUrl defaults to true)
        if (options.baseUrl !== false) {
          const domain = extractBaseDomain(url);
          filename = domain ? `${baseName}-${domain}.${ext}` : `${baseName}.${ext}`;
        } else {
          filename = `${baseName}.${ext}`;
        }
      }

      // ─── Cloudflare-protected CDN: download with TLS fingerprint impersonation ─
      const cfFormat = (formatPair ? formatPair.video : selectedFormat);
      if (cfFormat?.cfProtected) {
        console.log(chalk.yellow('\n🔒 CDN is Cloudflare-protected — using TLS impersonation...'));

        let cfProgressBar;
        try {
          const result = await cfProtectedDownload({
            url: cfFormat.url || selectedFormat.url,
            filepath: uniqueFilepath(path.join(options.directory || './downloads', filename)),
            headers: cfFormat.headers || {},
            timeout: 600000, // 10 min for large videos
            onStatus: s => console.log(chalk.gray(`  ${s}`)),
            onProgress: (downloaded, total) => {
              if (!cfProgressBar && total > 0) {
                cfProgressBar = new ProgressBar(
                  chalk.cyan('  [:bar] :percent :etas'),
                  { complete: '█', incomplete: '░', width: 40, total: 100 }
                );
              }
              if (cfProgressBar && total > 0) {
                cfProgressBar.update(Math.min(downloaded / total, 1));
              }
            }
          });
          const sizeMB = (result.size / 1024 / 1024).toFixed(2);
          console.log(chalk.green(`\n✓ Download complete!`));
          console.log(chalk.gray(`File: ${result.filepath}`));
          console.log(chalk.gray(`Size: ${sizeMB} MB`));

          // Embed subtitles into the downloaded file (if available)
          const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
          if (subtitleDownloads.length > 0) {
            console.log(chalk.cyan(`\n📝 Subtitles: ${subtitleDownloads.map(s => s.lang).join(', ')}`));
            try {
              const ffmpegBin = await ensureFFmpeg();
              await downloader._embedSubtitlesHLS(ffmpegBin, result.filepath, subtitleDownloads, path.dirname(result.filepath), { cookies });
            } catch (subErr) {
              console.log(chalk.yellow(`⚠ Subtitle embedding failed: ${subErr.message}`));
            }
          }
        } catch (cfErr) {
          console.error(chalk.red(`Error: ${cfErr.message}`));
          process.exit(1);
        }
        return; // Skip normal download flow
      }

      const downloadOptions = {
        url: selectedFormat.url,
        fallbackUrl: selectedFormat.fallbackUrl, // Direct CDN URL for 403 retry
        filename: filename,
        directory: options.directory,
        headers: options.header,
        formatHeaders: selectedFormat.headers, // Pass format-specific headers
        rejectUnauthorized: options.sslVerify,
        cookies: cookies // Pass parsed cookies to downloader
      };

      if (options.proxy) {
        downloadOptions.proxy = options.proxy;
      }

      // Add chapters if available (for HLS and other download methods)
      if (videoInfo.chapters) {
        downloadOptions.chapters = videoInfo.chapters;
      }

      // Use DASH merge for video-only+audio-only pairs, HLS for m3u8, regular for direct
      if (formatPair && formatPair._hlsVideoUrl) {
        // HLS pair: pass video + audio variant URLs as separate ffmpeg inputs
        downloadOptions.url = formatPair._hlsVideoUrl;
        if (formatPair._hlsAudioUrls) {
          downloadOptions.hlsAudioUrls = formatPair._hlsAudioUrls;
        } else {
          downloadOptions.hlsAudioUrl = formatPair._hlsAudioUrl;
        }
        downloadOptions.formatHeaders = formatPair.video.headers;

        // Resolve subtitle downloads (same logic as DASH branch)
        const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
        if (subtitleDownloads.length > 0) {
          console.log(chalk.cyan(`\uD83D\uDCDD Subtitles: ${subtitleDownloads.map(s => s.lang).join(', ')}`));
          downloadOptions.subtitles = subtitleDownloads;
        } else if (subtitlesEnabled(options) && (options.subLang || options.subTranslate)) {
          console.log(chalk.yellow(`\u26A0 Requested subtitle track not available`));
        }

        await downloader.downloadHLS(downloadOptions);
      } else if (formatPair) {
        // Resolve subtitle downloads for DASH merge
        // Subtitles are disabled by default; opt in with --sub-lang / --sub-translate
        const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
        if (subtitleDownloads.length > 0) {
          console.log(chalk.cyan(`\uD83D\uDCDD Subtitles: ${subtitleDownloads.map(s => s.lang).join(', ')}`));
        } else if (subtitlesEnabled(options) && (options.subLang || options.subTranslate)) {
          console.log(chalk.yellow('\u26A0 No subtitles available for this video (or requested language missing)'));
        }

        const audioStreams = (formatPair.audioTracks || [formatPair.audio]).map(a => ({
          url: a.url, headers: a.headers, filesize: a.filesize || 0,
          lang: a.audioTrackLang || null, name: a.audioTrackName || null,
        }));
        await downloader.downloadAndMerge({
          videoStream: { url: formatPair.video.url, headers: formatPair.video.headers, filesize: formatPair.video.filesize || 0 },
          audioStreams,
          videoInfo: `${formatPair.video.quality} ${formatPair.video.vcodec || ''}`.trim(),
          audioInfo: audioStreams.map(a => `${a.lang || 'audio'}`).join('+'),
          filename: filename,
          directory: options.directory,
          cookies: cookies,
          rejectUnauthorized: options.sslVerify,
          subtitles: subtitleDownloads,
          chapters: videoInfo.chapters || null
        });
      } else if (selectedFormat.protocol === 'hls' || selectedFormat.ext === 'm3u8' || selectedFormat.url.includes('.m3u8')) {
        if (selectedFormat._hlsPlaylist) {
          downloadOptions.hlsPlaylist = selectedFormat._hlsPlaylist;
        }

        // Resolve subtitle downloads for HLS (same logic as DASH branch)
        const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
        if (subtitleDownloads.length > 0) {
          console.log(chalk.cyan(`\uD83D\uDCDD Subtitles: ${subtitleDownloads.map(s => s.lang).join(', ')}`));
          downloadOptions.subtitles = subtitleDownloads;
        } else if (subtitlesEnabled(options) && (options.subLang || options.subTranslate)) {
          console.log(chalk.yellow(`\u26A0 Requested subtitle track not available`));
        }

        await downloader.downloadHLS(downloadOptions);
      } else {
        // Resolve subtitles for direct single-file downloads
        const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
        if (subtitleDownloads.length > 0) {
          console.log(chalk.cyan(`\uD83D\uDCDD Subtitles: ${subtitleDownloads.map(s => s.lang).join(', ')}`));
        } else if (subtitlesEnabled(options) && (options.subLang || options.subTranslate)) {
          console.log(chalk.yellow('\u26A0 No subtitles available for this video (or requested language missing)'));
        }

        const directFilepath = await downloader.download(downloadOptions);

        // Embed subtitles post-download for direct single-file downloads
        if (subtitleDownloads.length > 0 && directFilepath) {
          try {
            const ffmpegBin = await ensureFFmpeg();
            await downloader._embedSubtitlesHLS(ffmpegBin, directFilepath, subtitleDownloads, path.dirname(directFilepath), { cookies });
          } catch (subErr) {
            console.log(chalk.yellow(`\u26A0 Subtitle embedding failed: ${subErr.message}`));
          }
        }
      }
    } catch (error) {
      if (error.isDrm) {
        console.error(chalk.yellow(`\n🔒 DRM-protected: ${error.drmSystems.join(', ')}`));
        console.error(chalk.gray('   The video is encrypted and requires a licensed CDM to decrypt.'));
        console.error(chalk.gray('   videodl does not download DRM streams — use the service\'s own offline downloads.'));
      } else {
        console.error(chalk.red(`Error: ${error.message}`));
      }
      process.exit(1);
    }
  });

// Convert command
program
  .command('convert <input> <output>')
  .description('Convert video file to different format')
  .option('-vc, --video-codec <codec>', 'Video codec (e.g., libx264, libx265, vp9)')
  .option('-ac, --audio-codec <codec>', 'Audio codec (e.g., aac, mp3, opus)')
  .option('-vb, --video-bitrate <bitrate>', 'Video bitrate (e.g., 2M, 5000k)')
  .option('-ab, --audio-bitrate <bitrate>', 'Audio bitrate (e.g., 128k, 320k)')
  .option('-s, --resolution <res>', 'Resolution (e.g., 1920x1080, 1280x720)')
  .option('-r, --fps <fps>', 'Frame rate', parseFloat)
  .option('-f, --format <format>', 'Output format (e.g., mp4, mkv, webm)')
  .option('-q, --quality <quality>', 'Quality (1-31, lower is better)', parseInt)
  .option('--no-overwrite', 'Do not overwrite existing files')
  .action(async (input, output, options) => {
    try {
      console.log(chalk.blue('🎬 Starting conversion...'));
      console.log(chalk.gray(`Input:  ${input}`));
      console.log(chalk.gray(`Output: ${output}`));

      const converter = new VideoConverter();

      converter.on('start', ({ pid }) => {
        console.log(chalk.gray(`Process ID: ${pid}`));
      });

      converter.on('progress', ({ time, fps, size, bitrate, speed }) => {
        process.stdout.write(
          chalk.cyan(
            `\rProgress: time=${time || '00:00:00.00'} fps=${fps || 0} size=${size || 0}kB bitrate=${bitrate || 0}kbits/s speed=${speed || 0}x`
          )
        );
      });

      converter.on('complete', ({ output }) => {
        const stats = fs.statSync(output);
        const sizeMB = (stats.size / 1024 / 1024).toFixed(2);
        console.log(chalk.green(`\n\n✓ Conversion complete!`));
        console.log(chalk.gray(`File: ${output}`));
        console.log(chalk.gray(`Size: ${sizeMB} MB`));
      });

      converter.on('error', ({ error }) => {
        console.error(chalk.red(`\n✗ Conversion failed: ${error.message}`));
      });

      const conversionOptions = {
        videoCodec: options.videoCodec,
        audioCodec: options.audioCodec,
        videoBitrate: options.videoBitrate,
        audioBitrate: options.audioBitrate,
        resolution: options.resolution,
        fps: options.fps,
        format: options.format,
        quality: options.quality,
        overwrite: options.overwrite
      };

      await converter.convert(input, output, conversionOptions);
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// List formats command
program
  .command('list-formats <url>')
  .description('List all available formats for a video URL')
  .alias('formats-list')
  .option('--cookies <file>', 'Cookie file in Netscape/Mozilla format (like yt-dlp)')
  .option('--allow-private-urls', 'Allow private/LAN/loopback addresses (blocked by default; env VIDEODL_ALLOW_PRIVATE_URLS=1)')
  .action(async (rawUrl, options) => {
    try {
      const url = cleanUrl(rawUrl);
      applyPrivateUrlPolicy(options);
      await assertPublicUrl(url, { label: 'URL' });
      let cookies = null;
      if (options.cookies) {
        try {
          cookies = parseCookieFile(options.cookies);
          console.log(chalk.gray(`\uD83C\uDF6A Loaded ${cookies.length} cookies from ${options.cookies}`));
        } catch (e) {
          console.error(chalk.red(`Failed to load cookies: ${e.message}`));
          process.exit(1);
        }
      }
      console.log(chalk.blue('\uD83D\uDD0D Extracting video information...'));
      const videoInfo = await extractVideoInfo(url, { cookies });
      
      console.log(chalk.green(`\n✓ Video: ${videoInfo.title}`));
      console.log(chalk.gray(`  Extractor: ${videoInfo.extractor}`));
      console.log(chalk.cyan('\nAvailable formats:'));
      console.log(chalk.gray('─'.repeat(80)));
      
      videoInfo.formats.forEach((fmt, idx) => {
        const quality = fmt.quality.padEnd(12);
        const resolution = `${fmt.height}p`.padEnd(8);
        const ext = fmt.ext.padEnd(6);
        console.log(`  ${String(idx).padStart(2)}. ${quality} ${resolution} ${ext}`);
      });
      
      console.log(chalk.gray('─'.repeat(80)));
      console.log(chalk.cyan('\nUsage:'));
      console.log(`  videodl download "${url}" -f best`);
      console.log(`  videodl download "${url}" -f 720p`);
      console.log(`  videodl download "${url}" -f worst`);
      
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Supported sites command
program
  .command('sites')
  .description('List supported video sites')
  .action(() => {
    const sites = listSupportedSites();
    console.log(chalk.blue('🌐 Supported Sites:'));
    console.log(chalk.gray('─'.repeat(50)));
    sites.forEach(site => {
      console.log(`  • ${site}`);
    });
    console.log(chalk.gray('─'.repeat(50)));
    console.log(chalk.cyan('\nPlus direct video URLs (.mp4, .mkv, .webm, etc.)'));
  });

// Extractors command
program
  .command('extractors')
  .description('List all supported extractors with details')
  .option('-j, --json', 'Output as JSON')
  .action((options) => {
    const extractors = listExtractors();

    if (options.json) {
      console.log(JSON.stringify(extractors, null, 2));
      return;
    }

    console.log(chalk.blue('\n🔧 Supported Extractors:\n'));
    console.log(chalk.gray(`  ${'#'.padEnd(4)} ${'Name'.padEnd(22)} ${'Class'.padEnd(30)} URL Pattern`));
    console.log(chalk.gray('  ' + '─'.repeat(90)));

    extractors.forEach((ext, idx) => {
      const num = String(idx + 1).padEnd(4);
      const name = ext.isDirect
        ? chalk.yellow(ext.name.padEnd(22))
        : chalk.green(ext.name.padEnd(22));
      const cls = chalk.gray(ext.className.padEnd(30));
      const pattern = chalk.cyan(ext.pattern);
      console.log(`  ${num}${name} ${cls} ${pattern}`);
    });

    console.log(chalk.gray('\n  ' + '─'.repeat(90)));
    console.log(`  ${chalk.green(extractors.filter(e => !e.isDirect).length)} site extractors + ${chalk.yellow('1')} direct URL handler`);
    console.log(chalk.cyan('\n  Direct handler matches: .mp4, .mkv, .webm, .avi, .mov, .flv, .m4v, .ts, .m3u8'));
    console.log('');
  });

// Download and convert command
program
  .command('dl-convert <url> <output>')
  .description('Download and convert video in one step')
  .option('-d, --directory <path>', 'Download directory', './downloads')
  .option('-q, --quality <quality>', 'Quality to download (e.g., 720p, best)', 'best')
  .option('-H, --header <header>', 'Add custom header', collectHeaders, [])
  .option('--no-base-url', 'Do not add base domain to filename (domain is added by default)')
  .option('-vc, --video-codec <codec>', 'Video codec')
  .option('-ac, --audio-codec <codec>', 'Audio codec')
  .option('-vb, --video-bitrate <bitrate>', 'Video bitrate')
  .option('-ab, --audio-bitrate <bitrate>', 'Audio bitrate')
  .option('-s, --resolution <res>', 'Resolution')
  .option('-f, --format <format>', 'Output format')
  .option('--keep-original', 'Keep the original downloaded file')
  .option('--cookies <file>', 'Cookie file in Netscape/Mozilla format (like yt-dlp)')
  .option('--allow-private-urls', 'Allow private/LAN/loopback addresses (blocked by default; env VIDEODL_ALLOW_PRIVATE_URLS=1)')
  .action(async (rawUrl, output, options) => {
    try {
      const url = cleanUrl(rawUrl);
      applyPrivateUrlPolicy(options);
      await assertPublicUrl(url, { label: 'URL' });
      let cookies = null;
      if (options.cookies) {
        try {
          cookies = parseCookieFile(options.cookies);
          console.log(chalk.gray(`\uD83C\uDF6A Loaded ${cookies.length} cookies from ${options.cookies}`));
        } catch (e) {
          console.error(chalk.red(`Failed to load cookies: ${e.message}`));
          process.exit(1);
        }
      }
      console.log(chalk.blue('\uD83D\uDCE5\uD83C\uDFAC Download and convert...'));

      // Extract video info
      console.log(chalk.blue('\n[1/3] Extracting video information...'));
      let videoInfo;
      let selectedFormat;
      
      try {
        videoInfo = await extractVideoInfo(url, { cookies });
        console.log(chalk.green(`✓ Found: ${videoInfo.title}`));
        
        const extractor = (await import('./extractors/index.js')).getExtractor(url);
        selectedFormat = extractor.selectFormat(videoInfo.formats, options.quality);
        console.log(chalk.cyan(`Selected: ${selectedFormat.quality} (${selectedFormat.height}p)`));
      } catch (extractError) {
        console.log(chalk.yellow(`⚠ Using direct URL`));
        selectedFormat = { url: url };
      }

      const downloader = new VideoDownloader({
        downloadFolder: options.directory
      });
      const converter = new VideoConverter();

      // Download phase
      console.log(chalk.blue('\n[2/3] Downloading...'));
      let downloadPath;

      downloader.on('progress', ({ percent }) => {
        process.stdout.write(chalk.cyan(`\rProgress: ${percent}%`));
      });

      downloadPath = await downloader.download({
        url: selectedFormat.url,
        directory: options.directory,
        headers: options.header
      });

      console.log(chalk.green(`\n✓ Download complete: ${downloadPath}`));

      // Convert phase
      console.log(chalk.blue('\n[3/3] Converting...'));

      converter.on('progress', ({ time, fps, speed }) => {
        process.stdout.write(
          chalk.cyan(`\rProgress: time=${time || '00:00:00.00'} fps=${fps || 0} speed=${speed || 0}x`)
        );
      });

      await converter.convert(downloadPath, output, {
        videoCodec: options.videoCodec,
        audioCodec: options.audioCodec,
        videoBitrate: options.videoBitrate,
        audioBitrate: options.audioBitrate,
        resolution: options.resolution,
        format: options.format
      });

      console.log(chalk.green(`\n✓ Conversion complete: ${output}`));

      // Clean up original if requested
      if (!options.keepOriginal && downloadPath !== output) {
        fs.unlinkSync(downloadPath);
        console.log(chalk.gray(`Removed original file: ${downloadPath}`));
      }

      console.log(chalk.green('\n✓ All done!'));
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Probe command
program
  .command('probe <file>')
  .description('Get video file information')
  .option('-j, --json', 'Output as JSON')
  .action(async (file, options) => {
    try {
      console.log(chalk.blue('🔍 Probing video file...'));

      const converter = new VideoConverter();
      const info = await converter.probe(file, options.json);

      if (options.json) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(chalk.green('\n📹 Video Information:'));
        console.log(chalk.gray('─'.repeat(50)));
        if (info.duration) console.log(`Duration:     ${formatDuration(info.duration)}`);
        if (info.width && info.height) console.log(`Resolution:   ${info.width}x${info.height}`);
        if (info.videoCodec) console.log(`Video Codec:  ${info.videoCodec}`);
        if (info.audioCodec) console.log(`Audio Codec:  ${info.audioCodec}`);
        if (info.fps) console.log(`Frame Rate:   ${info.fps} fps`);
        console.log(chalk.gray('─'.repeat(50)));
      }
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Info command
program
  .command('info')
  .description('Show ffmpeg information')
  .action(async () => {
    try {
      const converter = new VideoConverter();
      const info = await converter.getInfo();

      console.log(chalk.blue('ℹ️  System Information:'));
      console.log(chalk.gray('─'.repeat(50)));
      console.log(`Program:  ${info.program}`);
      console.log(`Version:  ${info.version}`);
      console.log(`Path:     ${info.path}`);
      console.log(chalk.gray('─'.repeat(50)));
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Formats command
program
  .command('formats')
  .description('List supported formats')
  .action(async () => {
    try {
      const converter = new VideoConverter();
      const formats = await converter.getFormats();
      console.log(formats);
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Codecs command
program
  .command('codecs')
  .description('List supported codecs')
  .action(async () => {
    try {
      const converter = new VideoConverter();
      const codecs = await converter.getCodecs();
      console.log(codecs);
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Helper functions
/** Shared title → filename sanitizer (letters, digits, underscores; ≤150 chars). */
function sanitizeTitleForFilename(title) {
  let name = String(title || '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .trim() || 'video';
  if (name.length > 150) name = name.substring(0, 150).replace(/_+$/, '');
  return name;
}

/**
 * Resolve a user-supplied -o value to a filename INSIDE `directory`.
 *  - expands %(title)s, %(ext)s, %(id)s, %(extractor)s, %(quality)s (title sanitized;
 *    the container's engine sends `<prefix>.%(title)s.%(ext)s`)
 *  - appends the format extension when the name has none
 *  - refuses absolute paths and anything that resolves outside `directory`
 *    (before this, `-o ../x` escaped the download folder — CWE-22)
 * Returns the filename relative to `directory` (sub-folders inside it are allowed).
 */
function resolveOutputFilename(output, ctx, directory) {
  const fields = {
    title: sanitizeTitleForFilename(ctx.title || 'video'),
    ext: String(ctx.ext || 'mp4').replace(/^\./, ''),
    id: String(ctx.id || '').replace(/[^\p{L}\p{N}_-]/gu, ''),
    extractor: String(ctx.extractor || '').replace(/[^\p{L}\p{N}_-]/gu, ''),
    quality: String(ctx.quality || '').replace(/[^\p{L}\p{N}_-]/gu, ''),
  };
  let name = String(output)
    .replace(/%\((\w+)\)s/g, (m, key) => (key in fields ? fields[key] : m))
    .replace(/[\r\n\0]/g, '')
    .trim();
  if (!name) throw new Error('Output filename (-o) is empty');
  if (path.isAbsolute(name)) throw new Error(`Output filename "${output}" must be relative to the download directory`);

  const dirAbs = path.resolve(directory || './downloads');
  let full = path.resolve(dirAbs, name);
  if (!path.extname(full)) full = `${full}.${fields.ext}`;
  const rel = path.relative(dirAbs, full);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Output filename "${output}" would escape the download directory ${dirAbs}`);
  }
  return rel;
}

/** Apply --allow-private-urls / VIDEODL_ALLOW_PRIVATE_URLS for this run (SSRF guard). */
function applyPrivateUrlPolicy(options) {
  const envAllow = /^(1|true|yes)$/i.test(process.env.VIDEODL_ALLOW_PRIVATE_URLS || '');
  setPrivateUrlPolicy(!!(options && options.allowPrivateUrls) || envAllow);
}

function collectHeaders(value, previous) {
  const [name, ...valueParts] = value.split(':');
  // CR/LF are stripped: header values are later joined with CRLF for ffmpeg, so a
  // value containing them would inject extra headers.
  const headerValue = valueParts.join(':').replace(/[\r\n]+/g, ' ').trim();
  const headerName = name.replace(/[^A-Za-z0-9-]/g, '').trim();
  if (!headerName) return previous;
  return previous.concat([{ name: headerName, value: headerValue }]);
}

function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

// ═══════════════════════════════════════════════════════════════════════
//  Machine-readable API commands (for integration with videodl backend)
// ═══════════════════════════════════════════════════════════════════════

/**
 * Write a JSON line to stdout (for machine-readable output).
 * Each message is a single JSON object on its own line.
 * Handles partial writes and EAGAIN on non-blocking pipes (Node.js sets pipe
 * fds to non-blocking mode). When the 64 KB pipe buffer is full, we sleep
 * briefly and retry until the consumer (Python subprocess) drains it.
 */
function jsonLine(obj) {
  const buf = Buffer.from(JSON.stringify(obj) + '\n');
  let written = 0;
  while (written < buf.length) {
    try {
      const n = fs.writeSync(1, buf, written, buf.length - written);
      if (n > 0) written += n;
    } catch (e) {
      if (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK') {
        // Pipe buffer full — sleep 5 ms to let the consumer drain it
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      throw e;
    }
  }
}

// Extract command — output video info as JSON for programmatic use
program
  .command('extract <url>')
  .description('Extract video information and output as JSON (machine-readable)')
  .option('--cookies <file>', 'Cookie file in Netscape/Mozilla format')
  .option('--allow-private-urls', 'Allow private/LAN/loopback addresses (blocked by default; env VIDEODL_ALLOW_PRIVATE_URLS=1)')
  .action(async (rawUrl, options) => {
    // Redirect ALL stdout writes to stderr so only jsonLine() output
    // (which uses fs.writeSync(1,…) — a direct fd write) reaches stdout.
    // This prevents console.log, process.stdout.write, and any other
    // high-level stdout writes from corrupting the JSON output when
    // stdout is a pipe (subprocess capture).
    // Uses fs.writeSync(2, ...) for a direct fd-level redirect that works
    // reliably in Node.js SEA (Single Executable Application) binaries.
    process.stdout.write = (chunk, enc, cb) => {
      fs.writeSync(2, typeof chunk === 'string' ? chunk : Buffer.from(chunk));
      if (typeof cb === 'function') cb();
      return true;
    };
    try {
      const url = cleanUrl(rawUrl);
      applyPrivateUrlPolicy(options);
      await assertPublicUrl(url, { label: 'URL' });
      let cookies = null;
      if (options.cookies) {
        try {
          cookies = parseCookieFile(options.cookies);
        } catch (e) {
          jsonLine({ status: 'error', msg: `Failed to load cookies: ${e.message}` });
          process.exit(1);
        }
      }

      const videoInfo = await extractVideoInfo(url, { cookies });

      // Build a normalized output structure for the backend
      // Handle playlist/search results vs single video
      if (videoInfo._type === 'playlist' && videoInfo.entries) {
        const result = {
          status: 'ok',
          _type: 'playlist',
          title: videoInfo.title || 'Playlist',
          url: url,
          extractor: videoInfo.extractor || 'unknown',
          entries: videoInfo.entries.map(e => ({
            _type: 'video',
            id: e.id || '',
            title: e.title || 'Untitled',
            url: e.url || e.webpage_url || '',
            webpage_url: e.webpage_url || e.url || '',
            duration: e.duration || null,
            extractor: e.extractor || videoInfo.extractor || 'unknown',
          })),
        };
        jsonLine(result);
        process.exit(0);
        return;
      }

      const result = {
        status: 'ok',
        id: videoInfo.id || '',
        title: videoInfo.title || 'Untitled',
        url: url,
        extractor: videoInfo.extractor || 'unknown',
        _type: 'video',
        formats: (videoInfo.formats || []).map(fmt => ({
          quality: fmt.quality || '',
          height: fmt.height || 0,
          ext: fmt.ext || 'mp4',
          url: fmt.url || '',
          hasVideo: !!fmt.hasVideo,
          hasAudio: !!fmt.hasAudio,
          vcodec: fmt.vcodec || null,
          acodec: fmt.acodec || null,
          filesize: fmt.filesize || null,
          bitrate: fmt.bitrate || null,
          protocol: fmt.protocol || 'https',
          headers: fmt.headers || null,
          fallbackUrl: fmt.fallbackUrl || null,
          cfProtected: !!fmt.cfProtected,
          _hlsPlaylist: fmt._hlsPlaylist || null,
        })),
        subtitles: videoInfo.subtitles || {},
        translationLanguages: videoInfo.translationLanguages || [],
        thumbnail: videoInfo.thumbnail || null,
        duration: videoInfo.duration || null,
        webpage_url: url,
      };

      // Set exitCode before writing — if jsonLine throws after a partial
      // write (e.g. EPIPE on a Linux pipe), the process should still exit 0
      // because the JSON data was delivered.
      process.exitCode = 0;
      jsonLine(result);
      process.exit(0);
    } catch (error) {
      if (process.exitCode === 0) {
        // jsonLine with status=ok was already set — don't overwrite with error
        process.exit(0);
      }
      jsonLine(error.isDrm
        ? { status: 'error', msg: error.message, drm: true, drmSystems: error.drmSystems }
        : { status: 'error', msg: error.message });
      process.exit(1);
    }
  });

// Download with JSON progress output (machine-readable for backend integration)
program
  .command('download-json <url>')
  .description('Download a video with JSON progress output (machine-readable)')
  .option('-o, --output <filename>', 'Output filename')
  .option('-d, --directory <path>', 'Output directory', './downloads')
  .option('-f, --format <quality>', 'Quality/format (e.g., 720p, 1080p, best, worst)', 'best')
  .option('-H, --header <header>', 'Add custom header', collectHeaders, [])
  .option('--no-ssl-verify', 'Disable SSL certificate verification')
  .option('--proxy <url>', 'Use proxy server')
  .option('--no-base-url', 'Do not add base domain to filename')
  .option('--cookies <file>', 'Cookie file in Netscape/Mozilla format')
  .option('--allow-private-urls', 'Allow private/LAN/loopback addresses (blocked by default; env VIDEODL_ALLOW_PRIVATE_URLS=1)')
  .option('--no-subtitle', 'Do not download/embed subtitles')
  .option('--sub-lang <lang>', 'Subtitle language code')
  .option('--sub-translate <lang>', 'Auto-translate subtitles to this language code')
  .option('--audio-lang <lang>', 'Audio language: specific code (en, de), "all" for all tracks (default: auto-detect)')
  .action(async (rawUrl, options) => {
    // Redirect ALL stdout writes to stderr (see extract command for rationale).
    process.stdout.write = (chunk, enc, cb) => {
      fs.writeSync(2, typeof chunk === 'string' ? chunk : Buffer.from(chunk));
      if (typeof cb === 'function') cb();
      return true;
    };
    try {
      const url = cleanUrl(rawUrl);
      applyPrivateUrlPolicy(options);
      await assertPublicUrl(url, { label: 'URL' });
      let cookies = null;
      if (options.cookies) {
        try {
          cookies = parseCookieFile(options.cookies);
        } catch (e) {
          jsonLine({ status: 'error', msg: `Failed to load cookies: ${e.message}` });
          process.exit(1);
        }
      }

      // Extract video info
      jsonLine({ status: 'extracting', msg: 'Extracting video information...' });

      let videoInfo;
      try {
        videoInfo = await extractVideoInfo(url, { cookies });
      } catch (extractError) {
        jsonLine({ status: 'extract_fallback', msg: 'Extraction failed, using direct URL' });
        videoInfo = { title: 'video' };
      }

      // Shared helpers
      const sanitize = (t) => { let n = t.replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').trim() || 'video'; if (n.length > 150) n = n.substring(0, 150).replace(/_+$/, ''); return n; };
      const extractDomain = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } };

      // ---- Playlist / Channel: create subdirectory and download each entry ----
      if (videoInfo._type === 'playlist' && videoInfo.entries && videoInfo.entries.length > 0) {
        const sanitizeDir = (t) => { let d = t.replace(/[^\p{L}\p{N}\s\-_]/gu, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').trim() || 'playlist'; if (d.length > 80) d = d.substring(0, 80).replace(/_+$/, ''); return d; };
        const playlistDir = path.join(options.directory, sanitizeDir(videoInfo.title));

        if (!fs.existsSync(playlistDir)) {
          fs.mkdirSync(playlistDir, { recursive: true });
        }

        const entries = videoInfo.entries;
        jsonLine({ status: 'playlist', title: videoInfo.title, count: entries.length, directory: playlistDir });

        for (let idx = 0; idx < entries.length; idx++) {
          const entry = entries[idx];
          const entryUrl = entry.url || entry.webpage_url;
          if (!entryUrl) {
            jsonLine({ status: 'warning', msg: `Skipping entry ${idx + 1}: no URL` });
            continue;
          }

          jsonLine({ status: 'playlist_progress', current: idx + 1, total: entries.length, title: entry.title || 'Untitled' });

          try {
            // Extract full info for this entry
            let entryInfo, entryFormatPair = null, entrySelectedFormat;
            try {
              entryInfo = await extractVideoInfo(entryUrl, { cookies });

              const extractor = getExtractor(entryUrl);
              entryFormatPair = extractor.selectFormatPair(entryInfo.formats, options.format, options.audioLang || null);
              if (entryFormatPair) {
                entrySelectedFormat = entryFormatPair.video;
                if (entryFormatPair.video.protocol === 'hls' && entryFormatPair.audio.protocol === 'hls') {
                  entryFormatPair._hlsVideoUrl = entryFormatPair.video.url;
                  if (entryFormatPair.audioTracks && entryFormatPair.audioTracks.length > 1) {
                    entryFormatPair._hlsAudioUrls = entryFormatPair.audioTracks.map(a => ({
                      url: a.url, lang: a.audioTrackLang || null, name: a.audioTrackName || null,
                    }));
                  } else {
                    entryFormatPair._hlsAudioUrl = entryFormatPair.audio.url;
                  }
                }
              } else {
                entrySelectedFormat = extractor.selectFormat(entryInfo.formats, options.format);
              }
            } catch {
              jsonLine({ status: 'warning', msg: `Failed to extract entry ${idx + 1}/${entries.length}: ${entry.title || entryUrl}` });
              continue;
            }

            // Build filename for this entry
            const ext = (entryFormatPair && entryFormatPair._hlsAudioUrls) ? 'mkv' : (entryFormatPair && entryFormatPair._hlsVideoUrl) ? 'mp4' : entryFormatPair ? entryFormatPair.ext : (entrySelectedFormat.ext || 'mp4');
            let entryFilename;
            if (options.output) {
              entryFilename = resolveOutputFilename(options.output, {
                title: entryInfo.title, ext,
                id: entryInfo.id || entryInfo.videoId,
                extractor: entryInfo.extractor,
                quality: entrySelectedFormat && entrySelectedFormat.quality,
              }, playlistDir);
            } else {
              const baseName = sanitize(entryInfo.title);
              if (options.baseUrl !== false) {
                const domain = extractDomain(entryUrl);
                entryFilename = domain ? `${baseName}-${domain}.${ext}` : `${baseName}.${ext}`;
              } else {
                entryFilename = `${baseName}.${ext}`;
              }
            }

            jsonLine({ status: 'preparing', filename: entryFilename, msg: `Downloading [${idx + 1}/${entries.length}]: ${entryInfo.title}` });

            const downloader = new VideoDownloader({ downloadFolder: playlistDir });

            // Throttle progress updates
            let lastProgressTime = 0;
            const PROGRESS_THROTTLE = 500;
            let downloadStartTime = 0;
            let lastDownloaded = 0;
            let lastSpeedTime = 0;
            let currentSpeed = 0;

            downloader.on('start', ({ filepath }) => {
              downloadStartTime = Date.now();
              lastSpeedTime = downloadStartTime;
              lastDownloaded = 0;
              jsonLine({ status: 'downloading', msg: `Saving to: ${filepath}`, filename: filepath });
            });

            downloader.on('progress', ({ downloaded, total, percent, isHLS }) => {
              const now = Date.now();
              if (now - lastProgressTime >= PROGRESS_THROTTLE) {
                const elapsed = (now - lastSpeedTime) / 1000;
                if (elapsed > 0 && downloaded > lastDownloaded) {
                  currentSpeed = (downloaded - lastDownloaded) / elapsed;
                }
                lastDownloaded = downloaded;
                lastSpeedTime = now;
                let eta = null;
                if (isHLS && percent > 0) {
                  const totalElapsed = (now - downloadStartTime) / 1000;
                  if (totalElapsed > 0) eta = Math.round((totalElapsed / percent) * (100 - percent));
                } else if (total > 0 && currentSpeed > 0) {
                  eta = Math.round((total - downloaded) / currentSpeed);
                }
                lastProgressTime = now;
                jsonLine({ status: 'downloading', downloaded_bytes: downloaded, total_bytes: total, total_bytes_estimate: total, percent, speed: currentSpeed > 0 ? currentSpeed : null, eta: eta !== null ? Math.round(eta) : null });
              }
            });

            downloader.on('merge-phase', ({ phase, label }) => {
              jsonLine({ status: 'postprocessing', msg: label, phase });
            });

            downloader.on('complete', ({ filepath, size }) => {
              jsonLine({ status: 'finished', filename: filepath, size, playlist_current: idx + 1, playlist_total: entries.length });
            });

            downloader.on('error', ({ error }) => {
              jsonLine({ status: 'error', msg: error.message });
            });

            // Resolve subtitles
            const subtitleDownloads = resolveSubtitleDownloads(entryInfo, options);
            reportSubtitleGaps(downloader, subtitleDownloads, entryInfo, options, jsonLine);

            // Download using appropriate method
            if (entryFormatPair && entryFormatPair._hlsVideoUrl) {
              const hlsOpts = {
                url: entryFormatPair._hlsVideoUrl,
                filename: entryFilename, directory: playlistDir,
                formatHeaders: entryFormatPair.video.headers,
                rejectUnauthorized: options.sslVerify, cookies,
                duration: entryInfo.duration || 0,
                subtitles: subtitleDownloads.length > 0 ? subtitleDownloads : undefined,
                chapters: entryInfo.chapters || null,
              };
              if (entryFormatPair._hlsAudioUrls) hlsOpts.hlsAudioUrls = entryFormatPair._hlsAudioUrls;
              else hlsOpts.hlsAudioUrl = entryFormatPair._hlsAudioUrl;
              await downloader.downloadHLS(hlsOpts);
            } else if (entryFormatPair) {
              const audioStreams = (entryFormatPair.audioTracks || [entryFormatPair.audio]).map(a => ({
                url: a.url, headers: a.headers, filesize: a.filesize || 0,
                lang: a.audioTrackLang || null, name: a.audioTrackName || null,
              }));
              await downloader.downloadAndMerge({
                videoStream: { url: entryFormatPair.video.url, headers: entryFormatPair.video.headers, filesize: entryFormatPair.video.filesize || 0 },
                audioStreams,
                videoInfo: `${entryFormatPair.video.quality} ${entryFormatPair.video.vcodec || ''}`.trim(),
                audioInfo: audioStreams.map(a => `${a.lang || 'audio'}`).join('+'),
                filename: entryFilename, directory: playlistDir, cookies, rejectUnauthorized: options.sslVerify, subtitles: subtitleDownloads,
                chapters: entryInfo.chapters || null,
              });
            } else if (entrySelectedFormat.protocol === 'hls' || entrySelectedFormat.ext === 'm3u8' || (entrySelectedFormat.url && entrySelectedFormat.url.includes('.m3u8'))) {
              const dlOpts = {
                url: entrySelectedFormat.url, filename: entryFilename, directory: playlistDir,
                headers: options.header, formatHeaders: entrySelectedFormat.headers,
                rejectUnauthorized: options.sslVerify, cookies,
                duration: entryInfo.duration || 0,
              };
              if (entrySelectedFormat._hlsPlaylist) dlOpts.hlsPlaylist = entrySelectedFormat._hlsPlaylist;
              await downloader.downloadHLS(dlOpts);
            } else {
              await downloader.download({
                url: entrySelectedFormat.url, fallbackUrl: entrySelectedFormat.fallbackUrl,
                filename: entryFilename, directory: playlistDir,
                headers: options.header, formatHeaders: entrySelectedFormat.headers,
                rejectUnauthorized: options.sslVerify, cookies,
              });
            }
          } catch (entryError) {
            jsonLine({ status: 'warning', msg: `Entry ${idx + 1} failed: ${entryError.message}` });
          }
        }

        jsonLine({ status: 'playlist_complete', title: videoInfo.title, count: entries.length, directory: playlistDir });
        process.exit(0);
        return;
      }

      // ---- Single video download ----
      jsonLine({ status: 'extracted', title: videoInfo.title, id: videoInfo.id || '' });

      let selectedFormat, formatPair = null;
      try {
        if (!videoInfo.formats) throw new Error('No formats');

        // Warn if session expired — Premium formats unavailable
        if (videoInfo.sessionRevoked && cookies) {
          jsonLine({ status: 'warning', msg: 'YouTube has signed out the login in the cookie file (it sent the login cookies back as expired). Export the YouTube cookies again; this download runs without the login.' });
        } else if (videoInfo.sessionExpired && cookies) {
          const hasPremium = videoInfo.formats.some(f => f.isPremium);
          if (!hasPremium) {
            // When SAPISIDHASH auth data exists (SAPISID/__Secure-3PAPISID cookies
            // present) the CDN often still honours premium speed even though
            // YouTube's page-level LOGGED_IN flag is false.  Downgrade to info.
            if (videoInfo.hasSapisidAuth) {
              jsonLine({ status: 'info', msg: 'YouTube LOGGED_IN=false but auth cookies present — premium speed may still work. Premium format labels unavailable.' });
            } else {
              jsonLine({ status: 'warning', msg: 'YouTube session expired — Premium formats unavailable. Re-export cookies from your browser for Premium quality.' });
            }
          }
        }

        const extractor = getExtractor(url);
        formatPair = extractor.selectFormatPair(videoInfo.formats, options.format, options.audioLang || null);
        if (formatPair) {
          selectedFormat = formatPair.video;
          if (formatPair.video.isPremium) {
            jsonLine({ status: 'info', msg: `Premium enhanced bitrate: ${formatPair.video.quality} ${formatPair.video.vcodec || ''}`.trim() });
          }
          // Detect HLS pairs — route to downloadHLS instead of DASH merge
          if (formatPair.video.protocol === 'hls' && formatPair.audio.protocol === 'hls') {
            formatPair._hlsVideoUrl = formatPair.video.url;
            if (formatPair.audioTracks && formatPair.audioTracks.length > 1) {
              formatPair._hlsAudioUrls = formatPair.audioTracks.map(a => ({
                url: a.url, lang: a.audioTrackLang || null, name: a.audioTrackName || null,
              }));
            } else {
              formatPair._hlsAudioUrl = formatPair.audio.url;
            }
          }
        } else {
          selectedFormat = extractor.selectFormat(videoInfo.formats, options.format);
          // Warn if selected quality differs from requested
          const reqHeight = options.format === 'best' ? null : parseInt((options.format || '').match(/(\d+)/)?.[1]);
          if (reqHeight && selectedFormat.height && selectedFormat.height < reqHeight) {
            jsonLine({ status: 'warning', msg: `Requested ${options.format} but best available is ${selectedFormat.height}p (${videoInfo.formats.length} format(s) found)` });
          }
        }
      } catch (extractError) {
        jsonLine({ status: 'extract_fallback', msg: 'Extraction failed, using direct URL' });
        selectedFormat = { url: url };
        videoInfo = { title: 'video' };
      }

      // Build filename
      const ext = (formatPair && formatPair._hlsAudioUrls) ? 'mkv' : (formatPair && formatPair._hlsVideoUrl) ? 'mp4' : formatPair ? formatPair.ext : (selectedFormat.ext || 'mp4');
      let filename;
      if (options.output) {
        filename = resolveOutputFilename(options.output, {
          title: videoInfo.title, ext,
          id: videoInfo.id || videoInfo.videoId,
          extractor: videoInfo.extractor,
          quality: selectedFormat && selectedFormat.quality,
        }, options.directory);
      } else {
        const baseName = sanitize(videoInfo.title);
        if (options.baseUrl !== false) {
          const domain = extractDomain(url);
          filename = domain ? `${baseName}-${domain}.${ext}` : `${baseName}.${ext}`;
        } else {
          filename = `${baseName}.${ext}`;
        }
      }

      jsonLine({ status: 'preparing', filename, msg: `Downloading: ${videoInfo.title}` });

      const downloader = new VideoDownloader({ downloadFolder: options.directory });

      // Throttle progress updates to max ~2/second
      let lastProgressTime = 0;
      const PROGRESS_THROTTLE = 500;
      let downloadStartTime = 0;
      let lastDownloaded = 0;
      let lastSpeedTime = 0;
      let currentSpeed = 0;

      downloader.on('start', ({ filepath }) => {
        downloadStartTime = Date.now();
        lastSpeedTime = downloadStartTime;
        lastDownloaded = 0;
        jsonLine({ status: 'downloading', msg: `Saving to: ${filepath}`, filename: filepath });
      });

      downloader.on('progress', ({ downloaded, total, percent, isHLS }) => {
        const now = Date.now();
        if (now - lastProgressTime >= PROGRESS_THROTTLE) {
          // Calculate speed (bytes/sec) using interval since last update
          const elapsed = (now - lastSpeedTime) / 1000;
          if (elapsed > 0 && downloaded > lastDownloaded) {
            currentSpeed = (downloaded - lastDownloaded) / elapsed;
          }
          lastDownloaded = downloaded;
          lastSpeedTime = now;

          // Calculate ETA
          let eta = null;
          if (isHLS && percent > 0) {
            // HLS: total file size unknown, estimate ETA from percent and elapsed wall time
            const totalElapsed = (now - downloadStartTime) / 1000;
            if (totalElapsed > 0) {
              eta = Math.round((totalElapsed / percent) * (100 - percent));
            }
          } else if (total > 0 && currentSpeed > 0) {
            // DASH/direct: byte-based ETA
            const remaining = total - downloaded;
            eta = Math.round(remaining / currentSpeed);
          }

          lastProgressTime = now;
          jsonLine({
            status: 'downloading',
            downloaded_bytes: downloaded,
            total_bytes: total,
            total_bytes_estimate: total,
            percent: percent,
            speed: currentSpeed > 0 ? currentSpeed : null,
            eta: eta !== null ? Math.round(eta) : null,
          });
        }
      });

      downloader.on('merge-phase', ({ phase, label }) => {
        jsonLine({ status: 'postprocessing', msg: label, phase });
      });

      downloader.on('complete', ({ filepath, size }) => {
        jsonLine({ status: 'finished', filename: filepath, size });
      });

      downloader.on('error', ({ error }) => {
        jsonLine({ status: 'error', msg: error.message });
      });

      // Handle Cloudflare-protected downloads
      const cfFormat = formatPair ? formatPair.video : selectedFormat;
      if (cfFormat?.cfProtected) {
        jsonLine({ status: 'downloading', msg: 'CDN is Cloudflare-protected, using TLS impersonation' });
        try {
          const result = await cfProtectedDownload({
            url: cfFormat.url || selectedFormat.url,
            filepath: uniqueFilepath(path.join(options.directory || './downloads', filename)),
            headers: cfFormat.headers || {},
            timeout: 600000,
            onProgress: (downloaded, total) => {
              const now = Date.now();
              if (now - lastProgressTime >= PROGRESS_THROTTLE) {
                const elapsed = (now - lastSpeedTime) / 1000;
                if (elapsed > 0) {
                  currentSpeed = (downloaded - lastDownloaded) / elapsed;
                }
                lastDownloaded = downloaded;
                lastSpeedTime = now;
                const remaining = total > 0 ? total - downloaded : 0;
                const eta = currentSpeed > 0 ? remaining / currentSpeed : null;
                lastProgressTime = now;
                jsonLine({ status: 'downloading', downloaded_bytes: downloaded, total_bytes: total, percent: total > 0 ? (downloaded / total * 100) : 0, speed: currentSpeed > 0 ? currentSpeed : null, eta: eta !== null ? Math.round(eta) : null });
              }
            }
          });
          jsonLine({ status: 'finished', filename: result.filepath, size: result.size });

          // Embed subtitles into the downloaded file (if available)
          const cfSubDownloads = resolveSubtitleDownloads(videoInfo, options);
          if (cfSubDownloads.length > 0) {
            jsonLine({ status: 'postprocessing', msg: `Embedding ${cfSubDownloads.length} subtitle(s)...`, phase: 'subtitles' });
            try {
              const ffmpegBin = await ensureFFmpeg();
              await downloader._embedSubtitlesHLS(ffmpegBin, result.filepath, cfSubDownloads, path.dirname(result.filepath), { cookies });
            } catch (subErr) {
              jsonLine({ status: 'warning', msg: `Subtitle embedding failed: ${subErr.message}` });
            }
          }
        } catch (cfErr) {
          jsonLine({ status: 'error', msg: cfErr.message });
          process.exit(1);
        }
        process.exit(0);
      }

      // Resolve subtitles (shared by all download methods)
      const subtitleDownloads = resolveSubtitleDownloads(videoInfo, options);
      reportSubtitleGaps(downloader, subtitleDownloads, videoInfo, options, jsonLine);

      // Choose download method: HLS pair, DASH merge, HLS single, or direct
      if (formatPair && formatPair._hlsVideoUrl) {
        // HLS pair: pass video + audio variant URLs as separate ffmpeg inputs
        const hlsOpts = {
          url: formatPair._hlsVideoUrl,
          filename, directory: options.directory,
          formatHeaders: formatPair.video.headers,
          rejectUnauthorized: options.sslVerify, cookies,
          duration: videoInfo.duration || 0,
          subtitles: subtitleDownloads.length > 0 ? subtitleDownloads : undefined,
          chapters: videoInfo.chapters || null,
        };
        if (formatPair._hlsAudioUrls) {
          hlsOpts.hlsAudioUrls = formatPair._hlsAudioUrls;
        } else {
          hlsOpts.hlsAudioUrl = formatPair._hlsAudioUrl;
        }
        await downloader.downloadHLS(hlsOpts);
      } else if (formatPair) {
        const audioStreams = (formatPair.audioTracks || [formatPair.audio]).map(a => ({
          url: a.url, headers: a.headers, filesize: a.filesize || 0,
          lang: a.audioTrackLang || null, name: a.audioTrackName || null,
        }));
        await downloader.downloadAndMerge({
          videoStream: { url: formatPair.video.url, headers: formatPair.video.headers, filesize: formatPair.video.filesize || 0 },
          audioStreams,
          videoInfo: `${formatPair.video.quality} ${formatPair.video.vcodec || ''}`.trim(),
          audioInfo: audioStreams.map(a => `${a.lang || 'audio'}`).join('+'),
          filename, directory: options.directory, cookies, rejectUnauthorized: options.sslVerify, subtitles: subtitleDownloads,
          chapters: videoInfo.chapters || null,
        });
      } else if (selectedFormat.protocol === 'hls' || selectedFormat.ext === 'm3u8' || (selectedFormat.url && selectedFormat.url.includes('.m3u8'))) {
        const dlOpts = {
          url: selectedFormat.url, filename, directory: options.directory,
          headers: options.header, formatHeaders: selectedFormat.headers,
          rejectUnauthorized: options.sslVerify, cookies,
          duration: videoInfo.duration || 0,
        };
        if (selectedFormat._hlsPlaylist) dlOpts.hlsPlaylist = selectedFormat._hlsPlaylist;
        await downloader.downloadHLS(dlOpts);
      } else {
        await downloader.download({
          url: selectedFormat.url, fallbackUrl: selectedFormat.fallbackUrl,
          filename, directory: options.directory,
          headers: options.header, formatHeaders: selectedFormat.headers,
          rejectUnauthorized: options.sslVerify, cookies,
        });
      }
      process.exit(0);
    } catch (error) {
      jsonLine({ status: 'error', msg: error.message });
      process.exit(1);
    }
  });

// Generate cookies from login credentials
program
  .command('generate-cookies')
  .description('Generate/refresh cookies by automating browser login (only if expired)')
  .option('--logins <file>', 'Login-details file (loginUrl::user::pass)', DEFAULT_LOGIN_FILE)
  .option('--cookies <file>', 'Output cookie file in Netscape format', DEFAULT_COOKIE_FILE)
  .option('--force', 'Force regeneration even if cookies are still valid')
  .option('--no-headless', 'Show the browser window (useful for debugging)')
  .option('--verbose', 'Show detailed progress information')
  .action(async (options) => {
    try {
      const loginFile = options.logins;
      const cookieFile = options.cookies;

      if (!fs.existsSync(path.resolve(loginFile))) {
        console.error(chalk.red(`\n✗ Login file not found: ${loginFile}`));
        console.error(chalk.gray('  Create a logins.txt file with one entry per line:'));
        console.error(chalk.gray('  loginPageUrl::username::password'));
        console.error(chalk.gray(`  Default location: ${DEFAULT_LOGIN_FILE}`));
        process.exit(1);
      }

      console.log(chalk.blue('🔐 Cookie Generator'));
      console.log(chalk.gray(`Login file:    ${loginFile}`));
      console.log(chalk.gray(`Cookie output: ${cookieFile}`));
      console.log();

      const result = await generateCookies(loginFile, cookieFile, {
        onlyIfExpired: !options.force,
        headless: options.headless !== false,
        verbose: !!options.verbose,
      });

      console.log();
      if (result.skipped > 0) {
        console.log(chalk.gray(`⏭ ${result.skipped}/${result.total} login(s) skipped (cookies still valid)`));
      }
      if (result.succeeded > 0) {
        console.log(chalk.green(`✓ ${result.succeeded}/${result.total} login(s) succeeded`));
        console.log(chalk.gray(`Cookies saved to: ${cookieFile}`));
      }
      if (result.failed > 0) {
        console.log(chalk.red(`✗ ${result.failed}/${result.total} login(s) failed`));
        process.exit(1);
      }
      if (result.succeeded === 0 && result.failed === 0 && result.skipped > 0) {
        console.log(chalk.green('✓ All cookies are still valid — nothing to do'));
      }
    } catch (error) {
      console.error(chalk.red(`\n✗ Cookie generation failed: ${error.message}`));
      process.exit(1);
    }
  });

// Browser login — open a visible browser for manual login, capture cookies
program
  .command('browser-login <url>')
  .description('Open a browser to log in manually and capture cookies (for sites like Brazzers)')
  .option('--cookies <file>', 'Output cookie file in Netscape format', DEFAULT_COOKIE_FILE)
  .option('--timeout <seconds>', 'Maximum time to wait for login (default: 300)', '300')
  .option('--verbose', 'Enable verbose/debug logging')
  .option('--wait', 'Keep browser open after login until you close it manually')
  .action(async (rawUrl, options) => {
    const verbose = !!options.verbose;
    const waitForClose = !!options.wait;
    const vlog = (...args) => { if (verbose) console.log(chalk.gray('[verbose]'), ...args); };
    try {
      const url = cleanUrl(rawUrl);
      const cookieFile = options.cookies;
      const timeout = parseInt(options.timeout) * 1000;

      console.log(chalk.blue('🌐 Browser Login'));
      console.log(chalk.gray(`URL: ${url}`));
      console.log(chalk.gray(`Cookie output: ${cookieFile}`));
      console.log();
      console.log(chalk.yellow('A browser window will open. Log in with your account,'));
      console.log(chalk.yellow('then the cookies will be captured automatically.'));
      console.log();

      // Dynamic import to avoid loading puppeteer for non-login commands
      let puppeteerCore, puppeteerExtra;
      let stealthOk = false;
      try {
        puppeteerCore = (await import('puppeteer-core')).default;
      } catch (e) {
        console.error(chalk.red(`puppeteer-core not available: ${e.message}`));
        process.exit(1);
      }
      try {
        const pExtra = (await import('puppeteer-extra')).default;
        const StealthPlugin = (await import('puppeteer-extra-plugin-stealth')).default;
        pExtra.use(StealthPlugin());
        puppeteerExtra = pExtra;
        stealthOk = true;
      } catch {
        // Stealth plugin not available (e.g. in compiled SEA binary) — continue without it
        puppeteerExtra = null;
      }

      // Find browser
      const browserPaths = [
        process.env.PROGRAMFILES + '\\Google\\Chrome\\Application\\chrome.exe',
        process.env['PROGRAMFILES(X86)'] + '\\Google\\Chrome\\Application\\chrome.exe',
        process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
        process.env.PROGRAMFILES + '\\Microsoft\\Edge\\Application\\msedge.exe',
        process.env['PROGRAMFILES(X86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
        process.env.LOCALAPPDATA + '\\Microsoft\\Edge\\Application\\msedge.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/microsoft-edge',
      ];
      const browserPath = browserPaths.find(p => p && fs.existsSync(p));
      if (!browserPath) {
        console.error(chalk.red('No Chrome or Edge browser found.'));
        process.exit(1);
      }
      vlog(`Browser: ${browserPath}`);
      vlog(`Stealth plugin: ${stealthOk ? 'loaded' : 'not available'}`);

      const launchOpts = {
        executablePath: browserPath,
        headless: false,
        args: [
          '--no-sandbox',
          '--disable-blink-features=AutomationControlled',
          '--window-size=1280,900',
          '--start-maximized',
          '--disable-infobars',
          '--disable-dev-shm-usage',
          '--lang=en-US,en',
        ],
        defaultViewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
      };

      // Try puppeteer-extra first, fall back to plain puppeteer-core
      let browser;
      const launcher = stealthOk ? puppeteerExtra : puppeteerCore;
      try {
        browser = await launcher.launch(launchOpts);
      } catch (launchErr) {
        if (launcher !== puppeteerCore) {
          console.log(chalk.gray('Stealth plugin failed, falling back to plain browser...'));
          browser = await puppeteerCore.launch(launchOpts);
        } else {
          throw launchErr;
        }
      }

      const page = await browser.newPage();
      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });

      // Determine the login URL from the provided URL
      const urlObj = new URL(url);
      const loginUrl = urlObj.hostname.includes('brazzers') || urlObj.hostname.includes('realitykings') ||
        urlObj.hostname.includes('mofos') || urlObj.hostname.includes('babes') ||
        urlObj.hostname.includes('twistys') || urlObj.hostname.includes('digitalplayground')
        ? `${urlObj.protocol}//${urlObj.hostname}/login`
        : url;

      console.log(chalk.blue(`Opening: ${loginUrl}`));
      vlog(`Navigating to: ${loginUrl}`);
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      vlog(`Page loaded, current URL: ${page.url()}`);

      // Wait for the access_token_ma cookie to appear (polling)
      console.log(chalk.yellow('Waiting for you to log in...'));
      const pollInterval = 2000;
      const start = Date.now();
      let authenticated = false;

      while (Date.now() - start < timeout) {
        const client = await page.createCDPSession();
        const { cookies: allCdpCookies } = await client.send('Network.getAllCookies');
        await client.detach();

        if (verbose) {
          const cookieNames = allCdpCookies.map(c => `${c.name}@${c.domain}`);
          const elapsed2 = Math.round((Date.now() - start) / 1000);
          vlog(`[${elapsed2}s] CDP returned ${allCdpCookies.length} cookies: ${cookieNames.join(', ')}`);
          vlog(`[${elapsed2}s] Current page URL: ${page.url()}`);
        }

        const authCookie = allCdpCookies.find(c => c.name === 'access_token_ma' && c.value);
        if (authCookie) {
          // Check it's not expired
          const now = Math.floor(Date.now() / 1000);
          if (!authCookie.expires || authCookie.expires <= 0 || authCookie.expires > now) {
            authenticated = true;
            console.log(chalk.green('✓ Login detected!'));
            vlog(`access_token_ma found on domain: ${authCookie.domain}`);
            vlog(`Cookie expires: ${authCookie.expires} (${new Date(authCookie.expires * 1000).toISOString()})`);
            vlog(`Cookie value length: ${authCookie.value.length}`);

            if (waitForClose) {
              // Keep browser open — wait for user to close it, refresh cookies periodically
              console.log(chalk.yellow('\n🔓 Browser will stay open. Browse, play videos, etc.'));
              console.log(chalk.yellow('   Close the browser when you are done.\n'));
              let lastCookies = allCdpCookies;
              let browserClosed = false;
              const refreshInterval = 5000;
              browser.on('disconnected', () => { browserClosed = true; });
              while (!browserClosed) {
                try {
                  const session = await page.createCDPSession();
                  const { cookies: refreshed } = await session.send('Network.getAllCookies');
                  await session.detach();
                  lastCookies = refreshed;
                  if (verbose) {
                    const elapsed3 = Math.round((Date.now() - start) / 1000);
                    const pageUrl = await page.url().catch(() => 'unknown');
                    vlog(`[${elapsed3}s] Refreshed ${refreshed.length} cookies | URL: ${pageUrl}`);
                  }
                } catch {
                  // browser likely closed
                  browserClosed = true;
                  break;
                }
                await new Promise(r => setTimeout(r, refreshInterval));
              }
              console.log(chalk.blue('\n🔒 Browser closed — saving cookies...'));
              // Use the last captured cookies as finalCookies for the save logic below
              // We need to jump to the save section with lastCookies
              const saveCookiesFromList = lastCookies;
              const loginHostname2 = urlObj.hostname;
              const baseDomain2 = loginHostname2.split('.').slice(-2).join('.');
              const relevantDomains2 = [baseDomain2, 'project1service.com', 'project1content.com'];
              vlog(`Filtering domains: ${relevantDomains2.join(', ')}`);
              const filtered2 = saveCookiesFromList.filter(c => {
                const domain = (c.domain || '').replace(/^\./, '');
                const matched = relevantDomains2.some(rd => domain === rd || domain.endsWith('.' + rd));
                if (verbose && !matched) vlog(`  SKIP: ${c.name}@${c.domain}`);
                return matched;
              });
              vlog(`Filtered to ${filtered2.length} relevant cookies`);
              if (verbose) {
                for (const c of filtered2) {
                  vlog(`  KEEP: ${c.name} | domain=${c.domain} | path=${c.path} | valueLen=${(c.value||'').length}`);
                }
              }
              const lines2 = ['# Netscape HTTP Cookie File', '# Generated by videodl browser-login', ''];
              for (const c of filtered2) {
                const domain = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
                const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
                const cookiePath = c.path || '/';
                const secure = c.secure ? 'TRUE' : 'FALSE';
                const expiry = c.expires && c.expires > 0 ? Math.floor(c.expires).toString() : '0';
                lines2.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiry}\t${c.name}\t${c.value}`);
              }
              const normDom2 = d => (d || '').replace(/^\./, '').toLowerCase();
              if (fs.existsSync(path.resolve(cookieFile))) {
                vlog(`Merging with existing cookie file`);
                try {
                  const existingLines = fs.readFileSync(path.resolve(cookieFile), 'utf8').split('\n');
                  const newKeys = new Set(filtered2.map(c => `${normDom2(c.domain)}|${c.name}|${c.path || '/'}`));
                  let mk = 0, sk = 0;
                  for (const line of existingLines) {
                    if (line.startsWith('#') || !line.trim()) continue;
                    const parts = line.split('\t');
                    if (parts.length >= 7) {
                      const key = `${normDom2(parts[0])}|${parts[5]}|${parts[2]}`;
                      if (!newKeys.has(key)) { lines2.push(line); mk++; vlog(`  MERGE-KEEP: ${parts[5]}@${parts[0]}`); }
                      else { sk++; vlog(`  MERGE-SKIP: ${parts[5]}@${parts[0]}`); }
                    }
                  }
                  vlog(`Merge: kept ${mk}, skipped ${sk}`);
                } catch (e) { vlog(`Merge error: ${e.message}`); }
              }
              if (verbose) {
                const fl = lines2.filter(l => !l.startsWith('#') && l.trim());
                vlog(`Final: ${fl.length} cookies`);
              }
              const cookieDir2 = path.dirname(path.resolve(cookieFile));
              if (!fs.existsSync(cookieDir2)) fs.mkdirSync(cookieDir2, { recursive: true });
              fs.writeFileSync(path.resolve(cookieFile), lines2.join('\n') + '\n');
              console.log(chalk.green(`✓ Saved ${filtered2.length} cookies to ${cookieFile}`));
              // Decode JWT for info
              const ac2 = filtered2.find(c => c.name === 'access_token_ma');
              if (ac2) {
                try {
                  const payload = JSON.parse(Buffer.from(ac2.value.split('.')[1], 'base64url').toString());
                  const roles = payload.realm_access?.roles || [];
                  console.log(chalk.gray(`  Token expires: ${new Date(payload.exp * 1000).toISOString()}`));
                  console.log(chalk.gray(`  Roles: ${roles.join(', ')}`));
                  if (payload.email) console.log(chalk.gray(`  Email: ${payload.email}`));
                } catch { /* ignore */ }
              }
              authenticated = true;
              break;
            }

            // Wait a moment for all cookies to settle
            await new Promise(r => setTimeout(r, 2000));

            // Capture all relevant cookies
            const finalSession = await page.createCDPSession();
            const { cookies: finalCookies } = await finalSession.send('Network.getAllCookies');
            await finalSession.detach();
            vlog(`Final CDP cookie count: ${finalCookies.length}`);
            if (verbose) {
              for (const c of finalCookies) {
                vlog(`  ALL: ${c.name} | domain=${c.domain} | path=${c.path} | secure=${c.secure} | expires=${c.expires} | valueLen=${(c.value||'').length}`);
              }
            }
            const loginHostname = urlObj.hostname;
            const baseDomain = loginHostname.split('.').slice(-2).join('.');
            const relevantDomains = [baseDomain, 'project1service.com', 'project1content.com'];
            vlog(`Filtering domains: ${relevantDomains.join(', ')}`);
            vlog(`Base domain: ${baseDomain}, hostname: ${loginHostname}`);

            const filtered = finalCookies.filter(c => {
              const domain = (c.domain || '').replace(/^\./, '');
              const matched = relevantDomains.some(rd => domain === rd || domain.endsWith('.' + rd));
              if (verbose && !matched) {
                vlog(`  SKIP: ${c.name}@${c.domain} (not in relevant domains)`);
              }
              return matched;
            });
            vlog(`Filtered to ${filtered.length} relevant cookies`);
            if (verbose) {
              for (const c of filtered) {
                vlog(`  KEEP: ${c.name} | domain=${c.domain} | path=${c.path} | valueLen=${(c.value||'').length}`);
              }
            }

            // Convert to Netscape format and save
            const lines = ['# Netscape HTTP Cookie File', '# Generated by videodl browser-login', ''];
            for (const c of filtered) {
              const domain = c.domain.startsWith('.') ? c.domain : '.' + c.domain;
              const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
              const cookiePath = c.path || '/';
              const secure = c.secure ? 'TRUE' : 'FALSE';
              const expiry = c.expires && c.expires > 0 ? Math.floor(c.expires).toString() : '0';
              lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiry}\t${c.name}\t${c.value}`);
            }

            // Merge with existing cookies — deduplicate by normalized domain+name+path
            const normalizeDomain = d => (d || '').replace(/^\./, '').toLowerCase();
            if (fs.existsSync(path.resolve(cookieFile))) {
              vlog(`Merging with existing cookie file: ${path.resolve(cookieFile)}`);
              try {
                const existingLines = fs.readFileSync(path.resolve(cookieFile), 'utf8').split('\n');
                const newKeys = new Set(filtered.map(c =>
                  `${normalizeDomain(c.domain)}|${c.name}|${c.path || '/'}`
                ));
                if (verbose) {
                  vlog(`New cookie keys:`);
                  for (const k of newKeys) vlog(`  ${k}`);
                }
                let mergedCount = 0, skippedCount = 0;
                for (const line of existingLines) {
                  if (line.startsWith('#') || !line.trim()) continue;
                  const parts = line.split('\t');
                  if (parts.length >= 7) {
                    const key = `${normalizeDomain(parts[0])}|${parts[5]}|${parts[2]}`;
                    if (!newKeys.has(key)) {
                      lines.push(line);
                      mergedCount++;
                      vlog(`  MERGE-KEEP: ${parts[5]}@${parts[0]} (key: ${key})`);
                    } else {
                      skippedCount++;
                      vlog(`  MERGE-SKIP (dup): ${parts[5]}@${parts[0]} (key: ${key})`);
                    }
                  }
                }
                vlog(`Merge: kept ${mergedCount} existing, skipped ${skippedCount} duplicates`);
              } catch (mergeErr) { vlog(`Merge error: ${mergeErr.message}`); }
            } else {
              vlog(`No existing cookie file at: ${path.resolve(cookieFile)}`);
            }

            // Compute final cookie header size for diagnostics
            if (verbose) {
              const finalCookieLines = lines.filter(l => !l.startsWith('#') && l.trim());
              const headerSize = finalCookieLines.map(l => {
                const p = l.split('\t');
                return p.length >= 7 ? `${p[5]}=${p[6]}` : '';
              }).join('; ').length;
              vlog(`Final cookie file: ${finalCookieLines.length} cookies, estimated Cookie header: ${headerSize} bytes`);
            }

            const cookieDir = path.dirname(path.resolve(cookieFile));
            if (!fs.existsSync(cookieDir)) fs.mkdirSync(cookieDir, { recursive: true });
            fs.writeFileSync(path.resolve(cookieFile), lines.join('\n') + '\n');
            vlog(`Cookie file written to: ${path.resolve(cookieFile)}`);

            console.log(chalk.green(`✓ Saved ${filtered.length} cookies to ${cookieFile}`));

            // Decode JWT for info
            const accessCookie = filtered.find(c => c.name === 'access_token_ma');
            if (accessCookie) {
              try {
                const payload = JSON.parse(Buffer.from(accessCookie.value.split('.')[1], 'base64url').toString());
                const roles = payload.realm_access?.roles || [];
                const expDate = new Date(payload.exp * 1000);
                console.log(chalk.gray(`  Token expires: ${expDate.toISOString()}`));
                console.log(chalk.gray(`  Roles: ${roles.join(', ')}`));
                if (payload.email) console.log(chalk.gray(`  Email: ${payload.email}`));
                const hasSubscription = roles.some(r =>
                  r.includes('subscriber') || r.includes('member') || r.includes('premium') || r.includes('paid')
                );
                if (!hasSubscription && roles.length <= 3) {
                  console.log(chalk.yellow('\n⚠ Warning: No subscription role detected in JWT.'));
                  console.log(chalk.yellow('  This account may only have access to trailers.'));
                  console.log(chalk.yellow('  Make sure you log in with a subscribed account.'));
                }
              } catch { /* ignore decode errors */ }
            }
            break;
          }
        }

        const elapsed = Math.round((Date.now() - start) / 1000);
        if (elapsed % 30 === 0 && elapsed > 0) {
          console.log(chalk.gray(`  Still waiting... (${elapsed}s / ${Math.round(timeout / 1000)}s)`));
        }

        await new Promise(r => setTimeout(r, pollInterval));
      }

      if (!authenticated) {
        console.error(chalk.red(`\n✗ Login timed out after ${Math.round(timeout / 1000)}s.`));
        console.error(chalk.gray('  Try again with a longer --timeout.'));
      }

      if (!waitForClose) {
        try { await browser.close(); } catch { try { browser.process()?.kill('SIGKILL'); } catch {} }
      }
    } catch (error) {
      console.error(chalk.red(`\n✗ Browser login failed: ${error.message}`));
      process.exit(1);
    }
  });

// Strip Node.js runtime flags that Commander doesn't understand.
// The SEA binary wrapper prints a warning suggesting --trace-warnings which
// users naturally try to pass, but it's a Node.js flag, not a CLI option.
const NODE_FLAGS = ['--trace-warnings', '--trace-deprecation', '--pending-deprecation'];
process.argv = process.argv.filter(a => !NODE_FLAGS.includes(a));

// If the first non-option argument looks like a URL (no known subcommand),
// treat it as a shorthand for "download <url>" so users can just run:
//   videodl "https://example.com/video"
// instead of:
//   videodl download "https://example.com/video"
const knownCommands = program.commands.map(c => c.name());
const args = process.argv.slice(2);
const firstArg = args.find(a => !a.startsWith('-'));
if (firstArg && !knownCommands.includes(firstArg) && /^https?:\/\//i.test(firstArg)) {
  process.argv.splice(2, 0, 'download');
}

// Parse command
if (process.argv[2] === SOLVE_SUBCOMMAND) {
  // Sandboxed challenge-solver child (src/solver-sandbox.js): started by this very
  // binary with Node's permission model on. It must not parse CLI options or touch
  // the filesystem — everything it needs arrives on stdin.
  import('./solver-host.js')
    .then(m => m.runSolverHost())
    .catch(err => { fs.writeSync(2, `solver host failed: ${err.message}\n`); process.exit(2); });
} else {
  program.parseAsync();
}
