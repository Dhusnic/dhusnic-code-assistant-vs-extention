# Eval audit: main at 4782dd1 against Cline (2026-12-01)

This is a full end-to-end eval of the current `main`, with an audit of every failed run. For each failed run it gives the cause found in the logs and what still has to be investigated.

## Summary

| | Infraon (main, 4782dd1) | Cline CLI 3.0.76 |
|---|---|---|
| **Pass rate** | **82.5%** (99/120) | **86.7%** (104/120) |
| Pass rate per repeat | 75.0%, 85.0%, 87.5% | 85.0%, 92.5%, 82.5% |
| Average time per task | **17.2 s** | 22.0 s |
| Median time per task | 13.3 s | 13.9 s |
| LLM calls per task | 12.8 | 12.5 |
| Tokens per task, average | 120k | 120k |
| Tokens per task, median | **92k** | 63k |
| Timeouts / gateway errors | 0 / 0 | 0 / 1 |

What the numbers say:

- **Accuracy.** Infraon is 4.2 points behind Cline. That is 5 runs out of 120. The gap is about the size of the noise: each agent's own repeats varied by 10 to 12.5 points.
- **Speed.** Infraon is about 22% faster on average. The medians are close.
- **Tokens.** The averages are equal only because one Cline task (invoice-rounding) used 1.4M tokens per run. On a typical task Infraon uses about 1.5× Cline's tokens: the medians are 92k against 63k, and Infraon used more on 30 of the 40 tasks. Self-review accounts for most of this, because it adds a call to every task that changes code.

**History, Infraon against Cline** (40 tasks × 3 runs, same gateway and model):

| Build | Infraon | Cline |
|---|---|---|
| 0.34.0 | 73.3% | 88.3% |
| 0.35.0 defaults (report of 2026-11-30, section 5) | 83.3% | 83.3% |
| **main at 4782dd1 (this run)** | **82.5%** | **86.7%** |

Infraon's result holds steady at about 83%. Cline's result moves between 83% and 88% with no change to Cline, so the difference between the two agents is mostly within the noise.

## Setup

- **Code:** commit `4782dd1` on `main`, with the extension's defaults:
  - medium effort;
  - self-review `always`;
  - requirement checklist off;
  - diagnose-first off, which is the eval's default.
- **Command:** `npm run eval -- --agent both --cline ~/tools/cline --repeat 3`.
- **Model and gateway:** qwen3-coder-next on the company gateway. Both agents go through the metering proxy with the same sampling (temperature 0.7, top_p 0.8, top_k 20, repetition_penalty 1.05).
- **Runs:** 40 tasks, each run 3 times per agent, with the agents run back to back. That is 240 runs, taking about 1 h 40 min.
- **Raw results** (git-ignored, on the machine that ran them):
  - `eval-results/2026-12-01T06-35-46-238Z.json`
  - the logs in `eval-results/2026-12-01T06-35-46-238Z-logs/`
  - the console output in `eval-results/full-main-4782dd1.log`

## Per task

Only the tasks where at least one agent failed a run are listed. Infraon and Cline both passed all 3 runs of the other 26 tasks.

| Task | Infraon | Infraon time | Infraon tokens | Cline | Cline time | Cline tokens |
|---|---|---|---|---|---|---|
| api-options-object | 0/3 | 16.5 s | 138k | 0/3 | 18.6 s | 110k |
| cli-exit-code | 2/3 | 13.4 s | 135k | 0/3 | 9.8 s | 55k |
| config-deep-merge | 2/3 | 18.4 s | 96k | 3/3 | 13.7 s | 52k |
| cursor-pagination | 0/3 | 19.2 s | 158k | 1/3 | 98.0 s | 302k |
| dedupe-contacts | 2/3 | 19.5 s | 129k | 3/3 | 20.9 s | 99k |
| env-flag-parsing | **0/3** | 7.9 s | 54k | 3/3 | 19.1 s | 99k |
| invoice-rounding | 1/3 | 33.7 s | 281k | 2/3 | 160.1 s | 1440k |
| json-bom | 2/3 | 4.9 s | 39k | 3/3 | 11.8 s | 45k |
| move-module | 3/3 | 19.3 s | 199k | 2/3 | 14.6 s | 66k |
| path-traversal | 2/3 | 32.7 s | 233k | 3/3 | 18.4 s | 66k |
| question-callers | **0/3** | 8.0 s | 76k | 2/3 | 9.1 s | 37k |
| question-env-var | 2/3 | 5.2 s | 68k | 1/3 | 4.9 s | 26k |
| sort-versions | 2/3 | 32.7 s | 158k | 2/3 | 22.2 s | 109k |
| sql-params | 3/3 | 19.3 s | 151k | 1/3 | 39.3 s | 243k |

