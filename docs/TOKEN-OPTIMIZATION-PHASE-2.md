# Token optimization, phase 2 (plan)

27 Nov 2026. Follows [phase 1](TOKEN-OPTIMIZATION-PHASE-1.md), whose four file-read changes saved about 1.2%. Phase 1 showed that most resent tokens are distinct content, not duplicate copies. Bigger savings therefore mean showing the model less of its own old work, so every item here needs an accuracy check before it ships.

**Status:** plan only. Nothing here is built.

## Where the tokens are (from phase 1)

| Part of resent history | Share |
|---|---|
| `read_file` results | 41% |
| `run_command` results | 11% |
| `edit_file` and `write_file` arguments | 10% |
| Assistant text | 8% |
| Other tool results and messages | 30% |

Plus about 10,000 tokens of system prompt and tool definitions on every call. That is most of each call in short tasks (about 11,700 average) and about 10–13% in long chats.

## Methods

"Saving" is simulated on the 28 saved chats on this PC (1,533 model calls). It is an upper limit on input tokens, with accuracy not measured. Items without a number could not be simulated, because they change what the model does.

### A. Shrink old history between compactions

| # | Method | Saving (simulated) | Accuracy risk | Notes |
|---|---|---|---|---|
| A1 | **Shorten old edit and write arguments.** Once an edit is older than the newest 8 messages, keep the path and a size note; the file on disk has the result. | **−9.1%** | Low to medium | The Working state block already lists changed files. The Claude API has the same idea (`clear_tool_inputs`). |
| A2 | **Clear old tool results** above a token trigger, keeping the newest few, with a placeholder (Claude API `clear_tool_uses`). | −10.8% (above 100k, keep 10) to −25.0% (above 60k, keep 20) | Medium | Exclude file edits; batch clearings so the cache breaks rarely. Needs A4. |
| A3 | **Cap old tool results** at a fixed size, keeping head and tail (Cline: 8,000 characters). | −6.9% (8,000) / −11.5% (4,000) | Medium | Overlaps with A2; pick one. Needs A4. |
| A4 | **A way to get a cleared result back:** keep full results in a session cache and give the model a short reference it can read with a tool (Cline's `cline://cache/...`; Claude Code saves big output to a file). | None by itself | Lowers the risk of A2 and A3 | Required before A2 or A3 ship. |
| A5 | **Shrink old command output** to problem lines plus the tail. | −1.1% | Low | Small, because most command output is already short. Low priority. |
| A6 | **Drop reads covered by the union of later reads,** not only by one later read. | At most −3.0% (the ceiling from phase 1) | Low | Low priority. |

### B. Compact better

| # | Method | Saving | Accuracy risk | Notes |
|---|---|---|---|---|
| B1 | **Compact earlier** (0.4 instead of 0.75). | About −17% in one long-chat run | Unknown | Needs three more runs and a test where later requests depend on earlier ones. |
| B2 | **Keep a fixed amount of recent history verbatim** (Cline: the last 20,000 tokens) instead of a fixed number of messages. | Not simulated | Low | Makes compaction size predictable. |
| B3 | **Model-free fallback compaction** that keeps user prompts and final answers when summarizing fails (Cline's basic compaction). | Not simulated | Low | Today a failed summary falls back to trimming only. |

### C. Cut the fixed part of every call

| # | Method | Saving | Accuracy risk | Notes |
|---|---|---|---|---|
| C1 | **Shorten tool descriptions.** The 15 file tools alone are 8,783 characters (`run_snippet` 1,222, `grep` 925, `run_command` 898, `search_code` 810). | Small per call, but on every call | Low to medium | Measure tool choice with the eval after each change. |
| C2 | **Load tool groups only when they apply,** as remote server tools already do (offered only once a server is saved). Candidates: web research, database and API test tools. | Up to a few thousand tokens per call | Medium | Deferring tools hurt tool choice before (see the token-reduction notes), so tie loading to configuration, not to the model asking. |
| C3 | **Trim the system prompt** for short questions, for example dropping planning and checklist sections when the request only asks a question. | Not simulated | Medium | Must not change answers to questions; measure with the question tasks in the eval. |

### D. Fewer model calls

Each call resends everything, so one saved call saves a whole request.

| # | Method | Saving | Accuracy risk | Notes |
|---|---|---|---|---|
| D1 | **Measure the extra calls** made by self-review, diagnose-first, check retries and answer confirmation. | Unknown until measured | None | First step: count these calls in an eval run, then decide. |
| D2 | **Run verbose work in subagents** (long test runs, wide searches), so only the result enters the main chat. | Not simulated | Low | Claude Code's main advice for long sessions. |
| D3 | **Batch reads in one call** (one `read_file` call that takes several paths, as in Cline). | Not simulated | Low | Phase 1 only added a hint; 63 rounds in saved chats read one file after another. |
| D4 | **Stop repeat loops sooner.** The repeat guard reminds at the 3rd identical call; stopping probes earlier saves the calls after it. | Not simulated | Low to medium | |

### E. Outside the token count

| # | Method | Effect | Notes |
|---|---|---|---|
| E1 | **Prefix caching at the gateway** (vLLM `--enable-prefix-caching`) and reporting cached tokens | Lower cost and latency, same token count | Ask the gateway team. Phase 1 and A2 batching already try to keep the cached prefix valid. |
| E2 | **A cheaper model for summaries and subagents** | Lower cost | Only if the gateway offers one. |
| E3 | **Suggest a new chat** when an unrelated request arrives in a long chat, and offer compact with a focus | Large for users who keep one chat all day | User's choice; no accuracy risk. |

## Suggested order

1. **D1:** measure the extra calls. It costs one eval run and may find the cheapest win.
2. **A1:** shorten old edit arguments. Largest low-risk saving (−9.1%).
3. **A4, then A2:** the recovery tool first, then clearing old results behind a setting, off by default until measured.
4. **B1:** three more runs of the 0.4 compaction test, plus a dependent-tasks test.
5. **C1 and D3:** shorter tool descriptions and multi-file reads, each checked with the eval.
6. **E1 and E3:** no code risk; can go in parallel.

## How to measure each item

- **Token saving:** replay the saved chats through old and new rules (deterministic), as in phase 1.
- **Accuracy:** the 40-task eval, old build against new build side by side, at least 2 runs each; plus the long-chat test for history changes.
- **Ship rule:** no drop in pass rate beyond run-to-run noise, and a replay saving of at least 3% for the change to be worth its risk.
