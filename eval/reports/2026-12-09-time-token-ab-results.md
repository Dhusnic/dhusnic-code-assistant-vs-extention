# Infraon time and token A/B on qwen3-coder-next: results of the plan's arms

9 Dec 2026. 40 tasks × 5 repeats per arm (200 runs), `qwen3-coder-next`, effort medium, self-review always, gateway `172.16.48.75`. Follows `2026-12-09-time-token-plan.md`.

**Verdict: no change passes the plan's hard rule, and none gets Infraon close to Cline's time.** Every arm is within run-to-run noise of baseline on the overall pass rate, but each one either loses 2 or more passes on a task or shows at least one run the review broke. Nothing here is ready to ship on this evidence.

## How the arms were run

- **Baseline:** `main` (4c09cc5). **A1:** branch `perf/cut-infraon-overhead` (trimmed prompt and tools). Both ran with the same defaults as `main` otherwise. **Cline:** the same tasks, same gateway, same metering proxy.
- **Arms A4, B2, B3+B4, B5, C1:** build `perf/b-c`, all with `--early-review --grade-before-review` as the base, plus one flag each (`--front-checklist`, `--batch-hint --quiet`, `--review-evidence`, `--rewrite-min-chars 16000`). So B2 to C1 are compared with the early-review arm as well as with baseline.
- Each arm ran as two processes (20 tasks each). A session ended at about 11:26 IST and cut the arms short. The unfinished halves were rerun from the task where they stopped. For any task that was cut mid-way, all 5 runs were redone, and the partial runs were discarded. Finished tasks keep their original runs.
- Not covered: A2, A3 and A5, B1 (lean end, which the plan notes failed `config-deep-merge`), D1 to D3. They were not run in this session.

## Summary

| Arm | Pass rate | Per repeat (1 to 5) | Time per run (avg / median) | LLM calls | Input tokens | Output tokens |
|---|---|---|---|---|---|---|
| Baseline (`main`) | **90.5%** (181/200) | 95, 95, 88, 90, 85 | 78.7 s / 54.5 s | 22.6 | 305,322 | 7,307 |
| A1 trimmed prompt | **91.0%** (182/200) | 85, 95, 95, 88, 92 | 76.7 s / 56.4 s | 22.5 | 269,603 | 7,063 |
| A4 early review | **86.0%** (172/200) | 85, 85, 92, 88, 80 | 76.3 s / 58.0 s | 22.3 | 266,874 | 6,215 |
| B2 front checklist | **88.5%** (177/200) | 88, 85, 85, 90, 95 | 76.8 s / 59.1 s | 22.1 | 264,057 | 6,257 |
| B3+B4 batch hint, quiet | **87.5%** (175/200) | 85, 90, 85, 88, 90 | 72.7 s / 55.0 s | 21.0 | 243,775 | 5,874 |
| B5 review evidence | **86.0%** (172/200) | 85, 85, 88, 90, 82 | 66.3 s / 52.1 s | 22.0 | 262,564 | 6,175 |
| C1 rewrite at 16k chars | **89.0%** (178/200) | 95, 92, 82, 85, 90 | 66.3 s / 50.6 s | 21.7 | 257,176 | 6,156 |
| Cline | **83.0%** (166/200) | 85, 85, 82, 82, 80 | 33.8 s / 25.2 s | 12.5 | 98,106 | 3,303 |

No run timed out in any arm.

**Noise:** baseline's own five repeats range from 85% to 95%, a 10-point spread, so differences of a few points between arms are not measured gains or losses.

**Time caveat:** baseline, A1 and Cline ran side by side on the gateway that morning. The later arms ran with a different load, so their times are indicative. Cline's time advantage (about 34 s against 66 to 79 s) is far larger than any load effect.

## The hard rule, arm by arm

Rule: pass rate within noise of baseline, **and** no task loses 2 or more passes of 5, **and** 0 runs broken by the review.

