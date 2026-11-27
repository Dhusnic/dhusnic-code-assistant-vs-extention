# Token optimization, phase 2

27 Nov 2026. Extension version 0.36.0, model `qwen3-coder-next`. Follows [phase 1](TOKEN-OPTIMIZATION-PHASE-1.md), whose four file-read changes saved about 1–2.5%.

**Result:**
- **Always on:** shortening old edit arguments saves about **4%** more input on real chats than phase 1 (5.3% in total against no changes).
- **New setting, off by default:** `infraonAssistant.clearOldToolResults` saves about **21%** on real chats. In long-chat tests the saving was 5–20% per round (it starts only once a chat passes about 60k tokens).
- **Accuracy: no loss.** In 5 long chats per build run side by side, phase 2 (clearing off) passed 108/125 against phase 1's 104/125 (p = 0.48). Clearing on was not part of that comparison; in earlier rounds it passed 83% against 88%, within the variation between chats.
- **Bugs fixed on the way:** a command that prints without end could crash the extension host; the diagnose-first check left the agent stuck repeating refused diagnoses (2 of 9 long chats before the fix, 0 of 3 after).

**Status:** on branch `feature/token-optimization-phase-2`.

## What changed

| # | Change | Where |
|---|---|---|
| 1 | **Old edit arguments shortened.** Once an edit is older than the newest 8 messages, the model sees only the path, the line counts and a note that the file on disk has the result. The Working state block still counts changed lines correctly. Always on. | `shortenOldEditArgs` in `src/core/compaction.ts` |
| 2 | **Old tool results cleared** (setting `infraonAssistant.clearOldToolResults`, default off). Above about 60k tokens of history, every tool result but the newest 20 becomes a short note with its id. Results of the task list, questions, diagnoses and sub-agents are never cleared. | `clearOldToolResults` in `compaction.ts`; setting in `package.json` and `src/host/hub.ts` |
| 3 | **`recall_result` tool.** Gives a cleared result back by id. Offered only once something was cleared, so other chats do not pay for its definition. | `RECALL_SPEC`, `recallResult` in `compaction.ts`; `execRecall` in `src/core/agent.ts` |
| 4 | **Full text kept, never sent.** Shortened arguments and cleared results keep their full text in a new `original` field that is stripped before every request. The chat view uses it, so old edits and results still show in full, also after reopening. | `ChatMessage.original` and `stripUiFields` in `src/core/llm.ts`; `historyToUi` in `src/core/sessions.ts` |
| 5 | **Note in long chats.** Above about 100k tokens, a new message gets a one-time note suggesting a new chat for unrelated work. Shown to the user only, never sent to the model. | `LONG_CHAT_TOKENS` in `agent.ts` |
| 6 | **Runaway command output capped (bug fix).** `run_command` kept all output in memory. A command that printed without end hit Node's string limit and crashed the whole process, which in VS Code is the extension host. It now keeps the first and last 1,000,000 characters and notes how much was dropped. The model sees at most 20,000 characters either way. | `HeadTail` in `src/core/fstools.ts` |

Changes 1 and 2 follow phase 1's rule: earlier messages are rewritten only when that frees at least 64,000 characters, so the gateway's prompt cache is broken rarely. Over the 1,533 replayed calls this happened 10 times.

**Also:** the eval takes `--clear-old-results on|off`, the long-chat script takes `--clear on`, and the settings table in the `update-config` skill lists the new setting. 6 new tests in `src/test/historySavings.test.ts`; all 1,559 unit tests pass and lint is clean.

## Not done, and why

| Item from the plan | Decision |
|---|---|
| Measure extra calls (D1) | **Measured; nothing changed.** In the 40-task eval, 42% of all agent steps came after the agent first said it was done: the checklist (23% of steps after it), self-review (20%), "try the changed code" (15%) and answer confirmation (4%). These checks raised the pass rate before (self-review alone: 74% to 82%), so making them cheaper needs its own accuracy test. |
| Shorter tool descriptions (C1) | **Not done.** The longest texts (`run_snippet`, `run_command`) carry fixes that raised accuracy. They save at most about 3% per call on short tasks and under 0.5% in long chats. |
| Load tool groups only when they apply (C2) | **Not needed for remote tools,** which already load only once a server is saved. Web and testing tools left as they are (deferring hurt tool choice before). |
| Multi-file `read_file` (D3) | **Not done.** Several `read_file` calls in one response already cost one round trip, and one call for many files would break the per-file tracking phase 1 relies on. |
| Cap old results (A3) | **Replaced by A2 (clearing),** which saves more and has a recovery tool. |
| Shrink old command output (A5), union-of-reads (A6) | **Not done:** at most 1.1% and 3.0%. |
| Compaction changes (B2, B3) | **Not done:** not measurable with these tests, and summary failures are rare. |
| Stop repeat loops sooner (D4) | **Not done:** changes agent behaviour; needs its own test. |
| Gateway prefix caching (E1), cheaper model (E2) | **For the gateway team.** |

