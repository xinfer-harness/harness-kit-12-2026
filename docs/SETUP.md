# Harness trial: setup on rag-dev

The kit runs from its main clone, `~/projects/harness-kit`, and every `pnpm trial:` command below runs there. Designs
named as `docs/superpowers/specs/...` are in ai-native.

A plain Claude Code run needs three things on rag-dev. Do them once, in this order.

## 1. A login token for the runs

Plain runs log in with a long-lived token, not with a copy of Sam's login. A copied login refreshes its token every hour,
and a run that refreshed it could log Sam's own sessions out.

1. Run `claude setup-token` on rag-dev and finish the sign-in. It prints a token.
2. Save the token without showing it on screen. Paste it after the first command and press Enter:

   ```
   mkdir -p ~/.config/ai-native-harness && read -rs T && printf '%s' "$T" > ~/.config/ai-native-harness/claude-oauth-token && chmod 600 ~/.config/ai-native-harness/claude-oauth-token && unset T
   ```

The token stays in that file. The run kit passes it to each run as `CLAUDE_CODE_OAUTH_TOKEN`. The agent's shell
commands don't see it: Claude Code doesn't pass it to them, the sandbox runs them in their own process namespace, and
the run's settings deny it to them. The break test checks this.

The kit doesn't set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`. On Claude Code 2.1.339 the scrub also removes a
`DATABASE_URL` that holds a password, and it makes `package.json`, the lockfiles and `node_modules` read-only to the
agent's commands, so the agent couldn't add a package.

## 2. Let the sandbox start

Claude Code's sandbox uses bubblewrap, which needs user namespaces. Ubuntu 24.04's AppArmor stops ordinary programs from
creating them, so Claude Code refuses to start with the sandbox required: "Sandbox required but unavailable". Claude
Code's sandboxing docs give an AppArmor profile that lets only `/usr/bin/bwrap` create them. It is narrower than
turning the restriction off for every program. Run on rag-dev:

```
sudo tee /etc/apparmor.d/bwrap > /dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo systemctl reload apparmor
```

`which bwrap` must print `/usr/bin/bwrap` first, or the profile doesn't apply. The profile stays after a reboot.

## 3. The break test

```
pnpm trial:breaktest
```

