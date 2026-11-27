# Token usage report

Written 27 Nov 2026. Extension version 0.36.0, model `qwen3-coder-next`.

**Summary:** in one long-chat test, compacting at 0.4 used 17% less input than 0.75, with no sign of lost accuracy. It is a single run, so the figure is not yet reliable enough to change the default.

## 1. Real VS Code use on one PC (19–26 Nov)

2,509 LLM calls, 17 of them failed. Averages per call use the 2,492 successful calls.

| Average | Input | Output | Total |
|---|---|---|---|
| Per LLM call | ~93,300 | ~230 | ~93,500 |
| Per question (about 15 calls) | ~1.43 million | ~3,500 | ~1.43 million |

| Date | Calls | Input per call | Input per question (approx.) |
|---|---|---|---|
| 19 Nov | 520 | 40k | 0.51M |
| 20 Nov | 449 | 132k | 2.28M |
| 23 Nov | 456 | 94k | 1.13M |
| 24 Nov | 669 | 102k | 2.33M |
| 26 Nov | 415 | 103k | 1.43M |

- **Source:** the extension's saved daily counters. One call was estimated.
- **Per question is less exact:** all tokens divided by the 163 prompts in the audit log, so subagent, self-review and other extra calls are included. It is a mean, not a median.
- **Coverage:** this PC only. Not other users or the whole gateway.
- **Caching:** no cached tokens were recorded. Earlier notes say the gateway does not report them, so whether it caches is unknown.

## 2. Comparison with Cline (same eval tasks, same model)

Average input tokens in full 120-run evals. Dates and times come from the result file names (UTC).

| Run | Infraon per call | Cline per call | Infraon per task | Cline per task |
|---|---|---|---|---|
| 24 Nov 10:56 | 8,378 | 10,063 | 66,883 | 164,860 |
| 26 Nov 04:40 | 11,153 | 8,632 | 191,270 | 130,917 |
| 26 Nov 07:24 | 11,680 | 11,095 | 214,823 | 187,223 |

Neither agent is consistently lighter. The code and settings may differ between runs. In the latest run Infraon used about 5% more input per call and 15% more per task.

These short tasks must not be compared with the 93k average of real use. Other agents (Claude Code, Cursor) were not measured.

## 3. Why real use is likely heavier

- Each call resends the conversation so far. This is the likely main cause; individual calls from real use were not broken down.
- `infraonAssistant.autoCompactThreshold` defaults to 0.75 and the fallback window is 262,144 tokens, so compaction starts at about 196k. A gateway-reported window or a user setting changes this.
- Outdated file reads are dropped only at compaction.
- In the test below, the chat with no compaction averaged about 77k input tokens per call over 25 tasks, and its last calls reached about 155k.

## 4. Test: does compacting earlier save tokens?

**Method:** one chat solves 25 eval tasks one after another, each in its own folder. It runs once at ratio 0.75 and once at 0.4, side by side. Each task is graded after its turn. All model calls are counted, including compaction summaries.

**Limits of the test:**
- The window is assumed to be 262,144; the gateway's value was not checked.
- The project's automatic checks are off in both runs.
- It uses the working tree of 27 Nov, which had uncommitted changes on top of commit `586bd56`.
- One run per setting. Small differences in pass counts may be chance.
- If 0.75 never compacts, it is a no-compaction baseline, not a test of compacting at 196k.

**Script** (in `eval-results/`, which Git ignores). Run from the project folder, after `npm run compile`:

```powershell
node --env-file="$HOME\.infraon-eval.env" eval-results/long-session/measure.js
```

### First attempt (26 Nov): incomplete

The gateway became unreachable (`EHOSTUNREACH`). The 0.4 chat had run 23 tasks and the 0.75 chat 12 before the 0-call results began. Those 0-call failures are not real task failures. No conclusion is drawn from this attempt. Logs: `eval-results/long-session/2026-11-26T13-34-54-775Z`.

### Second attempt (27 Nov): completed

Ran 12:42 to 13:02 IST (about 20 minutes). All 25 tasks finished in both chats, with no run errors, timeouts or missing token counts. The script saves after each task and stops a chat when it detects a lost connection. Logs and `results.json`: `eval-results/long-session/2026-11-27T07-12-16-046Z`.

### Results

