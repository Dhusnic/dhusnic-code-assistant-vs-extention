/**
 * Auto model: the model picker's "Auto" entry. Each request is sized up and sent to the model that fits it, and the
 * turn is steered if that model struggles.
 *
 *   classifyTask   rule-based reading of the request (no model call): strong for builds, refactors, hard bugs, plan
 *                  mode, high effort or long requests; fast for short questions; standard otherwise.
 *   pickAutoModel  the best listed model for the tier, from modelProfiles.ts (measured accuracy and speed, adjusted by
 *                  how each model has really done). `infraonAssistant.autoModel` can pin a tier to a named model.
 *   AutoRouter     one turn's choice and what changes it: escalate (same checks fail twice, or the agent loops: up a
 *                  tier, then to the next-best model), failover (a model errors out: skip it, take the next best),
 *                  and reviewer (a different, comparably accurate model reviews the diff, so the author does not
 *                  check its own work). The agent reports each turn's outcome so later choices learn from it.
 *
 * Nothing here calls a model, imports `vscode` or touches the network. The agent drives the router (agent.ts); the
 * host supplies the model list, the pins and the stats (hub.ts). Sub-agents classify their own prompt.
 */
import { isChatModel, isVisionModel } from './modelRouting';
import { ModelStats, profileOf, speedOf } from './modelProfiles';

export const AUTO_MODEL = 'auto';
export const isAutoModel = (model: string | undefined): boolean => (model ?? '').trim().toLowerCase() === AUTO_MODEL;

export type Tier = 'fast' | 'standard' | 'strong';
export interface AutoConfig { fast?: string; standard?: string; strong?: string }
export interface TaskProfile { text: string; effort?: string; mode?: string; subagent?: boolean; readOnlyAgent?: boolean }
export interface TaskSize { tier: Tier; reason: string }
export interface AutoContext { available: string[]; base: string; config?: AutoConfig; stats?: Record<string, ModelStats>; /** Models that failed lately or were ruled out this turn. */ exclude?: string[] }
export interface AutoPick { model: string; tier: Tier; reason: string }

// Work that needs the best model: creating or reshaping code at scale, or finding a cause rather than a line.
const HARD_RE = /\b(implement|build|create|scaffold|generate|develop|write)\b.{0,40}\b(app|application|project|service|api|server|backend|frontend|website|system|module|feature|framework|library|cli|dashboard|pipeline)\b|\b(refactor|migrate|migration|rewrite|re-architect|architecture|redesign|from scratch|end[- ]to[- ]end|across (the )?(codebase|repo|project|files)|multiple files|all (the )?(files|modules|services))\b|\b(debug|root cause|race condition|deadlock|memory leak|intermittent|flaky|regression|stack ?trace|segfault|crash(es|ing)?|failing tests?|tests? (are )?failing|security|vulnerabilit\w+|performance|optimi[sz]e|concurrency|integrate|integration)\b/i;
// Work a small model does well: a question, a lookup, a lookup.
const EASY_RE = /^\s*(what|where|which|who|when|why|how (do|does|did|can|to)|is|are|does|do|can you (show|tell|list|find)|show|list|find|explain|summari[sz]e|describe|tell me|open|read|print)\b/i;
const EDIT_HINT_RE = /\b(fix|change|update|add|remove|delete|replace|move|create|write|make|convert|install|run)\b/i;

/** Sizes up a request: no model call, just its words, its length and how it was started. */
export function classifyTask(p: TaskProfile): TaskSize {
  const text = (p.text ?? '').trim();
  if (p.subagent && p.readOnlyAgent) { return { tier: 'fast', reason: 'a read-only exploration' }; }
  if (p.effort === 'max' || p.effort === 'high') { return { tier: 'strong', reason: `effort is ${p.effort}` }; }
  if (p.mode === 'plan') { return { tier: 'strong', reason: 'planning needs the best reasoning' }; }
  if (HARD_RE.test(text)) { return { tier: 'strong', reason: 'a build, refactor or hard-to-find bug' }; }
  const lines = text.split('\n').length;
  if (text.length > 700 || lines > 12) { return { tier: 'strong', reason: 'a long, detailed request' }; }
  if (p.effort === 'low' && text.length < 400) { return { tier: 'fast', reason: 'effort is low' }; }
  if (text.length < 180 && EASY_RE.test(text) && !EDIT_HINT_RE.test(text)) { return { tier: 'fast', reason: 'a quick question' }; }
  return { tier: 'standard', reason: 'an everyday task' };
}

const find = (available: string[], name: string | undefined): string | undefined => {
  const n = (name ?? '').trim().toLowerCase();
  return n ? available.find((a) => a.toLowerCase() === n) : undefined;
};

/** Chat models the gateway lists, minus embedding and vision models and anything ruled out. */
function candidates(ctx: AutoContext): string[] {
  const out = new Set(ctx.exclude ?? []);
  const chat = [...new Set(ctx.available)].filter((m) => isChatModel(m) && !isVisionModel(m));
  const ok = chat.filter((m) => !out.has(m));
  return ok;
}

