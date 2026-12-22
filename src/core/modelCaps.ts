/**
 * What each model can take as input, and how Auto handles an attachment the chosen model cannot read itself.
 *
 * The gateway lists model names only, so capabilities come from the names, and from experience: a model that
 * rejected an image is remembered as "no vision" for a while (the host passes `down`). Three answers per ability:
 * yes, no, unknown. An unknown model is never chosen for a job while a known-good one exists.
 *
 *   vision      reads images (llava, *-vl, gemma-3, pixtral, gpt-4o, gemini, claude, llama-3.2-vision, ...)
 *   transcribes speech-to-text through /audio/transcriptions (whisper, *-transcribe, parakeet, voxtral, ...)
 *   text-only   known code/reasoning models with no image input (qwen3-coder, deepseek, gpt-oss, ...)
 *
 * Plans (what Auto does with an attachment):
 *   images  OCR runs locally and is exact for text, so it always runs. A vision model is added when it can add
 *           something OCR cannot: the request is about looks, layout, colours, charts or diagrams, or OCR found
 *           little text. The vision model is the chosen chat model if it can see, else the best one listed.
 *   audio   transcribed by the best listed speech-to-text model; with none listed the user is told, and the agent is
 *           told the audio was not heard rather than left to guess.
 *
 * Pure: no `vscode`, no network. The host supplies the model list; sessionPanel.ts and web.ts act on the plans.
 */
import { isChatModel } from './modelRouting';
import { profileOf, ModelStats } from './modelProfiles';

export type Ability = 'yes' | 'no' | 'unknown';

const VISION_YES = /vision|llava|(^|[^a-z0-9])(vl|vlm)([^a-z0-9]|$)|-vl|vl-|pixtral|internvl|minicpm-?v|molmo|idefics|paligemma|smolvlm|moondream|phi-?[34]-?(vision|multimodal)|gemma-?3(?!n)|llama-?3\.2-?(11|90)b|llama-?4|qwen[0-9.]*-?omni|gpt-?4o|gpt-?4\.1|gpt-?5|gemini|claude|mistral-(small|medium)-?3|magistral|kimi-?vl|glm-?4\.?[0-9]*v/i;
const TEXT_ONLY = /coder|deepseek-?(v[0-9.]+|r1|chat|coder)(?!.*vl)|gpt-?oss|codellama|starcoder|codestral|llama-?3(\.[01])?-|mixtral|mistral-?(7b|nemo)|phi-?[34](?!.*(vision|multimodal))|command-?r|granite/i;
const STT = /whisper|transcri|parakeet|voxtral|canary|(^|[^a-z0-9])(stt|asr)([^a-z0-9]|$)|wav2vec|speech/i;

/** Whether a model reads images. */
export function visionOf(model: string, down: ReadonlySet<string> = new Set()): Ability {
  if (down.has(model)) { return 'no'; }
  if (STT.test(model) || !isChatModel(model) && !/vision|vl/i.test(model)) { return 'no'; }
  if (VISION_YES.test(model)) { return 'yes'; }
  return TEXT_ONLY.test(model) ? 'no' : 'unknown';
}

/** Whether a model does speech-to-text through /audio/transcriptions. */
export const transcribes = (model: string): boolean => STT.test(model);

/** Whether the model can be the one that looks at images: listed, and known to see. */
export function pickVision(models: string[], opts: { selected?: string; pinned?: string; down?: ReadonlySet<string>; stats?: Record<string, ModelStats> } = {}): string | undefined {
  return rankVision(models, opts)[0];
}

/** Models to try for an image, best first: the pinned one, the chat model itself if it sees, then the most accurate seeing models. */
export function rankVision(models: string[], opts: { selected?: string; pinned?: string; down?: ReadonlySet<string>; stats?: Record<string, ModelStats> } = {}): string[] {
  const down = opts.down ?? new Set<string>();
  const pinned = opts.pinned?.trim();
  const sees = [...new Set(models)].filter((m) => visionOf(m, down) === 'yes');
  const ranked = sees.sort((a, b) => profileOf(b, opts.stats).quality - profileOf(a, opts.stats).quality || a.localeCompare(b));
  const out: string[] = [];
  if (pinned && !down.has(pinned) && (models.length === 0 || models.some((m) => m.toLowerCase() === pinned.toLowerCase()))) { out.push(models.find((m) => m.toLowerCase() === pinned.toLowerCase()) ?? pinned); }
  if (opts.selected && visionOf(opts.selected, down) === 'yes' && !out.includes(opts.selected)) { out.push(opts.selected); }
  for (const m of ranked) { if (!out.includes(m)) { out.push(m); } }
  return out;
}

/** The speech-to-text model to use: the pinned one, else the first listed that transcribes. */
export function pickTranscriber(models: string[], pinned?: string): string | undefined {
  const p = pinned?.trim();
  if (p && (!models.length || models.some((m) => m.toLowerCase() === p.toLowerCase()))) { return models.find((m) => m.toLowerCase() === p.toLowerCase()) ?? p; }
  return [...new Set(models)].filter(transcribes).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

const VISUAL_RE = /\b(look|looks|looking|layout|design|ui|ux|style|styling|css|colou?r|font|spacing|align\w*|mock-?up|wireframe|figma|chart|graph|plot|diagram|flow ?chart|screenshot of|icon|logo|image|picture|photo|pixel|responsive|dark mode|theme|button|screen|page|slide|match this|like this|same as|replicate|recreate|clone)\b/i;
export interface ImagePlan { ocr: true; vision: boolean; reason: string }

/** Whether a vision model should look at the image too. `ocrChars` is how much text local OCR found (-1 when OCR failed or is not installed). */
export function planImage(requestText: string, ocrChars: number, visionAvailable: boolean): ImagePlan {
  if (!visionAvailable) { return { ocr: true, vision: false, reason: 'no model on the gateway reads images, so only the text in it is read (OCR)' }; }
  if (ocrChars < 0) { return { ocr: true, vision: true, reason: 'OCR is not available here, so a vision model describes it' }; }
  if (ocrChars < 120) { return { ocr: true, vision: true, reason: 'little text in it, so a vision model describes what it shows' }; }
  if (VISUAL_RE.test(requestText)) { return { ocr: true, vision: true, reason: 'the request is about how it looks, so a vision model describes it as well as the OCR text' }; }
  return { ocr: true, vision: false, reason: 'it is mostly text, so the OCR text is exact and enough' };
}

export interface AudioPlan { model?: string; reason: string }
export function planAudio(models: string[], pinned?: string): AudioPlan {
  const model = pickTranscriber(models, pinned);
  return model ? { model, reason: `transcribed with ${model}` } : { reason: 'no speech-to-text model (whisper, transcribe...) is listed on the gateway, so the audio cannot be heard' };
}
