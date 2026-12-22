/**
 * What the Auto model knows about each model: how accurate it is and how long a turn takes with it.
 *
 * Two sources, blended:
 *   1. Priors. Models the eval has measured (eval/reports/2026-12-09-infraon-0.37.0-vs-cline-3-models.md) carry the
 *      measured pass rate and typical seconds per run. The names mislead: deepseek-v4-flash passed 99.2% of the
 *      tasks, more than the models that sound bigger, so a name is only a fallback. A model with no measurement gets a
 *      cautious estimate from its name (size in billions, "coder", "flash", "mini"...), kept below the measured
 *      leaders until it earns its place.
 *   2. Experience. The host records, per model, how many Auto turns it finished cleanly (checks passed, no loop,
 *      no error) and how long they took. With each turn that evidence outweighs the prior (PRIOR_WEIGHT turns' worth).
 *      A model that had to be escalated away from, or failed, counts as a bad turn.
 *
 * Pure: the host stores the stats (globalState) and hands them in.
 */
export interface ModelStats { turns: number; good: number; ms: number }
export interface ModelProfile { quality: number; secs: number; known: boolean; turns: number }

/** Turns of evidence that count as much as the prior. */
export const PRIOR_WEIGHT = 8;

// Measured: pass rate (%) and average clean seconds per run, Infraon 0.37.0, medium effort, 40 tasks x 3 repeats.
const MEASURED: Array<{ match: RegExp; quality: number; secs: number }> = [
  { match: /deepseek[-_ ]?v4[-_ ]?flash/i, quality: 99, secs: 64 },
  { match: /gpt[-_ ]?oss[-_ ]?120b/i, quality: 95, secs: 38 },
  { match: /qwen3[-_ ]?coder[-_ ]?next/i, quality: 87, secs: 44 },
];

const SMALL = ['lite', 'mini', 'small', 'haiku', 'flash', 'fast', 'turbo', 'nano', 'tiny', 'instant'];
const BIG = ['opus', 'pro', 'max', 'large', 'ultra', 'sonnet', 'plus', 'thinking', 'reasoner', 'reasoning'];
const words = (m: string): string[] => m.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** A rough size/capability score from the name alone. Higher is stronger. */
export function strength(model: string): number {
  const m = model.toLowerCase();
  const w = words(m);
  let s = 0;
  // "30b-a3b" is a mixture-of-experts model with 3b active: count the total size.
  const sizes = [...m.matchAll(/(\d+(?:\.\d+)?)\s*b(?![a-z])/g)].map((x) => parseFloat(x[1]));
  if (sizes.length) { s += Math.log2(Math.max(1, Math.max(...sizes))) * 10; }
  if (/coder|code/.test(m)) { s += 6; }
  for (const x of SMALL) { if (w.includes(x)) { s -= 25; } }
  for (const x of BIG) { if (w.includes(x)) { s += 15; } }
  return s;
}

/** The prior for a model: measured when the eval covered it, otherwise estimated from its name. */
export function priorOf(model: string): { quality: number; secs: number; known: boolean } {
  const hit = MEASURED.find((x) => x.match.test(model));
  if (hit) { return { quality: hit.quality, secs: hit.secs, known: true }; }
  const s = strength(model);
  return { quality: clamp(55 + s * 0.5, 40, 88), secs: clamp(70 - s * 0.6, 15, 90), known: false };
}

/** Prior and experience blended. */
export function profileOf(model: string, stats?: Record<string, ModelStats>): ModelProfile {
  const p = priorOf(model);
  const st = stats?.[model];
  if (!st || st.turns <= 0) { return { ...p, turns: 0 }; }
  const w = st.turns / (st.turns + PRIOR_WEIGHT);
  return {
    quality: p.quality * (1 - w) + (st.good / st.turns) * 100 * w,
    secs: p.secs * (1 - w) + (st.ms / st.turns / 1000) * w,
    known: p.known, turns: st.turns,
  };
}

/** 0 to 100, higher is faster: 60 s is 50. */
export const speedOf = (p: ModelProfile): number => 100 / (1 + p.secs / 60);

/** Adds one finished turn to a model's stats. */
export function recordTurn(stats: Record<string, ModelStats>, model: string, ok: boolean, ms: number): Record<string, ModelStats> {
  const old = stats[model] ?? { turns: 0, good: 0, ms: 0 };
  return { ...stats, [model]: { turns: old.turns + 1, good: old.good + (ok ? 1 : 0), ms: old.ms + Math.max(0, ms) } };
}