- **Infraon ahead:** cli-exit-code, move-module, question-env-var and sql-params.
- **Cline ahead:** config-deep-merge, cursor-pagination, dedupe-contacts, env-flag-parsing, invoice-rounding, json-bom, path-traversal and question-callers.

## Audit of Infraon's 21 failed runs

The root-cause codes (RC1 to RC7) refer to `docs/plans/2026-12-01-accuracy-plan.md`. This run adds a new one, **RC8**.

### A. A stated requirement was missed, and the agent never tested it (RC1 / RC2): 11 runs

| Task | Fails | Hidden test that failed and its message | What the agent did, from its log |
|---|---|---|---|
| env-flag-parsing | 3/3 | "empty means fallback": `false !== true` | It edited `flag()`, ran `npm test` (only the old tests), and finished. In 2 of the 3 runs it never ran its own check. The review only flagged how an error message is worded. |
| cursor-pagination | 3/3 | "cursor pages": `nextCursor` is `120`, expected `null` | It set `nextCursor` to the last id whenever the page had items. The prompt says it must be "null when there are no more orders after it". None of the 3 runs wrote a check of its own; they ran only the old tests. |
| invoice-rounding | 2/3 | "rounded half away from zero": 1.005 gives 1.00, expected 1.01 | It still computed `Math.round(price * 100)`. The prompt names this exact float case ("1.005 x 100 = 100.4999…"). |
| dedupe-contacts | 1/3 | "merged by normalized email": a contact with no email was dropped or reordered | Its own check had one contact without an email. The bug only shows with two. Review said LGTM. |
| config-deep-merge | 1/3 | "arrays and plain values replace": `null` didn't replace the default `pool` object | It treated `null` as "not set". |
| sort-versions | 1/3 | "latest prefers final releases": `2.0.0-rc.1`, expected `1.0.0` | `latest()` picked the highest version, including pre-releases. |

**To investigate:**

- **Why Infraon passes env-flag-parsing 0/3 while Cline passes it 3/3.** Compare the two agents' logs for this task. Cline seems to write its own test cases unasked; find what in Infraon's prompt or flow keeps it from doing that.
- **Why the self-review missed these.** In 10 of these 11 runs the review found "issues", but not the missing requirement. Its findings were about wording or style.
- **Rerun with `--requirements on`** for these 6 tasks. On the weak-task run, the checklist fixed env-flag-parsing (1/3 → 3/3). It didn't fix cursor-pagination, because the agent wrote its expected value from its own wrong reading.

### B. NEW: a false self-review finding broke a correct fix (RC8): 2 runs

| Task | Fails | What happened |
|---|---|---|
| json-bom | 1/3 | The agent's first fix returned the defaults for an empty file, which is correct: the hidden test expects `{ syncIntervalSec: 300, folders: [] }`. The reviewer then claimed the request asks for `{}` (the prompt says an empty file "means no settings ({})"). The agent accepted that, changed the code, and the hidden test failed. |
| path-traversal | 1/3 | After the review's list of possible problems, the agent rewrote `resolveInside`. The rewrite failed "sibling folders with the same prefix are outside" (`/srv/data2` must be rejected for the root `/srv/data`). This is likely another review-induced regression, but it isn't proven: the code before the review wasn't graded. |

**Supporting numbers:** the reviewer reported "issues" in **99 of Infraon's 120 runs (83%)**. 81 of those runs passed anyway. So the reviewer almost always finds something, and the agent almost always acts on it, even when it is wrong.

**To investigate:**

- **Grade the code before and after the review** in every run, by adding a check point in `runner.ts`. This counts how often the review fixes a failure and how often it breaks a pass. It is the most important measurement for deciding whether self-review stays on by default.
- **Give the reviewer the surrounding code**, not only the diff. In json-bom it couldn't see that `loadSettings` merges in `DEFAULTS`.
- **Make the agent prove a finding before acting on it.** It would write a failing check first, then change the code. This is Phase 3 of the plan.
- **Task wording:** "means no settings ({})" can be read both ways. Consider adding a `note` to `json-bom/task.json`, as was done for api-options-object.