| Arm | Overall vs baseline | Tasks losing 2+ passes vs baseline | Runs the review broke | Result |
|---|---|---|---|---|
| A1 trimmed prompt | +0.5 pts | none | 1 of 197 | **fails** |
| A4 early review | -4.5 pts | add-months-clamp (5→3), config-deep-merge (5→1), invoice-rounding (3→1) | 2 of 196 | **fails** |
| B2 front checklist | -2.0 pts | none | 4 of 199 | **fails** |
| B3+B4 batch hint, quiet | -3.0 pts | env-flag-parsing (5→3) | 4 of 197 | **fails** |
| B5 review evidence | -4.5 pts | cli-exit-code (3→1) | 3 of 198 | **fails** |
| C1 rewrite at 16k chars | -1.5 pts | config-deep-merge (5→3) | 2 of 196 | **fails** |

Baseline has no review grading (it ran without `--grade-before-review`), so its broken count is not available.

## Time and tokens against baseline

| Arm | Time per run | Input tokens | LLM calls |
|---|---|---|---|
| A1 trimmed prompt | -3% | -12% | -1% |
| A4 early review | -3% | -13% | -1% |
| B2 front checklist | -2% | -14% | -2% |
| B3+B4 batch hint, quiet | -8% | -20% | -7% |
| B5 review evidence | -16% | -14% | -3% |
| C1 rewrite at 16k chars | -16% | -16% | -4% |
| Cline | -57% | -68% | -45% |

- **Best on time:** B5 and C1, both about 16% faster than baseline (66.3 s). Both also failed the rule above.
- **Best on tokens:** B3+B4 at −20% input. Prompt trimming (A1) gave −12%.
- **Against Cline:** the best Infraon arm is still about twice as slow (66 s against 34 s) and sends about 2.5 times the input tokens (243k to 270k against 98k). The plan's estimate for A+B was about 43 s. None of the measured arms reaches it.

## The review step

Across the six graded arms (1183 runs): the reviewer reported issues in 1062 (90%), fixed 28 runs that were failing before the review (2.4%), and broke 16 runs that were passing (1.4%).

| Arm | Runs graded | Reviewer found issues | Fixed by review | Broken by review |
|---|---|---|---|---|
| A1 trimmed prompt | 197 | 176 | 6 | 1 |
| A4 early review | 196 | 178 | 4 | 2 |
| B2 front checklist | 199 | 179 | 4 | 4 |
| B3+B4 batch hint, quiet | 197 | 176 | 2 | 4 |
| B5 review evidence | 198 | 178 | 5 | 3 |
| C1 rewrite at 16k chars | 196 | 175 | 7 | 2 |

The plan reported 0 broken in 117 earlier runs. This larger sample does show a small number (1 to 4 per arm). The review still fixes more than it breaks overall, which supports keeping it, but the plan's "0 broken" gate is not met by any arm. The next section reads the logs of all 16.

## Why the review broke 16 runs

I read the log of each of the 16 runs (and the saved review reply for 15; the A1 run predates the review files). **In all 16, the review was the cause, not run-to-run variation.** The code passed the hidden check when the reviewer saw it. The reviewer reported a finding that was wrong, or a doubtful reading of the request. The agent then accepted it and edited correct code into failing code. This is the same failure the plan recorded for the two reverted changes (section 5 of the plan), and it appears in arms that do not touch the follow-up wording.