## Measurements

### Replay of real chats

The 28 saved chats on this PC (1,533 model calls), replayed through each set of rules with no model involved. Input is the history so far plus 10,000 tokens of fixed prompt and tools per call.

| Rules | Input tokens | Change against no changes |
|---|---|---|
| No changes | 98,193,244 | |
| Phase 1 | 97,016,202 | −1.2% |
| Phase 2, clearing off | 92,962,128 | **−5.3%** |
| Phase 2, clearing on | 77,585,482 | **−21.0%** |

### Short tasks (40-task eval, 2 runs each)

Phase 1 build against phase 2 build with clearing on, side by side. Results: `eval-results/ab2-p1` and `eval-results/ab2-p2`.

| | Phase 1 | Phase 2, clearing on | Change |
|---|---|---|---|
| Runs passed | 71/80 | 70/80 | −1 |
| Input tokens | 21,926,501 | 21,751,581 | −0.8% |
| LLM calls | 1,760 | 1,697 | −3.6% |
| Timeouts | 0 | 0 | |

Short tasks rarely grow large enough for phase 2 to change anything, so no saving was expected. Eight tasks differed by one pass, 4 each way. `config-deep-merge` went from 2 passes to 0, but those runs stayed far below the size where phase 2 rewrites anything, and the task passed only 1 of 2 in both earlier evals.

### Long chats (25 tasks in one chat, compaction setting 0.75)

Three rounds of runs. In each round the builds ran side by side, so gateway load affected them alike. Logs: `eval-results/long-session/2026-11-27T09-35-*-p1`, `...10-21-*-p2`, `...-p2-clear-on`, `...-p2-clear-off`, `...-p1-again`.

| Chat | Phase 1 | Phase 2, clearing on | Phase 2, clearing off |
|---|---|---|---|
| Round 2, run 1 | 22/25, 57.9M | 5/25, 50.1M (stuck, see below) | |
| Round 2, run 2 | 24/25, 51.9M | 20/25, 38.6M (1 gateway error) | |
| Round 3 | 20/25, 52.7M | 21/25, 42.0M | 21/25, 65.3M |
| **Total** | **66/75, 162.5M** | **46/75, 130.7M** | **21/25, 65.3M** |
| Without the stuck chat | 66/75 (88%) | 41/50 (82%) | 21/25 (84%) |

- **Tokens:** clearing used 20% less input than phase 1 per chat on average (43.6M against 54.2M). The clearing-off chat used more than phase 1 (65.3M), which shows how much chats vary on their own: with the same settings, chats differ by up to about 25%.
- **What fired:** in the round 3 clearing-on chat, one rewrite at task 14 cleared 12 old results and shortened 31 old edits. Of the 12 tasks after that, 11 passed. The model never needed `recall_result`.
- **Accuracy:** 82% against 88% is within the variation between chats (phase 1 itself ranged from 80% to 96%), so no accuracy loss is shown, but none is ruled out either.

**The stuck chat** (round 2, run 1, 5/25) failed for a reason unrelated to phase 2. From task 2 the agent's `record_diagnosis` calls were refused again and again, and later tasks copied that pattern from earlier in the chat. At task 2 the chat was about 27k tokens, far below the size where any phase 2 change applies, and the diagnosis check reads only the files read and the runs recorded. The rejections say the cited reproduction command "was not run since the bug was reported": the check matches the command text exactly, and this test makes the agent prefix every command with `cd <task folder>;`. The same rejections appeared in the clearing-off chat. In a normal workspace commands rarely need that prefix, but it is a weakness worth a separate fix.

### After the diagnosis fix (round 4)

Three more chats on the phase 2 build with the diagnosis fix (commit `27f0666`), side by side, at 0.75. Logs: `eval-results/long-session/2026-11-27T12-17-*-fix-*`.

| Chat | Passed | Input | Results cleared | Edits shortened | Diagnosis accepted / refused | Repeated `record_diagnosis` |
|---|---|---|---|---|---|---|
| Clearing on, A | 19/25 | 62.2M | 27 (from task 15) | 56 | 11 / 13 | 0 |
| Clearing on, B | 23/25 | 55.9M | 17 (from task 17) | 43 | 9 / 15 | 3 |
| Clearing off | 20/25 | 61.9M | 0 | 55 | 10 / 7 | 0 |

- **Diagnosis loops are gone in this sample:** no chat got stuck, against 2 of 9 chats before the fix (31 and 16 repeated calls). After each of the 9 refusals for a never-run command, the agent's next diagnosis was accepted.
- **Refusals that remain are correct:** the agent cited a command that differs from what it ran (shortened or rewritten). A full folder path in a `cd` prefix is now matched correctly.
- **Tokens:** clearing started late in these chats (tasks 15 and 17), so it saved little here: 59.1M per chat with clearing against 61.9M without (−5%).

