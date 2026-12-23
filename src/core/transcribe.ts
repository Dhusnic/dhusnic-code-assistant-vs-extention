/**
 * Speech-to-text through the company gateway's OpenAI-compatible /audio/transcriptions endpoint (whisper and similar).
 * The audio goes to `infraonAssistant.baseUrl` only, like all model traffic, and the text comes back. Multipart body
 * built by hand (no dependency). Used for audio the user attaches; which model transcribes is decided by modelCaps.ts.
 */
import * as https from 'https';
import * as http from 'http';
import { randomBytes } from 'crypto';
import { LlmConfig, endpoint, requestOptions } from './llm';

export interface AudioInput { name: string; mime: string; dataUrl: string }
export const MAX_AUDIO = 3;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const EXT: Record<string, string> = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/flac': 'flac', 'audio/x-flac': 'flac' };

export function validateAudio(raw: unknown): { ok: AudioInput[]; errors: string[] } {
  const ok: AudioInput[] = []; const errors: string[] = [];
  if (!Array.isArray(raw)) { return { ok, errors }; }
  for (const a of raw) {
    const name = String(a?.name ?? 'audio').slice(0, 120);
    const m = /^data:(audio\/[\w.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(a?.dataUrl ?? ''));
    if (!m) { errors.push(`${name}: not a base64 audio file`); continue; }
    if (!EXT[m[1]]) { errors.push(`${name}: unsupported audio type ${m[1]} (use mp3, wav, m4a, ogg, webm or flac)`); continue; }
    if (ok.length >= MAX_AUDIO) { errors.push(`${name}: only ${MAX_AUDIO} audio files per message`); continue; }
    if (Math.floor(m[2].length * 0.75) > MAX_AUDIO_BYTES) { errors.push(`${name}: larger than ${MAX_AUDIO_BYTES / 1024 / 1024} MB`); continue; }
    ok.push({ name, mime: m[1], dataUrl: String(a.dataUrl) });
  }
  return { ok, errors };
}

export function multipartBody(fields: Record<string, string>, file: { field: string; name: string; mime: string; buf: Buffer }): { body: Buffer; boundary: string } {
  const boundary = `----ica${randomBytes(12).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) { parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)); }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name.replace(/["\r\n]/g, '_')}"\r\nContent-Type: ${file.mime}\r\n\r\n`), file.buf, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), boundary };
}

/** Transcribes one audio file. Rejects with the gateway's message when the endpoint or model is not supported. */
export function transcribeAudio(cfg: LlmConfig, model: string, audio: AudioInput, signal: AbortSignal, timeoutMs = 120_000): Promise<string> {
  const m = /^data:(audio\/[\w.+-]+)(?:;[^,]*)?;base64,(.*)$/s.exec(audio.dataUrl);
  if (!m) { return Promise.reject(new Error('not a base64 audio file')); }
  const buf = Buffer.from(m[2], 'base64');
  const ext = EXT[m[1]] ?? 'bin';
  const { body, boundary } = multipartBody({ model, response_format: 'json' }, { field: 'file', name: /\.\w+$/.test(audio.name) ? audio.name : `${audio.name}.${ext}`, mime: m[1], buf });
  const url = endpoint(cfg, '/audio/transcriptions');
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Cancelled')); return; }
    let settled = false;
    const finish = (f: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort); f(); } };
    const opts = requestOptions(cfg, url, 'POST', body.length);
    (opts.headers as Record<string, unknown>)['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
    const req = lib.request(opts, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { if (data.length < 2_000_000) { data += d; } });
      res.on('end', () => finish(() => {
        if ((res.statusCode ?? 500) >= 400) { reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 300)}`)); return; }
        try { const t = JSON.parse(data)?.text; if (typeof t === 'string') { resolve(t.trim()); } else { reject(new Error('the gateway answered without a transcript')); } } catch { resolve(data.trim()); }
      }));
      res.on('error', (e) => finish(() => reject(e)));
    });
    const onAbort = (): void => { req.destroy(); finish(() => reject(new Error('Cancelled'))); };
    const timer = setTimeout(() => { req.destroy(); finish(() => reject(new Error(`transcription timed out after ${timeoutMs / 1000} s`))); }, timeoutMs);
    signal.addEventListener('abort', onAbort);
    req.on('error', (e) => finish(() => reject(e)));
    req.end(body);
  });
}

/** Text appended to the prompt. Says plainly what the text is, or that the audio was not heard. */
export function audioBlock(results: Array<{ name: string; text?: string; error?: string }>): string {
  if (!results.length) { return ''; }
  const blocks = results.map((r) => `<audio name="${r.name.replace(/"/g, "'")}">\n${r.error ? `(not transcribed: ${r.error})` : (r.text?.trim() || '(no speech found)')}\n</audio>`);
  return `\n\nAttached audio. The text below is a machine transcript of what was said; tone, music and background sounds are not available to you, and names or technical terms may be misheard.\n${blocks.join('\n')}`;
}
