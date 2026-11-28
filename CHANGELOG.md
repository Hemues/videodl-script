# Changelog

All notable changes to videodl-cli will be documented in this file.

## [2.0.150] - 2026-11-28

### Changed
- **Auto-generated tracks are translated as whole sentences.** YouTube's auto-generated captions are
  "rolling": every line appears twice with a 10 ms cue between, and lines break mid-sentence, so a
  line-by-line translation translated fragments (458 cues, wrong words). `unrollAutoCaptions()`
  rebuilds sentence cues first (new words = the last line of a cue, joined until sentence
  punctuation, 110 characters or 4 pieces; a line held on screen is capped at 7 s; `>>` becomes a
  dash). Measured on `brgAh-6YHdY` (16 min, English auto-generated): 164 sentence cues, 0 untranslated.
  Short context-free lines can still be mistranslated by the model ("Keep running").
- **A refused site translation is remembered for 3 hours** (a marker file in the temp dir, shared by
  every CLI process): with a local translator configured the CLI does not ask YouTube again for each
  video, it translates locally at once. Repeated requests are what keeps an address refused
  (yt-dlp issue 13831: only auto-translated tracks are affected; it can clear after minutes of quiet).

### Tests
- `tests/unit/subtitle-translate.test.mjs`: 7 passed (rolling-track rebuild added).

## [2.0.149] - 2026-11-28

### Added
- **Local subtitle translation.** When a site refuses a translated subtitle track (YouTube `&tlang=`,
  HTTP 429), the CLI translates a track that did download (the source of the refused translation,
  else English, else the first one) with a local Ollama model and embeds it under the wanted language,
  named "<Language> (machine translation)". Cue timings are never changed. Switched on by two
  environment variables, both required: `VIDEODL_TRANSLATE_URL` (Ollama base URL) and
  `VIDEODL_TRANSLATE_MODEL`. Lines the model skips are asked again (batches of 40, then 10, then 1);
  more than 20 % untranslated lines fails the track; a partial result and every failure are reported
  as download-json warnings. Measured on the reported video: 816 lines English to Hungarian in about
  4 minutes on an RTX 3090 with a 27B model, 0 lines left untranslated. `src/subtitle-translate.js`,
  `tests/unit/subtitle-translate.test.mjs` (`node --test`). `LESSONS-LEARNED.md #40`.
- `fetchRenderedPage(url, { cookies })` sets cookies in the headless browser before the page loads.

### Fixed
- **YouTube login mode answered 401 on every client.** The CLI sent the primary account's own id as
  `X-Goog-PageId` and as `context.user.onBehalfOfUser`; both belong to a secondary channel (delegated
  session) only. Now per yt-dlp 2026: the Authorization header has one part per cookie family
  (`SAPISIDHASH`, `SAPISID1PHASH`, `SAPISID3PHASH`) with the user session id in the hash (`_u`),
  `X-Goog-AuthUser` is the page's session index, and the delegated id is sent only when there is one.
- **A cookie session that YouTube has signed out is detected and said.** YouTube answers such cookies
  by sending `SID` / `LOGIN_INFO` back empty or `EXPIRED` with a date in the past. The CLI then sends
  no login headers, and download-json prints a warning ("Export the YouTube cookies again"). Before,
  the CLI tried the dead login on eight clients (eight 401s) and fell back with a log line only.
- The subtitle failure text no longer suggests that cookies fix a refused translation.

## [2.0.148] - 2026-11-28

### Fixed
- **Auto-translated subtitles come from the English track.** The translation source was the first
  translatable track in list order, so a Chinese video with an English track was translated to
  Hungarian from Chinese. `pickTranslateSource()` prefers a manual English track, then an
  auto-generated English one, then any manual track.
- **`--sub-translate` no longer drops the `--sub-lang` list.** Together with `--sub-lang` it adds one
  more language to that list (native track first, translation only when no native track exists);
  alone it still yields the single translated track.
- **A subtitle that is not downloaded is reported.** download-json now prints a `warning` event for
  every requested language that has no track and no possible translation, and for every track whose
  download failed (the downloader emits `subtitle-failed`). Before, both were silent for a caller.
- **A refused YouTube translation costs 6 s, not ~106 s.** Since 2026-11 YouTube answers every
  `&tlang=` request without a login session with HTTP 429 (measured 2026-11-28 on every InnerTube
  client, on the watch page's own caption URLs and with yt-dlp 2026.08.19; the native tracks answer
  200). A `&tlang=` URL gets two retries instead of six, and the warning names the refusal.
  `LESSONS-LEARNED.md #39`.

