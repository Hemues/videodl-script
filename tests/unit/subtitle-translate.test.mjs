// Unit tests of src/subtitle-translate.js (no network: the model is a fake fetch).
// Run: node --test tests/unit/subtitle-translate.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { translateVtt, parseVtt, parseNumbered, wrapCue, translatorConfig, languageName } from '../../src/subtitle-translate.js';

const VTT = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:02.000
Hello there.

00:00:02.500 --> 00:00:04.000
Captain Zhang,
the body was identified.

NOTE a comment block

00:00:05.000 --> 00:00:06.000 align:start
<c.yellow>Cause of death?</c>
`;

const cfg = { url: 'http://model.test', model: 'm' };

/** A fake Ollama: "translates" by prefixing HU:, optionally dropping some line numbers once. */
function fakeModel({ dropFirstCall = [], status = 200, calls = [] } = {}) {
  let n = 0;
  return async (url, init) => {
    n++;
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (status !== 200) return { ok: false, status, text: async () => 'boom', json: async () => ({}) };
    const lines = body.messages[1].content.split('\n').map(l => l.split('\t'));
    const out = lines.filter(([num]) => !(n === 1 && dropFirstCall.includes(Number(num))))
      .map(([num, text]) => `${num}\tHU:${text}`).join('\n');
    return { ok: true, status: 200, json: async () => ({ message: { content: out } }) };
  };
}

test('cue timings and non-cue blocks survive, text is replaced', async () => {
  const calls = [];
  const r = await translateVtt(VTT, { from: 'en', to: 'hu', config: cfg, fetchImpl: fakeModel({ calls }) });
  assert.equal(r.cues, 3);
  assert.equal(r.untranslated, 0);
  const timings = s => s.split('\n').filter(l => l.includes('-->'));
  assert.deepEqual(timings(r.vtt), timings(VTT));
  assert.match(r.vtt, /Language: hu/);
  assert.match(r.vtt, /NOTE a comment block/);
  assert.match(r.vtt, /HU:Hello there\./);
  assert.match(r.vtt, /HU:Captain Zhang, the body was identified\./);   // two lines joined for the model
  assert.match(r.vtt, /HU:Cause of death\?/);                           // tags stripped
  assert.equal(calls[0].url, 'http://model.test/api/chat');
  assert.equal(calls[0].body.think, false);
  assert.equal(calls[0].body.stream, false);
  assert.match(calls[0].body.messages[0].content, /from English to Hungarian/);
});

test('lines the model skipped are asked again', async () => {
  const calls = [];
  const r = await translateVtt(VTT, { from: 'en', to: 'hu', config: cfg, fetchImpl: fakeModel({ dropFirstCall: [2], calls }) });
  assert.equal(r.untranslated, 0);
  assert.equal(calls.length, 2);
  assert.match(r.vtt, /HU:Captain Zhang/);
});

test('a server error is an error, not an empty subtitle', async () => {
  await assert.rejects(
    translateVtt(VTT, { from: 'en', to: 'hu', config: cfg, fetchImpl: fakeModel({ status: 500 }) }),
    /HTTP 500/);
});

test('a model that answers nothing fails the translation', async () => {
  const silent = async () => ({ ok: true, status: 200, json: async () => ({ message: { content: 'Sure! Here you go.' } }) });
  await assert.rejects(translateVtt(VTT, { from: 'en', to: 'hu', config: cfg, fetchImpl: silent }), /no translation for 3 of 3/);
});

test('helpers', () => {
  assert.equal(parseVtt(VTT).cues.length, 3);
  assert.equal(parseNumbered('1\ta\n2. b\n3) c\n 4 - d\nnoise').size, 4);
  assert.equal(wrapCue('short'), 'short');
  const w = wrapCue('This is a rather long subtitle line that must be split in two parts');
  assert.equal(w.split('\n').length, 2);
  assert.equal(translatorConfig({}), null);
  assert.equal(translatorConfig({ VIDEODL_TRANSLATE_URL: 'http://x/', VIDEODL_TRANSLATE_MODEL: '' }), null);
  assert.deepEqual(translatorConfig({ VIDEODL_TRANSLATE_URL: 'http://x/', VIDEODL_TRANSLATE_MODEL: 'm' }), { url: 'http://x', model: 'm' });
  assert.equal(languageName('hu'), 'Hungarian');
  assert.equal(languageName('zh-CN'), 'Chinese');
});
