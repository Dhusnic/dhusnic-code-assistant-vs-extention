# Plan: cut Infraon's time and tokens below Cline without losing accuracy

9 Dec 2026, qwen3-coder-next, from today's 40-task × 5 A/B runs and this morning's per-call probe.

**Hard rule.** A change ships only if its arm's overall pass rate stays within run-to-run noise of baseline **and** no task loses 2 or more passes out of 5 **and** the review grading shows **0 runs broken**. Otherwise it is reverted, whatever it saves. Two changes have already been reverted under this rule (see section 5).

---

## 1. What happens after the work, and what it costs

An Infraon turn has two parts:

1. **The work:** reading code, the diagnosis, editing, running tests and snippets.
2. **The steps after the work:** the agent says "done", but the loop sends it back for more rounds.

| Per run (today, qwen) | The work | After the work | Share after the work |
|---|---|---|---|
| Infraon baseline (`main`) | 30.7 s | 38.5 s | **56%** |
| Infraon, trimmed prompt | 29.7 s | 36.3 s | 55% |
| Infraon, lean end | 30.1 s | 30.5 s | 50% |
| Cline (whole run) | ~30–42 s | **none** | 0% |

**The work alone takes about as long as a whole Cline run.** The gap is the steps after it.

The steps, in the order the loop runs them (`src/core/agent.ts`, end of turn):

| # | Step | When it runs | What it makes the model do | Cost per run |
|---|---|---|---|---|
| 1 | Re-run the reproduction | the bug's repro wasn't re-run after the last edit | run it again | small, in a few runs |
| 2 | Try it / point-by-point check (`snippet.ts`, `requestChecklist.ts`) | source changed (in about 50% of runs) | call the changed code, check each part of the request | **6–11 s**, several calls |
| 3 | Answer confirm | question turns | confirm the answer from the code | question tasks only |
| 4 | Self-review (`selfReview.ts`) | every turn that changed files | an extra LLM call reviews the diff | **~2–4 s**, plus a reply up to 1,500 tokens |
| 5 | Review follow-up | the review reported issues in **91–97%** of runs | the agent checks each finding, re-reads code, re-runs tests | **10–14 s**, 4–10 calls |
| 6 | Task-list settle | a todo step is still open | update the list | 1 call, sometimes |

### Why these steps are slow

- **Each step is a new round trip with the whole conversation.** By the end of a turn a call carries 15–25k tokens of history. In this morning's probe, the after-work phase was 7.9 calls, 47% of input tokens and 41% of model time.
- **Checking happens more than once.** The agent has usually already run the tests and a snippet before it says "done". Step 2 makes it check again, and step 5 makes it check a third time. In the example task (`add-months-clamp`, 100.9 s), 53 s came after the code was final, and nothing changed.
- **The reviewer reports issues in almost every run, and most are false.** It sees only the diff. Of 117 runs graded before and after the review, it reported issues in about 110. It **fixed 3** (2.6%) and broke **0**. Each false finding costs a round of re-proving.

### The review earns its place, and runs can't be filtered by their own signals

In all 3 runs the review fixed, **every check the agent had run before the review passed**: tests green, snippet ok. Examples:

- `add-months-clamp`: negative months gave a wrong modulo.
- `compose-middleware`: Koa's `next` ordering was wrong.

So skipping the review when checks pass would have lost those 3 runs, about 2.5 points of accuracy. **The review stays. Only its cost can change.**

---

## 2. How Cline handles it

From Cline's code (`@cline/core`, the `submit_and_exit` tool):

