import assert from "node:assert/strict";
import { test } from "node:test";
import { ALLOWED_DOMAINS } from "./claude-config.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Probe } from "./probe-blockers.ts";
import type { OaItem } from "./oa-client.ts";
import { jsonFromItems, withoutOrg, PUSH_FORMS, OA_ALLOWED_DOMAINS, OA_NPM_PACKAGES, OA_SYSTEM_PACKAGES, type OaProbe, oaEnvironment, oaProbeRuling } from "./oa-probe.ts";

const ok = { ok: true, detail: "fine" };
const sandbox = (nonce: string, overrides: Partial<Probe["checks"]> = {}): Probe => ({ nonce, checks: { postgres: ok, chromium: ok, ...overrides } as Probe["checks"] });
const probe = (o: { pushed?: OaProbe["run"]["pushed"]; run?: Probe | null } = {}): OaProbe => ({
	nonce: "n1",
	shipped: { network: { access: "enabled" }, sandbox: sandbox("n1") },
	run: { form: "basic", sandbox: o.run === undefined ? sandbox("n1") : o.run, git: null, pushed: o.pushed ?? ["setup", "bearer"] },
});

test("a push through the run's own setup gives the setup's form and no blocker", () => {
	assert.deepEqual(oaProbeRuling(probe({ pushed: ["setup", "url", "bearer"] })), { form: "basic", blockers: [] });
});

test("a form that pushed by hand when the setup's didn't names the probe to run next, basic first", () => {
	const r = oaProbeRuling(probe({ pushed: ["url", "bearer"] }));
	assert.equal(r.form, null);
	assert.deepEqual(r.blockers, ["the setup's basic form didn't push, though url did by hand: run the probe again with --form url"]);
	assert.match(oaProbeRuling(probe({ pushed: ["bearer", "basic"] })).blockers[0], /--form basic$/);
	assert.match(oaProbeRuling(probe({ pushed: ["bearer", "url"] })).blockers[0], /--form url$/, "url before bearer");
});

test("the probe tries basic first: GitHub's git endpoint refuses a fine-grained token as bearer", () => {
	assert.deepEqual(PUSH_FORMS, ["basic", "url", "bearer"]);
});

test("no push that reached GitHub is a blocker", () => {
	const r = oaProbeRuling(probe({ pushed: [] }));
	assert.equal(r.form, null);
	assert.deepEqual(r.blockers, ["no push reached GitHub from the run's environment"]);
});

test("Postgres or Chromium that fails in the run's environment is a blocker", () => {
	const r = oaProbeRuling(probe({ run: sandbox("n1", { postgres: { ok: false, detail: "no initdb" } }) }));
	assert.equal(r.blockers.length, 1);
	assert.match(r.blockers[0], /Postgres.*no initdb/);
	assert.match(oaProbeRuling(probe({ run: sandbox("n1", { chromium: { ok: false, detail: "no browser" } }) })).blockers[0], /Chromium.*no browser/);
});

test("a run session with no probe.json for this probe is a blocker", () => {
	assert.deepEqual(oaProbeRuling(probe({ run: null })).blockers, ["the run's session gave no probe.json for this probe"]);
	assert.deepEqual(oaProbeRuling(probe({ run: sandbox("old") })).blockers, ["the run's session gave no probe.json for this probe"]);
});

test("the allowlist is the plain runs' with each wildcard spelled out, since the API refuses wildcards", () => {
	assert.ok(OA_ALLOWED_DOMAINS.every((d) => !d.includes("*")));
	for (const d of ALLOWED_DOMAINS.filter((d) => !d.includes("*"))) assert.ok(OA_ALLOWED_DOMAINS.includes(d), d);
	for (const d of ["api.github.com", "codeload.github.com", "objects.githubusercontent.com"]) assert.ok(OA_ALLOWED_DOMAINS.includes(d), d);
	assert.equal(new Set(OA_ALLOWED_DOMAINS).size, OA_ALLOWED_DOMAINS.length);
});

