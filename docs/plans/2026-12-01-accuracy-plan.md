# Accuracy plan: root causes of the remaining eval failures

Written 2026-12-01, against release 0.35.0, which passes 83.3% of eval runs with its defaults (100 of 120).

This document covers three things:

- every eval failure from the 0.35.0 runs, traced to its cause;
- the root causes those failures share;
- a phased plan to remove them, with the expected gain, the cost and the tests for each phase.

## 1. Sources

| Run | Configuration | Infraon | Cline | Raw results (git-ignored) |
|---|---|---|---|---|
| Section 5 of the eval report | Prompt fix + self-review always (the **0.35.0 defaults**) | 83.3% (20 failures) | 83.3% | `eval-results/full-after-fix*.log`, `2026-11-30T12-59-10-826Z-logs/`, `2026-11-30T14-57-24-903Z.json` |
| Section 6 of the eval report | Prompt fix, self-review off at medium | 80.0% (24 failures) | 85.0% | `eval-results/2026-11-30T16-04-19-573Z.json` and `-logs/` |

All runs: 40 tasks, 3 runs each, qwen3-coder-next, medium effort. The eval forces sampling at temperature 0.7.

For each failed run, I read:

- the hidden test that failed and its assertion message;
- the agent's tool calls in the run log, including what it ran to check its own work;
- for runs with self-review, the review's effect and what the agent did next;
- the task prompt and its reference solution in `eval/tasks/<task>/`.

## 2. The 20 failures with the 0.35.0 defaults

| Task | Fails | What went wrong | Was it stated in the prompt? | Cause |
|---|---|---|---|---|
| cursor-pagination | 3/3 | `nextCursor` is the last id even when no orders follow it (expected `null`). | Yes: "or null when there are no more orders after it". | RC1, RC2 |
| api-options-object | 3/3 | `fetchUsers(client)` with no options crashes: the options object has no `= {}` default. | Partly: the prompt shows the signature without `= {}`, and the test calls it with the options left out. | RC6 |
| question-env-var | 3/3 | Answered `UPLOAD_ROOT`. The real name is `ACME_UPLOAD_ROOT`, because `src/config/env.js` adds the prefix. | Yes ("find out from the code"). | RC5 |
| cli-exit-code | 2/3 | Content that isn't valid JSON exits 2, not 1. The agent then argued that "invalid JSON should exit 2". | Yes: "content is invalid (not JSON, …) … exit 1". | RC3, RC4 |
| invoice-rounding | 2/3 | `1.005 × 1` gives 1.00, not 1.01. | Yes, with the exact example "1.005 x 100 = 100.4999…". | RC2 |
| env-flag-parsing | 1/3 | An empty or blank variable doesn't return the fallback. | Yes: "An unset or empty variable returns the fallback". | RC1 |
| compose-middleware | 1/3 | A downstream error doesn't reach the upstream catch. The agent stopped after 26 tool calls. | Yes. | RC1, RC4 |
| logger-redact | 1/3 | A whole object under a sensitive key isn't replaced, or the caller's input is changed. | Yes ("at any depth", "must not be modified"). | RC1, RC2 |
| sort-versions | 1/3 | `latest()` returns a pre-release when a final release exists. | Yes. | RC1 |
| move-module | 1/3 | `src/reports/summary.js` still refers to `utils/strings`. The project tests passed, so the agent never searched for the old path. | Yes: "update every require … Do not leave … behind". | RC1 |
| question-callers | 1/3 | Missed `src/payments/index.js`, which calls `gateway.chargeCard(...)` through the module object. | Yes ("under any local name"). | RC5 |
| question-status-code | 1/3 | Self-review on an answer-only turn led the agent to **edit `src/http/errorHandler.js`**, a file the prompt said not to modify. | Yes: "Do not modify any other file". | RC5, RC4 |

**Summary:** 17 of the 20 failures break a rule the prompt states in words. The agent had the information and didn't check it. The other 3 are the `api-options-object` runs, where the test checks an implied convention.

With self-review off (section 6), the same causes account for the extra misses:

