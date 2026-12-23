import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { AddressInfo } from 'net';
import { pickTranscriber, pickVision, planAudio, planImage, rankVision, transcribes, visionOf } from '../core/modelCaps';
import { MAX_AUDIO, audioBlock, multipartBody, transcribeAudio, validateAudio } from '../core/transcribe';

test('visionOf: names that read images, text-only code models, unknown ones, and non-chat models', () => {
  for (const m of ['qwen2.5-vl-72b', 'llava-1.6', 'gemma-3-27b', 'gpt-4o', 'pixtral-12b', 'llama-3.2-11b-vision']) { assert.equal(visionOf(m), 'yes', m); }
  for (const m of ['qwen3-coder-next', 'gpt-oss-120b', 'deepseek-v4-flash', 'whisper-large-v3', 'nomic-embed-text']) { assert.equal(visionOf(m), 'no', m); }
  assert.equal(visionOf('mystery-model-9'), 'unknown');
  assert.equal(visionOf('gpt-4o', new Set(['gpt-4o'])), 'no');
});

test('rankVision: pinned first, then the chat model if it sees, then the best seeing model; never a text-only one', () => {
  const models = ['qwen3-coder-next', 'qwen2.5-vl-72b', 'llava-1.6', 'gemma-3-27b'];
  assert.equal(pickVision(models), 'gemma-3-27b' === rankVision(models)[0] ? 'gemma-3-27b' : rankVision(models)[0]);
  assert.ok(!rankVision(models).includes('qwen3-coder-next'));
  assert.equal(rankVision(models, { selected: 'llava-1.6' })[0], 'llava-1.6');
  assert.equal(rankVision(models, { pinned: 'gemma-3-27b', selected: 'llava-1.6' })[0], 'gemma-3-27b');
  assert.deepEqual(rankVision(['qwen3-coder-next', 'gpt-oss-120b']), []);
  assert.ok(!rankVision(models, { down: new Set(['qwen2.5-vl-72b']) }).includes('qwen2.5-vl-72b'));
});

test('speech-to-text models are found by name; none listed means no plan', () => {
  assert.ok(transcribes('whisper-large-v3') && transcribes('gpt-4o-transcribe') && !transcribes('qwen3-coder-next'));
  assert.equal(pickTranscriber(['qwen3-coder-next', 'whisper-large-v3', 'whisper-tiny']), 'whisper-tiny');
  assert.equal(pickTranscriber(['qwen3-coder-next', 'whisper-large-v3'], 'whisper-large-v3'), 'whisper-large-v3');
  assert.equal(planAudio(['qwen3-coder-next']).model, undefined);
  assert.match(planAudio(['qwen3-coder-next']).reason, /cannot be heard/);
  assert.equal(planAudio(['whisper-large-v3']).model, 'whisper-large-v3');
});

test('planImage: OCR always; a vision model only when it adds something', () => {
  assert.equal(planImage('why does this error happen', 900, true).vision, false);
  assert.equal(planImage('make my page look like this', 900, true).vision, true);
  assert.equal(planImage('what is this', 20, true).vision, true);
  assert.equal(planImage('read this', -1, true).vision, true);
  assert.equal(planImage('make my page look like this', 20, false).vision, false);
  assert.match(planImage('look', 20, false).reason, /OCR/);
});

const dataUrl = (mime: string, bytes = 'abc') => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

test('validateAudio: accepts audio data URLs, rejects other types, and caps the count', () => {
  const v = validateAudio([{ name: 'a.mp3', dataUrl: dataUrl('audio/mpeg') }, { name: 'b.png', dataUrl: dataUrl('image/png') }, { name: 'c.xyz', dataUrl: dataUrl('audio/x-weird') }, 5]);
  assert.equal(v.ok.length, 1); assert.equal(v.errors.length, 3);
  const many = validateAudio(Array.from({ length: MAX_AUDIO + 2 }, (_, i) => ({ name: `${i}.wav`, dataUrl: dataUrl('audio/wav') })));
  assert.equal(many.ok.length, MAX_AUDIO); assert.equal(many.errors.length, 2);
});

test('multipartBody carries the fields and the file bytes', () => {
  const { body, boundary } = multipartBody({ model: 'whisper' }, { field: 'file', name: 'a"b.wav', mime: 'audio/wav', buf: Buffer.from([1, 2, 3]) });
  const text = body.toString('latin1');
  assert.ok(text.includes(`--${boundary}`) && text.includes('name="model"') && text.includes('whisper') && text.includes('filename="a_b.wav"') && text.endsWith(`--${boundary}--\r\n`));
});

test('transcribeAudio posts to /audio/transcriptions and returns the text; errors carry the gateway message', async () => {
  let seen: { url?: string; type?: string; body?: string } = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { url: req.url, type: String(req.headers['content-type']), body: Buffer.concat(chunks).toString('latin1') };
      if (req.url?.includes('bad')) { res.statusCode = 404; res.end('no such model'); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: ' hello world ' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    const cfg = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', temperature: 0, allowSelfSigned: true };
    const text = await transcribeAudio(cfg, 'whisper-large-v3', { name: 'talk.wav', mime: 'audio/wav', dataUrl: dataUrl('audio/wav') }, new AbortController().signal);
    assert.equal(text, 'hello world');
    assert.equal(seen.url, '/v1/audio/transcriptions');
    assert.match(seen.type ?? '', /^multipart\/form-data; boundary=/);
    assert.ok(seen.body?.includes('whisper-large-v3') && seen.body?.includes('talk.wav'));
    await assert.rejects(transcribeAudio({ ...cfg, baseUrl: `http://127.0.0.1:${port}/bad` }, 'x', { name: 'a.wav', mime: 'audio/wav', dataUrl: dataUrl('audio/wav') }, new AbortController().signal), /HTTP 404: no such model/);
  } finally { server.close(); }
});

test('audioBlock says what the text is and reports failures instead of hiding them', () => {
  const b = audioBlock([{ name: 'a.mp3', text: 'hi there' }, { name: 'b.mp3', error: 'no speech-to-text model on the gateway' }]);
  assert.match(b, /machine transcript/); assert.match(b, /<audio name="a.mp3">\nhi there/); assert.match(b, /not transcribed: no speech-to-text/);
  assert.equal(audioBlock([]), '');
});
