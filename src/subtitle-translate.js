/**
 * Local subtitle translation — the fallback when a site cannot deliver a
 * requested subtitle language itself.
 *
 * Why: since 2026-11 YouTube answers its auto-translate endpoint (`&tlang=`)
 * with HTTP 429 from some addresses whatever the client is (measured
 * 2026-11-28: every InnerTube client, yt-dlp, and YouTube's own player in a
 * real browser with its own PO token). A subtitle the user asked for must not
 * depend on that endpoint, so a track that did download (English first) is
 * translated cue by cue with a local model and embedded under the wanted
 * language. Timings are never touched: only the text of each cue changes.
 *
 * Configuration (environment; nothing is translated unless both are set):
 *   VIDEODL_TRANSLATE_URL    base URL of an Ollama server, e.g. http://127.0.0.1:11434
 *   VIDEODL_TRANSLATE_MODEL  model name on that server
 * The request is Ollama's native /api/chat with `think: false` (a thinking
 * model otherwise spends its whole budget before the first line).
 *
 * LESSONS-LEARNED #40.
 */

const BATCH = 40;            // cues per request
const RETRY_BATCH = 10;      // cues per request when re-asking for lines the model skipped
const CALL_TIMEOUT_MS = 300_000;
const MAX_UNTRANSLATED = 0.2; // more than this share left in the source language = failure
const WRAP_AT = 44;          // longer lines are split in two for the screen

/** `{url, model}` when local translation is configured, else null. */
export function translatorConfig(env = process.env) {
  const url = String(env.VIDEODL_TRANSLATE_URL || '').trim().replace(/\/+$/, '');
  const model = String(env.VIDEODL_TRANSLATE_MODEL || '').trim();
  if (!url || !model) return null;
  return { url, model };
}

/** English name of a language code for the prompt ("hu" -> "Hungarian"). */
export function languageName(code) {
  const base = String(code || '').split('-')[0];
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(base);
    if (name && name.toLowerCase() !== base.toLowerCase()) return name;
  } catch { /* unknown code */ }
  return code;
}

/**
 * Split a WebVTT document into blocks and find the cues.
 * @returns {{blocks: string[], cues: Array<{block: number, timingLine: number, text: string}>}}
 */
export function parseVtt(vtt) {
  const blocks = String(vtt).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues = [];
  blocks.forEach((b, block) => {
    const lines = b.split('\n');
    const timingLine = lines.findIndex(l => l.includes('-->'));
    if (timingLine < 0) return;
    const text = lines.slice(timingLine + 1)
      .map(l => l.replace(/<[^>]+>/g, '').trim()).filter(Boolean).join(' ');
    if (text) cues.push({ block, timingLine, text });
  });
  return { blocks, cues };
}

/** One long line -> two lines of similar length (subtitle convention). */
export function wrapCue(text) {
  if (text.length <= WRAP_AT || !text.includes(' ')) return text;
  const mid = text.length / 2;
  let best = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  }
  return best < 0 ? text : text.slice(0, best) + '\n' + text.slice(best + 1);
}

/** Parse the model's `N<TAB>text` lines into a Map(number -> text). */
export function parseNumbered(reply) {
  const out = new Map();
  for (const line of String(reply || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s*[\t.):|-]\s*(.+)$/) || line.match(/^\s*(\d+)\s{1,}(.+)$/);
    if (m) out.set(parseInt(m[1], 10), m[2].trim());
  }
  return out;
}

async function askModel(cfg, from, to, lines, fetchImpl) {
  const system =
    `You translate film subtitles from ${languageName(from)} to ${languageName(to)}. ` +
    'You get numbered lines. Return the same numbers, one line each, in the form `N<TAB>translation`. ' +
    'Translate every line, keep names as they are, keep it short and natural spoken language, ' +
    'keep ♪ and brackets where they are, no notes, no extra lines.';
  const body = {
    model: cfg.model, stream: false, think: false,
    options: { temperature: 0, num_ctx: 8192, num_predict: 4096 },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: lines.map((t, i) => `${i + 1}\t${t}`).join('\n') },
    ],
  };
  const res = await fetchImpl(cfg.url + '/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`translation server answered HTTP ${res.status}${detail ? ': ' + detail : ''}`);
  }
  const data = await res.json();
  return parseNumbered(data?.message?.content);
}

/**
 * Translate a WebVTT document. Cue timings and every non-cue block are kept.
 *
 * @param {string} vtt
 * @param {Object} o
 * @param {string} o.from  source language code
 * @param {string} o.to    target language code
 * @param {{url: string, model: string}} o.config
 * @param {Function} [o.onProgress] (done, total)
 * @param {Function} [o.fetchImpl]  for tests
 * @returns {Promise<{vtt: string, cues: number, untranslated: number}>}
 */
