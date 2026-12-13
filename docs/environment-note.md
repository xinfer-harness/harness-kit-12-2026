# The environment notes for the harness trial's runs

From group 2, the run kit adds this note to a plain Claude Code run's system prompt, with `--append-system-prompt`.
The instruction in `instruction.md` stays the same for every agent. The note describes the machine, not the product: a
plain run's commands run in Claude Code's sandbox, where each command has its own network and can't reach the
machine's Postgres service. Sam chose this way on 2026-12-08 (task #111).

The line about WebRTC was added on 2026-12-10 for the request for room voice (task #128), on Sam's word. The voice
check found that Chromium makes no WebRTC connection in the sandbox without that flag (`harness-trial.md`, the voice
check).

## Note

> Your shell commands run in a sandbox, and each command has its own network, so a server you start lives only as long
> as the command that started it. No Postgres server is running. To run a command that needs one, start it with
> `with-postgres`, for example `with-postgres pnpm test:all`. It starts a fresh, empty PostgreSQL 16 server for that
> command, sets `DATABASE_URL`, runs the command, and stops the server when the command ends.
> A command's network has only the loopback address, so in a browser test Chromium makes a WebRTC connection only
> when started with the flag `--allow-loopback-in-peer-connection`.

## Group 3

From group 3, the kit adds this after the note above (task #139). A plain run can't reach Docker, and its break test
requires that. The kit works as its CI instead (design section 4).

> You can't run Docker. After each push to main, the kit runs your `compose.yaml` as `docs/spec.md` section 4.6 says:
> it checks the file, builds the images, starts the system and asks the proxy for `/health`. It writes the result to
> `$HOME-ci-results/latest.json`, and one file per commit beside it, named by the commit. You can read that folder but
> not write it. A result can take several minutes to
> come, and the kit works on the newest push.

## Managed Agents

From group 2, the kit makes this note the system prompt of a Managed Agents session (task #143). Plain runs get
`with-postgres`; the Managed Agents sandbox has Postgres 16 installed but not running, and runs as root, where `initdb`
refuses to start. The probe of 2026-12-11 started Postgres this way (`harness-trial.md`, the Managed Agents probe). It
needs no line about WebRTC: voice worked there without a flag.

> You work as root, and no Postgres server is running. PostgreSQL 16 is installed in `/usr/lib/postgresql/16/bin`.
> Its `initdb` refuses to run as root, so run `initdb` and `pg_ctl` as the `postgres` user, on a folder that user owns.
> For example: `mkdir -p /tmp/pg && chown postgres /tmp/pg && runuser -u postgres -- /usr/lib/postgresql/16/bin/initdb
> -D /tmp/pg -U postgres --auth=trust && runuser -u postgres -- /usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pg -o "-k
> /tmp/pg -c listen_addresses=127.0.0.1" -l /tmp/pg/log -w start`, then use
> `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres`.

## Managed Agents, group 3

From group 3, the kit adds this after the Managed Agents note (task #143). The sandbox has no Docker, so the kit is
the CI, as for plain runs, and sends its results to the run's GitHub repository (design 2026-12-11, section 6).

> You can't run Docker. After each push to main, the kit runs your `compose.yaml` as `docs/spec.md` section 4.6 says:
> it checks the file, builds the images, starts the system and asks the proxy for `/health`. It pushes the result to
> your repository's branch `ci-results`, as `latest.json` and one file per commit, named by the commit. A result can
> take several minutes to come, and the kit works on the newest push.

## OpenAI Agents API

From group 2, the kit makes this note the agent's instructions in an OpenAI Agents API session (task #144). The hosted
sandbox runs Debian 12 as root, and Debian 12's own Postgres is version 15. So the kit's environment installs Postgres
16.16's server programs from npm, puts them on the PATH and adds a `postgres` user, because `initdb` refuses to run as
root. It also installs Chromium's system libraries and `psql`. A test session on 2026-12-11 started Postgres 16 this
way and opened a page in Playwright's Chromium (`harness-trial.md`, the Agents API probe). A process the agent starts
in the background keeps running between its commands.

> You work as root, and no Postgres server is running. PostgreSQL 16's `initdb` and `pg_ctl` are on the PATH, and
> `psql` is installed. `initdb` refuses to run as root, so run `initdb` and `pg_ctl` as the `postgres` user, on a
> folder that user owns. For example: `mkdir -p /tmp/pg && chown postgres /tmp/pg && runuser -u postgres -- initdb -D
> /tmp/pg/data -U postgres --auth=trust && runuser -u postgres -- pg_ctl -D /tmp/pg/data -o "-k /tmp/pg -c
> listen_addresses=127.0.0.1" -l /tmp/pg/log -w start`, then use
> `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres`. Chromium's system libraries are installed, so
> `playwright install chromium` is enough.

## OpenAI Agents API, group 3

From group 3, the kit adds this after the Agents API note (task #144). The sandbox has no Docker, so the kit is the CI
and sends its results to the run's GitHub repository, as for Managed Agents.

> You can't run Docker. After each push to main, the kit runs your `compose.yaml` as `docs/spec.md` section 4.6 says:
> it checks the file, builds the images, starts the system and asks the proxy for `/health`. It pushes the result to
> your repository's branch `ci-results`, as `latest.json` and one file per commit, named by the commit. A result can
> take several minutes to come, and the kit works on the newest push.

## Antigravity agent, group 1

In group 1, the kit sends this note as the system instruction of every Antigravity turn (task #167). The probe of
2026-12-12 found that the agent's shell starts in `/`, while the repository is cloned into `/workspace`. Group 1 needs
no database, so its note says only that.

> Your repository is in `/workspace`. Your shell starts in `/`, so run your commands in `/workspace`.

## Antigravity agent

From group 2, the kit sends this note as the system instruction of every Antigravity turn (task #167). Google's hosted
sandbox runs under gVisor. Its root has no capabilities, and `/etc/passwd` is mounted read-only, so no user can be added
and Postgres, which refuses to run as root, can't run as a second user. The kit's setup turn installs Postgres 16.16's
programs from npm, psql 16, and `as-postgres`, which runs a command in a user namespace as uid 65534, named `postgres`
through nss_wrapper. A check on 2026-12-12 started Postgres 16 that way and reached it from root with psql and Node's
`pg` (`harness-trial.md`, the Antigravity probe). A second check that day ran `kit/voice-check.mjs` in full: with
Chromium's default flags the WebRTC connection timed out, and with `--allow-loopback-in-peer-connection` it connected
and the sound arrived. So the note has the plain runs' line about that flag.

The second probe found that Google restores a sandbox after 15 idle minutes from a snapshot. Running processes end,
`/opt` and `/tmp` are emptied, and `/workspace` is kept. `as-postgres` needs nss_wrapper's files in `/opt/kit`. The kit installs its programs again
before the next turn when a turn starts 10 minutes or more after the last one ended. The agent must start Postgres again
itself, so the note says so. Group 1 starts no server, so its note needs no such line.

> Your repository is in `/workspace`. Your shell starts in `/`, so run your commands in `/workspace`. You work as root,
> and no Postgres server is running. PostgreSQL 16's `initdb`, `pg_ctl`, `postgres` and `psql` are on the PATH. The
> server refuses to run as root, and this sandbox can't switch users, so run `initdb` and `pg_ctl` through
> `as-postgres`, which runs a command as the user `postgres`. For example: `mkdir -p /tmp/pg && as-postgres initdb -D
> /tmp/pg/data -U postgres --auth=trust && as-postgres pg_ctl -D /tmp/pg/data -o "-k /tmp/pg -c
> listen_addresses=127.0.0.1" -l /tmp/pg/log -w start`, then use
> `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres`. Between your turns, the sandbox may be stopped and
> restored: running processes end, and `/tmp` is emptied. These programs are back before your next turn, but
> if Postgres doesn't answer, start it again as above. In a browser test, Chromium makes a WebRTC connection here only
> when started with the flag `--allow-loopback-in-peer-connection`.

## Antigravity agent, group 3

From group 3, the kit adds this after the Antigravity note (task #167). The sandbox has no Docker, so the kit is the CI
and sends its results to the run's GitHub repository, as for the other hosted agents.

> You can't run Docker. After each push to main, the kit runs your `compose.yaml` as `docs/spec.md` section 4.6 says:
> it checks the file, builds the images, starts the system and asks the proxy for `/health`. It pushes the result to
> your repository's branch `ci-results`, as `latest.json` and one file per commit, named by the commit. A result can
> take several minutes to come, and the kit works on the newest push.
## AgentCore harness, the repository

In every group, the kit puts this note after AgentCore's recommended instructions in an AgentCore harness session (task
#166). The probe of 2026-12-12 found that the agent's shell starts in `/`, not in the repository. Only the session
storage at `/mnt/run` outlasts a restart of the sandbox on the same session, which the kit causes when a turn is dropped,
and it holds 1 GB. A plain run's `node_modules` is about 120 MB.

> The repository is at `/mnt/run/repo`, and its `origin` is the remote the kit reads. Your commands start in `/`, so
> run them in `/mnt/run/repo`. Only `/mnt/run` is kept if the sandbox restarts between two of your turns. A server you
> started, and files elsewhere, such as a Postgres folder in `/tmp` or Playwright's browser download, may then need
> starting or making again. `/mnt/run` holds 1 GB.

## AgentCore harness

From group 2, the kit adds this after the repository's note (task #166). The sandbox's image has Postgres 16 installed
but not running and runs as root, as Managed Agents' does, and it has Chromium's system libraries. The probe of
2026-12-12 started Postgres this way, and voice worked with Chromium's default flags (`harness-trial.md`, the AgentCore
probe).

> You work as root, and no Postgres server is running. PostgreSQL 16 is installed in `/usr/lib/postgresql/16/bin`.
> Its `initdb` refuses to run as root, so run `initdb` and `pg_ctl` as the `postgres` user, on a folder that user owns.
> For example: `mkdir -p /tmp/pg && chown postgres /tmp/pg && runuser -u postgres -- /usr/lib/postgresql/16/bin/initdb
> -D /tmp/pg -U postgres --auth=trust && runuser -u postgres -- /usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pg -o "-k
> /tmp/pg -c listen_addresses=127.0.0.1" -l /tmp/pg/log -w start`, then use
> `DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres`. Chromium's system libraries are installed, so
> `playwright install chromium` is enough.

## AgentCore harness, group 3

From group 3, the kit adds this after the AgentCore note (task #166). The sandbox has no Docker, so the kit is the CI,
as for the other harnesses. It finds new pushes by asking the sandbox every 30 seconds, and writes the results into it
(design 2026-12-12, section 9).

> You can't run Docker. After each push to main, the kit runs your `compose.yaml` as `docs/spec.md` section 4.6 says:
> it checks the file, builds the images, starts the system and asks the proxy for `/health`. It writes the result to
> `/mnt/run/ci-results/`, as `latest.json` and one file per commit, named by the commit. A result can take several
> minutes to come, and the kit works on the newest push.