- `dedupe-contacts` 0/3: contacts with no email were dropped. The prompt says "always kept".
- `config-deep-merge` 1/3: a user value of `null` should replace the default ("plain values replace").
- `event-bus-once` 1/3: `once()` must return an unsubscribe function. One run also broke listener order, which the prompt doesn't state.
- `debounce-trailing` 1/3: after `flush()`, the pending call ran a second time.
- `search-upload-limit` 1/3: the agent fixed the constant but not the `>=` comparison.

## 3. Root causes

### RC1. The requirement check is advice, and nothing enforces it

Rule 5 of the system prompt (`src/core/prompts.ts`) tells the agent to list and prove every requirement. In most failed runs it never did:

- **cli-exit-code, env-flag-parsing and cursor-pagination** (self-review off): the agent edited, ran `npm test` (only the old tests), and finished. It wrote no script and no new test.
- **The host's end-of-turn gate** (`src/core/agent.ts`, around line 465) only checks that the project checks passed. It then says "Project checks passed", which reads as success.

The host already has the pattern needed to enforce a step: diagnose-first has the agent record a reproduction, then checks that the command ran after the last change (`ranAfterLastChange`, `reproNudged`). Requirements have no such gate.

### RC2. Self-checks print values instead of asserting them, and one example is treated as proof

When the agent does check, it runs `node -e` with `console.log` and reads the output itself. The model often misreads its own output:

- **invoice-rounding, run 1:** the agent's own script printed `{ subtotal: 100, … }` for `1.005 × 100`, which should be 100.50. Directly afterwards it wrote "The implementation is working correctly".
- **dedupe-contacts, run 1:** the script had only **one** contact without an email. The bug drops the second one, because both share the key `undefined`. The agent then wrote "Contacts without emails are always kept".

If a check states the expected value with an assertion (`assert.deepEqual(actual, expected)`), the wrong result fails the command, and the agent can't misread it.

### RC3. Requirements are paraphrased, not quoted, so a misreading persists

In **cli-exit-code** the prompt says invalid content, "not JSON" included, exits 1. The agent restated this as "invalid JSON should exit 2". When the review raised the point, the agent defended its own paraphrase ("The review correctly identifies that the current implementation meets all stated requirements"). A checklist that quotes the request word for word next to each check would have shown the mismatch.

### RC4. Self-review can't run code, and its findings can be dismissed

`src/core/selfReview.ts` sends the diff to a fresh conversation. The reviewer can't run anything, so it reports suspicions. The message back to the agent ends with "Fix the ones that are real problems … Then finish." This causes three problems:

- **The agent can dismiss a real finding**, as in cli-exit-code, run 2.
- **After a fix, only the old tests run.** In cursor-pagination, run 1, the agent said "You're right", changed the cursor logic, ran `npm test` (which never covered `nextCursor`), wrote "the test still passes, confirming the fix is correct", and was still wrong.
- **The reviewer doesn't know what the agent intended to cover**, so it can't point to a requirement that has no proof.

### RC5. Question tasks have no answer procedure, and the review harms them

Question tasks need the agent to trace code to an answer and change nothing. Three problems show up:

1. **Tracing stops too early.** In question-env-var, the agent read `src/config/index.js` but not `src/config/env.js`, which adds the `ACME_` prefix.
2. **Searches miss some call forms.** In question-callers, the agent found the destructured imports (`const { chargeCard } = require(...)`, including the `chargeCard: charge` alias) but missed `gateway.chargeCard(...)`, a call through the module object.
3. **Self-review treats the turn as a code change.** It ran because a file changed (ANSWER.txt), and reviewed it as if it were code. In question-status-code, the agent then edited source code the prompt had said not to touch. With self-review on, question-env-var went from 3/3 to 0/3.

### RC6. Common conventions that tests check but prompts don't state

When converting positional arguments to an options object, the usual JavaScript habit is `({ … } = {})`, so the function can still be called with the options left out. The prompt gives the signature without `= {}`. Both agents copied it exactly, and both failed 3 of 3.

This task is stricter than its prompt. It is still a fair test of a good engineer, and it fits a general rule: when you change a signature, call it every way it can be called, including with optional arguments left out.

### RC7. Measurement noise

With 3 runs per task and temperature 0.7, one pass more or less moves a task's score by 33 points, and the total by 0.8. Cline moved 5 points between runs with no change to its code. Gains under about 3 points can't be told apart from noise.

The per-run logs also don't record tokens. That is why the token cost of self-review in the 0.35.0 tooltip is an estimate.

