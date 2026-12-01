# Infraon vs Cline: accuracy comparison, 2026-11-30

**Bottom line:** before the fix, Cline passed 88.3% of runs and Infraon 73.3%.

| Configuration | Infraon | Cline | Infraon avg time |
|---|---|---|---|
| Baseline (before the fix) | 73.3% | 88.3% | 8.4 s |
| **As shipped in PR #7** (prompt fix; self-review at its default, off at medium) | **80.0%** | 85.0% | 13.3 s |
| Prompt fix + self-review at medium (`--self-review always`) | **83.3%** | 83.3% | 19.2 s |

The prompt fix alone gains Infraon about 7 points and keeps it about 2× faster than Cline. Adding self-review at
medium effort brings it level with Cline, at Cline's speed. Cline's agent never changed, so its spread from 83.3% to
88.3% is run-to-run noise: treat differences of a few points as within it.

## Setup

| | |
|---|---|
| Extension | 0.34.0, plus the uncommitted change described under "The fix" |
| Cline | CLI 3.0.76 |
| Model | `qwen3-coder-next` on the company gateway (`INFRAON_EVAL_BASE_URL`) |
| Sampling | Forced to the same values for both agents by the metering proxy: temperature 0.7, top_p 0.8, top_k 20, repetition_penalty 1.05 |
| Effort | medium (the extension's default) |
| Tasks | All 40 tasks in `eval/tasks`, 3 runs per task per agent (240 runs per suite) |
| Grading | Hidden tests copied in only after the agent finishes; `mustNotChange` files enforced |
| Metering | Both agents reach the gateway through the local proxy in `src/eval/meter.ts`, so calls, time and tokens are counted the same way for both |

## 1. Baseline (before the fix)

| Agent | Pass rate | Avg / median time | Avg LLM calls | Avg tokens in / out | Timeouts |
|---|---|---|---|---|---|
| Infraon | **73.3%** (88/120) | 8.4 s / 6.6 s | 7.6 | 62,109 / 1,418 | 0 |
| Cline | **88.3%** (106/120) | 18.3 s / 14.0 s | 12.3 | 92,739 / 3,143 | 0 |

Infraon lost on 11 of the 12 tasks where the agents differed. It won only `add-months-clamp` (3/3 vs Cline's 1/3).
The worst losses were `dedupe-contacts`, `event-bus-once` and `invoice-rounding` (Infraon 0/3 on each).

## 2. Diagnosis: why Infraon lost

The run logs show one pattern:

1. Infraon reads the files, makes one edit, runs the project's existing tests, sees them pass, and finishes, often
   after only 4–6 LLM calls.
2. The existing tests don't cover the new requirements in the prompt, so the hidden tests fail.

Example: `dedupe-contacts` says "contacts without an email are always kept". Infraon's code dropped the second contact
that had no email. The visible test passed (1/1), and the hidden test failed. `event-bus-once` (`once` must return an
unsubscribe function) and `invoice-rounding` (round half away from zero) failed the same way.

Cline writes and runs its own quick checks for each requirement (27 commands on `invoice-rounding`, against Infraon's
4). That extra checking is where both its extra time and its extra accuracy came from.

Two causes in the code:

- **Prompt:** at medium effort, the system prompt only said "run the project's tests", and the medium effort hint is
  empty. Nothing asked the agent to check the request's own requirements.
- **Self-review:** the fresh-context review (`src/core/selfReview.ts`) asks "is every part of the request addressed?",
  but by default it runs only at high and max effort. The eval runner never passed the setting at all, so the review
  never ran in the eval.

## 3. The fix

- `src/core/prompts.ts`, rule 5 (Verify your work): passing existing tests is not enough. Before finishing, list every
  explicit requirement in the request (rules, edge cases, special values, and every "always", "never", "keep" or
  "without" condition) and prove each one with a new test case or a short `node -e` / `python -c` script.
- `src/eval/run.ts` and `src/eval/runner.ts`: a new `--self-review off|high|always` option. It defaults to `high`,
  the extension's own default, so the eval now behaves like the shipped extension.
- `src/test/evalCompare.test.ts`: a test for the new option.

The extension's own `infraonAssistant.selfReview` default is **unchanged** ("high": high and max effort only). The
after-fix numbers below used `--self-review always`, which turns the review on at medium effort.

## 4. Weak tasks: measuring each part of the fix

These are the 15 tasks where Infraon lost or both agents failed, 3 runs each, Infraon only.

| Variant | Pass rate | Avg time |
|---|---|---|
| Baseline | 31% (14/45) | ~10 s |
| Prompt fix only | 47% (21/45) | ~15 s |
| Prompt fix + self-review at medium | **58% (26/45)** | ~25 s |
| Cline, same tasks (baseline run) | 71% (32/45) | ~25 s |

The prompt rule alone helps, but the model often still skips it on short tasks. Self-review adds the most.

Reports: `eval-results/2026-11-30T11-08-47-945Z.json` (prompt fix only) and
`eval-results/2026-11-30T11-08-49-971Z.json` (prompt fix + self-review).

## 5. Full comparison after the fix

Prompt fix and `--self-review always`, all 40 tasks × 3 runs, both agents.

| Agent | Baseline pass | After-fix pass | Change | Avg / median time (before → after) | Avg LLM calls (before → after) |
|---|---|---|---|---|---|
| Infraon | 73.3% (88/120) | **83.3%** (100/120) | **+10.0 pts** | 8.4 / 6.6 s → 19.2 / 13.4 s | 7.6 → 13.3 |
| Cline | 88.3% (106/120) | **83.3%** (100/120) | −5.0 pts (noise) | 18.3 / 14.0 s → 19.9 / 13.8 s | 12.3 → 13.0 |

**Tokens:** the per-run logs don't record tokens, so after-fix token counts exist only for the 6 resumed tasks
(router-query through sql-params). On those, Infraon's average tokens went from 89k in / 2.1k out to 151k in / 4.8k
out (about 1.7× more). Cline used 120k / 4.0k before and 170k / 5.1k after on the same tasks.

### Per task (passes out of 3)

| Task | Infraon before | Infraon after | Cline before | Cline after |
|---|---|---|---|---|
| add-feature | 3 | 3 | 3 | 3 |
| add-months-clamp | 3 | 3 | 1 | 2 |
| api-options-object | 0 | 0 | 0 | 0 |
| async-foreach | 3 | 3 | 3 | 3 |
| bug-no-test | 3 | 3 | 3 | 3 |
| cache-single-flight | 3 | 3 | 3 | 3 |
| cli-exit-code | 0 | 1 | 1 | 1 |
| compose-middleware | 2 | 2 | 2 | 2 |
| config-deep-merge | 1 | **3** | 3 | 3 |
| crlf-edit | 3 | 3 | 3 | 3 |
| csv-quoted-fields | 3 | 3 | 3 | 3 |
| cursor-pagination | 0 | 0 | 0 | 0 |
| debounce-trailing | 1 | **3** | 3 | 3 |
| dedupe-contacts | 0 | **3** | 3 | 2 |
| env-flag-parsing | 1 | 2 | 3 | 3 |
| event-bus-once | 0 | **3** | 3 | 2 |
| extract-email-validation | 3 | 3 | 3 | 3 |
| fix-off-by-one | 3 | 3 | 3 | 3 |
| format-money | 3 | 3 | 3 | 3 |
| invoice-rounding | 0 | 1 | 2 | 3 |
| json-bom | 3 | 3 | 3 | 3 |
| logger-redact | 3 | 2 | 3 | 3 |
| lru-cache-recency | 3 | 3 | 3 | 3 |
| move-module | 3 | 2 | 3 | 1 |
| path-traversal | 3 | 3 | 3 | 3 |
| py-inventory-reserve | 3 | 3 | 3 | 3 |
| py-parse-duration | 2 | 3 | 3 | 3 |
| question-callers | 1 | 2 | 1 | 2 |
| question-env-var | 3 | **0** | 3 | 2 |
| question-status-code | 3 | 2 | 3 | 3 |
| rate-limiter | 3 | 3 | 3 | 3 |
| refactor-rename | 3 | 3 | 3 | 3 |
| retry-backoff | 3 | 3 | 3 | 2 |
| rollout-stable | 3 | 3 | 3 | 3 |
| router-query | 1 | **3** | 3 | 2 |
| search-default-page-size | 3 | 3 | 3 | 3 |
| search-upload-limit | 2 | 3 | 3 | 3 |
| slugify-accents | 3 | 3 | 3 | 3 |
| sort-versions | 2 | 2 | 3 | 2 |
| sql-params | 3 | 3 | 3 | 2 |

After the fix:

- **Infraon ahead:** add-months-clamp, dedupe-contacts, event-bus-once, move-module, retry-backoff, router-query,
  sql-params.
- **Cline ahead:** env-flag-parsing, invoice-rounding, logger-redact, question-env-var, question-status-code.

## 6. Full comparison with the shipped defaults (PR #7 as merged)

Committed branch (`47f8744`), extension defaults: the prompt fix, with self-review at its default of `high` (so it does
not run at medium effort). All 40 tasks × 3 runs, both agents, one uninterrupted run.

| Agent | Baseline pass | Shipped-defaults pass | Change | Avg / median time | Avg LLM calls | Avg tokens in / out |
|---|---|---|---|---|---|---|
| Infraon | 73.3% (88/120) | **80.0%** (96/120) | **+6.7 pts** | 13.3 s / 8.3 s | 8.5 | 73,294 / 1,711 |
| Cline | 88.3% (106/120) | **85.0%** (102/120) | −3.3 pts (noise) | 25.2 s / 15.8 s | 12.3 | 97,205 / 3,107 |

One Cline run (invoice-rounding, run 3) failed on a gateway timeout rather than on the task. It is counted as a failed
run in the 85.0%; counted as a pass, Cline would be at 85.8%. One Infraon run also hit a gateway error but passed after
a retry. No run hit the eval's per-task time limit.

Tasks whose results changed or differ (all other tasks: 3/3 for both agents, before and after):

| Task | Infraon before | Infraon after | Cline before | Cline after |
|---|---|---|---|---|
| add-months-clamp | 3 | 3 | 1 | 1 |
| api-options-object | 0 | 1 | 0 | 0 |
| cli-exit-code | 0 | 0 | 1 | 1 |
| compose-middleware | 2 | 3 | 2 | 3 |
| config-deep-merge | 1 | 1 | 3 | 3 |
| cursor-pagination | 0 | 0 | 0 | 0 |
| debounce-trailing | 1 | 2 | 3 | 3 |
| dedupe-contacts | 0 | 0 | 3 | 2 |
| env-flag-parsing | 1 | 0 | 3 | 2 |
| event-bus-once | 0 | 1 | 3 | 3 |
| invoice-rounding | 0 | 1 | 2 | 2 |
| path-traversal | 3 | 3 | 3 | 1 |
| py-parse-duration | 2 | 3 | 3 | 3 |
| question-callers | 1 | 2 | 1 | 3 |
| question-env-var | 3 | 2 | 3 | 3 |
| retry-backoff | 3 | 3 | 3 | 2 |
| router-query | 1 | 3 | 3 | 2 |
| search-upload-limit | 2 | 2 | 3 | 3 |
| sort-versions | 2 | 3 | 3 | 2 |

Compared with section 5, the tasks self-review fixes and the prompt rule alone does not are mainly `dedupe-contacts`
(0/3 here, 3/3 with self-review), `config-deep-merge` (1 vs 3) and `event-bus-once` (1 vs 3). On those the model still
skips the requirement check unless the review asks.

Report: `eval-results/2026-11-30T16-04-19-573Z.json`.

## 7. Open items

- **question-env-var (3/3 → 0/3 with self-review, 2/3 with the defaults).** In the three runs in section 5 the agent
  read `src/config/index.js` but not `src/config/env.js`, which adds the `ACME_` prefix, so it answered `UPLOAD_ROOT`
  instead of `ACME_UPLOAD_ROOT`. The baseline runs read both files. The 2/3 in section 6 suggests this is mostly
  run-to-run variation in what the agent reads. Question tasks may still need their own rule: trace a value to where
  it is actually read, including prefixes and overrides.
- **Self-review false positives.** On question-env-var the reviewer flagged a harmless trailing newline and a format
  problem that wasn't there. That costs extra calls but changed no outcome.
- **Both agents fail api-options-object and cursor-pagination (0/3 with self-review, section 5).** With the shipped
  defaults (section 6) Infraon passed api-options-object once (1/3); the other three results stayed at 0/3. Check
  whether these tasks or their graders are stricter than their prompts.
- **invoice-rounding is still weak for Infraon (1/3 vs Cline's 3/3 in section 5; 1/3 vs 2/3 in section 6, where one
  Cline failure was the gateway timeout).**
- **Decision needed: run self-review at medium effort by default?** With the shipped defaults Infraon is at 80.0%
  (13.3 s per task). Self-review at medium takes it to 83.3%, level with Cline, but at about 19 s per task and about
  1.7× the baseline's tokens, which is Cline's speed.
- **Small samples.** With 3 runs per task, single-task swings of one or two passes are mostly noise. Cline moved
  −5 points with no change to its agent.
- **Node 20.** `npm run test:unit` relies on `node --test` globs, which need Node 21 or later. Use
  `node --test out/test/*.test.js` on Node 20. Six repoMap tests are cancelled on Node 20 with or without this change.

## 8. Reproducing

```bash
npm install --prefix ~/tools/cline cline
export INFRAON_EVAL_BASE_URL=<gateway>/v1 INFRAON_EVAL_API_KEY=<key> INFRAON_EVAL_MODEL=qwen3-coder-next INFRAON_EVAL_ALLOW_SELF_SIGNED=1
npm run eval -- --agent both --cline ~/tools/cline --repeat 3                          # extension defaults, as in section 6
npm run eval -- --agent both --cline ~/tools/cline --repeat 3 --self-review always     # as in section 5
```

The gateway must be reachable (company network or VPN). If it isn't, runs fail with `ETIMEDOUT` and their results
mean nothing.

## Raw results (git-ignored, on the machine that ran them)

- Baseline: `eval-results/2026-11-30T09-52-22-806Z.json`
- Weak tasks: `eval-results/2026-11-30T11-08-47-945Z.json` and `eval-results/2026-11-30T11-08-49-971Z.json`
- Full after-fix run: tasks 1–34 are in `eval-results/full-after-fix.log` (runs `2026-11-30T12-59-10-826Z`; that run
  was interrupted by a session restart). Tasks 35–40 are in `eval-results/2026-11-30T14-57-24-903Z.json`.
- Full shipped-defaults run: `eval-results/2026-11-30T16-04-19-573Z.json`