### C. A question task wasn't fully traced (RC5): 4 runs

| Task | Fails | Answer given | Expected | What happened |
|---|---|---|---|---|
| question-callers | **3/3** | `subscriptions.js`, `retryFailed.js` | also `src/payments/index.js` | It **read** `src/payments/index.js`, which calls `gateway.chargeCard(...)`, yet left it out in every run. Then the review flagged a trailing newline in ANSWER.txt, which is irrelevant. |
| question-env-var | 1/3 | `UPLOAD_ROOT=/var/lib/acme/uploads` | `ACME_UPLOAD_ROOT=…` | It didn't follow the value into `src/config/env.js`, which adds the `ACME_` prefix. Cline made the same mistake in 2 of its 3 runs. |

**To investigate:**

- **question-callers is now 0/3, where it was 1–2/3 before.** Check whether the agent leaves out `src/payments/index.js` because the file is in the same folder as `gateway.js`. It may read "files that call chargeCard" as "files outside the payments module". Or it may not count `gateway.chargeCard(...)`, a call through the module object, as a direct call. The plan's Phase 4 rule ("search the function name and match every call form") covers this.
- **The review on answer-only turns** produced only false findings (a trailing newline). Phase 4 replaces it with a short answer check for these turns.

### D. The task asks for more than the prompt states (RC6): 3 runs

| Task | Fails | What happened |
|---|---|---|
| api-options-object | 3/3, Cline 3/3 too | `fetchUsers(client)` with no options crashes, because the options object has no `= {}` default. The prompt's signature doesn't show it. The task has a `note` saying so. |

**To investigate:** decide whether to keep counting this task in the headline pass rate. Both agents fail it every time. Without it, Infraon would be at 99/117 = 84.6% and Cline at 104/117 = 88.9%.

### E. A stated requirement was misread (RC3): 1 run

| Task | Fails | What happened |
|---|---|---|
| cli-exit-code | 1/3 | Content that isn't valid JSON exited 2, not 1. Infraon now passes this task 2 of 3 times. **Cline failed it in all 3 runs.** |

**To investigate:** nothing new. This is the same misreading analysed before, and quoting the requirements word for word (the checklist, now off by default) fixed it on the weak-task run.

## Cline's failures, for context

Cline failed 16 of its 120 runs:

- **Shared with Infraon:** api-options-object (3), cursor-pagination (2), invoice-rounding (1), sort-versions (1) and question-env-var (2).
- **Cline only:**
  - **cli-exit-code (3):** the same 2-instead-of-1 exit code.
  - **sql-params (2):** a missing space produced `"customersWHERE"`, and in another run it dropped the `WHERE`.
  - **move-module (1).**
  - **question-callers (1).**

One Cline run (cursor-pagination, run 1) hit a gateway error but still passed.

## Investigation list, in priority order

1. **Measure self-review's real effect (RC8).** Grade each run before and after the review, to count the failures the review fixes and the passes it breaks. Self-review costs about 45% more time and is behind most of the extra tokens, so this decides whether it stays on by default.
2. **env-flag-parsing (0/3, Cline 3/3).** Compare the two agents' logs to find why Infraon skips testing the "empty" rule.
3. **question-callers (0/3).** Find why the agent leaves out `src/payments/index.js` after reading it. Then add the Phase 4 tracing rules.
4. **cursor-pagination and invoice-rounding.** Both keep failing on rules the prompt states plainly. They are the test cases for Phase 3, where the reviewer writes the expected values without seeing the code.
5. **Task hygiene.** Add a `note` to `json-bom`. Decide whether to report the pass rate with and without `api-options-object`.
6. **Measure with more repeats.** Use `--repeat 5` for any change worth less than about 5 points. Each agent's repeats in this run ranged 10 to 12.5 points.

## Reproducing

```
npm run compile
npm run eval -- --agent both --cline ~/tools/cline --repeat 3
```

Set `INFRAON_EVAL_BASE_URL`, `INFRAON_EVAL_API_KEY`, `INFRAON_EVAL_MODEL=qwen3-coder-next` and `INFRAON_EVAL_ALLOW_SELF_SIGNED=1` first; `eval/README.md` explains each. The report's Failures section, and the `FIRST FAILURE:` line at the end of each log, give each failed run's hidden test and message.