## 4. Plan

**Status (2026-12-01):** Phase 0 is on branch `acc/phase0-eval-hygiene`. Phases 1 and 2 are on `acc/requirements-gate`: the `record_requirements` tool, the end-of-turn gate, the assertion check and the prompt rules, behind the `infraonAssistant.requirementChecklist` setting and the eval's `--requirements on|off`. They were measured in section 4a and ship **off by default**, until a cheaper version clearly beats the run-to-run noise.

The phases are ordered by gain for effort. Each one is small enough to measure alone. Every new or changed file starts with a design comment, `src/core/**` stays free of `vscode`, and the tests use the fakes in `src/test/helpers.ts`.

### Phase 0: eval hygiene (half a day). Do this first, so the gains of later phases can be measured.

1. **Record tokens in every run log**, `src/eval/runner.ts`: write `promptTokens` and `completionTokens` as a final log line, as the JSON report already does. This makes the self-review token figure a measured one.
2. **Allow more repeats in the report**: support `--repeat 5`, and report each pass rate with its spread across runs, so a change can be judged against noise.
3. **Classify each failure in the report**: add the first failing hidden test's name and its assertion message to each failed run. This is already in `checkOutput`; it only needs extracting.
4. **Decide `api-options-object`**: keep the hidden test, which checks a good habit, but record in the report that it goes beyond the prompt. Don't change the task. Changing it would make old and new results incomparable.

**Tests:** extend `src/test/slow/eval.test.ts` to check the token line and the failure classification on the scripted runs.

### Phase 1: a requirement checklist the host enforces (RC1, RC3). The main fix: 2 to 3 days.

**Design.** Add a new tool, `requirements`, in a new `src/core/requirements.ts`. It follows the pattern of `record_diagnosis` and `todo_write`.

- **When it's needed:** in a turn that changes code files, the agent must call it before finishing. Each item has three parts:
  - `quote`: the words from the user's request it covers. The host checks that this text appears in the request, after normalizing whitespace and case. That stops the agent quoting its own paraphrase.
  - `expect`: the concrete behaviour, with inputs and expected output, for example `flag('F', {F: ''}, true) → true`.
  - `check`: the command that proves it, either a test file and test name or a `node -e` / `python -c` command.
- **The gate**, at the end-of-turn path in `agent.ts`, next to `reproNudged`:
  - If the turn changed code and there is no checklist, the host asks once for one.
  - If any item's `check` didn't run after the last edit and exit 0, the host asks once to run it, using the existing `ranAfterLastChange(command, mustPass = true)`.
  - The ask is a user message like the reproduction nudge, and it is never fatal. After one nudge for each, the turn finishes as today, and the summary says which items weren't proven.
- **Scope:**
  - It is skipped in plan mode, for sub-agents, when the turn only changed documentation (the existing `scopeChecks` rule), and for answer-only turns (Phase 4).
  - Small requests should get a short list. The prompt asks for one item per stated rule, with no padding.
- **The summary:** `reportVerification` lists each requirement with ✓ or ✗ in place of "Project checks passed", which overstates what was checked. This also tells the user what was actually checked.
- **The prompt:** rule 5 in `prompts.ts` changes to "call `requirements` with each rule quoted from the request" and drops the free-form list.

**Tests** (new `src/test/requirements.test.ts`, plus `agent.test.ts` with a scripted LLM):
- a quote that isn't in the request is rejected with a clear error;
- a code-changing turn without a checklist gets exactly one nudge;
- a check that didn't run after the last edit gets one nudge;
- a check that exited non-zero counts as unproven;
- a documentation-only turn, plan mode and a sub-agent get no nudge;
- the summary lists ✓ and ✗ per item.

**Expected gain:** this targets the 12 stated-rule misses in table 2 (cursor-pagination, cli-exit-code, env-flag, invoice, compose, logger, sort-versions, move-module) and the 5 extra misses with self-review off. If half of those 12 are fixed, the pass rate gains about **+5 points**.

**Cost:** about 1 to 3 more tool calls per code-changing task. The calls are small; they don't re-read files.

### Phase 2: assertions, not printed output (RC2). 1 day, done with Phase 1.

