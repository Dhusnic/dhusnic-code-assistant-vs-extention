/**
 * What the agents of one conversation share while they work in parallel: who owns which file, and a notebook.
 * Pure state, no editor access; SessionRuntime keeps one per session and hands each agent a view of it.
 *
 * File ownership. Two agents editing one file at the same time overwrite each other, and a prompt rule ("do not
 * split work that touches the same files") cannot stop that. So a sub-agent OWNS a file from its first edit (or from
 * an explicit claim_files) until its run ends; any other agent's edit of it is refused with a message naming the
 * owner, so the agent messages the owner or waits for it instead. A claim may name a folder (a trailing separator):
 * it covers everything below it. The main agent never claims (it coordinates and is idle most of the time) but is
 * refused like anyone else while a sub-agent owns a file. Commands run through run_command are not seen here; this
 * guards the file tools only.
 *
 * Notes. A small append-only notebook any agent can read, for facts several agents need (a schema, a contract, "use
 * user_id") so they are written once instead of repeated in every message. It lives as long as the session is open
 * (it is not saved with it) and is capped so it cannot grow without bound.
 */
import * as path from 'path';

export interface Claimant { id: string; role: 'main' | 'sub' }
export interface TeamNote { id: number; by: string; title: string; text: string; at: number }

export const MAX_NOTES = 200;
export const MAX_NOTE_CHARS = 4000;
/** What team_notes returns at most; older notes are left out of the listing (they stay stored). */
export const MAX_NOTES_LISTING = 12000;

const norm = (p: string, dir = false): string => {
  let r = path.resolve(p);
  if (process.platform === 'win32') { r = r.toLowerCase(); }
  return dir && !r.endsWith(path.sep) ? r + path.sep : r;
};

export class TeamState {
  private claims = new Map<string, string>();
  private labels = new Map<string, string>();
  private noteList: TeamNote[] = [];
  private noteSeq = 0;

  /** Names an agent for the refusal messages. */
  label(id: string, label: string): void { this.labels.set(id, label); }

  private describe(id: string): string { const l = this.labels.get(id); return l ? `${id} ("${l}")` : id; }

  /** The agent that owns this path (the file itself or a folder above it), if any. */
  ownerOf(abs: string): string | undefined {
    const p = norm(abs);
    const own = this.claims.get(p) ?? this.claims.get(p + path.sep);
    if (own) { return own; }
    for (let dir = path.dirname(p); ; ) {
      const hit = this.claims.get(dir.endsWith(path.sep) ? dir : dir + path.sep);
      if (hit) { return hit; }
      const up = path.dirname(dir);
      if (up === dir) { return undefined; }
      dir = up;
    }
  }

  /** Explicit claim. A path already owned by someone else is denied; the rest are granted. */
  claim(owner: string, paths: string[], isDir: (p: string) => boolean = (p) => /[\\/]$/.test(p)): { granted: string[]; denied: Array<{ path: string; owner: string }> } {
    const granted: string[] = [];
    const denied: Array<{ path: string; owner: string }> = [];
    for (const p of paths) {
      const dir = isDir(p);
      const key = norm(p, dir);
      const other = this.ownerOf(key);
      if (other && other !== owner) { denied.push({ path: p, owner: other }); continue; }
      this.claims.set(key, owner);
      granted.push(p);
    }
    return { granted, denied };
  }

  /** Gives paths back (all of the owner's when none are named). Returns what was released. */
  release(owner: string, paths?: string[]): string[] {
    const out: string[] = [];
    if (!paths) {
      for (const [k, o] of [...this.claims]) { if (o === owner) { this.claims.delete(k); out.push(k); } }
      return out;
    }
    for (const p of paths) {
      for (const key of [norm(p), norm(p, true)]) {
        if (this.claims.get(key) === owner) { this.claims.delete(key); out.push(p); }
      }
    }
    return out;
  }

  claimsOf(owner: string): string[] { return [...this.claims].filter(([, o]) => o === owner).map(([k]) => k); }

  /**
   * Called before an edit. Undefined lets it go ahead (a sub-agent that nobody owns the file for claims it now);
   * otherwise the refusal to give the model.
   */
  check(who: Claimant, abs: string, shown = abs): string | undefined {
    const owner = this.ownerOf(abs);
    if (owner && owner !== who.id) {
      const next = who.role === 'main'
        ? `Wait for it with wait_for_agents, or stop_agent it, before changing this file.`
        : `Do not edit it: send_message ${owner} what must change, or wait_for_agents on ${owner} if you need its result first.`;
      return `REFUSED: ${shown} is owned by agent ${this.describe(owner)}, which is still working on it. ${next}`;
    }
    if (!owner && who.role === 'sub') { this.claims.set(norm(abs), who.id); }
    return undefined;
  }

  /* ---------------------------------------------------------------- notes */

  addNote(by: string, title: string, text: string): string {
    const body = text.trim();
    if (!body) { return 'ERROR: "text" is required.'; }
    if (body.length > MAX_NOTE_CHARS) { return `ERROR: a note is at most ${MAX_NOTE_CHARS} characters; keep it to the facts others need.`; }
    if (this.noteList.length >= MAX_NOTES) { return `ERROR: the notebook is full (${MAX_NOTES} notes).`; }
    const note = { id: ++this.noteSeq, by, title: title.trim().slice(0, 80) || 'note', text: body, at: Date.now() };
    this.noteList.push(note);
    return `Note ${note.id} added.`;
  }

  readNotes(): string {
    if (!this.noteList.length) { return 'The notebook is empty.'; }
    const blocks = this.noteList.map((n) => `#${n.id} [${n.title}] from ${this.describe(n.by)}:\n${n.text}`);
    let out = '';
    let omitted = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (out.length + blocks[i].length > MAX_NOTES_LISTING) { omitted = i + 1; break; }
      out = `${blocks[i]}\n\n${out}`;
    }
    return `${omitted ? `(${omitted} older notes left out)\n\n` : ''}${out.trim()}`;
  }

  get noteCount(): number { return this.noteList.length; }
}