### Known limitation
- Hungarian subtitles for a video without a Hungarian track depend on YouTube's translation, which
  is refused without a login session. Whether YouTube cookies with a login make it work is NOT
  verified (the test with the owner's saved cookies was not run).

## [2.0.147] - 2026-11-28

### Fixed (CLI 2.0.147, 2026-11-28)
- **YouTube downloads work again.** Every YouTube download failed after the first chunk with
  `Request failed with status code 403`: the primary InnerTube client ANDROID_VR now needs a gvs
  PO token (yt-dlp's client table: "Since 2026.08.17, ALL formats ... are 403'd with version
  1.65.10"). Measured on 2026-11-28: its media URLs serve the first ~2 MB (a 1 MB range 206, a
  5 MB range 403, any 512 KB range past 50 MB 403), so the 1 KB extraction probe passed and the
  download failed. VISIONOS (yt-dlp's default JS-less client since 2026.08, client id 101, no
  JS player, no PO token) is now the primary client; ANDROID_VR moved to the last-resort group.
  The extraction probe also reads 64 KB from the middle of the stream, so a client that serves
  only the beginning is skipped instead of failing the download. Verified: the reported video
  (43:42, 818p AV1 + 12 audio languages) downloads in full, 65,554 frames at 25 fps = 2,622 s.
  `LESSONS-LEARNED.md #37`.
- **YouTube playlists list their videos again.** Playlist pages now put each item into a
  `lockupViewModel` directly under `itemSectionRenderer.contents` and the title into
  `header.pageHeaderRenderer.pageTitle`; the extractor knew neither and failed with "No videos
  found". The playlist error was then swallowed by an empty `catch`, so a `watch?v=...&list=...`
  URL silently downloaded only its one video and a bare `playlist?list=...` URL failed with
  "Could not extract video ID". Both layouts are read now (also on channel pages); a playlist
  failure on a watch URL prints a WARNING before the single-video fallback, and a bare playlist
  URL raises the real error. Verified: the reported playlist lists 30 videos, a channel page 30.
  `LESSONS-LEARNED.md #38`.

### Tests
- Smoke case `youtube-extract` now also downloads (`-f worst`, floor 3 MB, timeout 900 s). It is
  RED on 2.0.146 and GREEN on 2.0.147. `tests/smoke.py --source`: **11 passed, 0 failed**;
  `tests/rate-limit/run.sh`: GREEN.

## [2.0.146] - 2026-11-08

### Fixed (CLI 2.0.146, 2026-11-08)
- **Vimeo works again.** The player page (`player.vimeo.com/video/<id>`) now answers a plain request
  with a Cloudflare Turnstile page ("We couldn't verify the security of your connection", HTTP 401;
  `/config` 403). yt-dlp 2026.08.19 fails too: its `web` client needs a login, its `android` client
  only cached OAuth tokens. The extractor now falls back to the headless browser loader
  (`src/browser-page.js`, the pornhex mechanism) when the plain request gives no `playerConfig`, and
  reads `window.playerConfig` from the rendered page (2.5 s). The media URLs in it (progressive MP4,
  HLS, DASH) download with plain HTTP. Verified: `https://vimeo.com/1084537` extracts 6 formats and
  downloads in full (597 s). `LESSONS-LEARNED.md #35`.
- **HLS downloads with non-AAC audio no longer fail.** Every HLS ffmpeg command carried
  `-bsf:a aac_adtstoasc`, which ffmpeg refuses on AC-3, E-AC-3, MP3 or Opus audio ("Error initializing
  bitstream filter"), so such a download failed at the start. The flag is gone: the MP4 and Matroska
  muxers add the filter themselves when the audio is ADTS AAC (ffmpeg `movenc.c` /
  `matroskaenc.c` `check_bitstream`). Verified: Apple's fMP4 example (AC-3) downloads; an ADTS-AAC
  stream gives a byte-identical file to before (20,049,921 bytes). `LESSONS-LEARNED.md #36`.
- README / AGENTS no longer name the build host address and share path (line 3, added 2026-11-02;
  LESSONS #22 rule).

### Tests
- New smoke case `hls-non-aac-audio` (Apple's AC-3 fMP4 example, probe download); `vimeo-extract`
  gets a 180 s timeout. `tests/smoke.py --source`: **11 passed, 0 failed** - the first run without an
  optional failure since the Vimeo case was added.

## [2.0.145] - 2026-11-08

### Fixed (CLI 2.0.145, 2026-11-08)
- **Every HLS download now goes through the retry relay** (`src/rate-limit.js`), not only after a 429.
  Measured against a loopback server with transient faults on 2 of 10 segments: plain ffmpeg survived a
  single 500 or 404 (it reopens once when a reused connection fails) but a transfer cut halfway through a
  segment lost 2 s of video with exit 0 and a "full" duration (450 of 500 frames). The ffmpeg 8.1 source
  explains it: a segment that fails to open is retried `seg_max_retry` times at once (default 0) and then
  skipped, a segment whose read fails ends early, and the `reconnect*` options never reach segment
  requests. The relay now, per playlist / key / segment request:
  - waits out 429 / 503 (`Retry-After`, 10 waits),
  - retries any other HTTP error or network fault 5 times with a 1-2-4-8-16 s backoff
    (yt-dlp's own HLS downloader retries a fragment 10 times, with no wait by default),
  - **resumes a cut transfer from the exact byte** with a Range request (8 resumes; a host that ignores
    Range is handled by skipping the bytes already sent), with a 60 s idle timeout,
  - keeps connections alive (without that every segment paid a TLS handshake: 23 s instead of 5 s for a
    635 s public stream; with it relay and plain ffmpeg are equal in time and byte-identical in output).
  A request it gives up on fails the job (`HLS download incomplete: …`) instead of saving a shorter video.
- New environment variables: `VIDEODL_HLS_SKIP_UNAVAILABLE=1` finishes the job with a warning when a
  segment never arrives (yt-dlp's default behaviour); `VIDEODL_HLS_RELAY=0` restores plain ffmpeg (a
  429/503 in its output still restarts the job through the relay).
- `tests/rate-limit/run.sh` checks ALL 500 video frames instead of the duration (a file with a 2 s gap
  still reports 20.04 s) and has four new cases: a 500 and a 404 on two segments, a transfer cut halfway,
  and the relay switched off. `LESSONS-LEARNED.md #34`.

## [2.0.144] - 2026-11-08

### Fixed (CLI 2.0.144, 2026-11-08)
- **HTTP 429 / 503 is waited out on every site and every download path**, not only in the chunked
  path of 2.0.143. New module `src/rate-limit.js` (`withRateLimitRetry`, `retryAfterSeconds`,
  `startHlsRelay`):
  - Node downloads (`_downloadStream`, `_downloadDirect`: direct files, video + audio pairs): a
    429/503 on the first request is waited out (`Retry-After`, capped at 120 s, backoff 5·2^n s
    when absent) and the request repeated, up to 6 times. An inner loop that already gave up
    (`_rangeToFile`) marks its error so it is not retried twice.
  - **HLS downloads (ffmpeg):** ffmpeg skips a segment that answers 429 and still exits 0 - a
    silently truncated video (measured with ffmpeg 8.1: 4.3 s of a 20 s stream, exit 0; neither
    `-seg_max_retry` nor `-reconnect_on_http_error` helps, the first retries at once and the second
    does not reach segment requests). videodl now stops ffmpeg at the first 429/503 in its output
    and restarts the download through a loopback relay (127.0.0.1, random path token, only the
    URLs of this download): the relay fetches every playlist, key and segment itself with the
    download's headers and cookies, waits out each 429/503 and hands ffmpeg only complete answers.
    A request the relay finally gives up on fails the download ("HLS download incomplete")
    instead of producing a shorter file. Hosts that never rate-limit keep the old path unchanged.
- New acceptance test `tests/rate-limit/run.sh` (loopback server that answers 429 + Retry-After;
  six cases: HLS limit on the playlist, on a segment, long waits, direct MP4, control, a lost
  segment). `LESSONS-LEARNED.md #33`.

## [2.0.143] - 2026-11-08

### Fixed (CLI 2.0.143, 2026-11-08)
- **Chunked downloads no longer fail on a per-minute request limit (HTTP 429).** Chunked mode makes one
  request per 10 MB. The pornhex media host allows 60 requests per minute (`x-ratelimit-limit: 60`,
  429 with `Retry-After: 13`), so every file above ~600 MB failed with "Request failed with status
  code 429" (the 1080p of a 31-minute video: two failed attempts in the container on 2026-11-08).
  Every range request now goes through `_rangeToFile()` in `downloader.js`: on 429 or 503 it waits
  `Retry-After` (capped at 120 s; exponential backoff when absent), cuts the file back to the chunk
  start, and retries (6 attempts). After the first rate limit the throttle path fetches the rest with
  ONE continuous request, so nothing further counts against the limit. The 403 bounded-Range path
  keeps its 10 MB chunks and gets the same retry. Verified: the 1080p file (707 MB, duration equal to
  the page) downloads in full. `LESSONS-LEARNED.md #32`.

## [2.0.142] - 2026-11-08

### Added (CLI 2.0.142, 2026-11-08)
- **Pornhex extractor** (`src/extractors/pornhex.js`): pornhex.com and its language
  subdomains (`hu.pornhex.com/video/<slug>`). Progressive MP4 in 480p, 720p and 1080p
  from the player's `videoSources` list (`src + ?h=<token>`), title from `og:title`,
  duration from `data-dur`. Verified 2026-11-08: a 31-minute video downloaded in full
  (480p, H.264/AAC, duration equal to the page's).
- **Browser page loader** (`src/browser-page.js`): loads a page in a locally installed
  Chrome, Chromium or Edge (headless, throw-away profile, DevTools protocol over Node's
  built-in WebSocket, no new dependency) for sites whose every page sits behind a
  Cloudflare managed challenge. New environment variables `VIDEODL_BROWSER` (browser
  executable) and `VIDEODL_BROWSER_NO_SANDBOX=1`. The container image installs
  Fedora's `chromium` for it. `LESSONS-LEARNED.md #31`.

## [2.0.139] - 2026-10-03

(`package.json` 2.0.139; this block was headed `[Unreleased]` until the 2026-10-13 docs audit. No `v2.0.139` git tag exists.)

### Fixed (CLI 2.0.139, 2026-10-03)
- **PornHub: "Found 0 formats" / HLS `410 Gone`.** PornHub now hands out its HLS
  master playlists on one of two CDNs per page load: `ev-h.phncdn.com`
  (`validfrom/hash`, works) or `hv-h.phncdn.com` (`h/e/f`, behind Cloudflare, answers
  `410 Gone` to non-browser clients — retrying the same URL never helps). The mp4
  fallback (`/video/get_media`) silently returned `[]` because the extractor did not
  keep the watch page's session cookies. The extractor now uses one cookie jar for the
  page, HLS and `get_media` requests, so the progressive mp4s (240p–1080p) are always
  found; HLS is still preferred at equal height when its CDN answers. mp4 formats have
  their own `format_id` (`1080p-mp4`), and `canHandle()` matches the hostname
  (`hostMatches`). `LESSONS-LEARNED.md #19`.

### Security
Fixes for the findings in `REVIEW-2026-09-13.md` (all items verified with the new
`tests/smoke.py` gate before release):
- **HLS: `file:` removed from ffmpeg's protocol whitelist** (`downloader.js`). A remote
  playlist could otherwise reference `file:///…` segments and make ffmpeg read local
  files — in the container `/config` holds every user's secrets (CVE-2016-1897/1898
  class). Filtered/relative playlists are now passed to ffmpeg as **in-memory `data:`
  URIs** (`hlsPlaylistToDataUri`, all references absolutised), so no temp playlist is
  written to the download folder either. `-allowed_extensions ALL` stays (needed for
  obfuscated segment names) — it was only dangerous combined with `file`.
- **`-o` output filename confined to the download directory** and **`%(title)s`,
  `%(ext)s`, `%(id)s`, `%(extractor)s`, `%(quality)s` templates now expanded**
  (`resolveOutputFilename` in `cli.js`, used by `download` and `download-json` incl.
  playlist entries). Before: `-o ../x` escaped the directory (CWE-22) and the container's
  `custom_name_prefix` downloads were saved literally as `prefix.%(title)s.%(ext)s`.
- **YouTube challenge solver runs in a sandboxed child process** (`solver-sandbox.js`,
  `solver-host.js`, hidden `__solve` subcommand). The solver executes YouTube's player
  JavaScript; it now runs in a child of the same binary started with Node's permission
  model (`--permission`: no fs, no child_process, no workers), fed via stdin. Verified
  live that the SEA honours `NODE_OPTIONS=--permission`. Debug escape hatch:
  `VIDEODL_SOLVER_UNSANDBOXED=1` (loud warning, never automatic).
- **SSRF guard** (`url-guard.js`): URLs pointing at loopback / RFC1918 / link-local /
  CGNAT / multicast / reserved ranges, `localhost`/`*.local`/`*.internal`, non-http(s)
  schemes, and hostnames resolving to such addresses are refused — for the input URL,
  every media/fallback/audio URL, and every redirect (`got` `beforeRedirect` hook).
  Opt-out for legitimate LAN use: `--allow-private-urls` or `VIDEODL_ALLOW_PRIVATE_URLS=1`.
- **yt-dlp fallback no longer disables TLS verification.** `--no-check-certificates` was
  hard-coded for the 1000+-site path (cookies included); it is now only passed when the
  user explicitly runs with `--no-ssl-verify`.
- **Header injection**: `-H` values and extractor headers are stripped of CR/LF before
  being CRLF-joined into ffmpeg's `-headers`.
- **HTML-as-video root cause**: the direct download path now rejects a `text/html`
  response instead of saving the page as media (the container's after-the-fact guard
  stays as belt-and-braces).

### Changed
- **Reproducible, integrity-checked builds.** `package-lock.json` is committed and
  `compile.sh` uses `npm ci`; Node.js (v22.22.2) and BtbN ffmpeg
  (`autobuild-2026-09-12-13-12`) are pinned with sha256 in `build-pins.json` and every
  archive is verified before use — the build host's own Node is no longer what ships.
  The vendored challenge solver is pinned to `yt-dlp/ejs 0.8.0` in
  `src/vendor/ejs.lock.json` (sha256-checked by `compile.sh`); the file itself was
  normalised to LF so it hashes identically to the upstream asset.
- **ffmpeg pinned to the BtbN *release-branch* build (`n8.1.2`), not `master`.** The
  first pinned master snapshot (`N-126523`, 2026-09-12, shipped in the superseded
  2.0.136) silently truncated byte-range HLS downloads to the first segment with exit
  code 0; `tests/smoke.py` caught it on the candidate container (`LESSONS-LEARNED.md
  #18`, item 8). The probe now enforces a per-case `minProbeBytes`.
- **System ffmpeg is found without `which`.** `ffmpeg-helper.js` probed PATH by
  spawning `which`, which fedora-minimal (the container base) does not ship — so inside
  the container the RPM Fusion ffmpeg was invisible and the embedded copy was always
  extracted. PATH is now scanned in-process; a system ffmpeg on PATH is preferred and
  the embedded one is the fallback, as documented.
- **Multi-target release builds** (`build.mjs --targets=all`, default for `compile.sh`):
  `linux-x64`, `linux-arm64`, `win-x64` (plain + ffmpeg-embedded each) and `win-x86`
  (plain only — no 32-bit ffmpeg or CycleTLS helper exist upstream). All cross-built
  from the Linux host with postject; V8 code cache is only enabled for the host's own
  target. Every release now ships `SHA256SUMS`, which the container build verifies.
- `canHandle()` for IndaPlay/IndaEvents matches the **hostname** (new `hostMatches()`
  helper in `base.js`) instead of a substring anywhere in the URL; IndaPlay no longer
  guesses a non-existent `…/<uuid>/master.m3u8` fallback and does not fetch the same
  portal page twice while resolving a slug.
- yt-dlp fallback: removed the mis-parenthesised format filter that kept only
  `videoplayback` URLs (it fell through to "everything" by accident).
- `npm test` now runs `tests/smoke.py --source`.
- **Home-lab specifics removed from this (public) repository.** Host addresses, share
  paths, user names/uids, the updater script path and similar details are gone from the
  docs and scripts; `update-from-upstream.sh` and its systemd unit now read them from a
  private `/etc/videodl-upstream.env` (template in `contrib/systemd/`). `.gitignore`
  blocks that file and `local/` / `LOCAL-*.md` notes. (Earlier commits still contain
  the old text — see the release notes for the history-rewrite option.)

### Added
- **`tests/smoke.py` + `tests/smoke-urls.json`** — the acceptance gate. Runs fixed
  public cases through the *public CLI entry point* of the artefact under test
  (`--source`, `--binary`, `--image` via `podman run`, `--deployed` via `podman exec`):
  extraction + expected extractor + minimum formats, a smallest-format download with a
  media-header check, SSRF and `-o` traversal negative tests, and a sandbox probe that
  must get `ERR_ACCESS_DENIED` from the solver child. Non-optional failures exit 1.
- **`update-from-upstream.sh`** — the yt-dlp update checker/pipeline (`check` / `run`
  / `status`). Detects new yt-dlp (PyPI) and yt-dlp/ejs releases, verifies yt-dlp's
  signed `SHA2-256SUMS`, pins + hash-locks the container's `requirements.txt`, vendors
  a new solver, recompiles all CLI targets, builds a **candidate** container
  (`:candidate`, never `:latest`), runs the smoke gate on it, and only then promotes,
  pushes (`:latest` + `:vX.Y.Z`), releases, deploys and re-verifies the deployed
  container — rolling back to the previous versioned image if that fails. The InnerTube
  client table is diffed and reported only (human decision). `contrib/systemd/` holds a
  weekly timer (Sunday 04:00). Documented in `UPDATE-FROM-YTDLP.md`.
- **Synced the InnerTube client table with yt-dlp (2026-07-19).** Refreshed
  `clientVersion`s: `TVHTML5` → 7.20260707.07.00, `WEB_EMBEDDED_PLAYER` →
  2.20260708.00.00, `WEB_CREATOR` → 1.20260708.06.00, `IOS` → 21.26.4
  (+ osVersion/userAgent), `WEB` → 2.20260708.00.00, `MWEB` → 2.20260708.05.00.
  `ANDROID_VR` stays pinned at 1.65.10 (>1.65 returns SABR-only). Done via
  `update-from-ytdlp.sh check`.

### Added
- **IndaPlay extractor (`indaplay.hu`, `cms.indaplay.hu`) + IndaEvents extractor
  (`indaevents.hu`).** IndaEvents is the Indamedia/DisplayNOW event platform behind
  the "IndaEvents" mobile app (AI Summit Budapest, Automotive Summit, Money Talks,
  Media Regatta, The Shift, DOGZ Fesztivál, Femina Klub, …). Event pages at
  `/e/<event>` host no video themselves — they embed **IndaPlay**, which turned out
  to be a **PeerTube instance** (`cms.indaplay.hu`) behind a Next.js portal.
  `indaplay.js` prefers the PeerTube API (`/api/v1/videos/<uuid>`), yielding a
  progressive fMP4 *and* an HLS variant per resolution (1080p/720p/360p observed),
  plus title, description, duration, uploader and thumbnail; `indaevents.js` finds
  the event page's embed and delegates to IndaPlay or to the YouTube extractor,
  returning a playlist when an event page carries several recordings.
  Also handles `/hu/csatornak/<channel>` as a playlist — e.g. the whole
  `indaevents` channel (47 recordings) in one URL. Streams are **plain,
  un-tokenized HLS with no DRM** (`downloadEnabled` is true on the instance).
  Four live traps are worked around, each verified: the API returns URLs as
  `http://cms.indaplay.hu:443/…` (http glued to the https port) and every URL is
  normalized; a portal page carries *many* videos (31 on a watch page, 514 on the
  home page) and the wanted one is **not** first, so the slug is matched exactly;
  `/embed/<channel>/<id>` returns **HTTP 500** for some videos that are otherwise
  fine, so slug resolution falls through to the channel listing and then instance
  search; and `indaplay.hu/<channel>/<slug>` answers **200** while rendering the
  Next.js `notfound` segment (a soft 404). See `LESSONS-LEARNED.md #17`.
- **DRM detection (`src/drm-detect.js`).** HLS/DASH manifests are scanned for
  Widevine, PlayReady, FairPlay, generic CENC and DRM `SAMPLE-AES` before a
  download starts; a DRM stream now stops with a clear `🔒 DRM-protected:
  <systems>` message (CLI) / `{drm:true, drmSystems:[…]}` (download-json, for the
  web UI) instead of a cryptic ffmpeg failure. **Detection only — videodl never
  circumvents DRM** (no CDM, no keys, no decryption). Ordinary HLS **AES-128**
  (standard, downloadable encryption) is deliberately *not* flagged. Wired into
  `downloader.download()` as a manifest pre-flight (`_precheckManifestDrm`, which
  also peeks at the first variant of an HLS master); resilient — a failed
  manifest fetch does not block the normal path. Verified: 8/8 unit cases + the
  Shaka/Axinom Widevine+PlayReady test vectors blocked, clear Mux/Apple streams
  pass. See `LESSONS-LEARNED.md #16`.
- **Vtbe extractor (`vtbe.to`) + JustSwallows extractor (`justswallows.live`).**
  `justswallows.live` is a WordPress/RetroTube site that hosts no video itself —
  each post embeds `vtbe.to` (exposed via the `itemprop="embedURL"` meta and the
  player iframe's `data-lazy-src`). The new **JustSwallows** extractor reads the
  clean `og:title`, locates the embed, and delegates to the new reusable **Vtbe**
  host extractor. Vtbe parses the embed's plain JWPlayer `setup({sources:[…]})`
  block → HLS `master.m3u8` on the `*.vtube.network` CDN → per-quality formats
  (parsed from the `#EXT-X-STREAM-INF` variants; falls back to an "auto" HLS
  format, and also handles direct `.mp4` sources). Because Vtbe is a standalone
  host extractor, any other tube site embedding vtbe.to can reuse it. Verified
  end-to-end: extract → correct 720p HLS variant → live VOD media playlist with
  real `.ts` segments (extraction + manifest resolution confirmed locally).
- **HentaiHaven extractor (`hentaihaven.xxx`).** New native extractor for the
  site's WordPress "player-logic" plugin: watch page → `player.php` iframe →
  `x-secure-token` meta (decoded with ROT13 + base64 ×3) → POST `api.php`
  (`zarat_get_data_player_ajax`) → HLS master playlist, parsed into per-quality
  variants (480p/720p/1080p). Verified end-to-end (full 720p episode → valid MP4).
  - The site fronts `/watch/` and the player endpoints with a Cloudflare
    **managed challenge** that fingerprints the TLS client: Node's TLS
    (got/fetch) gets a `403 "Just a moment…"` and cycletls' utls handshake is
    rejected outright, but system `curl` passes — so the extractor makes its
    requests through a `curl` subprocess (present in the container, on Windows
    10+, macOS, and Linux, alongside the existing ffmpeg/yt-dlp deps).
- **hentaigem.com support (via the generic KVS engine).** Added `hentaigem.com`
  to the KVS extractor's domain list — the site is standard Kernel Video Sharing
  (`kt_player` + `flashvars` + `license_code`) with no Cloudflare challenge, so
  the existing engine handles it (flashvars parse → license-code unscramble →
  `get_file` URL). Verified end-to-end (extract + download real H.264/AAC video).
- **`update-from-ytdlp.sh` + `UPDATE-FROM-YTDLP.md`** — repeatable process to
  re-sync the YouTube client table from yt-dlp and ship it end-to-end (rebuild
  CLI → publish → embed in videodl-container → deploy → verify). `check` mode
  diffs yt-dlp's live `INNERTUBE_CLIENTS` against ours; `ship` runs the pipeline.

### Fixed
- **HLS: accept segments with obfuscated file extensions.** The shared HLS
  downloader now passes `-allowed_extensions ALL` to ffmpeg (universally
  supported) and, when the ffmpeg build supports it (7.1+), `-extension_picky 0`.
  Sites such as HentaiHaven name their TS/fMP4 fragments `.html`/`.txt`, which
  ffmpeg 7.1+ otherwise rejects (`… extension … mismatches allowed extensions`),
  aborting the mux. Support for `-extension_picky` is probed once and cached, so
  older ffmpeg builds are unaffected.

### Docs
- Rewrote `YOUTUBE-LIMITATIONS.md` to reflect current reality (downloads work to
  2160p; real limitation is age-restricted/token-gated needing a gvs PO token,
  deferred — see `LESSONS-LEARNED.md #14`).

## [2.0.121] - 2026-07-05

### Fixed
- **YouTube 403 (CDN media rejection) — InnerTube client table realigned with yt-dlp.**
  Downloads intermittently failed with `HTTP 403 Forbidden` on `*.googlevideo.com`
  media URLs. Root causes: (1) the `IOS` client now *requires* a `gvs` PO token
  (its `c=IOS` media URLs 403 without one), yet it was near the front of the
  rotation; (2) `ANDROID_VR` was pinned to `1.71.26`, but client versions `> 1.65`
  return **SABR-only** responses (no plain `url`) which we cannot download, so it
  yielded no usable formats and was skipped; (3) dead clients `TV_EMBEDDED` and
  `MEDIA_CONNECT` (removed upstream) were still being tried.
- **Fix:** `ANDROID_VR` is now the **primary** client, pinned to `1.65.10`
  (no PO token, no player-JS, direct DASH/HTTPS URLs up to 2160p), followed by the
  other no-token clients (`TV`, `WEB_EMBEDDED`) and the authenticated `WEB_CREATOR`.
  The `gvs`-PO-token-required clients (`IOS`, `WEB`, `MWEB`) are demoted to last
  resort. Dead clients removed; remaining client versions refreshed to 2026-01.
  Verified: previously-failing videos now extract first-try with the full quality
  ladder and pass the CDN probe. (gvs PO-token *minting* — for age-restricted /
  token-gated content — is tracked separately.)

## [2.0.112] - 2026-05-10

### Added
- **Skool extractor — community post pages now supported** — URLs of the form
  `skool.com/<community>/<post-slug>` are accepted alongside the existing
  classroom lesson URLs.  Posts that embed a Mux video are downloaded as HLS
  with the post title taken from `pageProps.postTree.post.metadata.title`.
  Example: `skool.com/eos-club-4176/klubhetvege-majus-10-vasarnap-delutan` →
  `"Klubhétvége Május 10 vasárnap délután"`.
  The previous "only classroom URLs supported" hard error has been removed.

  Note: tag `v2.0.111` had already been published for the v2.0.110 code; this
  release skips that number to avoid a tag collision.

## [2.0.110] - 2026-05-10

### Fixed
- **Skool extractor — classroom name now included in title** — The lesson title
  breadcrumb now starts from the course root (classroom name) and goes all the
  way down to the lesson, joined with ` - `.
  Examples after fix:
  - `classroom/d75e54b9` lesson → `"Moziterem - 2018-as Mesterkurzus novemberi modul összefoglaló"`
  - `classroom/ff51c754` lesson → `"Életed alapjai - Mire alapozhatod a jövőd?"`
  - `classroom/4fd35d76` top-level → `"Leader-Follow Modell - LFM Bevezető előadás"`
  - `classroom/4fd35d76` nested → `"Leader-Follow Modell - Katasztrófapontok - 1. Találkozás - Bemutatkozás"`

## [2.0.108] - 2026-05-10

### Fixed
- **Skool extractor — lesson title now uses section breadcrumb** — Previously
  the extractor took `course.children[0].course.metadata.title`, which is just
  the first top-level entry in the classroom (e.g. always "LFM Bevezető
  előadás"), so any lesson nested under a section returned the wrong title.
  The extractor now reads `pageProps.selectedModule` (the active lesson id),
  walks the full course tree to find that lesson, and builds the title as
  `"<section> - <lesson>"` (joining intermediate sections with ` - `, dropping
  the course-root title).  Forward slashes inside titles are converted to
  ` - ` so the downstream filename sanitizer doesn't strip them.
  Example: lesson "1. Találkozás / Bemutatkozás" inside section
  "Katasztrófapontok" now resolves to
  `"Katasztrófapontok - 1. Találkozás - Bemutatkozás"`.

## [2.0.106] - 2026-05-10

### Fixed
- **Skool extractor — Mux 403 Forbidden** — Mux signed playback URLs use a
  Referrer-domain restriction (Skool's `playback_restriction_id`).  Without a
  matching `Referer` header ffmpeg got HTTP 403.  The extractor now attaches
  `Referer: https://www.skool.com/`, `Origin: https://www.skool.com` and a
  browser-like `User-Agent` to the format object so the downloader forwards
  them to ffmpeg via the `-headers` option.  Verified with curl: without
  `Referer` → 403; with `Referer` → 200.

## [2.0.104] - 2026-05-09

### Fixed
- **Skool extractor — Mux video support** — Skool lessons use a Mux-hosted HLS
  video (`pageProps.video`), not a YouTube attachment. The extractor now parses
  the `__NEXT_DATA__` JSON blob (SSR data) directly instead of scraping HTML
  text, finds the Mux `playbackId` and short-lived `playbackToken`, and builds a
  signed HLS URL (`https://stream.mux.com/<playbackId>.m3u8?token=<jwt>`).
  Falls back to a YouTube URL in the lesson content if no Mux video is present.
- **Skool extractor — correct title** — Title is now read from
  `pageProps.course.children[0].course.metadata.title` (clean lesson name with
  no site-suffix), with a fallback to `pageProps.settings.pageTitle` and the
  `<title>` HTML tag.  Previously the `<title>` tag returned "EOS Club" when the
  page was fetched without valid session cookies.
- **Extension cookie capture** — `chrome.cookies.getAll({url})` is now used
  instead of `{domain: hostname}`, so parent-domain cookies (e.g. `client_id`
  set for `.skool.com`) are forwarded correctly to the server, enabling
  authenticated page fetches that return the real lesson title and video.

## [2.0.101] - 2026-05-09

### Added
- **Skool classroom extractor** — new extractor for skool.com classroom pages.
  It parses the attached lesson video URL from the classroom metadata, delegates
  format extraction to the YouTube extractor, and preserves the Skool lesson
  title when an authenticated session cookie is available.

### Fixed
- **Skool attachment handoff** — classroom lessons now resolve to the attached
  YouTube stream instead of stopping at the Skool page shell.

## [2.0.97] - 2026-05-03

### Fixed
- **Eporner extractor rewrite** — replaced dload-link scraping with the proper
  XHR video API. The old approach used `/dload/` redirect links which require
  login for 1080p, resulting in a ~29 KB HTML login page saved as the video.
  The new approach extracts `EP.video.player.hash`, computes the encoded hash
  (hex→base36), and calls `/xhr/video/{vid}` with cookies to obtain direct CDN
  MP4 URLs for all qualities (240p–1080p) plus an HLS adaptive playlist.
- **Eporner title cleanup** — strip " - EPORNER" suffix from extracted titles.

## [2.0.96] - 2026-04-28

### Added
- **StreamIMDb extractor** — new extractor for streamimdb.ru / VidAPI / VaPlayer
  embed sites. Extracts HLS streams via the streamdata API and parses the master
  playlist into quality variants (270p, 540p, 1080p, etc.).
- **OpenSubtitles integration** — the StreamIMDb extractor searches OpenSubtitles
  for Hungarian and English subtitles by IMDB ID and includes them for download.
- **Gzip subtitle decompression** — `_downloadSubtitle()` now detects and
  decompresses gzip-compressed subtitle files (used by OpenSubtitles download
  links) before saving.

## [2.0.93] - 2026-04-28

### Added
- **Subtitle support for UncensoredHentai** — the extractor now parses
  JW Player caption tracks from the nhplayer.com player response and
  returns them as subtitle entries. English SRT subtitles (hosted on
  cdn.htstreaming.com) are automatically detected and included.
- **Subtitle embedding for CF-protected and direct downloads** — subtitle
  tracks are now downloaded and embedded via ffmpeg after Cloudflare TLS-
  impersonation downloads and regular single-file direct downloads. Previously
  subtitles were only embedded during DASH merge and HLS post-processing.

## [2.0.91] - 2026-04-27

### Fixed
- **UncensoredHentai extractor** — fixed three bugs that broke extraction
  from nhplayer.com-backed sites:
  1. **Cookie jar** — added PHPSESSID persistence across all requests so
     that `player-core-v2.php` returns actual JS instead of an empty IIFE.
  2. **URL construction** — fixed missing `/` when building the player-core
     URL from a relative path (caused DNS lookup failure).
  3. **Challenge extraction** — the player HTML contains two hidden divs:
     the first uses static selectors (`data-v`, `data-challenge`, etc.) as
     a honeypot/decoy; the real challenge values live in a second div with
     randomized DOM IDs and data-attribute names. The extractor now parses
     the player-core JS to discover which element IDs and attributes it
     references, then reads the correct values from the HTML. This fixes
     the 403 Forbidden error from `get-video-url-v2.php`.

## [2.0.87] - 2026-04-25

### Added
- **Chapter embedding** — YouTube chapter markers (timestamps in the video
  description) are now automatically extracted and embedded into the output
  file as proper chapter metadata. Works with both the native YouTube
  extractor (parses timestamps from description + `engagementPanels` page
  data) and the yt-dlp fallback extractor (passes through yt-dlp's
  `chapters` JSON field). Chapters are written as an ffmetadata file and
  merged via ffmpeg's `-map_chapters` flag during both DASH and HLS merges.
  Videos without chapter timestamps are unaffected.

### Changed
- **Subtitle disposition defaults to non-display** — when the backend
  requests subtitles with `subtitle_language=none`, EN+HU subtitles are
  still downloaded and embedded but their ffmpeg disposition flag is set to
  `default=0` so they don't auto-play in media players. Users can still
  manually enable them.

### Fixed
- **All subtitle tracks preserved during disposition fix** — the ffmpeg
  post-processing step that sets `disposition:s 0` now uses `-map 0` to
  copy all streams, fixing a bug where only the first subtitle track
  survived (e.g., Hungarian was silently dropped, leaving only English).

## [2.0.68] - 2026-04-23

### Fixed
- **Playlist URLs no longer crash with `Cannot read properties of undefined (reading 'some')`.**
  When the user passes a YouTube playlist / channel URL (e.g.
  `youtube.com/watch?v=...&list=...`) to the default `download`
  command, the CLI now detects `_type === 'playlist'` and
  iterates each entry, re-invoking itself for every video. A
  sanitized playlist title is used as the output subdirectory.
  Previously the command assumed `videoInfo.formats` was always
  defined and crashed on playlist objects.
- Guarded the Premium-format detection path with
  `(videoInfo.formats || []).some(...)` so future extractors that
  return entry-style results without a `formats` array no longer
  throw.

## [2.0.66] - 2026-04-23

### Changed
- **Default `-f, --format` is now `best`** (was `default`, which preferred
  720p and only fell back to best). When no `-f` flag is provided, the
  CLI now downloads the highest-quality video the site offers. Pass
  `-f 720p` (or similar) to opt into a specific resolution.

## [2.0.63] - 2026-04-23

### Changed
- **Default subtitle fallback now includes auto-translate** as step 3 in
  the chain, matching what YouTube's web UI offers via
  *Feliratok → Automatikus fordítás*. Per-language order:
  1. Official / manually authored track.
  2. Auto-generated (ASR) track.
  3. YouTube auto-translate (only if the language appears in the video's
     `translationLanguages` list).
  4. Skip.
  So for a video with an English official caption and Hungarian only in
  the auto-translate list, both `en` and `hu` are now downloaded and
  embedded by default.

### Fixed
- **Subtitle downloads now forward cookies + browser-like headers**
  (User-Agent, Referer, Origin, `Accept-Language: en-US,en;q=0.9,hu;q=0.8`).
  YouTube's `&tlang=` auto-translate endpoint previously returned
  `HTTP 429 Too Many Requests` for unauthenticated requests, silently
  dropping the translated track. With forwarded cookies (from
  `--cookies`) the translate URL succeeds; even without cookies the
  added headers plus request pacing sharply reduce 429s.
- Missing `cookies` parameter plumbed through to `_downloadSubtitle`
  and `_embedSubtitlesHLS`.

## [2.0.62] - 2026-04-23

### Changed
- **Strict per-language fallback (then reverted in 2.0.63):**
  official / manual → auto-generated (ASR) → skip. Auto-translation
  was temporarily off the default path because YouTube's `&tlang=`
  endpoint returned `HTTP 429` for anonymous requests; see 2.0.63 for
  the proper cookie-based fix.
- Display-name-based matching: a caption track whose `name` contains
  "Magyar" (or "Hungarian") now counts as `hu`, and any name containing
  "English" counts as `en`. This supplements the existing ISO-code and
  alias matching (`hu`, `hu-HU`, `hun` → `hu`; `en`, `en-US`, `eng`, … → `en`).

### Fixed
- Subtitle downloads now pace requests (400 ms between files) and use an
  exponential-backoff retry with up to 6 attempts, honouring `Retry-After`
  when the server sends one. This avoids sporadic `HTTP 429` errors on
  videos with many subtitle tracks.

## [2.0.59] - 2026-04-23

## [2.0.58] - 2026-04-23

### Changed
- **Default subtitle languages: English + Hungarian.** The CLI no longer
  downloads every detected subtitle by default.
- `--sub-lang` now accepts a comma-separated list: `--sub-lang en,hu,de`.
- `--sub-lang all` still downloads every detected track and, unless
  `--no-sub-translate-missing` is passed, fills every translation
  language that is not already present.
- Language matching is alias-aware: `en-US`, `en-GB`, `eng` all count as
  English; `hu-HU`, `hun` count as Hungarian.

## [2.0.57] - 2026-04-23

(version bump only — no CLI release; v2.0.57 tag belongs to videodl-container)

## [2.0.56] - 2026-04-23

### Changed
- **Subtitles: manual + auto-generated downloaded by default.** The default
  subtitle behaviour now matches running yt-dlp with both `--write-subs` AND
  `--write-auto-subs --sub-langs "all"` in a single command. Every detected
  subtitle track — manual and auto-generated — is fetched and embedded into
  the output container (`.mkv` / `.mp4`) using the source's native language
  code (e.g. `eng`, `hun`).
- **Per-language preference: manual wins over auto-generated.** When a
  language is available both as a manually authored track and as an
  auto-generated (ASR) one, only the manual track is downloaded. Languages
  that exist only as auto-generated tracks (common for Hungarian etc.) are
  still included.
- **Override flag: `--no-subtitles`.** Disables all subtitle downloads and
  embedding. `--no-subtitle` is kept as an alias for backward compatibility.
- `src/extractors/youtube.js` — `_getCaptionsFromApi` now de-duplicates
  caption tracks with manual preference instead of silently letting the
  last track in the YouTube API response overwrite earlier ones.
- `src/extractors/ytdlp.js` — `_parseSubtitles` now also consumes
  `automatic_captions` from the yt-dlp JSON output so auto-generated
  tracks are included for every site that goes through the yt-dlp fallback.
- `src/cli.js` — five duplicated subtitle-resolution blocks are now
  delegated to a single `resolveSubtitleDownloads()` helper.

## [2.0.52] - 2026-04-17

### Fixed
- AShemaleTube extractor now supports the new `playerConfig.sources.hlsAuto` embed format.
  - Parses the HLS master playlist URL from `playerConfig`.
  - Preserves the legacy `var sources = [...]` fallback for older embed pages.
  - Adds renditions from the `/multi=WxH:key,.../` segment as explicit HLS quality entries.

## [2.0.30] - 2026-03-21

### Added
- **yt-dlp fallback extractor** — when no native extractor matches a URL, videodl-cli now
  automatically delegates to `yt-dlp` (if installed) for metadata extraction and format selection
  - Adds support for **1000+ additional sites** that yt-dlp covers
  - Native extractors always take priority (faster, no external dependency)
  - yt-dlp metadata (formats, subtitles, thumbnails) normalized to videodl-cli's internal format
  - Supports cookies pass-through and HTTP headers from yt-dlp format info
  - Graceful degradation: if yt-dlp is not on PATH, the extractor silently skips
  - Registered just before DirectExtractor in the extractor chain
- Updated EXTRACTORS.md with full 36-extractor list plus yt-dlp fallback documentation

## [2.0.10] - 2026-07-17

### Fixed
- **Title truncation on apostrophes**: Titles containing apostrophes (e.g. "I'm so Tired...")
  were truncated at the `'` character. Root cause: `og:title` regex used `[^"']+` which stops
  at either quote type. Fixed the regex in all extractors to `[^"]+` (match only the enclosing
  double quote). Also added centralized apostrophe stripping in `extractVideoInfo()`.
- **xHamster title extraction**: Switched primary title source to `window.initials.videoModel.title`
  (from JSON) instead of `<title>` tag / `og:title` meta (which fail or truncate on this site).
- **HLS download progress reporting**: Changed ffmpeg loglevel from `warning` to
  `info` so the `Duration:` line is captured for time-based progress. Removed the
  `duration > 0` guard that suppressed all progress events when duration was unknown.
  Downloads now always emit progress (with `percent: 0` if duration is unavailable).
  Capped stderr buffer at 4 KB to prevent unbounded memory growth on long HLS streams.
- **Duration extraction**: Added `duration` to the return value of xHamster, XVideos,
  XNXX, PornHub, RedTube, YouPorn, Tube8, SpankBang, Eporner, and Brazzers extractors.
  Previously these returned `undefined`, causing HLS downloads to show 0% progress
  throughout the entire download (appearing stuck).
- **Dailymotion quality labels**: Use quality labels (e.g. "480p") instead of actual
  pixel heights (e.g. "352p") since Dailymotion labels differ from stream resolution.
- **CycleTLS Go sidecar binary**: The Go helper binary (`index` on Linux, `index.exe` on Windows)
  is now shipped alongside the SEA binary. Previously, CycleTLS-dependent extractors
  (SpankBang, 9GAG, Dailymotion HLS, Bitchute, Cloudflare bypass) failed with
  "Executable not found" when running as a compiled binary or in a container.
  - `build.mjs` copies the Go binary to `dist/` during build
  - `compile.sh` includes the Go binary as a release asset
  - New `src/cycletls-helper.js` centralizes CycleTLS initialization with sidecar resolution
- **Dailymotion quality limited to 360p**: HLS master playlist parsing failed silently
  (due to missing CycleTLS sidecar), leaving only progressive formats (max 360p).
  Higher qualities (480p, 720p, 1080p) are only available via HLS variants.
  Added `console.error` warnings when HLS parsing fails so the issue is visible.
- **Quality selection warnings**: When the download engine selects a lower quality than
  requested (e.g. user asks for 1080p but only 360p is available), a warning is now
  emitted in both CLI and JSON output modes.
- **Error logging consistency**: Changed `console.log` to `console.error` for parse
  errors in SpankBang (`stream_data`) and 9GAG (`_config`, JSON-LD) extractors.
  Errors now go to stderr as expected.

### Added
- 14 new site extractors (35 total): SpankBang, 9GAG, Dailymotion, Bitchute,
  EroProfile, EPorner, 4tube, Fux, Fapster, NoodleMagazine, HClips, HDSex,
  HotMovs, Voyeurhit
- `src/cycletls-helper.js` — shared CycleTLS initialization with automatic
  sidecar binary detection for SEA/container deployments
- `src/cf-solver.js` — Cloudflare-protected download with TLS impersonation,
  resume support, and progress callbacks

## [1.0.0] - 2026-02-10

### Site Extractors (21 sites)
- YouTube (metadata + limited download — see [YOUTUBE-LIMITATIONS.md](YOUTUBE-LIMITATIONS.md))
- xHamster, PornHub, XVideos, XNXX, YouPorn, RedTube, Tube8
- Facebook, Vimeo, Indavideo, Videa
- Motherless, InPorn, TnaFlix, TubeSafari, PornOne, PornZog
- UncensoredHentai, Brazzers (cookie-authenticated)
- KVS (generic engine, covers many sites)
- Direct URL fallback (`.mp4`, `.mkv`, `.webm`, `.m3u8`)

### Download Engine
- HTTP/HTTPS direct download with progress tracking
- HLS (M3U8) streaming download via ffmpeg
- DASH merging — separate video + audio + subtitle streams into one file
- Quality/format selection (`best`, `worst`, `720p`, `1080p`, or auto)
- Smart filename generation with source domain (e.g., `title-xvideos.com.mp4`)
- `--no-base-url` option to omit domain from filenames
- Custom HTTP headers, proxy support, SSL toggle
- Auto-downloads ffmpeg if not in PATH

### Cookie & Authentication
- Netscape cookie file support (same format as yt-dlp / curl)
- Automated cookie generation via Puppeteer browser automation
- Cookie expiry detection with auto-refresh (`--generate-cookies`)
- Force regeneration (`--force-cookies`)
- Interactive browser login (`browser-login` command)
- Brazzers-specific login automation (Aylo platform)

### CAPTCHA Solving
- Free reCAPTCHA v2 solver via wit.ai speech-to-text
- Paid 2captcha support as alternative
- Headless or visible browser modes

### Subtitle Support
- Auto-download and embed subtitles when available
- Language selection (`--sub-lang`)
- Auto-translation (`--sub-translate`)

### Cloudflare Bypass
- TLS fingerprint impersonation via cycletls (Chrome JA3 hash)
- Transparent — no user configuration needed

### Video Conversion
- Full ffmpeg wrapper (convert, probe, formats, codecs)
- Combined download + convert (`dl-convert` command)
- Codec, bitrate, resolution, FPS, quality controls

### CLI
- 14 commands: download, convert, dl-convert, list-formats, sites, extractors, probe, info, formats, codecs, extract, download-json, generate-cookies, browser-login
- URL-as-first-arg shorthand (auto-prepends `download`)
- Colored output with chalk, progress bars
- JSON output modes for machine integration
- yt-dlp-style help text

### Build System
- esbuild bundling to single CJS file (~5.5 MB)
- Node.js SEA (Single Executable Application) binary compilation
- Windows (x64) and Linux (x64) standalone executables
- Cross-compilation support (build Linux binary on Windows)

### Programmatic API
- ES module exports: `VideoDownloader`, `VideoConverter`, `extractVideoInfo`, `listSupportedSites`, `listExtractors`, `getExtractor`
- EventEmitter-based progress tracking