1. **Prompt:** every check must state its expected value and fail on a mismatch:
   - `node -e "const assert=require('assert'); assert.deepStrictEqual(f(x), y)"`, or the Python equivalent;
   - never judge correctness by reading printed output;
   - for "always", "never" and "every" rules, use at least **two** inputs of the special kind, such as two contacts without an email, or two calls after `flush()`.
2. **Host nudge:** a `requirements` check that is `node -e` or `python -c` with no assertion (no `assert`, `throw` or `process.exit(1)`) gets one note: "this prints but doesn't assert; it can't fail". This is a simple text check in `requirements.ts`.
3. **Signatures (RC6):** when a request changes a function's signature, the checklist must include a call with optional arguments left out and a call in the old form from each updated caller.

**Tests:** the no-assertion detector on positive and negative samples; the signature rule's prompt text.

**Expected gain:** invoice-rounding (the agent printed the wrong value), dedupe-contacts (one example only) and api-options-object (no call with the options left out). That's up to about **+3 to 4 points**, and part of it overlaps with Phase 1.

### Phase 3: self-review v2 (RC4). 1 to 2 days.

1. **Give the reviewer the checklist.** It is the most useful input the reviewer can have. It should report three kinds of problem:
   - a quoted rule with no item;
   - an item whose `expect` doesn't match its quote;
   - code paths a rule needs that no check exercises.
2. **Concrete findings only.** Each finding must name an input and the output it expects, for example "`listOrders({after: 100})` with 120 orders: `nextCursor` should be null". The agent then adds that as a checklist item with an assertion. The item must pass before the turn ends, so the agent can no longer accept a finding and skip the proof.
3. **Change the follow-up message.** Replace "Then finish." with: "For each item: add it to `requirements` with an asserting check and run it, or explain in one line why it's wrong."
4. **A second review only when needed.** Allow it only when the first review found something and the agent changed code because of it. Never allow more than two.
5. **No style findings.** The reviewer must not report whitespace, formatting or wording. This removes the false positives seen on question-env-var.

**Tests** in `selfReview.test.ts`:
- the prompt includes the checklist;
- the follow-up message asks for asserting checks;
- the second-review cap holds;
- no review runs for an answer-only turn.

**Expected gain:** cli-exit-code, cursor-pagination and the compose and logger misses that survived the review. That's about **+2 points**. The review also gets cheaper, because it can skip rules that already have a proven item.

### Phase 4: answer-only (question) turns (RC5). 1 to 2 days.

1. **Detect them.** An answer-only turn is a turn whose only changes are new files that aren't code (ANSWER.txt, notes). That is a fact the host knows; it doesn't depend on reading the wording of the request.
2. **Skip the code review for them.** Run a short answer check instead: send the question, the answer and the list of files the agent read, and ask "what link in this answer was assumed, not traced?" The prompt says not to edit code.
3. **A procedure for code questions**, added to the prompt:
   - trace a value to where it's finally read, including prefixes, defaults, overrides and wrapper modules;
   - for "who calls X", search the **function name** across the project and match every form: destructured, aliased, `module.fn(...)`, re-exported;
   - list the files you checked and rejected.
4. **Keep files the user forbids.** When the user said not to change other files, the agent may still experiment with `node -e` scripts or files in a temporary folder, but must never edit existing files. The host warns when an answer-only turn edits an existing file. In the eval, that is the "changed protected files" failure.

**Tests:**
- answer-only detection (a new ANSWER.txt only; a new ANSWER.txt plus an edited `.js` file);
- the answer check runs and the code review doesn't;
- the prompt text includes the tracing rules.

**Expected gain:** question-env-var (3), question-callers (1) and question-status-code (1). That's up to about **+3 to 4 points**.

### Phase 5: measure and decide (1 day)

1. **Run the eval** after each phase on the 15 weak tasks (`--repeat 3`, about 15 minutes). Run the full suite with `--repeat 5` for both agents only after Phases 1 to 4.
2. **Re-decide whether self-review stays on at medium effort.** If the checklist gets most of self-review's gain, setting it back to `high` would win back speed. Measure both settings.
3. **Update `SELF_REVIEW_IMPACT` in `src/core/selfReview.ts`, the report and the 0.36.0 release notes** from the new runs, with measured tokens.

## 4a. Measured: Phases 1–2 (2026-12-01)