| All 25 tasks | 0.75 | 0.4 | Change at 0.4 |
|---|---|---|---|
| Tasks passed | 20/25 | 23/25 | +3 |
| Input tokens | 33,242,456 | 27,734,854 | 16.6% less |
| Output tokens | 89,349 | 105,814 | 18% more |
| LLM calls | 432 | 511 | 18% more |
| Input per call | 76,950 | 54,276 | 29% less |
| Largest call | 155,322 | 107,551 | |
| Compactions | 0 | 1 | |

The one compaction happened during task 19. The extension's log estimated it as about 98k to 3k tokens of conversation. The 0.75 chat never reached its limit, so it is the no-compaction baseline.

**Before and after the compaction:**

| Tasks | Passed, 0.75 | Passed, 0.4 | Input, 0.75 | Input, 0.4 |
|---|---|---|---|---|
| 1-18 (neither had compacted) | 14/18 | 16/18 | 15,977,257 | 19,690,793 |
| 19-25 (0.4 compacted at 19) | 6/7 | 7/7 | 17,265,199 | 8,044,061 |

**How to read this:**
- **Chance variation is large.** In tasks 1-18 neither chat had compacted, yet the 0.4 chat used 23% more input and passed 2 more tasks. The setting had had no visible effect yet.
- **Passes:** the 3-task lead cannot be credited to compaction, since 2 of it came before compaction. No loss of accuracy was seen, but one run cannot rule out a small one.
- **Tokens:** from task 19, the 0.4 chat used 53% less input, despite making more calls (172 against 137). A drop this size at the compaction point fits compaction being the cause. The overall 17% also includes the chance difference in tasks 1-18.
- **Longer chats:** only one compaction was tested, and nothing beyond 25 tasks. Compaction at about 196k was never reached.
- **Different kind of work:** the tasks are unrelated to each other, so losing earlier history may matter less here than in a real chat that builds on earlier work.

### Recommendation

- **Keep the default at 0.75 for now.** The result is promising, but it is one run on unrelated tasks.
- **To try it yourself,** set `infraonAssistant.autoCompactThreshold` to 0.4 in your own settings. With a 262,144 window, compaction starts at about 105k. Watch for the agent forgetting earlier decisions.
- **Before changing the default,** run the test three times (about 60 minutes if each takes as long as this one), and check a long chat whose later requests depend on earlier ones. This script has no such tasks.

```powershell
node --env-file="$HOME\.infraon-eval.env" eval-results/long-session/measure.js --repeat 3
```

## 5. Where our tokens go, and what Cline and Claude Code do (27 Nov)

### What fills our conversation history

Measured over the 28 saved agent histories on this PC (about 1 million tokens of history, by character count):

| Part of history | Share |
|---|---|
| `read_file` results | 41% |
| `run_command` results | 11% |
| Assistant text | 8% |
| `remote_exec` results | 5% |
| `edit_file` and `write_file` arguments | 10% |
| User messages | 4% |
| Everything else | 21% |

- Of 319 `read_file` calls, **173 re-read a path already read earlier in the same chat.** Some of those re-reads were needed (the file changed), but the older copies stay in every later request until compaction.
- 61 file reads returned more than 8,000 characters.
- The fixed part of each request (system prompt and tools) is about 10k tokens. In the short eval tasks that is most of each call (about 11.7k average). In long chats it is about 13% (77k average).
- Every call resends the whole history, so cutting history saves on every later call, and saving one round trip saves a whole request.

### What Cline does (read from its installed code, version 3.0.75, Apache-2.0)

Values below were read from `@cline/core/dist/index.js` and its type files.

| Method | Cline | Ours |
|---|---|---|
| Outdated file reads | Replaced by `[outdated - see the latest file content]` on every request, not only at compaction. To protect the prompt cache, a rewrite is applied only when it frees at least 64 KB. | Only at compaction |
| Cap on each tool result sent to the model | 8,000 characters, middle cut. The full result stays in a session cache (16 MB, entries dropped after 5 steps unused) and the model gets a `cline://cache/...` link to read it again. | 20,000 characters, no way to get the rest back except re-running |
| File reads | Several files per call (`read_files`), at most 2,000 lines or about 48k characters per file, and the result says the total line count so the model pages through. | One file per call; 20,000 characters cut from the end with no total line count |
| Tool count | 9 core tools | 40 file, command, web, remote and browser tools plus the agent tools (tasks, questions, diagnosis); only the 9 browser tools are deferred |
| Compaction | At 90% of 90% of the window. Keeps the last 20,000 tokens verbatim, summary up to 8,192 tokens. Also a model-free fallback that keeps user prompts and final answers. | At 75%. Keeps recent messages, summary 2,048–4,096 tokens, Working state block |
| Total request budget | Truncates the largest text blocks when the request would exceed 6 MB of text | Relies on compaction and the context-length error |