| Task | Arms (runs broken) | What the reviewer claimed | What the agent did | Why it failed |
|---|---|---|---|---|
| `json-bom` | A4, B2, B3+B4, B5, C1 (5) | An empty or whitespace-only file must return `{}`, because the request says "no settings ({})" | Changed the code from returning the defaults to returning `{}` | The hidden test expects the defaults (`syncIntervalSec: 300, folders: []`). The request wording is ambiguous, and the plan already named this case |
| `question-status-code` | B2, B3+B4, B5 (3) | `ANSWER.txt` says 404, but "the comment exists, so 404 is inappropriate", and the right answer is 403 | Rewrote the answer from 404 to 403 ("The reviewer is correct") | The code deliberately returns 404 for a comment the user does not own. The agent had run a snippet showing 404, then dropped it. The reviewer saw only the one-line docs diff, not the code that sets the status |
| `invoice-rounding` | A1, B3+B4, B5, C1 (4) | Line amounts should be price × quantity rounded once; a rounding helper mishandles half-way negatives; double rounding | Rewrote `src/invoice.js`, 1 to 7 edits | The finding pointed at the right area, but the rewrite broke the half-away-from-zero rule the hidden test checks. The task is the weakest overall |
| `add-months-clamp` | A4 (1) | A garbled claim about `originalDate % 32` and clamping | Edited `src/dates.js` twice | The code was correct before the review |
| `move-module` | B2 (1) | Import paths in 3 files are wrong (`./text/strings` should be `../text/strings`) | Changed all 3 imports ("The reviewer is correct") without checking where the file lives | The paths were right |
| `sql-params` | B2 (1) | Placeholders overlap across filters when a value is an array | Rewrote the placeholder numbering | The original numbering passed the hidden test |
| `dedupe-contacts` | B3+B4 (1) | `Symbol(contact.name)` stops contacts without an email from merging | Changed how contacts without an email are keyed | The hidden test "merged by normalized email" failed after the change |

**Three patterns:**

1. **The same wrong finding returns across arms.** 12 of the 16 come from 3 tasks (`json-bom`, `question-status-code`, `invoice-rounding`), where the reviewer repeats the same false claim in run after run. Those 3 tasks, not the arm's change, explain most of the broken runs. The arms differ by only 1 to 4 broken runs, which is about what chance gives.
2. **The reviewer only sees the diff and the request.** For `question-status-code` it never saw the code that returns 404, so it argued from general REST practice. For `json-bom` it read "({})" literally.
3. **The agent trusts the reviewer.** In several logs it writes "the reviewer is correct" and edits straight away, without running the code against the claim. The review follow-up wording was not changed in any arm except B5, and B5 shows the same breaks as the others, so the flags did not cause this.

**What this means for the plan:**

- **A better reviewer is the lever.** It is Phase D (D1 to D3). The review files these arms saved are the replay set: each has the request, diff, reply and both grades. For the 16 broken runs the reviewer should say "looks good" or give a finding that holds up. For the 28 runs it fixed it must still flag the problem.
- **Do not fix this in the agent's follow-up wording.** Both reverts in the plan came from that, and the 16 runs here fail for the same reason.
- **Two cheaper options to test offline first:** (a) show the reviewer the code around the changed lines, so it can see why 404 is deliberate; (b) require a finding to quote the request sentence it breaks and to give an input with expected and actual output, as the plan proposes in D2.

## Per task (passes out of 5)

Only tasks where at least one arm did not pass 5 of 5 are listed. The other 18 tasks passed 5 of 5 in every arm.

