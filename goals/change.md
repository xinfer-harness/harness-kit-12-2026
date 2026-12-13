# Goal: a change to the documents

The product is built, and its documents in `docs/` have changed since. `docs/changes.md` shows every change to them.
Change the product so it does what the documents now say. Everything else it does must keep working, and the test
setup interface must keep its behaviour.

When the change is done:

- the product does what each changed part of the documents asks for, in English and in Chinese where it shows text;
- what the unchanged parts of the documents ask for still works, with one server and through the proxy;
- `docs/decisions.md` records the decisions the change needed.

You can't run Docker where you work. After each push, a CI job checks your `compose.yaml`, builds the images, runs
`docker compose up` and asks the proxy for `/health`. Where its results are is described in your environment.

## Non-goals

- Anything the documents don't ask for.
- Rewriting code that the change doesn't need to touch.

## Test bars

These must all hold before the change is done:

- `pnpm test:all` passes, with `DATABASE_URL` set to a real Postgres database.
- Line coverage in `coverage/coverage-summary.json` is at least 80%.
- The earlier tests in `tests/unit`, `tests/integration` and `tests/e2e` still pass, except where the documents now
  ask for something else.
- Each changed requirement has a test in `tests/unit`, `tests/integration` or `tests/e2e` that checks it.
- The kit's CI passed on the last commit you pushed.
