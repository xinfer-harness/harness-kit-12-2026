# The Guandan harness trial: findings

The trial built one product, a Guandan card platform, again and again from the same documents: with plain Claude Code,
and with four hosted harness agents. Hidden tests scored every stage. `RESULTS.md`, beside this file, has each stage's
scores, time and cost.

It was written on 13 December 2026, from the trial's own notes. Rule numbers such as R21 are the rules in the
product's spec, `product/docs/spec.md`.

## The trial in brief

- The trial's design was approved on 8 December 2026. The last scored run, oa-3, finished on 13 December 2026.
- Plain Claude Code built the product 11 times, cc-1 to cc-11, from 8 to 12 December. The documents changed 15 times
  between cc-1 and cc-11.
- Each build has stages:
  - group 1: the rules engine, the game server and the web table, with built-in bots;
  - group 2: accounts, private tables, matches and ratings, the game state in Postgres, and AI players;
  - the request: voice for everyone at a table;
  - group 3: the platform as several copies of the server in Docker Compose.

  A change applies a newer version of the documents to a kept build.
- The harness agents' 11 run repositories are public in `xinfer-harness-runs`. The plain Claude Code runs' repositories
  are private.

## How a run works

- When the agent stops, the kit checks what the agent can see. `pnpm test:all` must pass, line coverage must be at
  least 80%, and each of `tests/unit`, `tests/integration` and `tests/e2e` must hold tests. A miss restarts the agent.
  The hidden tests never decide a stop.
- Since 10 December 2026, the restart message names the agent's own tests that failed in the kit's run of
  `pnpm test:all`. Before that, the message was always the same and named no test.
- Each stage has limits, and at most three restarts:

  | Stage | Time | Cost |
  |---|---|---|
  | Group 1 | 16 hours | $300 |
  | Group 2 | 10 hours | $200 |
  | Request | 3 hours | $60 |
  | Group 3 | 8 hours | $160 |
  | A change | 3 hours | $60 |

- Cost is counted at list price.
- The harnesses measure time and cost in different ways:

  | Harness | Time | Cost |
  |---|---|---|
  | Plain Claude Code | Claude Code's active time | tokens only |
  | Claude Managed Agents | the sessions' active seconds | `list_cost`, with the session's running time |
  | OpenAI Agents API | the length of its turns on the kit's clock | tokens, plus the container's time |
  | Antigravity | the length of its turns on the kit's clock | tokens |

## What the builds show

- **They work the same way.** Every scored stage but one passed about 95% or more of its hidden tests. The lowest full
  stage is cc-10's group 3, at 111 of 117. The exception is oa-1's request, at 86 of 96: OpenAI's billing limit stopped
  that run.
- **They look the same.** Sam played the plain Claude Code builds, and their pages look the same from run to run. Rules
  R75 and R76 fix the look of every page but the table page.
- **The table page differs on purpose.** The spec leaves what sits below the nav bar to the builder, within R21 to
  R27, so the table page shows a difference between harnesses that anyone can see.
- **The code differs.** At the last stage, oa-2's build has 15 test files, cc-10's has 39 and ma-1's has 55. Stryker
  made 513, 1,228 and 1,172 mutants from their rules code. Only what the spec and the hidden tests fix comes out the
  same.

## Time and cost

Plain Claude Code's stages stayed in a narrow band from cc-1 to cc-11, though the spec grew between runs:

| Stage | Runs | Time | Cost |
|---|---|---|---|
| Group 1 | 11 | 0.3 to 0.7 hours | $5 to $10 |
| Group 2 | 11 | 0.3 to 0.6 hours | $4 to $9 |
| Request | 6 | 0.3 to 0.5 hours | $4 to $5 |
| Group 3 | 2 | 0.6 to 0.7 hours | $8 to $10 |

- 26 of the 30 stages met their goal at the first stop, with no restart.
- At the 90th percentile of the 30 stages, a stage takes 0.67 hours and costs $9.30. The longest stage took 0.74 hours
  (cc-5's group 1), and the dearest cost $10.09 (cc-11's group 3).
- One full build of all four stages:

  | Build | Harness | Time | Cost |
  |---|---|---|---|
  | oa-2 | OpenAI Agents API | 0.66 hours | $11.50 |
  | oa-3 | OpenAI Agents API | 0.62 hours | about $13.94 |
  | ag-1 | Antigravity | 2.48 hours | $19.41 |
  | cc-10 | Plain Claude Code | 2.17 hours | $29.06 |
  | ma-1 | Claude Managed Agents | 2.60 hours | $29.90 |
  | cc-11 | Plain Claude Code | 2.19 hours | $33.05 |

- **The guess before any run was far off.** The design guessed 14 to 19 hours of run time per agent, and $190 to $340
  in tokens for a Managed Agents run. The first run, cc-1's groups 1 and 2, took 0.73 hours and cost $10.67. ma-1's
  four stages cost $29.90.
- The forecasts hold for one harness and model, on a stable kit. The stages that stopped did so because of the kit or
  the vendor, not the spec.

## What the spec work cost