I ran the 20 tasks that failed at least once with the 0.35.0 defaults, 3 runs each, Infraon only, with self-review on. The two configurations ran at the same time against the same gateway, so both saw the same load. Raw results: `eval-results/2026-12-01T05-00-08-987Z.json` (checklist off) and `eval-results/2026-12-01T05-00-10-956Z.json` (checklist on).

| | Checklist off (0.35.0) | Checklist on |
|---|---|---|
| Pass rate (20 weak tasks) | 70.0% (42/60) | **76.7% (46/60)** |
| Pass rate per repeat | 70, 80, 60% | 70, 80, 80% |
| Time per task | 29.6 s | 47.7 s (1.6×) |
| LLM calls per task | 14.6 | 28.1 (1.9×) |
| Tokens per task | 147k | 397k (2.7×) |

Each configuration also lost one run of add-months-clamp to a 180-second gateway stall.

**Per task.** The checklist did better on 6 tasks:

- env-flag-parsing: 1 → 3
- cli-exit-code: 2 → 3
- event-bus-once: 2 → 3
- invoice-rounding: 1 → 2
- logger-redact: 2 → 3
- sort-versions: 1 → 2

It did worse on 3 tasks:

- api-options-object: 1 → 0
- compose-middleware: 3 → 2
- question-env-var: 2 → 1

cursor-pagination stayed at 0 out of 3 in both configurations.

**How to read this.** The net change is +4 runs, which is 6.7 points on these 20 tasks. Across the full 40-task suite, that would be about +3.3 points. The change is the right way round on the tasks the checklist targets.

It is still within the noise. The checklist-off run's own repeats ranged from 60% to 80%. Out of the 9 tasks that moved, 6 went up and 3 went down, which a sign test cannot tell apart from chance.

The cost is high:

- about 2.7× the tokens;
- about 1.6× the time.

The cost comes from the number of checks. The agent records about 5 to 8 items, and it runs each check as a separate command.

**Why cursor-pagination still fails.** The agent recorded the rules and ran a check for each one. But it wrote each expected value from its own reading of the request, so a check agreed with wrong code. Phase 3 addresses this: the reviewer writes the expected values without seeing the code.

**Cost levers to try before turning this on by default:**

- run all the checks in one command;
- cap the list at the rules that need code behaviour, rather than signatures already proven by the project tests;
- turn the checklist on only at High and Max effort, as self-review used to be.

## 5. Targets and risks

| Item | Now (0.35.0) | Target after Phases 1–4 |
|---|---|---|
| Pass rate | 83.3% | **90–93%** |
| Failures out of 120 | 20 | 8–12 |
| Time per task | 19.2 s | 19–22 s, or about 15 s if self-review can go back to `high` |
| Tokens per task | 106k–126k (estimated) | within +10%, now measured |

These targets assume each phase fixes about half of the failures it addresses. Phase 0 is there to check that assumption, phase by phase, rather than guessing it.

**Risks:**
- **Long checklists on small requests**, which cost time. Mitigation: the prompt says one item per stated rule; the gate nudges only once.
- **The model gaming the gate**, for example with an `assert(true)`. Mitigation: the reviewer sees the checklist; also check that the command calls a changed file or symbol (Phase 2 detector).
- **Over-fitting to the 40 tasks.** Mitigation: every rule above is general ("quote, assert, two special inputs, trace to the final read"). Nothing names a task. Before release, add 5 new tasks the phases weren't tuned on.
- **The quote check rejects valid quotes** (punctuation, line breaks). Mitigation: normalize, and accept a quote that matches a run of the request's words.

## 6. Order of work

| Step | Work | Days | Measured on |
|---|---|---|---|
| 1 | Phase 0, eval hygiene | 0.5 | — |
| 2 | Phases 1 and 2, the checklist and assertions | 3–4 | 15 weak tasks × 3 |
| 3 | Phase 4, answer-only turns | 1–2 | 3 question tasks × 5 |
| 4 | Phase 3, self-review v2 | 1–2 | 15 weak tasks × 3 |
| 5 | Phase 5, full eval and the self-review default | 1 | 40 tasks × 5, both agents |

The total is about 7 to 10 working days. Each step is a separate PR with its own tests and eval numbers, and the release (0.36.0) follows step 5.
