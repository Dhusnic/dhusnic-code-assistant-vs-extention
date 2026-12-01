# Token optimization, phase 1

27 Nov 2026. Extension version 0.36.0, model `qwen3-coder-next`. Background, the Cline and Claude Code comparison, and the full list of ideas are in [TOKEN-USAGE-REPORT.md](TOKEN-USAGE-REPORT.md), section 5.

**Result:** the four low-risk file-read changes save about **1–2.5%** of input tokens: 1.2% when replaying real chats and 2.4% in the 40-task eval. No accuracy loss was seen (71/80 against 69/80 eval runs passed). The long-chat test was too noisy to detect a saving of this size.

**Status:** the changes are in the working tree on `main` (on top of commit `0628366`), not committed. Other uncommitted changes not from phase 1 are in `runtime.ts`, `package.json` and `package-lock.json`.

## What changed

| # | Change | Where |
|---|---|---|
| 1 | Out-of-date file reads (a later read covers the same lines) are replaced by a short note between compactions, not only at compaction. To protect the gateway's prompt cache, this happens only when it frees at least 64,000 characters, as in Cline. | `src/core/compaction.ts` (`dropSupersededReads`, `OUTDATED_REWRITE_MIN_CHARS`), `compact()` in `src/core/agent.ts` |
| 2 | A re-read that returns exactly the same text as the latest earlier read of the same lines is stored as a short note pointing at the earlier copy. Before any trimming or summary, notes are expanded back to the full text, so a note never points at something removed. | `unchangedReadNote`, `expandUnchangedReads` in `compaction.ts`; the tool-result step in `agent.ts` |
| 3 | The `read_file` description asks the model to read several files with one call each in the same response. | `src/core/fstools.ts` |
| 4 | A file read cut by the size limit (20,000 characters) is cut at a whole line and ends with `[showing lines 1-N of M; read the rest with start_line N+1]`. Compaction reads this note, so a cut read only counts as covering the lines it showed. | `numberedLines` in `fstools.ts`; `shownRange` in `compaction.ts` |

**Bug found and fixed while testing:** before the fix, a cut whole-file read never counted as covering an earlier copy of the same file, so change 1 would never have removed big files.

**Tests:** 5 new tests in `src/test/readSavings.test.ts`. All 1,553 unit tests pass and lint is clean.

## Measurements

### Replay of real chats (most reliable)

The 28 saved chats on this PC (1,533 model calls) were replayed through the old and the new rules, with no model involved. For each call the input is the history so far plus 10,000 tokens of fixed prompt and tools.

| | Input tokens |
|---|---|
| Old rules | 98,193,244 |
| New rules | 97,016,202 |
| Change | **−1.2%** |

- **What fired:** 15 unchanged-read notes and 1 rewrite between compactions.
- **Coverage:** the replay measures changes 1 and 2 only. Changes 3 and 4 change what the model does, so they cannot be replayed.
- **Biggest single chat:** −8.0%. Most chats changed by 0.1% or less.

**Why the saving is small:** of 173 re-reads of a file already read in the same chat, 149 asked for a different line range (for example paging through a file), 16 repeated the same read after the file changed, and 8 repeated it with the same text. Dropping out-of-date reads before every call, ignoring the cache, would still save only 3.0%. With a 16,000-character minimum it would save 1.5%.

### Long-chat test, old build against new build

The "old build" is the same working tree with only the four changes removed. Both builds solved the same 25 tasks in one chat, twice, at the same time and with the default compaction setting (0.75). Logs: `eval-results/long-session/2026-11-27T07-58-09-347Z-old` and `...-643Z-new`.

| | Old build | New build | Change |
|---|---|---|---|
| Tasks passed | 36/50 | 39/50 | +3 |
| Input tokens | 110,042,113 | 113,781,245 | +3.4% |
| LLM calls | 1,109 | 1,091 | −1.6% |
| Input per call | 99,226 | 104,291 | +5.1% |
| Compactions | 1 | 2 | |

**How to read it:** this test is too noisy to measure a change of about 1%. Before either chat had compacted, the new build used 5.3% less input in run 1 and 23.7% more in run 2. Differences in what the model chose to do outweigh these changes. The +3 passes are also within chance.

### Short tasks (normal 40-task eval)

Both builds side by side, 40 tasks × 2 runs, default settings (self-review medium, diagnose-first on), at the same time as the long-chat test. Results: `eval-results/ab-old` and `eval-results/ab-new`.

| | Old build | New build | Change |
|---|---|---|---|
| Runs passed | 69/80 (86%) | 71/80 (89%) | +2 |
| Input tokens | 24,921,817 | 24,322,666 | **−2.4%** |
| Output tokens | 574,704 | 573,578 | −0.2% |
| LLM calls | 1,787 | 1,783 | −0.2% |
| Input per call | 13,946 | 13,641 | −2.2% |
| Input per task run | 311,523 | 304,033 | −2.4% |
| Timeouts | 0 | 0 | |

- **Per task:** the new build used less input on 21 of 40 tasks; the median task changed by −1.5%. So the −2.4% is small and close to chance, but it points the same way as the replay.
- **Accuracy:** 6 tasks differed by one pass, 4 in favour of the new build and 2 against (`cursor-pagination`, `debounce-trailing`). No sign of lost accuracy.

## What would save more (simulated, accuracy not measured)

Simulated on the same 28 chats. These are upper limits on the token saving. Options B and C rewrite earlier messages more often, which breaks the gateway's prompt cache; a token count does not show that cost.

| Method | Input change | Accuracy risk |
|---|---|---|
| A. Cut old tool results to 8,000 characters, keeping head and tail (Cline's limit) | −6.9% | Medium: the model may need what was cut |
| A. Same at 4,000 characters | −11.5% | Higher |
| B. Clear old tool results above 100k tokens, keeping the newest 10 | −10.8% | Medium |
| B. Clear old tool results above 60k tokens, keeping the newest 20 | −25.0% | Medium |
| C. Compact at 0.4 instead of 0.75 | about −17% in one run | Unknown |

Savings over about 10% need trimming information the model can see. Cline and Claude Code both do something like A or B and give the model a way to get the full text back (Cline's cache link, Claude Code's saved output file). Each option must be measured for accuracy before it ships.

## Phase 2 candidates

1. Option A or B behind a setting, with a tool to get a cleared result back.
2. Three more runs of the compaction test at 0.4, plus a test where later requests depend on earlier ones.
3. Ask the gateway team whether prefix caching is on and to report cached tokens.

## How to repeat the measurements

From the project folder, after `npm run compile`. The scripts in `eval-results/` are not in Git.

```powershell
node --env-file="$HOME\.infraon-eval.env" eval-results/long-session/measure.js --ratios 0.75 --repeat 2 --label new
```

To compare against another build, compile it into its own folder and pass `--out <that folder>\out --label old`.