export async function translateVtt(vtt, { from, to, config, onProgress = () => {}, fetchImpl = fetch }) {
  // An auto-generated (rolling) track is turned into whole sentences first:
  // translating its half lines one by one gives wrong words.
  const sentences = unrollAutoCaptions(vtt);
  if (sentences) vtt = sentences;
  const { blocks, cues } = parseVtt(vtt);
  if (cues.length === 0) throw new Error('the source subtitle has no text cues');
  const result = new Array(cues.length).fill(null);

  const run = async (indexes, size) => {
    for (let s = 0; s < indexes.length; s += size) {
      const part = indexes.slice(s, s + size);
      const got = await askModel(config, from, to, part.map(i => cues[i].text), fetchImpl);
      part.forEach((ci, k) => { const t = got.get(k + 1); if (t) result[ci] = t; });
      onProgress(result.filter(Boolean).length, cues.length);
    }
  };
  await run(cues.map((_, i) => i), BATCH);
  // The model sometimes merges or skips lines of a batch: ask again in small batches, then one by one.
  for (const size of [RETRY_BATCH, 1]) {
    const missing = result.map((t, i) => (t ? -1 : i)).filter(i => i >= 0);
    if (missing.length === 0) break;
    await run(missing, size);
  }
  const untranslated = result.filter(t => !t).length;
  if (untranslated / cues.length > MAX_UNTRANSLATED) {
    throw new Error(`the model returned no translation for ${untranslated} of ${cues.length} lines`);
  }
  cues.forEach((cue, i) => {
    const lines = blocks[cue.block].split('\n');
    blocks[cue.block] = lines.slice(0, cue.timingLine + 1).concat(wrapCue(result[i] || cue.text)).join('\n');
  });
  // Header: say what this file is.
  if (/^WEBVTT/.test(blocks[0])) {
    blocks[0] = blocks[0].split('\n').map(l => (/^Language:/i.test(l) ? `Language: ${to}` : l)).join('\n');
  }
  return { vtt: blocks.join('\n\n') + '\n', cues: cues.length, untranslated, rebuiltSentences: !!sentences };
}

const TIMING_RE = /((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{3})/;

function seconds(stamp) {
  const p = stamp.replace(',', '.').split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

function stamp(sec) {
  const ms = Math.round(sec * 1000);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

/**
 * YouTube's auto-generated captions are "rolling": every line appears twice
 * (once as it is spoken, once as the upper line while the next one is spoken),
 * with a 10 ms cue between them, and lines break in the middle of sentences.
 * Rebuild plain cues that hold whole sentences. Returns a new WebVTT text, or
 * null when the track is not a rolling one.
 */
export function unrollAutoCaptions(vtt) {
  // Line by line, not block by block: these tracks put an empty (or one-space) line
  // between the timing and the text, so a blank line does not end a cue here.
  const raw = [];
  let cur = null;
  for (const line of String(vtt).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = line.includes('-->') ? line.match(TIMING_RE) : null;
    if (m) { cur = { start: seconds(m[1]), end: seconds(m[2]), text: [] }; raw.push(cur); continue; }
    if (!cur) continue;                                   // header lines before the first cue
    const text = line.replace(/<[^>]+>/g, '').trim();
    if (text && !/^(NOTE\b|STYLE\b|REGION\b)/.test(text)) cur.text.push(text);
  }
  if (raw.length < 6) return null;
  const flashes = raw.filter(c => c.end - c.start <= 0.05).length;
  if (flashes / raw.length < 0.3) return null;

  // The new words of a rolling cue are its LAST line; the 10 ms cues only repeat.
  const pieces = [];
  for (const c of raw) {
    if (c.end - c.start <= 0.05 || c.text.length === 0) continue;
    const text = c.text[c.text.length - 1].replace(/\s*>>\s*/g, ' – ').trim();
    if (!text || (pieces.length && pieces[pieces.length - 1].text === text)) continue;
    pieces.push({ start: c.start, end: c.end, text });
  }
  if (pieces.length === 0) return null;

  const out = ['WEBVTT'];
  let group = [];
  const flush = (nextStart) => {
    if (!group.length) return;
    const last = group[group.length - 1];
    let end = Math.min(last.end, last.start + 7);       // a line stays up until the next one: cap it
    if (nextStart !== undefined) end = Math.min(end, nextStart);
    if (end <= group[0].start) end = group[0].start + 1;
    out.push(`${stamp(group[0].start)} --> ${stamp(end)}\n${group.map(g => g.text).join(' ')}`);
    group = [];
  };
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (group.length && p.start - group[group.length - 1].end > 1.5) flush(p.start);
    group.push(p);
    const joined = group.map(g => g.text).join(' ');
    const next = pieces[i + 1];
    if (/[.?!…]["')\]]?$/.test(p.text) || joined.length >= 110 || group.length >= 4) flush(next ? next.start : undefined);
  }
  flush();
  return out.join('\n\n') + '\n';
}