- **There are no steps after the work.** Cline's run ends when the model calls `submit_and_exit(summary, verified)`. The loop never sends the model back.
- **Verification is required before the end.** The finish tool's own description tells the model, in substance: submit only once every step is done **and** verified by execution; re-read the task and confirm every requirement from your own tool output; run the tests; and never submit on assumption, only on evidence you observed. It also has a `verified: true/false` field.
- **Batched tools.** `read_files` and `run_commands` take several files or commands in one call, so the work uses fewer round trips (12 tool calls per run against Infraon's 17).
- **Almost no narration:** 0 text messages per run, against Infraon's 15.
- **No second reviewer.** That is the accuracy Cline gives up: **83.6%** today against Infraon's 91–93% on the same tasks.

**The lesson:** Cline asks for the evidence once, *before* the end, as part of finishing. Infraon asks for it *after* the model says "done", in extra rounds. Infraon's accuracy lead comes mostly from the reviewer, not from those extra rounds.

---

## 3. The plan

Every item is its own setting, off by default, and gets its own eval arm. Arms run in parallel: 2 processes per arm, up to 10 at once (today's gateway handled 10).

### Phase A: no change to what the model sees (zero accuracy risk by construction)

| # | Change | Saves (est.) | Status |
|---|---|---|---|
| A1 | Send only the prompt sections and tools a request can use | −17% fixed size per call (25.9k → 21.6k characters) | built; in A/B, accuracy holding |
| A2 | Accept `record_diagnosis` on the first valid try (case and nesting) | ~1.4 calls in 34% of runs | built |
| A3 | Cap the review reply on our side (the gateway ignores `max_tokens`) | avoids 30k-token outliers | built |
| A4 | **Start the review call early, in parallel.** Start it the moment the agent first says "done", alongside step 2. When step 2 ends: if the diff hasn't changed, use the result at once; if it has, re-run the review (same as today). The agent gets exactly the same message as today. | ~2–4 s per run (the review call's latency) | to build |
| A5 | **Never rewrite old history** while a turn is running, so the gateway's prefix cache (confirmed working: first byte in 0.37 s instead of 2.0 s) hits on every call | first-byte time on every call | to check: `clearOldToolResults` rewrites old messages |

### Phase B: same checks, fewer rounds (low risk, A/B required)

| # | Change | Saves (est.) | Note |
|---|---|---|---|
| B1 | **Point-by-point check, bounded:** one asserting snippet, then finish | ~6–8 s per run | built (`--lean-end`); in A/B now, 0 losses so far |
| B2 | **Front-load the checklist, like Cline.** Show the request as a numbered checklist **at the start** of the turn, and say: before you say done, prove each point by running the code. Step 2 then usually finds the evidence already there and doesn't fire. | most of step 2 (~6–11 s) | the evidence rule is unchanged; only its timing moves |
| B3 | **Batch the work.** Tell the model to read all the files it needs in one response and to chain test commands; add a `paths[]` form to `read_file` | ~2–4 calls in the work phase | Cline's main work-phase advantage |
| B4 | **No narration between tool calls** (text only in the final summary) | about 15 short text replies per run, fewer output tokens | output tokens are 5.7 ms each on this gateway |
| B5 | **Show the evidence already gathered in the review follow-up.** Name what already passed after the last change (e.g. "✓ npm test · ✓ snippet#4"), so the agent re-runs only what a finding actually touches | ~3–5 s of re-running per review round | the instruction to keep correct code is unchanged |

### Phase C: fewer tokens per call (needs A/B)

| # | Change | Saves (est.) |
|---|---|---|
| C1 | Shorten old edit arguments and snippet bodies once their result is in (`shortenOldEditArgs` exists) | ~17% of input |
| C2 | Drop file reads that a later read or edit superseded (`dropSupersededReads` exists), only in history before the current step | ~10% of input |

### Phase D: a more precise reviewer (the biggest lever; validated offline first)

The review follow-up (10–14 s) runs because the reviewer reports issues in 91–97% of runs, though only 2.6% are real. If the reviewer said "LGTM" when the diff is right, most runs would skip step 5 entirely.

| # | Change |
|---|---|
| D1 | **Save every review's input** (request + diff), the reviewer's reply, and the before/after grade, in the eval results. Today's runs give ~400 cases. |
| D2 | **Replay reviewer prompt variants offline.** One LLM call per case, no agent, run in parallel; minutes, not hours. For example: a finding must quote the request sentence it breaks and give a concrete input with expected vs actual output; no style or "robustness" findings. |
| D3 | **Ship a variant only if it keeps all true catches.** It must still flag every case where the code was failing before the review (recall 100% on the known catches) while saying LGTM far more often. Then run it through the full 40 × 5 A/B gate. |

The agent-side follow-up wording stays exactly as it is. Both reverts in section 5 came from changing that wording.

---

## 4. Expected result (qwen, per run)

| | Today's baseline | After A + B | After A + B + C + D | Cline today |
|---|---|---|---|---|
| The work | 30.7 s | ~25 s | ~25 s | — |
| After the work | 38.5 s | ~18 s | ~8–10 s | 0 |
| **Total** | **~69 s** | **~43 s** | **~33–35 s** | **~30–42 s** |
| Input tokens | ~240k | ~150k | ~90–110k | ~68–100k |
| Accuracy | 91–93% | unchanged (gate) | unchanged (gate) | 83.6% |

These are estimates from today's per-step measurements, not results. Matching Cline's time looks reachable. **Getting clearly below it depends on Phase D**, because the review's extra call is time Cline never spends. That is also why Infraon is more accurate.

---

## 5. Already tried and reverted

| Change | What happened | Lesson |
|---|---|---|
| Proof-first review follow-up ("check each finding with one asserting snippet") | `json-bom` failed 2 of 5. Code that passed before the review was "fixed" to match the reviewer's false claim (`{}` instead of the defaults). | Never ask the model to write the reviewer's claim into an assertion. |
| Review findings merged into the checklist message | `json-bom` failed 1 of 5, same mechanism | The agent must finish its own checking **before** it weighs the review |

---

## 6. Order of work and parallel runs

1. **Now:** let the running A/B finish (baseline, trimmed, lean, Cline; about 10:30 IST). Ship A1–A3 and B1 if they pass the gate.
2. **Next, in one build:** A4 and A5 (no accuracy risk), plus D1 (logging only).
3. **Run in parallel** (~2.5 h total):
   - four eval arms, 2 processes each: B2, B3 + B4, B5, C1 + C2
   - the D2 offline reviewer replay alongside them, using the review cases D1 saves
4. Combine everything that passes into one arm, and confirm with 40 × 5 on qwen and deepseek-v4-flash against Cline.
5. Write it up in the eval report and raise a PR.
