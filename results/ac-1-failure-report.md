# ac-1: failure report

**Result: failed.** On 2026-12-12 at 21:03 UTC, Sam stopped ac-1 in group 2 of its four stages because of its cost.
Its prompt cache stopped working early in each stage. Group 1 cost $36.06, three to thirteen times what the other
harnesses cost for the same group. Group 2 cost $47 in its first 25 minutes. AgentCore is off the harness trial's list
of future runs.

## The run

ac-1 ran the harness trial's Guandan spec on AWS's AgentCore harness, in the same way as the earlier hosted runs (ma-1
on Claude Managed Agents, oa-2 on OpenAI's Agents API, ag-1 on Google's Antigravity agent).

- **Harness.** Amazon Bedrock AgentCore's harness, as shipped: its recommended built-in tools, managed memory on,
  truncation by summarization, and its default of 75 iterations a turn.
- **Model.** Amazon Ergo 1.0 through Bedrock's global route. Sam chose it over Claude Opus 5.5 at 10:52 UTC, so AWS's
  harness ran with AWS's model.
- **Spec.** The documents at commit 806bb7f4, the latest, with the same fixed instruction, limits, bars and hidden
  tests as the other runs.
- **Machine.** AgentCore's microVM, 2 vCPUs and 8 GB, with the trial's arm64 Ubuntu 24.04 image, as root.
- **Code.** The sandbox had no GitHub token. The kit carried git in and out through AgentCore's command channel.

## What it built

| Stage | Result | Time | Cost |
|---|---|---|---|
| Group 1 | Met its goal, with no restart. Hidden tests: rules 18/18, server 10/10, table 19/20. | 0.43 h | $36.06 |
| Group 2 | Stopped by Sam after 25 minutes, unfinished. Not checked against its bars or hidden tests. | 0.4 h | about $47 |
| Request | Never started. | | |
| Group 3 | Never started. | | |

In group 2 the agent pushed eight commits before the stop:

1. Match snapshots for durable game state
2. A model player interface, with fake and Anthropic adapters
3. A Postgres database with its schema, accounts and a durable store
4. Account secret, email and Turnstile helpers
5. Account sign-up, sign-in, email codes and password reset
6. Private tables, invitations and rated matches
7. Game state kept across restarts, and AI seats driven by models
8. Group 2's web pages and browser tests

The repository's `main` is the agent's last push, `9718715`. Group 1's code, which met its goal, is commit `6c79837`.

## Why it failed: the prompt cache stopped working

A harness sends the whole conversation to the model on each call. With a working prompt cache, the model reads most of
it from the cache at a small price. In ac-1 the cache worked for the first calls of each stage, then stopped. After
that, almost every call wrote the whole conversation to the cache again, at the cache-write price.

| Run | Harness and model | Group 1 calls | Prompt read from cache | Group 1 cost |
|---|---|---|---|---|
| cc-11 | Plain Claude Code, Claude Opus 5.5 | 224 | 99% | $9.98 |
| ma-1 | Claude Managed Agents, Claude Opus 5.5 | 97 | 99% | $9.18 |
| oa-2 | OpenAI Agents API, GPT-6.2 Astra | | not in its log | $2.77 |
| ag-1 | Google's Antigravity agent, Gemini 4 Neon | | not in its log | $3.21 |
| ac-1 | AgentCore harness, Amazon Ergo 1.0 | 157 | 1.5% | $36.06 |

- **Group 1.** From call 16, the cache read stayed at 28,409 tokens, and the rest of each prompt was written again.
  From call 22, nothing was read. The stage wrote 28.1 million tokens to the cache.
- **Group 2.** From call 44, nothing was read. In 243 calls the stage wrote 37.2 million tokens to the cache, and only
  5.4% of its prompts came from it.
- **Prices.** Ergo costs $1.25 a million tokens to write to the cache and $0.03 to read from it. At these prices, the
  writes were most of the cost.

**What we know about the cause.** Not much. A short test at 20:29 UTC ran two small harnesses for 21 calls each: one
as shipped and one with memory off. Both cached well, but their conversations stayed under 20,000 tokens, so they
never reached the point where ac-1's cache broke. No longer test ran, because Sam took AgentCore off the list.

**Our reading.** The likely causes are these, none of them tested:

1. The harness's summarization rewrites the start of the conversation, which a prompt cache needs to stay the same.
2. Managed memory adds facts it saved to the prompt, and changes them during the stage. It saved facts at 12:32,
   12:50, 12:56 and 20:39 UTC.
3. Bedrock's global route sends calls to different regions, and each region has its own cache.
4. Ergo's own caching.

ag-1 shows that a model other than Claude or GPT is not the cause by itself. It ran Google's harness with Gemini 4
Neon, and its four stages cost $19.41 in all. Its log doesn't show its cache. But at Neon's prices, that cost is
possible only if most of its prompts were read from the cache.

## Other problems on the way

The kit had four faults that only a real AgentCore run could show. All four are fixed:

- The first start of the chain exited with code 13: the AgentCore stage imported from the script that loaded it.
- The second start was refused: AWS checks some permissions against the literal resource name `runtime/*`, which the
  kit's role didn't match.
- Group 2's first six starts, from 12:59 to 13:24 UTC, failed: AWS takes commands of at most 65,536 characters, and
  the kit sent the code in pieces of 87,384. Pieces are now 61,440 characters.
- A service error in the response stream was counted as a dropped connection. It is now an error.

After the fix, group 2 waited from 13:28 to 20:38 UTC. Sam's answer on the cache came at 20:27 UTC, and the restart
waited for it.

The kit's role couldn't delete a harness: deleting one also deletes its workload identity, and the role lacked that
permission. The probe's harness, the two cache tests' harnesses and ac-1's were deleted later with other credentials.

## What the probe found about the sandbox

- **The agent can read the sandbox role's AWS keys.** With a token, the metadata service's address for the role's keys
  answered. The probe didn't fetch the keys, but one more request would. Sam chose to record this and run ac-1 anyway.
  The role could call only the trial's model route, pull the trial's image, and write the trial's logs and memory.
- **Memory is shared.** Every trial harness's memory was readable by the sandbox role, so an agent could read what an
  earlier harness had saved. Each harness was deleted after its run.

## Cost

| Item | Cost |
|---|---|
| The probe | $0.23 |
| Group 1 | $36.06 |
| The cache test | $0.10 |
| Group 2, until the stop | about $47.24 |
| In all | about $83.63 |

The kit prices each call from its token counts. AWS's bill gives the final figure.

## What happens next

Nothing on AgentCore. Sam took it off the trial's list of future runs on 2026-12-12: no change stages on it, no run on
it with Claude Opus 5.5, and no further cache tests. The kit keeps its AgentCore code, unused, so group 1's score can be
checked again.