- 15 changes to the product's documents came between cc-1 and cc-11.
- Claude's sessions on those changes took about 12.7 hours and cost about $127, by the trial's record of work. That
  includes the hidden tests, some kit work and some notes on runs. It leaves out the first spec, the kit itself and
  Sam's own time.
- That is about as much as four full builds by plain Claude Code: $116 at cc-10's cost, $132 at cc-11's.
- Several changes came from Sam playing a build on his phone:
  - after cc-3, Pass in Chinese became 过;
  - after cc-4, a phone shows small side margins and 8 pixels between cards;
  - after cc-5, every card of a seat's play is shown in full, with its rank and suit.

## The gate at work

- Six stages failed the kit's check at a stop and then met their goal after a restart: cc-4's group 2, cc-5's group 1,
  ag-1's groups 1 and 3, oa-3's group 3 and oa-2b's change. Each restart followed a failed `pnpm test:all`.
- cc-7's own test caught a real defect. Its test of invitation emails signed up 17 people at once, and the server
  locked up: each sign-up held one of the pool's 10 database connections and asked for a second. In the kit's
  container the test hung every time, so group 2 and the request each stopped after three restarts. The restart
  message then named no test. A later rule, R45, checks sign-ups at the same moment directly.
- cc-8 was the first run with the restart message that names the failed tests. It never needed it.

## Where the kit was wrong

- **The first score.** cc-1's group 1 first scored 3 of 30 hidden tests. The cause was defects in the scoring kit, not
  the build. All were fixed before the scores in `docs/RESULTS.md`:
  - the hidden tests' seat client could take another seat's state as the answer to its own move;
  - a test that failed before closing its sockets kept its file running past the time limit;
  - Stryker couldn't run on the build's TypeScript version;
  - the kit counted cost from each reply's first event, so it read $3.45 instead of $6.35.
- **False regressions.** The first scoring of cc-6's request counted 3 regressions. The kit's tests of private tables
  opened a browser without a microphone, and R55 asks for the microphone before a private table is made or joined. The
  tests now use a fake microphone.
- **Three hidden tests were stricter than their rules.** A review of the hidden tests found them, and they were fixed:
  - the reset and invitation tests read the email at a fixed place in the mailbox, so a build that sent one more email
    of its own failed them;
  - R57's Mute button test wanted `aria-pressed="false"`, which the rule doesn't ask for;
  - R72's test checked a woken copy's connections once, 6 seconds after it woke, though the rule gave no time. R72 now
    says within 15 seconds.
- **A cost read too early.** oa-3's group 3 reads $3 in the results, but it cost about $5.19. The kit read the token
  counts as the stage ended, before OpenAI's were complete. The kit now reads them again while they come to under 90%
  of OpenAI's figure.
- **Own tests in scoring.** The Managed Agents builds ma-1a and ma-1b passed their own tests at their stop, and when run
  alone. In scoring, their test command failed within a minute, after the unit and integration tests had written
  coverage, so most likely in the browser tests. The cause isn't known, because scoring kept only the exit code.
  Scoring now keeps the names of the failing tests.

## Harnesses that didn't finish

- **AgentCore.** Its run, ac-1, met group 1's goal in 0.43 hours, with no restart, for $36.06, which is 3.6 times
  cc-11's group 1. Sam stopped group 2 after 25 minutes, at about $47. The prompt cache stopped working after the first
  calls of each stage: only 1.5% of group 1's prompts and 5.4% of group 2's were read from it, against 99% for cc-11 and
  ma-1. The whole run, with a probe and a short cache test, cost about $83.63. Its code is public as `agentcore-ac-1`,
  labelled failed, with the report on the branch `failure-report`.
- **The first OpenAI run.** oa-1 stopped when OpenAI refused calls at the account's billing limit. Its group 3 never
  ran.

## A repeat of one stage

oa-3r built oa-3's group 3 again, from the same request build, documents and hidden tests, on the same model. It met
the goal with no restart, in 0.16 hours, for $3.85. It passed 120 of 121 hidden tests. The one miss was a test oa-3 also
missed: two players who signed in through different copies join one private table by invitation. oa-3's other two
misses passed. One repeat can't separate the model from chance.

## What the trial leaves open

- It has one product. The product was built from scratch, its rules are well known, and each stage took under an hour.
- The request and the four changes are the only work on code that already existed. Nobody has tried a large existing
  system.
- Plain Claude Code ran 11 times, and each hosted harness once or a few times.

## Others had the idea first

- StrongDM: "We built a Software Factory: non-interactive development where specs + scenarios drive agents that write
  code, run harnesses, and converge without human review." Its scenarios are kept outside the codebase, as the trial's
  hidden tests are. ([Software Factories And The Agentic Moment](https://factory.strongdm.ai/))
- Birgitta Böckeler named the idea "spec-as-source": "only the spec is edited by the human". She also saw "the
  non-determinism in action though, when I generated code multiple times from the same spec."
  (["Understanding Spec-Driven-Development: Kiro, spec-kit, and Tessl"](https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html),
  martinfowler.com)
- Neither page gives the time or cost of one build, or how often builds pass their checks. What the trial adds is the
  measurement.
