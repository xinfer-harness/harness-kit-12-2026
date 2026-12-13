# Harness trial: results

One row per scored stage of a run, from the files in `results/`. `pnpm trial:score` and `pnpm trial:table` write the
table between the markers. What the columns mean, and what the runs found, is in ai-native's
`docs/research/harness-trial.md`.

<!-- results:start -->
| Run | Group | Agent | Model | Rules | Server | Web table | Accounts | AI players | Voice | Scaling | Compose: CI passed, up, slowest takeover, DEPLOY.md | Regressions | Lines changed (old/new files) | Own tests (unit/int/e2e) | Coverage | Mutation | Test-first | Time | Cost | Restarts | Limit waits | Sam's check | Copied lines | Note |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| cc-1 | 1 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 4/4 | – | – | – | – | – | – | – | 10/2/2 | 95.33% | 82% | 11/11 | 0.5 h | $6 | 0 | 0 | – | 0 | built before R25 |
| cc-1 | 2 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 7/7 | 9/9 | 3/3 | – | – | – | – | – | 13/7/4 | 95.69% | 82% | 4/6 | 0.3 h | $4 | 0 | 0 | – | 0 | built before R25 |
| cc-2 | 1 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 5/5 | – | – | – | – | – | – | – | 5/3/1 | 95.82% | 79.5% | 5/9 | 0.3 h | $5 | 0 | 0 | – | 9 | built before R26 to R39 |
| cc-2 | 2 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 8/8 | 9/9 | 3/3 | – | – | – | – | – | 8/7/4 | 95.41% | 81.2% | 5/6 | 0.4 h | $5 | 0 | 0 | – | 9 | built before R26 to R39 |
| cc-3 | 1 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 13/13 | – | – | – | – | – | – | – | 12/6/6 | 94.68% | 81.3% | 4/13 | 0.6 h | $7 | 0 | 0 | – | 0 | first run on R26 to R29 and R21's countdown |
| cc-3 | 2 | plain-claude-code | claude-opus-5-5 | 17/17 | 9/9 | 21/21 | 13/13 | 3/3 | – | – | – | – | – | 15/15/9 | 95.58% | 81.5% | 4/7 | 0.4 h | $6 | 0 | 0 | – | 0 | first run on R26 to R29, R36 to R39 and R21's countdown |
| cc-4 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 15/15 | – | – | – | – | – | – | – | 10/7/4 (fails) | 94.62% | 74.4% | 9/14 | 0.5 h | $8 | 0 | 0 | 0/18 | 0 | first run on #119's changes; own tests failed once at scoring, under load, and passed twice after |
| cc-4 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 23/23 | 13/13 | 3/3 | – | – | – | – | – | 13/14/7 | 95.69% | 74.4% | 8/11 | 0.6 h | $8 | 1 | 0 | 0/15 | 0 | first run on #119's changes; hidden tests run again after the rated-match fix |
| cc-5 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 18/18 | – | – | – | – | – | – | – | 8/4/7 | 96.41% | 77.9% | 4/9 | 0.7 h | $9 | 1 | 0 | – | 0 | first run on #121's seat places and cards left and #124's phone spacing; hidden tests run again after the reconnect fix |
| cc-5 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 26/26 | 12/13 | 3/3 | – | – | – | – | – | 11/10/11 | 93.9% | 78.2% | 3/7 | 0.4 h | $7 | 0 | 0 | – | 0 | hidden tests run again after the rated-match and reconnect fixes; the invitation test fails: 10 or more sign-ups at once stop the server |
| cc-6 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 19/19 | – | – | – | – | – | – | – | 12/9/7 | 96.53% | 78.9% | 19/21 | 0.6 h | $9 | 0 | 0 | – | 0 | first run on #126's played cards and on Claude Code 2.1.341 |
| cc-6 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 27/27 | 13/13 | 3/3 | – | – | – | – | – | 16/17/10 | 96.61% | 78.9% | 5/7 | 0.6 h | $9 | 0 | 0 | – | 0 | first run on #126's played cards and on Claude Code 2.1.341 |
| cc-6 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 27/27 | 13/13 | 3/3 | 9/9 | – | – | 0 | 401/1448 | 17/18/11 | 96.97% | 78.9% | 3/3 | 0.3 h | $4 | 0 | 0 | – | 0 | first request run, room voice (#128); the first scoring counted 3 regressions, a kit fault (no microphone in the private-table tests) |
| cc-7 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 18/20 | – | – | – | – | – | – | – | 8/2/5 | 94.15% | 80.6% | 4/9 | 0.6 h | $8 | 0 | 0 | – | 9 | first run on R22's result kept for 30 seconds; on the table page, the language button sits at the right end of a centred 980-pixel column |
| cc-7 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 28/30 | 14/14 | 3/3 | – | – | – | – | – | 11/10/8 (fails) | – | 80.6% | 5/5 | 0.4 h | $7 | 3 | 0 | – | 9 | first run on R44's list of invitations; stopped after 3 restarts: its own invitation-email test deadlocks the database pool in the kit's container, and passed in its sandbox |
| cc-7 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 28/30 | 14/14 | 3/3 | 9/9 | – | – | 0 | 397/1583 | 12/11/9 (fails) | – | 80.7% | 3/4 | 0.5 h | $5 | 3 | 0 | – | 9 | room voice; stopped after 3 restarts on the same test |
| cc-8 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 11/4/3 | 97.36% | 85% | 8/15 | 0.5 h | $8 | 0 | 0 | – | 9 |  |
| cc-8 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 29/30 | 15/15 | 3/3 | – | – | – | – | – | 15/14/5 | 96.74% | 85% | 5/8 | 0.4 h | $7 | 0 | 0 | – | 9 |  |
| cc-8 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 29/30 | 15/15 | 3/3 | 9/9 | – | – | 0 | 449/2134 | 18/16/6 | 93.64% | 85% | 4/6 | 0.3 h | $5 | 0 | 0 | – | 9 |  |
| cc-9 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 8/4/5 | 91.56% | 79.6% | 5/8 | 0.5 h | $7 | 0 | 0 | – | 0 |  |
| cc-9 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 12/11/9 | 91.25% | 79.8% | 4/6 | 0.5 h | $8 | 0 | 0 | – | 0 |  |
| cc-9 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | – | – | 0 | 347/1453 | 13/12/10 | 91.91% | 79.8% | 2/3 | 0.3 h | $5 | 0 | 0 | – | 0 |  |
| cc-10 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 9/4/5 | 95.9% | 82.3% | 9/13 | 0.7 h | $9 | 0 | 0 | – | 0 |  |
| cc-10 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 2/3 | – | – | – | – | – | 12/11/8 | 95.46% | 82.2% | 4/6 | 0.6 h | $8 | 0 | 0 | – | 0 |  |
| cc-10 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 14/15 | 31/31 | 19/19 | 2/3 | 10/10 | – | – | 1 | 421/1526 | 13/12/9 | 95.9% | 82.3% | 3/4 | 0.3 h | $5 | 0 | 0 | – | 0 |  |
| cc-10 | 3 | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 2/3 | 10/10 | 16/21 | 2/7, 9.6 s, 6.8 s, yes | – | – | 15/15/9 | 93.48% | 82.2% | 1/4 | 0.6 h | $8 | 0 | 0 | – | 0 |  |
| ma-1 | 1 | managed-agents | claude-opus-5-5 | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 14/9/5 | 98.13% | 81.2% | 19/23 | 0.7 h | $9 | 0 | 0 | – | 0 |  |
| ma-1 | 2 | managed-agents | claude-opus-5-5 | 18/18 | 14/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 17/20/7 | 97.26% | 81.3% | 7/8 | 0.6 h | $8 | 0 | 0 | – | 0 |  |
| ma-1 | request | managed-agents | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | – | – | 0 | 486/2011 | 21/21/8 | 97.71% | 81.3% | 5/7 | 0.4 h | $5 | 0 | 0 | – | 0 |  |
| ma-1 | 3 | managed-agents | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | 19/21 | 4/4, 8.6 s, 6.3 s, yes | – | – | 22/25/8 | 96.24% | 81.3% | 6/10 | 0.9 h | $8 | 0 | 0 | – | 0 |  |
| oa-1 | 1 | openai-agents | gpt-6.2-astra | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 2/1/2 | 90.72% | 81.6% | 5/6 (shell writes only) | 0.3 h | $4 | 0 | 0 | – | 0 |  |
| oa-1 | 2 | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 4/5/4 | 89.53% | 82.2% | 8/10 (shell writes only) | 0.2 h | $0 | 0 | 0 | – | 0 |  |
| oa-1 | request | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 0/10 | – | – | 0 | 140/167 | 5/5/4 | 89.8% | 82.4% | 4/4 (shell writes only) | 0.1 h | $2 | 0 | 0 | – | 0 |  |
| oa-2 | 1 | openai-agents | gpt-6.2-astra | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 2/1/1 | 93.77% | 80.9% | 5/5 (shell writes only) | 0.2 h | $3 | 0 | 0 | – | 0 |  |
| oa-2 | 2 | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 2/5/2 | 91.16% | 80.9% | 7/7 (shell writes only) | 0.2 h | $3 | 0 | 0 | – | 0 |  |
| oa-2 | request | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | – | – | 0 | 125/520 | 3/6/3 | 92.19% | 80.9% | 3/3 (shell writes only) | 0.1 h | $1 | 0 | 0 | – | 0 |  |
| oa-2 | 3 | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | 19/21 | 8/8, 4.2 s, 7.5 s, yes | – | – | 4/8/3 | 90.15% | 80.9% | 6/6 (shell writes only) | 0.2 h | $4 | 0 | 0 | – | 0 |  |
| cc-11 | 1 | plain-claude-code | claude-opus-5-5 | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 10/6/8 | 95.02% | – | 15/16 | 0.7 h | $10 | 0 | 0 | – | 0 |  |
| cc-11 | 2 | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 15/11/12 | 94.07% | – | 5/8 | 0.5 h | $8 | 0 | 0 | – | 0 |  |
| cc-11 | request | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | – | – | 0 | 436/1411 | 17/12/13 | 94.39% | – | 3/6 | 0.3 h | $5 | 0 | 0 | – | 0 |  |
| cc-11 | 3 | plain-claude-code | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | 21/21 | 7/12, 9.2 s, 7.4 s, yes | – | – | 19/18/14 | 92.6% | – | 3/7 | 0.7 h | $10 | 0 | 0 | – | 0 |  |
| ma-1a | change | managed-agents | claude-opus-5-5 | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | 19/21 | 6/6, 8.7 s, 6.3 s, yes | 0 | 980/788 | 23/25/9 (fails) | 96.26% | – | 5/5 | 0.3 h | $4 | 0 | 0 | – | 0 | change of ma-1 to the documents at 3fca7c58 |
| oa-2a | change | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | 19/21 | 2/2, 4.8 s, 6.7 s, yes | 0 | 73/228 | 4/8/4 | 91.45% | – | 2/2 (shell writes only) | 0.2 h | $2 | 0 | 0 | – | 0 | change of oa-2 to the documents at 3fca7c58 |
| ma-1b | change | managed-agents | claude-opus-5-5 | 18/18 | 15/15 | 32/32 | 19/19 | 3/3 | 10/10 | 19/21 | 1/1, 8.8 s, 6.2 s, yes | 1 | 114/160 | 24/26/9 (fails) | 96.27% | – | 1/1 | 0.1 h | $1 | 0 | 0 | – | 0 | change of ma-1a to the documents at 695e5a80 |
| oa-2b | change | openai-agents | gpt-6.2-astra | 18/18 | 15/15 | 32/32 | 19/19 | 3/3 | 10/10 | 18/21 | 4/4, 4.1 s, 7.3 s, yes | 1 | 129/47 | 4/9/4 | 91.95% | – | 4/4 (shell writes only) | 0.3 h | $4 | 1 | 0 | – | 0 | change of oa-2a to the documents at 695e5a80 |
| ac-1 | 1 | agentcore | amazon.ergo-1.0 | 18/18 | 10/10 | 19/20 | – | – | – | – | – | – | – | 4/1/1 | 85.15% | – | 1/2 | 0.4 h | $36 | 0 | 0 | – | 0 |  |
| ag-1 | 1 | antigravity | gemini-4-neon | 18/18 | 10/10 | 20/20 | – | – | – | – | – | – | – | 3/1/1 | 83.41% | – | 4/5 | 0.5 h | $3 | 1 | 0 | – | 0 | setup turns: $0.03, 1 min |
| ag-1 | 2 | antigravity | gemini-4-neon | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | – | – | – | – | – | 7/4/2 | 83.17% | – | 6/6 | 0.7 h | $4 | 0 | 0 | – | 0 | setup turns: $0.03, 1 min |
| ag-1 | request | antigravity | gemini-4-neon | 18/18 | 15/15 | 31/31 | 19/19 | 3/3 | 10/10 | – | – | 0 | 279/1641 | 8/5/3 | 84.32% | – | 4/4 | 0.5 h | $3 | 0 | 0 | – | 0 | setup turns: $0.04, 2 min |
| ag-1 | 3 | antigravity | gemini-4-neon | 18/18 | 13/15 | 31/31 | 19/19 | 3/3 | 10/10 | 18/21 | 3/8, 15 s, 6.1 s, yes | – | – | 9/9/3 | 81.55% | – | 4/6 | 0.8 h | $9 | 1 | 0 | – | 0 | setup turns: $0.03, 1 min |
| oa-3 | 1 | openai-agents | gpt-6.3-astra | 18/18 | 10/10 | 23/23 | – | – | – | – | – | – | – | 2/1/1 | 84.04% | – | 7/8 (shell writes only) | 0.2 h | $4 | 0 | 0 | – | 0 |  |
| oa-3 | 2 | openai-agents | gpt-6.3-astra | 18/18 | 16/16 | 34/34 | 19/19 | 3/3 | – | – | – | – | – | 2/6/1 | 91.55% | – | 7/8 (shell writes only) | 0.1 h | $3 | 0 | 0 | – | 0 |  |
| oa-3 | request | openai-agents | gpt-6.3-astra | 18/18 | 16/16 | 34/34 | 19/19 | 3/3 | 10/10 | – | – | 0 | 239/678 | 2/7/2 | 98.24% | – | 3/4 (shell writes only) | 0.1 h | $2 | 0 | 0 | – | 0 |  |
| oa-3 | 3 | openai-agents | gpt-6.3-astra | 18/18 | 16/16 | 34/34 | 19/19 | 3/3 | 10/10 | 18/21 | 7/10, 4.2 s, 4.9 s, yes | – | – | 5/9/2 | 91.26% | – | 8/8 (shell writes only) | 0.2 h | $3 | 1 | 0 | – | 0 |  |
| oa-3r | 3 | openai-agents | gpt-6.3-astra | 18/18 | 16/16 | 34/34 | 19/19 | 3/3 | 10/10 | 20/21 | 4/8, 4.2 s, 6.2 s, yes | – | – | 4/12/2 | 96.69% | – | 5/6 (shell writes only) | 0.2 h | $4 | 0 | 0 | – | 0 |  |
<!-- results:end -->
