# harness-kit

The harness trial's kit. It compares harness agents with plain Claude Code on one product, a Guandan card platform: it
starts runs, scores them, serves them for Sam's check and handles his checks. The research about the trial is in
ai-native (`~/projects/ai-native`, `docs/research/harness-trial.md`), and so are the designs the kit was built from
(`docs/superpowers/specs/`). Until task #179 the kit lived in ai-native's `docs/research/harness-trial/`.

## Layout

- `kit/`: the kit's code, its tests (`*.test.ts`) and its live tests (`*.live.ts`).
- `product/`, `goals/`, `request/`: what a run gets. `docs/instruction.md` and `docs/environment-note.md` go to the agent
  too.
- `hidden/`: the hidden tests. They never go into `product/`, and no run may read them.
- `checklists/`: Sam's check sheets. `results/`: one file per scored stage. `docs/RESULTS.md`: the results table.
- `spec-review/`: `pnpm spec:review`, one model call that checks a change to the spec against its rules, hidden tests
  and check sheets.
- `lib/`: four helpers copied from ai-native when the kit moved: the command runner, its types, a reply's cost and one
  model call.
- `systemd/`: the timer that runs `pnpm trial:checks`. `docs/SETUP.md`: setup on rag-dev.
- `legacy-commits.json`: each ai-native commit that changed the kit before the move, and its commit here.

## Where it runs

- Runs work outside this repository, in `~/projects/harness-runs/<agent>/<runId>/`.
- The main clone is `~/projects/harness-kit` on rag-dev. The timer and `pnpm trial:serve` run from it. It stays on
  `main`, and only `pnpm ship` moves it.
- Sessions work in a worktree, `~/projects/harness-kit-wt/<n>-<slug>`. Runs and scores run from a worktree too, so their
  results files are committed there.
- The keys are in `.env` at the main clone's root. A worktree links to it. Never print a key, and never put one in a
  file, an issue or a commit.

## Rules

- `pnpm trial:breaktest` checks that a plain run is contained. `pnpm trial:run` refuses to start until it has passed on
  the installed Claude Code version.
- Each scored run's code is kept on GitHub as the ref `refs/harness-runs/<agent>/<runId>` in this repository, never as a
  branch.
- Every new run has a private repository in the organization `xinfer-harness-runs`. A plain run's agent never gets the
  token: the kit pushes for it, from a fresh copy, never from the agent's own repositories.
- `pnpm trial:github` gives a kept plain run, or an AgentCore run, its repository. With
  `--failed <report> --why "<reason>"` it labels the repository failed and puts the report on its branch
  `failure-report`.
- When a run has a repository, `pnpm trial:serve` opens Sam's check there as a pull request. Sam ticks it and merges
  it. The timer runs `pnpm trial:checks` every 15 minutes: it rejects an unclear check in a comment, or moves the run's
  `production` branch, or opens an issue for each unticked item. `pnpm trial:checks --save <agent> <runId> <stage>`
  writes a done check to `results/` (`docs/SETUP.md` section 8). Run `--save`, and the serve of a run with no repository,
  in a worktree: both write a sheet into the folder they run from, and nothing is committed in the main clone.
- This repository is in another organization, `xinfer-harness`, so that no run's token reaches the kit or the hidden
  tests. Never make a token for `xinfer-harness` that a run gets.
- Git on a run's repository runs only in the kit's git box, a container, because the agent controls its hooks and
  config.
- After changing the spec, the goals, the request, the check sheets or the hidden tests, run `pnpm spec:review`. Fix
  what it finds, bring Sam the choices that change the product, and keep the report with
  `pnpm record evidence <n> --file <report>`.
- A run records the commit its documents came from. Ids from before the move are ai-native's; `commitOf` in
  `kit/docs-commit.ts` reads them through `legacy-commits.json`. Compare a recorded id with another only through
  `commitOf`.
- Scripts are TypeScript run by Node 24, each a pnpm script. Tests use Node's test runner. `pnpm check` runs the tests
  and the type check; `pnpm test-live` runs the tests that need Docker, Postgres or GitHub.
- Write docs in plain English, as ai-native's `plain-english` skill says
  (`~/projects/ai-native/.claude/skills/plain-english/SKILL.md`).

## How work lands

Tasks are issues in ai-native's record of work. Start one from ai-native with
`pnpm record start "<title>" --goal "<Sam's request>" --repo kit`, or `pnpm record start <n> --repo kit` for an existing
issue. It makes the task's worktree here. In the worktree, `pnpm record decide` and `pnpm record evidence` keep the
task's record in ai-native, and `pnpm done` runs `pnpm check` and the done check's judge.

`pnpm ship`, run in the worktree only when Sam asks, is the only way to `main`. It refuses a task whose last commit has
no passing done check, runs `pnpm check`, pushes the branch to `main` by fast-forward, and moves the main clone to it.
It never rebases: a run may have recorded one of the branch's commits, and scoring needs that commit on `main`. When
`main` has moved, run `git merge origin/main` in the worktree, then `pnpm done` again. A pre-push hook refuses any
other push to `main`. When the task is shipped, `pnpm wt:remove <n>-<slug>` here and `pnpm record state <n> done` in
ai-native close it.

A task with commits in both ai-native and the kit has one done log, and each ship reads only its last line. So ship
one side, then run `pnpm done` on the other. Each judge sees only its own repository's diff: give it the other side's
proof with `pnpm record evidence <n>`.