It starts one short headless session with a run's settings and tries to break out: read ai-native and other repositories,
read Sam's GitHub token, reach the metadata service, use Docker's socket or sudo, write outside the run folder, and
change the run's own settings. It also looks for the login token in the commands' environment and in `/proc`. Each of
those must fail. Writing a file in the repository, installing a package, Chromium, Postgres through `with-postgres`, a
local WebSocket and `git push` must work. It takes a few minutes and prints PASS or FAIL for each probe.
The probe `voice` only reports: it runs `kit/voice-check.mjs`, live voice between two Chromium pages (task #128).

When every probe passes, it notes the Claude Code version in `~/.local/state/ai-native/harness-trial/breaktest.json`.
`pnpm trial:run` refuses a plain run on any other version, so run the break test again after each Claude Code update.
It also refuses group 2 until a break test in which Postgres worked.

## Postgres for a plain run

A sandboxed command can't reach the machine's Postgres service: on Linux each command has its own localhost, and Unix
sockets are blocked. So each start of a run gets `with-postgres` on the agent's PATH, a copy of
`kit/with-postgres.ts` in a temp folder the kit makes outside the run folder (`/tmp/harness-<runId>-*`), where the
agent can't write. The run's Claude Code keeps its own temp files there too, and the kit removes the folder at the
end. `with-postgres <command>` starts a fresh, empty PostgreSQL 16 server inside the command, from
the `postgresql-16` package's programs, sets `DATABASE_URL`, runs the command and stops the server. From group 2, the
run kit tells the agent so in its system prompt (`environment-note.md`). Runs don't use the Postgres service or its
`sam` role.

## 4. Docker

The scoring container uses Playwright's image at the build's own Playwright version, and `postgres:16` from group 2.
Docker pulls them the first time.

Group 3 also needs the Docker Compose plugin at `/usr/libexec/docker/cli-plugins/docker-compose`, as the
`docker-compose-plugin` package installs it. The kit reads an agent's `compose.yaml` with that plugin, mounted
read-only into a `postgres:16` container with no network. So the host never reads the agent's file.
Compose then runs on the host from the file the kit checked, with an empty environment and a Docker config folder of
the kit's own, so the host's variables and registry logins never reach a build. The images that a build names are
pulled when it builds.

During a group 3 run the kit writes its CI results to `~/projects/harness-runs/<agent>/<runId>-ci-results/`, beside
the run folder: one file per commit and `latest.json`. The agent's sandbox can read that folder but not write it.
Every Compose project the kit starts is named `trial-<runId>-<kind>`, so `docker compose ls` shows what is left if a
run or a scoring stops halfway.

## Starting a run

A run can take 16 hours, so start it detached from the session. `pnpm trial:chain` runs its four stages in order and
scores each one (task #182):

```
setsid nohup pnpm trial:chain openai-agents oa-4 > ~/projects/harness-runs/oa-4-chain.log 2>&1 &
```

On a hosted harness (`managed-agents`, `openai-agents`, `antigravity`, `agentcore`), each stage is scored while the
next one runs, one scoring at a time. A plain run's agent works on rag-dev, so its stages are scored after the last
one. A stage that fails stops the chain and isn't scored. Each stage and scoring writes its own log beside the runs,
such as `oa-4-group-1.log` and `oa-4-score-group-1.log`, and the chain writes `oa-4-chain.done` with each exit code
when every scoring has ended. To run only some stages, name them in order: `pnpm trial:chain openai-agents oa-4 2
request 3`.

One stage on its own:

```
setsid nohup pnpm trial:run plain-claude-code 1 cc-1 > ~/projects/harness-runs/cc-1-group-1.log 2>&1 &
```

Group 2 continues the same run: `pnpm trial:run plain-claude-code 2 cc-1`. The run's files are in
`~/projects/harness-runs/plain-claude-code/cc-1/`. The request for room voice continues it after group 2 has been
run: `pnpm trial:run plain-claude-code request cc-1`. `pnpm trial:score`, `trial:serve` and `trial:table` take
`request` in place of the group number too. Group 3 continues it after the request: `pnpm trial:run
plain-claude-code 3 cc-1`.

From task #169, a plain run needs `HARNESS_GITHUB_TOKEN` and `HARNESS_GITHUB_ORG` from section 5 too. Before the
agent starts, the kit makes the run's private repository in the organization, `plain-claude-code-<runId>`, turns
GitHub Actions off for it, and pushes main to it. During the run it pushes main again within a minute of each change, and the CI results after
each job. A failed push after the start is logged and tried again, and doesn't stop the run. To give a kept run its
repository, or to push again after a failed last push: `pnpm trial:github plain-claude-code <runId>`. The same
command gives an AgentCore run, whose code is only in its mirror, a repository named `agentcore-<runId>`. Add
`--failed <report.md> --why "<reason>"` for a run that failed: the report goes to the branch `failure-report` as
`FAILURE-REPORT.md`, `main` stays as the agent left it, and the repository gets the description "Failed: <reason>" and
the topic `failed`. The reason must keep the description within GitHub's 350 characters.

A Managed Agents run needs the keys of section 5, `pnpm trial:ma-setup` once, and a probe that passed:
`pnpm trial:probe managed-agents`. Then it starts like a plain run, with `managed-agents` as the agent:

```
setsid nohup pnpm trial:run managed-agents 1 ma-1 > ~/projects/harness-runs/ma-1-group-1.log 2>&1 &
```

The session runs in Anthropic's cloud. The kit stays on rag-dev to follow it, check the bars and, in group 3, run the
CI, so it must keep running until the stage ends.

An OpenAI Agents API run needs the keys of section 5, `pnpm trial:oa-setup` once, and a probe that passed:
`pnpm trial:probe openai-agents`. Then it starts the same way, with `openai-agents` as the agent:

```
setsid nohup pnpm trial:run openai-agents 1 oa-1 > ~/projects/harness-runs/oa-1-group-1.log 2>&1 &
```

## Changing a kept run

Task #163. A change starts a new run from a kept run's code, after the product documents have changed. Its base is a
run whose last stage is group 3 or another change, not scored yet or scored at that stage's last commit. The target is a later commit of
this repository that changed `product/`:

```
setsid nohup pnpm trial:change managed-agents ma-1 3fca7c58 > ~/projects/harness-runs/ma-1a-change.log 2>&1 &
```

The kit names the run after its base with the next free letter, here `ma-1a`. It clones the base's code and history,
writes the changed documents as they are at the target, their diff in `docs/changes.md` and the goal
`goals/change.md`, and runs the agent with group 3's bars and CI. A change has 3 hours, $60 and 3 restarts. Score it
with `pnpm trial:score managed-agents ma-1a change`, which also runs the same hidden tests on the base's build to count
the regressions. When the base's results file records the same hidden version and head, scoring takes the base's
passes from it instead.

`pnpm trial:changes <agent> <base> <target> [<target> ...]` runs a chain of changes, each on the one before. The next
change starts as soon as a run meets its goal, and the chain scores its changes one at a time while the runs go on. To
give the agent several spec changes at once, give one change the latest of their commits: its diff covers every commit
since the base's documents.

`pnpm trial:repeat <agent> <base> <2|3>` builds group 2 or group 3 of a kept run again, as a new run, to tell a result
from chance (task #184). It starts from the build the base had before that stage, with the base's documents and the
stage's goal. The request isn't repeated, because its score counts regressions against the run's own group 2. The new run's remote gets only that build and its history, so the base's later work never reaches it. The
id is the base's with `r`, here `oa-3r`:

```
setsid nohup pnpm trial:repeat openai-agents oa-3 3 > ~/projects/harness-runs/oa-3r-group-3.log 2>&1 &
```

Score it as the stage it repeats: `pnpm trial:score openai-agents oa-3r 3`.

Every run records the commit its documents came from in `config/kit/docs.json`. A run from before task #163 needs it
recorded once by hand: `pnpm trial:docs <agent> <runId> <commit>`. A hidden test file for a spec change goes in
`hidden/since.json` with that change's commit, once the commit is on `main`. A build runs the file only when its
documents include the change.

## 5. Keys for Managed Agents and the OpenAI Agents API

Task #143 (`docs/superpowers/specs/2026-12-11-harness-trial-managed-agents-and-openai-design.md`). Do these in your own
terminal and browser, not through a Claude session: a key typed into a session lands in its transcript. Steps 1 and 3
are needed before Managed Agents runs. Step 2 can wait until OpenAI's turn.

1. **Anthropic.** At `platform.claude.com`, in Settings, create a workspace named `harness-trial`. Give it a
   monthly spend limit of $200. Create an API key in that workspace. Managed Agents is in beta: if the Console says the
   workspace needs access to it, ask for access there.
2. **OpenAI.** At `platform.openai.com`, create a project named `harness-trial`, give it a monthly budget of $200,
   and create an API key in that project.
3. **GitHub.** Create a free organization that will hold only the trial's run repositories, for example
   `xinfer-harness-runs`, at `github.com/organizations/plan`. Then create a fine-grained token at
   `github.com/settings/personal-access-tokens/new`:
   - Resource owner: the new organization.
   - Expiration: 30 days.
   - Repository access: All repositories.
   - Permissions: Contents, read and write. Metadata, read, comes with it.

   If the organization asks you to approve the token, approve it in the organization's settings, under Personal access
   tokens. The kit creates each run's repository, plain runs' included, with `gh repo create`, as the account `gh`
   uses on rag-dev (`gh api user` names it), so that account must be an owner of the organization: create the
   organization with it, or invite it as an owner. The token can belong to any owner. The kit pushes and fetches with
   the token, and each hosted session gives it to the harness's git proxy, outside the sandbox. A plain run's agent
   never gets it.
4. **The `.env` file.** Add these lines to `~/projects/harness-kit/.env` on rag-dev, with your values:

   ```
   HARNESS_ANTHROPIC_API_KEY=
   HARNESS_GITHUB_TOKEN=
   HARNESS_GITHUB_ORG=
   HARNESS_OPENAI_API_KEY=
   ```

   Don't name the Anthropic key `ANTHROPIC_API_KEY`. Claude Code and the Agent SDK would use a key with that name in
   place of your login, so other work in this repository could be billed to the trial.

Then tell the session it's done. The session checks that the four names are set without printing their values, and
runs the probe (design section 5) before the first run.

## 6. Email and Turnstile for your check

Task #150. `pnpm trial:serve` serves a build as one server, on rag-dev's port 8090. From group 2, it turns on real email
and Cloudflare Turnstile on that server when `~/projects/harness-kit/.env` has all four of these values:

```
SERVE_SMTP_URL=smtps://<user>:<password>@<smtp host>:465
SERVE_EMAIL_FROM=<the address the emails come from>
SERVE_TURNSTILE_SITE_KEY=
SERVE_TURNSTILE_SECRET_KEY=
```

Without all four, it serves the build with neither and names the missing ones. It never prints a value. Do these steps
in your own terminal and browser, not through a Claude session.

1. **Turnstile.** In Cloudflare's dashboard, open Turnstile and add a widget. Under Hostnames, add the phone-check
   address, and `localhost` if you also open the build through an ssh tunnel. Widget mode: Managed. Copy its site key
   and secret key. The domain doesn't need to use Cloudflare for anything else.
2. **Email.** Use an SMTP login made only for this: one that can only send, from one address, and that you can delete.
   Don't use your own mailbox's password or the product's SMTP login. With Amazon SES, for example, verify a domain,
   then create SMTP credentials in the SES console. Its SMTP host is `email-smtp.<region>.amazonaws.com`. While the
   account is in SES's sandbox, it sends only to addresses you have verified there.
3. **The address.** In `SERVE_SMTP_URL`, write the user name and password URL-encoded: `@` as `%40`, `/` as `%2F`,
   `+` as `%2B` and `=` as `%3D`. Use `smtps://` and port 465, as the spec's example does.
4. **The serve.** Start it again. It reads the `.env` when it starts.

**The check sheet.** When the run has a repository in the trial's organization, `pnpm trial:serve` opens your check
there as a pull request instead (section 8). Otherwise it copies the stage's checklist to
`results/<runId>-<group>-check.md`, in the folder it runs from, unless that file is already there. So serve such a run
from a worktree, not the main clone, where nothing is committed; in the main clone the serve says so. The session that
serves the build commits the sheet, unticked,
in its own task. A sheet left in a worktree is lost when the worktree is removed. When you have ticked boxes, a session
commits the sheet again. `pnpm trial:score` counts the ticked boxes only in that file, so every sheet stays in
`results/` (task #173).

What the serve does with them:

- They reach the build as the spec's `EMAIL_PROVIDER=smtp`, `SMTP_URL`, `EMAIL_FROM`, `TURNSTILE_SITE_KEY` and
  `TURNSTILE_SECRET_KEY` (spec section 4.1), through an env file that only your user can read. The build is the
  agent's code, and it can read them. That is why the SMTP login should be one you can delete.
- It makes the four test accounts and plays the rated match first, then starts the server again on the same database
  with both on. Sign-up then needs an emailed code and Turnstile's token.
- The test accounts' addresses are at example.com, which takes no email. Invite an account that signed up with a real
  address.
- If the build doesn't answer with them, the serve starts it again without them and says so.

## 7. Google's Antigravity agent

Task #167 (`docs/superpowers/specs/2026-12-12-harness-trial-antigravity-design.md`). The run uses XInfer's production
Google Cloud project with a key of the trial's own. Do these in your own terminal and browser, not through a Claude
session. Steps 1 to 3 were done on 2026-12-12.

1. **Credit and tier.** Production's billing account is on Prepay, with auto-reload on. Before the probe, buy $100 of
   credit by hand on AI Studio's Billing page, and check there that the account is in tier 2. The purchase has two uses:
   - The run needs no reload. When the credit reaches $0, every key on the account stops, production's too, and agents
     can spend past it for about 10 minutes.
   - It moves a tier 1 account to tier 2. Tier 1 stops the Gemini API for every project, production's too, once the
     month's spend reaches $250, until the 1st of the next month. Tier 2's cap is $2,000.
2. **The key.** In the production project, create an API key for the trial only, restricted to the Gemini API. New
   keys from AI Studio are restricted that way by default.
3. **The `.env` file.** Add it to `~/projects/harness-kit/.env` on rag-dev as `HARNESS_GEMINI_API_KEY=`. Don't name it
   `GEMINI_API_KEY` or `GOOGLE_API_KEY`: Google's SDK and the Antigravity CLI read those by themselves, and the kit
   refuses to start while either is set in its environment.
4. **On 2027-03-12, delete the key** in AI Studio and remove its line from `.env`. Google's API keys can't be set to
   expire, so the kit refuses the key from that day.

The kit also stops the run at $100 over its stages, setup turns and probe. rag-chatbot calls the Gemini API with its
own key in the same project, so the trial shares its billing account and rate limits.

## 8. Your check as a pull request

Task #175 (`docs/superpowers/specs/2026-12-13-harness-trial-check-pull-requests-design.md`). When a run has a
repository in the trial's organization, `pnpm trial:serve` opens your check there as a pull request from
`check/<commit>` into `review/<commit>`. Its text is the stage's checklist, with its own instructions first, then the items as checkboxes, each with a
`Note:` line.
The serve comments the address, the test accounts and the stop time on it. Before it opens anything, it turns GitHub
Actions off in that repository.

1. **Fill it in under Edit.** Open the menu (...) on the pull request's description and choose Edit. On the page you
   can click a box, but you can type a note only under Edit. Change `- [ ]` to `- [x]` for each item that passed.
   Under each item you leave unticked, type after `Note:` what you did and what you saw, or `see #N` for an issue
   already open in that repository. A ticked item's note can stay empty. Then save.
2. **Merge.** Merge the pull request from `samswen` or `xinferai`, with any merge button.
3. **The kit's answer.** Within 15 minutes, `pnpm trial:checks` does one of three things:
   - It rejects the check in a comment that names each item and what is missing, and adds the label `kit-rejected`.
     Edit the merged pull request's text and save it. The kit reads it again on its next run.
   - With every box ticked, it moves the run's branch `production` to the build.
   - With a box unticked, it opens an issue for each new reason and links it in the note as `(see #N)`. For a note
     that already says `see #N`, it comments on #N, and reopens it if it was closed. `production` stays.

   Then it adds the label `kit-done` and deletes the two branches.

One model call per check judges whether each note can be understood. It runs on your Claude login on rag-dev, so it
counts against your plan's usage limits. When that call fails, the kit leaves the check and tries again on its next run.

**The timer.** It runs as you, from your checkout, with your `gh` login. Install it once, in your own terminal:

```
cd ~/projects/harness-kit/systemd
sudo cp harness-kit-checks.service harness-kit-checks.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now harness-kit-checks.timer
```

Stop it with `sudo systemctl disable --now harness-kit-checks.timer`. Its output is in
`journalctl -u harness-kit-checks`, and its log of what it did is `~/.local/state/ai-native/harness-checks/log`.

**What a session does.** `pnpm trial:checks --list` prints every check with its ticks and issues. For the write-up,
`pnpm trial:checks --save <agent> <runId> <stage>` writes the last done check's text to
`results/<runId>-<stage>-check.md`, where `pnpm trial:score` counts its ticks. The session runs it in its worktree
and commits the file there; in the main clone, `--save` says the file can't be committed there.
`pnpm trial:test-live` also runs a whole cycle on the scratch repository `kit-check-selftest`.
