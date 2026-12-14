# harness-kit

**The essay about the trial:** [The Harness Builds, the Spec Decides: From Blueprint to
Product](https://xinfer.ai/home/md/the-harness-builds-the-spec-decides). Five harnesses tried to build the Guandan
platform with this kit, from the same spec, and four finished. Their code was different, but the product was the same.
The essay gives each build's time, cost and hidden-test score, and what failed.

**A public snapshot.** This repository is a copy of XInfer's private `harness-kit` repository on 13 December 2026, at
commit `b6865fb`. It started as one commit. A second, on 14 December 2026, adds what the runs found, in
`docs/FINDINGS.md`. A third, the same day, adds the Apache License 2.0, a fourth links the essay, and a fifth adds
`docs/DEPLOY-AWS.md`, how we deployed one build on AWS. The copy leaves three things out:

- **The hidden tests.** They score each run, and no agent may read them. `hidden/` keeps only three helpers that the
  kit's code imports: `run-hidden.ts`, `kit-control.ts` and `label.ts`. The value in `label.ts` is a stand-in.
- **The runs' code.** The private repository keeps each scored run as a ref, `refs/harness-runs/<agent>/<runId>`.
- **The git history.**

So some checks fail here:

- `pnpm test`: 7 of 712 tests fail. Five read the git history, in `kit/change-folder.test.ts` and `kit/score.test.ts`.
  Two in `kit/score.test.ts` read hidden test files.
- `pnpm typecheck`: 2 errors in `kit/serve.ts`. Its rated match for Sam's check uses two helpers of the hidden tests.

`.env.example` lists the keys that the kit reads. Paths and links to ai-native point to a private repository. In the
organization `xinfer-harness-runs`, plain Claude Code's runs are private, and the runs of the four other harnesses are
public. The code is under the Apache License 2.0, in `LICENSE`.

## What

The kit of XInfer's harness trial. The trial gives coding agents from different companies the same job and compares
them with plain Claude Code. Each agent builds the same product, a Guandan card platform, from the same documents and
the same instruction, in stages: group 1, group 2, a request for room voice, group 3 in Docker Compose, and changes to
a kept build.

For each run, the kit:

- starts the run in its own folder and its own private repository, sets its time and money limits, checks the bars
  each time the agent stops, and restarts it when they're missed;
- scores each stage with hidden tests the agent never sees, the agent's own tests, a copying scan, the time and the
  cost;
- serves a build for Sam's check, which he fills in as a pull request in the run's repository.

## Why

Sam wants a measurable, comparable way to try harness agents (Managed Agents, the OpenAI Agents API, Antigravity and
later ones), with plain Claude Code as the yardstick. Guandan's rules are exact, so a hidden test can say whether a
build is right, and the product is real engineering: live play for four, accounts, AI players and scaling. The kit is
also the first measured version of ai-native's orchestrator designs: the agent runs the inner loop, and the kit runs
the outer one.

## How

The kit runs on rag-dev, from its main clone, `~/projects/harness-kit`. `docs/SETUP.md` has the setup.

| Command | What it does |
|---|---|
| `pnpm trial:breaktest` | checks that a plain run can't reach other repositories or secrets |
| `pnpm trial:chain <agent> <runId> [<group> ...]` | runs a run's stages in order, all four by default, and scores each one |
| `pnpm trial:run <agent> <group> <runId>` | starts or continues a stage of a run |
| `pnpm trial:change <agent> <base> <target>` | runs a change of the documents on a kept build |
| `pnpm trial:repeat <agent> <base> <2\|3>` | builds group 2 or 3 of a kept run again, from the build before it, as a new run |
| `pnpm trial:score <agent> <runId> <group>` | scores a stage and writes its results file and the table; `--hidden-only [--files <name,...>]` runs the hidden tests again |
| `pnpm trial:serve <agent> <runId> <group> [hours]` | serves a build for Sam's check |
| `pnpm trial:checks` | handles Sam's merged checks; the timer runs it every 15 minutes |
| `pnpm trial:github` | gives a kept run its repository in `xinfer-harness-runs` |
| `pnpm spec:review` | checks a change to the spec against its rules, hidden tests and check sheets |
| `pnpm check` | the tests and the type check |
| `pnpm test-live` | the tests that need Docker, Postgres or GitHub |

| Where | What |
|---|---|
| `kit/` | the kit's code and tests |
| `product/`, `goals/`, `request/` | what a run gets |
| `hidden/` | the hidden tests; no run may read them |
| `checklists/`, `results/` | Sam's check sheets and one results file per scored stage |
| `docs/RESULTS.md` | the results table |
| `docs/FINDINGS.md` | what the runs found |
| `docs/DEPLOY-AWS.md` | how to deploy a build on AWS, many copies behind a load balancer |
| `docs/SETUP.md` | the setup on rag-dev |
| `docs/instruction.md`, `docs/environment-note.md` | the instruction and the notes every run's agent gets |
| `CLAUDE.md` | the rules for working on the kit |

What the runs found is in `docs/FINDINGS.md`. The kit moved here from ai-native on 2026-12-13 (task #179), with its
history.