/** The score a model gets for a tier: strong is accuracy alone, standard leans on accuracy, fast on speed (with an accuracy floor). */
function score(tier: Tier, m: string, stats?: Record<string, ModelStats>): number {
  const p = profileOf(m, stats);
  const sp = speedOf(p);
  return tier === 'strong' ? p.quality * 10 + sp * 0.01 : tier === 'standard' ? 0.7 * p.quality + 0.3 * sp : 0.3 * p.quality + 0.7 * sp;
}

/** Every usable model, best first for the tier. */
export function rankModels(tier: Tier, ctx: AutoContext): string[] {
  let list = candidates(ctx);
  if (tier === 'fast' && list.length) {
    // A fast model must still be accurate: within 15 points of the best.
    const best = Math.max(...list.map((m) => profileOf(m, ctx.stats).quality));
    list = list.filter((m) => profileOf(m, ctx.stats).quality >= best - 15);
  }
  return list.sort((a, b) => score(tier, b, ctx.stats) - score(tier, a, ctx.stats) || a.localeCompare(b));
}

/**
 * Chooses the model for a tier from what the gateway lists. A model pinned in `config` wins when it is listed and
 * not ruled out. Otherwise the best-scoring model (modelProfiles.ts: measured accuracy and speed, adjusted by how
 * this model has actually done). Never returns a model that is not listed; with nothing usable returns `base`.
 */
export function pickAutoModel(tier: Tier, ctx: AutoContext): string {
  const pinned = find(candidates(ctx), ctx.config?.[tier]);
  if (pinned) { return pinned; }
  return rankModels(tier, ctx)[0] ?? find(ctx.available, ctx.base) ?? ctx.base;
}

/** The whole decision for a request: its size, the model, and a sentence the chat shows. */
export function chooseModel(p: TaskProfile, ctx: AutoContext): AutoPick {
  const size = classifyTask(p);
  return { model: pickAutoModel(size.tier, ctx), tier: size.tier, reason: size.reason };
}

const UP: Record<Tier, Tier | undefined> = { fast: 'standard', standard: 'strong', strong: undefined };
export const MAX_SWITCHES = 3;

/**
 * One turn's model choice, and what changes it. The turn starts on the model that fits the request. If it struggles
 * (the same checks fail twice, the agent loops) the turn moves up a tier; at the top it moves to the next-best model,
 * since a different model may get past what this one cannot. If a model errors out, it is ruled out and the next best
 * takes over. At the end the host learns how each model did. The reviewer of the turn's diff is a different model
 * than the author when a comparable one exists: a second opinion from the same model repeats its blind spots.
 */
export class AutoRouter {
  model = '';
  tier: Tier = 'standard';
  /** The turn ended badly: checks still failing, a loop, or an error. */
  bad = false;
  switches = 0;
  private readonly out = new Set<string>();
  constructor(private readonly profile: TaskProfile, private readonly ctx: () => AutoContext) {}

  private context(): AutoContext { return { ...this.ctx(), exclude: [...(this.ctx().exclude ?? []), ...this.out] }; }

  start(): AutoPick {
    const size = classifyTask(this.profile);
    this.tier = size.tier;
    this.model = pickAutoModel(size.tier, this.context());
    return { model: this.model, tier: this.tier, reason: size.reason };
  }

  /** Moves to a stronger model after a struggle. Undefined when nothing better is left or the turn switched enough. */
  escalate(): AutoPick | undefined {
    if (this.switches >= MAX_SWITCHES) { return undefined; }
    const ctx = this.context();
    let tier: Tier | undefined = this.tier;
    while ((tier = UP[tier])) {
      const m = pickAutoModel(tier, ctx);
      if (m !== this.model) { return this.moveTo(m, tier, 'the model struggled'); }
    }
    // Already the strongest tier: try the next-best model.
    const other = rankModels('strong', { ...ctx, exclude: [...(ctx.exclude ?? []), this.model] })[0];
    return other ? this.moveTo(other, 'strong', 'the model kept struggling') : undefined;
  }

  /** The model failed (not a cancel): rule it out for this turn and take the next best for the tier. */
  failover(failed: string): AutoPick | undefined {
    if (this.switches >= MAX_SWITCHES) { return undefined; }
    this.out.add(failed);
    const m = pickAutoModel(this.tier, this.context());
    return m !== failed && !this.out.has(m) ? this.moveTo(m, this.tier, `${failed} did not answer`) : undefined;
  }

  private moveTo(model: string, tier: Tier, reason: string): AutoPick {
    this.switches++;
    this.model = model;
    this.tier = tier;
    return { model, tier, reason };
  }

  /** A model for the turn's diff review: the best other model, if it is nearly as accurate as the author. */
  reviewer(): string | undefined {
    const ctx = this.context();
    const author = profileOf(this.model, ctx.stats).quality;
    const other = rankModels('strong', { ...ctx, exclude: [...(ctx.exclude ?? []), this.model] })[0];
    return other && profileOf(other, ctx.stats).quality >= author - 10 ? other : undefined;
  }
}