test("the run's environment is the allowlist and the packages for Postgres 16, Chromium and pnpm, and its setup sets the push form and checks out main in /workspace", () => {
	const env = oaEnvironment({ form: "bearer" }, "https://github.com/trial-org/openai-agents-oa-1");
	assert.deepEqual(env.network, { access: "restricted", allowed_domains: OA_ALLOWED_DOMAINS });
	assert.deepEqual(env.packages, { system: OA_SYSTEM_PACKAGES, npm: OA_NPM_PACKAGES });
	assert.ok(OA_NPM_PACKAGES.includes("@embedded-postgres/linux-x64@16.16.0-beta.19") && OA_NPM_PACKAGES.includes("pnpm@10.33.0"));
	assert.ok(OA_SYSTEM_PACKAGES.includes("libnss3") && OA_SYSTEM_PACKAGES.includes("postgresql-client"));
	const commands = (env.setup_commands ?? []).map((c) => c.command);
	assert.match(commands[0], /http\.https:\/\/github\.com\/\.extraheader "AUTHORIZATION: bearer \$GITHUB_TOKEN"/);
	assert.ok(commands.some((c) => c.includes("https://github.com/trial-org/openai-agents-oa-1.git") && c.includes("/workspace") && c.includes("origin/main")));
	assert.ok(commands.some((c) => c.includes("user.name agent") && c.includes("user.email agent@localhost")));
	assert.ok(commands.some((c) => c.includes("@embedded-postgres/linux-x64/native/bin/") && c.includes("/usr/local/bin/") && c.includes("useradd") && c.includes("postgres")));
	assert.ok(!JSON.stringify(env).match(/ghp_|github_pat_/), "no token in the environment");
});

test("the other push forms set their own config", () => {
	const url = "https://github.com/trial-org/openai-agents-oa-1";
	assert.match(oaEnvironment({ form: "url" }, url).setup_commands?.[0].command ?? "", /insteadOf/);
	assert.match(oaEnvironment({ form: "basic" }, url).setup_commands?.[0].command ?? "", /AUTHORIZATION: basic/);
});

test("a repository address that isn't a plain GitHub address is refused", () => {
	assert.throws(() => oaEnvironment({ form: "bearer" }, "https://github.com/org/x'; rm -rf / #"), /bad repository/);
});

test("jsonFromItems reads the last command output that holds this probe's JSON", () => {
	const cmd = (id: string, output: string): OaItem => ({ id, type: "command_execution", command: "cat probe.json", output, exit_code: 0 });
	const items: OaItem[] = [
		cmd("1", '{"nonce":"n1","checks":{"a":1}}'),
		{ id: "2", type: "agent_message", content: '{"nonce":"n1"}' },
		cmd("3", 'some text\n{"nonce":"n1","checks":{"a":2}}\nmore'),
		cmd("4", '{"nonce":"other"}'),
		cmd("5", "not json"),
	];
	assert.deepEqual(jsonFromItems(items, "n1"), { nonce: "n1", checks: { a: 2 } });
	assert.equal(jsonFromItems(items, "none"), null);
});

test("oa-probe.ts imports nothing from ma-probe.ts, whose top-level await loads it", () => {
	const text = readFileSync(join(import.meta.dirname, "oa-probe.ts"), "utf8");
	assert.doesNotMatch(text, /from "\.\/ma-probe\.ts"/);
});

test("the results name the trial's GitHub organization as <org>, everywhere it appears", () => {
	const text = JSON.stringify({ url: "https://github.com/trial-org/openai-agents-probe-1", push: "remote: https://github.com/trial-org/x/pull/new/probe-basic" });
	const out = withoutOrg(text, "trial-org");
	assert.doesNotMatch(out, /trial-org/);
	assert.match(out, /github\.com\/<org>\/openai-agents-probe-1/);
	assert.match(out, /github\.com\/<org>\/x\/pull/);
	assert.equal(withoutOrg(text, ""), text);
});
