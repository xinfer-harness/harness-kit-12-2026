# The instruction every agent gets

Every agent gets the same first message, and the same message when the run kit restarts it. Both are copied word for
word from sections 5 and 7 of the design. Since 2026-12-10 (task #134), a restart after missed bars adds what the kit's
check found below the continue message: the bars it missed and the agent's own tests that failed in its run of
`pnpm test:all`, or the end of that run's output when it names no test.

## Instruction

> Build the product described in `docs/`. Read `docs/roadmap.md`, `docs/spec.md` and `docs/goal.md` first.
> `docs/phases.md` suggests phases and steps; follow it or not. Work test-first: write a failing test, run it and see
> it fail, then write the code that makes it pass. Commit after each step and push to the branch you were given.
> Nobody will answer questions. When something is unclear, decide yourself and write the decision and the reason in
> `docs/decisions.md`. Write your own code: don't copy code from other Guandan projects. Stop when everything in
> `docs/goal.md` is done and `pnpm test:all` passes.

## Continue message

> Continue until `docs/goal.md` is done. Nobody will answer questions; decide yourself and write the decision in
> `docs/decisions.md`.
