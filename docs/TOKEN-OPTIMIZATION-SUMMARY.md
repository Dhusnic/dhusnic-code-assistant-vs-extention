# Token optimization: complete summary

26–28 Nov 2026. Covers everything released in **0.37.0** (commit `36345ff` on `main`, installed 28 Nov). Model `qwen3-coder-next`. Details: [usage report](TOKEN-USAGE-REPORT.md), [phase 1](TOKEN-OPTIMIZATION-PHASE-1.md), [phase 2](TOKEN-OPTIMIZATION-PHASE-2.md).

## In one table

| | Before (0.36.0) | 0.37.0, default settings | 0.37.0 with `clearOldToolResults` on |
|---|---|---|---|
| **Input tokens, replay of real chats** | 98.2M | 93.0M (**−5.3%**) | 77.6M (**−21.0%**) |
| Input tokens, 40-task eval | | −2.4% (phase 1), then −0.8% (phase 2) | included in the −0.8% |
| **Tasks passed, 40-task eval** | 69/80, then 71/80 | 71/80, then 70/80 | 70/80 |
| **Tasks passed, long chats side by side** | 104/125 (83.2%) | 108/125 (86.4%) | 83% against 88% in earlier rounds (not side by side) |
| LLM calls, eval | 1,787 / 1,760 | 1,783 / 1,697 | |
| Task time, eval (average) | 60.9 s | 60.6 s / 64.2 s | |
| Output tokens | | unchanged (−0.2%) | +7% (within noise) |
| Prompt cache breaks (replay, 1,533 calls) | only at compaction | 3 more | 10 more |
| Crash on runaway command output | yes | **fixed** | fixed |
| Long chats stuck in diagnosis loops | 2 of 9 | **0 of 3**, then 0 of 10 | 0 |

"Before" and "after" pairs come from side-by-side runs (same tasks, same time, same gateway load).

## How much was reduced

**Where tokens went before:** real use on this PC averaged about 93,500 tokens per LLM call and 1.43 million per question (19–26 Nov, 2,492 calls). Over 99% is input, because every call resends the whole conversation. File reads were 41% of what was resent, command output 11% and edit arguments 10%.

**The most reliable measure is the replay:** the 28 saved chats on this PC, replayed through the old and new rules with no model involved, so the numbers are exact and repeatable.

| Rules | Input tokens | Saving |
|---|---|---|
| 0.36.0 | 98,193,244 | |
| + phase 1 (file reads) | 97,016,202 | −1.2% |
| + phase 2 (old edit arguments), the 0.37.0 default | 92,962,128 | **−5.3%** |
| + `clearOldToolResults` on | 77,585,482 | **−21.0%** |

**What a user would see:** at the earlier average of about 93,500 input tokens per call, the default saves roughly 5,000 tokens per call, and with clearing on roughly 19,600. The saving grows with chat length: short questions save almost nothing, long chats save the most.

**Why live tests show smaller or noisy numbers:** short eval tasks rarely grow large enough for these changes to apply (eval: −2.4% and −0.8%). In long chats, one early detour (a task that took 50 calls instead of about 20) adds about 25k tokens to every later call, which outweighs the changes. In the side-by-side long-chat test this made 0.37.0 use 15% more input by chance, starting at task 2, before any change had applied.

## How it affects everything else

| Area | Effect | Evidence |
|---|---|---|
| **Accuracy** | **No loss found.** | 40-task eval: 71/80 against 69/80, and 70/80 against 71/80. Long chats side by side: 108/125 against 104/125 (p = 0.48). |
| Accuracy with clearing on | Not settled | 83% against 88% across rounds that were not side by side, within the variation between chats (80–96%). Off by default until tested side by side. |
| Speed | No measurable change | Average task time 60.6 s against 60.9 s, and 64.2 s against 60.9 s; medians within 3 s. |
| Number of model calls | No change, or slightly fewer | −0.2% and −3.6% in the evals. |
| Output tokens | No change | −0.2% (phase 1); +7% with clearing on, within noise. |
| Gateway prompt cache | Rarely broken | History is rewritten only when that frees 64,000 characters: 3 extra rewrites in 1,533 calls by default, 10 with clearing on. |
| What the chat shows | Unchanged | Shortened edits and cleared results keep their full text in a field never sent to the model; the chat view uses it, also after reopening. |
| Reliability | Better | `run_command` no longer crashes the extension host on endless output. Diagnose-first no longer leaves the agent stuck repeating refused diagnoses. |
| New things users see | One note | Above about 100k tokens, a new message gets a one-time note suggesting a new chat for unrelated work. |
| New setting | `infraonAssistant.clearOldToolResults` | Off by default. With it on, the agent gets a `recall_result` tool once something is cleared; in tests it never needed it. |
| Tests | 1,553 → 1,561 unit tests, 72 slow tests | All pass in 0.37.0. |
| Package size | 2.23 MB `.vsix` | |

## What changed, by phase

**Phase 1 (file reads)**
1. Out-of-date file reads are dropped between compactions, only when that frees at least 64,000 characters.
2. An unchanged re-read is stored as a short note pointing at the earlier copy.
3. Long reads are cut at a whole line and say which lines were shown.
4. The model is asked to batch reads in one response.

**Phase 2 (history)**
1. Old edit arguments are shortened to the path and line counts. Always on.
2. `clearOldToolResults` setting with the `recall_result` tool. Off by default.
3. Full text kept for the chat view.
4. Long-chat note.
5. Fix: runaway command output.

**Diagnose-first fix:** a refused diagnosis names the `snippet#N` ids to cite, and runs match whatever folder form was used (`cwd`, `cd` prefixes, the root).

## Measured, not changed

- **End-of-turn checks are 42% of agent steps** (checklist, self-review, try-it, answer confirmation). They raised accuracy before (self-review: 74% to 82%), so they were left alone.
- **Compacting earlier (0.4 instead of 0.75)** used 17% less input in one run, and 43% less with clearing on (84% passed against 88%). Not the default.
- **Shorter tool descriptions, multi-file reads, other compaction changes:** left out; reasons in the phase 2 report.

## Still open

| Item | Status |
|---|---|
| Clearing on by default | Needs a side-by-side test with clearing on, and a test where later requests depend on earlier ones. |
| Phase 3: clear tool results of finished requests | In progress. Simulated at up to −35% on the saved chats, if applied on every call. |
| Cheaper end-of-turn checks | Not started; needs an accuracy test. |
| Gateway prefix caching | For the gateway team: lowers cost and latency, not the token count. |
| Release distribution | 0.37.0 is not pushed, signed, zipped or announced. The live gateway check was skipped (no key set). |