**All long chats at 0.75 today, leaving out the stuck chat:**

| Build | Chats | Passed | Input per chat |
|---|---|---|---|
| Phase 1 | 3 | 66/75 (88%) | 54.2M |
| Phase 2, clearing on | 4 | 83/100 (83%) | 49.7M |
| Phase 2, clearing off | 2 | 41/50 (82%) | 63.6M |

Both phase 2 variants passed about 5 points fewer than phase 1. That is within the variation between chats (phase 1 alone ranged from 80% to 96%), and in the one round where all three builds ran side by side (round 3) phase 2 passed as many or more (21, 21 against 20). With this few chats, a small accuracy cost from phase 2 is neither shown nor ruled out. Input per chat also varies more between rounds than between builds, because gateway load and the agent's choices differ; the replay of real chats is the more reliable token measure.

### Side by side, 5 chats per build (round 5)

To settle the 5-point gap: 5 chats on phase 1 and 5 on phase 2 (clearing off, the shipped default), all 10 at the same time, at 0.75. Both builds have the diagnosis fix, so phase 2 is the only difference. Logs: `eval-results/long-session/2026-11-27T*-r5-*`.

| | Phase 1 + fix | Phase 2 + fix (clearing off) |
|---|---|---|
| Passed per chat | 20, 22, 22, 19, 21 | 23, 21, 21, 20, 23 |
| **Total passed** | **104/125 (83.2%)** | **108/125 (86.4%)** |
| Gateway errors | 2 | 1 |
| Stuck chats | 0 | 0 |
| Input per chat | 52.9M (46.3–59.7M) | 60.8M (53.4–66.9M) |
| LLM calls | 2,733 | 2,954 |

- **Accuracy: no loss.** Phase 2 passed 4 more tasks. A permutation test on the per-chat pass counts gives p = 0.48, so the builds pass equally well within chance. The earlier 5-point gap was variation between chats.
- **Tokens: the long-chat test cannot measure phase 2's saving.** Phase 2 used 15% more input (p = 0.06), but the gap opened at task 2, long before any phase 2 change applies (old edits were first shortened at task 11 or 20; clearing was off). One phase 2 chat took 50 calls on task 2 against 18–29 in the phase 1 chats, which left about 25k extra tokens of history that every later call resent. An early detour like this outweighs everything phase 2 changes. The replay of real chats (−5.3% with clearing off) remains the token measure.

### Compaction at 0.4 with clearing on

| | Tasks passed | Input tokens |
|---|---|---|
| Phase 2, clearing on, 0.4 (2 chats) | 42/50 (84%) | 61.4M (30.7M per chat) |
| Phase 1, 0.75 (3 chats) | 66/75 (88%) | 162.5M (54.2M per chat) |

About 43% less input per chat than phase 1 at 0.75, at a similar pass rate. One of the two chats (18/25) had the same `record_diagnosis` rejections after a compaction. Together with the 27 Nov test (section 4 of the [usage report](TOKEN-USAGE-REPORT.md)), this is now three chats at 0.4.

## Recommendation

1. **Phase 2 with clearing off is ready to release:** old edit arguments are always shortened (about 4% more saving), with no accuracy loss in the side-by-side test.
2. **Turn on `clearOldToolResults` for long-chat users who want lower token use** (about 21% less input on real chats). Watch for the agent forgetting earlier results; it can recall them.
3. **Before turning clearing on by default:** the same side-by-side test with clearing on (5 chats each), plus a long-chat test whose later tasks depend on earlier ones, to show whether cleared results are missed.
4. **Diagnosis check: fixed** (`runKey` in `src/core/diagnosis.ts`). The logged refusals were for commands the agent never ran: it had tested with `run_snippet`, then cited an inline `node -e …` command instead of the `snippet#N` id. The refusal now names the snippet ids with their exit codes and suggests the one to cite. The matching also now counts the folder however it was given (`cwd`, one or more `cd` prefixes, or the root), so `node t.js` run with `cwd` "app" matches `cd app; node t.js`. In 3 long chats after the fix, none got stuck (see "After the diagnosis fix").
5. **Test cheaper end-of-turn checks** (42% of steps) as their own phase, against accuracy.

## How to repeat the measurements

From the project folder, after `npm run compile`. The scripts in `eval-results/` are not in Git.

```powershell
node --env-file="$HOME\.infraon-eval.env" eval-results/long-session/measure.js --ratios 0.75 --clear on --label clear-on
```

```powershell
npm run eval -- --repeat 2 --clear-old-results on
```

To compare with another build, compile it into its own folder and pass `--out <that folder>\out` to the long-chat script, or run `node <that folder>\out\eval\run.js --tasks eval\tasks` for the eval.