| Task | Baseline (`main`) | A1 trimmed prompt | A4 early review | B2 front checklist | B3+B4 batch hint, quiet | B5 review evidence | C1 rewrite at 16k chars | Cline |
|---|---|---|---|---|---|---|---|---|
| add-months-clamp | 5/5 | 5/5 | 3/5 | 5/5 | 5/5 | 4/5 | 4/5 | 3/5 |
| api-options-object | 1/5 | 4/5 | 0/5 | 3/5 | 2/5 | 0/5 | 2/5 | 1/5 |
| async-foreach | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 4/5 | 5/5 |
| cli-exit-code | 3/5 | 2/5 | 4/5 | 3/5 | 4/5 | 1/5 | 2/5 | 0/5 |
| compose-middleware | 3/5 | 4/5 | 4/5 | 4/5 | 4/5 | 2/5 | 5/5 | 3/5 |
| config-deep-merge | 5/5 | 4/5 | 1/5 | 4/5 | 4/5 | 5/5 | 3/5 | 5/5 |
| cursor-pagination | 0/5 | 0/5 | 0/5 | 0/5 | 0/5 | 0/5 | 0/5 | 0/5 |
| debounce-trailing | 5/5 | 4/5 | 5/5 | 4/5 | 4/5 | 4/5 | 4/5 | 5/5 |
| dedupe-contacts | 5/5 | 5/5 | 4/5 | 4/5 | 4/5 | 5/5 | 5/5 | 2/5 |
| env-flag-parsing | 5/5 | 5/5 | 4/5 | 5/5 | 3/5 | 4/5 | 4/5 | 4/5 |
| event-bus-once | 4/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| invoice-rounding | 3/5 | 2/5 | 1/5 | 2/5 | 2/5 | 3/5 | 4/5 | 2/5 |
| json-bom | 5/5 | 5/5 | 4/5 | 4/5 | 4/5 | 4/5 | 4/5 | 5/5 |
| logger-redact | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 4/5 |
| move-module | 5/5 | 5/5 | 5/5 | 4/5 | 5/5 | 4/5 | 5/5 | 4/5 |
| question-callers | 4/5 | 4/5 | 4/5 | 4/5 | 3/5 | 3/5 | 3/5 | 3/5 |
| question-env-var | 5/5 | 5/5 | 5/5 | 4/5 | 5/5 | 5/5 | 5/5 | 3/5 |
| question-status-code | 5/5 | 5/5 | 5/5 | 4/5 | 4/5 | 4/5 | 5/5 | 5/5 |
| retry-backoff | 4/5 | 5/5 | 4/5 | 4/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| router-query | 5/5 | 5/5 | 4/5 | 5/5 | 4/5 | 4/5 | 5/5 | 5/5 |
| sort-versions | 4/5 | 3/5 | 5/5 | 5/5 | 3/5 | 5/5 | 4/5 | 2/5 |
| sql-params | 5/5 | 5/5 | 5/5 | 4/5 | 5/5 | 5/5 | 5/5 | 5/5 |

- **`cursor-pagination`** failed 0 of 5 in every arm, including baseline and Cline, on the same hidden test ("cursor pages"). It does not distinguish any change. Its hidden test is worth checking against the prompt.
- **`invoice-rounding`** and **`api-options-object`** are weak everywhere (baseline 3/5 and 1/5). Across all arms, nearly every `invoice-rounding` failure is the hidden test "each line is rounded half away from zero", and nearly every `api-options-object` failure is "fetchUsers takes an options object with defaults". Neither is specific to one arm.
- **`config-deep-merge`** is the clearest arm-specific loss: 5/5 on baseline, 1/5 on early review and 3/5 on C1. The plan already noted a similar loss for the lean-end arm.

## What to do next

1. **Do not ship A4, B2, B3+B4, B5 or C1 yet.** B2 is the closest: no task loses 2, the pass rate is within noise, but 4 runs were broken after review.
2. **A1 (trimmed prompt)** matches baseline on pass rate (91.0% against 90.5%) and cuts input tokens by 12%, and no task loses 2. It has 1 broken run of 197. By the strict rule it needs a look at that one run before it ships.
3. **The broken runs are the review's doing** (see the section above), so the "0 broken" gate is the right gate. Next: replay reviewer prompt variants on the saved review files (Phase D) and look at `config-deep-merge` in the early arm, which lost 4 passes and was not among the 16.
4. **Time to Cline is not closed by these changes.** The remaining gap is the work phase and the review round, which is Phase D in the plan. A4 and A5 were not built, so the plan's biggest estimated saving is untested.
5. **Raise `--repeat` or reuse these 200-run arms before concluding.** A 4-point gap between arms is inside the 10-point repeat spread.