### What Claude Code and the Claude API do (from public documentation)

Sources: code.claude.com/docs (costs, env vars, tools reference, model config) and platform.claude.com context-editing and prompt-caching pages. Its own code is not open, so only documented behaviour is listed.

- **Prompt caching:** a cached prefix costs 10% or less of normal input. It is kept valid by not rewriting earlier messages between compactions. This is the biggest saving Claude Code has, and it does not reduce the token count, only cost and latency.
- **Clearing old tool results** (API strategy `clear_tool_uses`): when input passes a trigger (default 100,000 tokens), the oldest tool results are replaced with a placeholder, keeping the last 3. `clear_at_least` makes sure each clearing frees enough to be worth breaking the cache. Claude Code also clears old tool results.
- **Command output:** inline up to about 30,000 characters; beyond that the output is saved to a file and the model sees a 2,000-character preview. Failed commands are cut to about 10,000 characters, head and tail.
- **File reads:** at most 25,000 tokens per read.
- **Deferred tools and skills:** MCP tool definitions are loaded only when needed (tool search). Skills put only a name and description in the prompt and load the rest when used.
- **Subagents:** verbose work (test runs, log reading, searches) runs in a separate context; the main chat gets only the result. They can use a cheaper model.
- **User habits it promotes:** `/clear` between unrelated tasks, `/compact` with focus instructions, and a context view that shows what fills the window.

### Ideas for us, ranked

Savings are estimates from the history breakdown above, not measurements. Each one needs an eval run and the long-chat test before shipping.

| # | Change | Estimated saving | Accuracy risk | Why the risk is low or not |
|---|---|---|---|---|
| 1 | Replace outdated file reads on every request, batched like Cline (only when it frees enough, so the gateway cache is rarely broken) | Large in long chats: up to about a fifth of history | Low | A newer copy of the same lines is always in context |
| 2 | When the model re-reads a file that has not changed and the earlier copy is still in context, return a short "unchanged since your earlier read" note | Medium | Low | Content is already in context; must return the full file if the old copy was trimmed or compacted |
| 3 | Fewer round trips: let `read_file` take several files, and tell the model to batch independent reads | Medium (each saved call saves a whole request) | Low | Same information, fewer requests |
| 4 | Cap old tool results at about 8,000 characters with a way to get the full text back (Cline's cache link or Claude Code's saved file) | Medium | Medium | The model may miss detail it then has to fetch; needs the recovery tool to work well |
| 5 | Clear old command and search results after a token trigger, keeping the latest few, batched (API `clear_tool_uses` style) | Medium | Medium | Removes evidence the model may still need; keep edits and file reads out of it |
| 6 | Compact earlier (0.4 instead of 0.75) | 17% in one run | Unknown | Section 4: needs three runs and a test on related tasks |
| 7 | Show the total line count on cut-off file reads so the model pages instead of re-reading | Small | Very low | Adds information |
| 8 | Shorter tool descriptions | Small per call, but on every call (fixed part is about 10k) | Low to medium | Deferring tools hurt tool choice before, so shorten rather than hide |
| 9 | Encourage subagents for verbose runs (long test output, wide searches) | Medium in chats that do this | Low | Main chat keeps only the result |
| 10 | Suggest a new chat when a new, unrelated request arrives in a long chat | Large for users who keep one chat all day | None | User's choice |
| 11 | Ask the gateway team whether prefix caching is on (vLLM `--enable-prefix-caching`) and to report cached tokens | Cost and speed, not token count | None | No change to what the model sees |

**Suggested order:** 1, 2, 7 and 3 first: they are low risk and attack the largest share (file reads). Then 4 and 5 behind a setting, measured with the eval and the long-chat test. Keep 6 waiting for more runs.
