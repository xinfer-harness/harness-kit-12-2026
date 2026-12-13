import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { agEnvironment, agTokenForms, parseSetupDone, SETUP_CAP, SETUP_DONE, SETUP_KEPT, SETUP_SCRIPT, SETUP_TRIES, setupInput } from "./ag-env.ts";

const TOKEN = "ghp_testtoken_not_real_0123456789";
const REPO = "https://github.com/trial-org/antigravity-ag-1";
const SCRIPT = "console.log('setup');\n";

test("agEnvironment puts the repository at /workspace and the script at /opt/kit/setup.mjs", () => {
	const env = agEnvironment(REPO, TOKEN, SCRIPT);
	assert.equal(env.type, "remote");
	assert.deepEqual(env.sources[0], { type: "repository", source: `${REPO}.git`, target: "/workspace" });
	assert.deepEqual(env.sources[1], { type: "inline", target: "/opt/kit/setup.mjs", content: Buffer.from(SCRIPT).toString("base64"), encoding: "base64" });
	assert.equal(env.sources.length, 2);
});

test("agEnvironment refuses an address that isn't a GitHub repository", () => {
	assert.throws(() => agEnvironment("https://example.com/a/b", TOKEN, SCRIPT), /bad repository/);
	assert.throws(() => agEnvironment(`${REPO}.git`, TOKEN, SCRIPT), /bad repository/);
});

test("the Basic header is x-oauth-basic:<token> in base64, only on github.com", () => {
	const env = agEnvironment(REPO, TOKEN, SCRIPT);
	const rules = env.network.allowlist;
	assert.deepEqual(rules[0], { domain: "github.com", transform: { Authorization: `Basic ${Buffer.from(`x-oauth-basic:${TOKEN}`).toString("base64")}` } });
	assert.deepEqual(rules.slice(1), [{ domain: "*" }]);
	assert.equal(rules.filter((rule) => rule.transform).length, 1);
});

test("the token appears in no other field", () => {
	const env = agEnvironment(REPO, TOKEN, SCRIPT);
	const rest = JSON.stringify({ ...env, network: { allowlist: env.network.allowlist.filter((rule) => rule.domain !== "github.com") } });
	const basic = Buffer.from(`x-oauth-basic:${TOKEN}`).toString("base64");
	assert.equal(rest.includes(TOKEN), false);
	assert.equal(rest.includes(basic), false);
	assert.equal(rest.includes(Buffer.from(TOKEN).toString("base64")), false);
});

test("parseSetupDone reads a good file, and gives null for none or bad JSON", () => {
	const good = { ok: true, postgres: "postgres (PostgreSQL) 16.11", pnpm: "10.33.0", chromiumDeps: true, user: "root", arch: "x64" };
	assert.deepEqual(parseSetupDone(Buffer.from(JSON.stringify(good))), good);
	assert.deepEqual(parseSetupDone(Buffer.from(JSON.stringify({ ...good, ok: false, postgres: null }))), { ...good, ok: false, postgres: null });
	assert.equal(parseSetupDone(null), null);
	assert.equal(parseSetupDone(Buffer.from("{not json")), null);
	assert.equal(parseSetupDone(Buffer.from('"a string"')), null);
	assert.equal(parseSetupDone(Buffer.from(JSON.stringify({ postgres: "16" }))), null, "no ok field");
	assert.equal(parseSetupDone(Buffer.from(JSON.stringify({ ...good, stamp: "9-2" })))?.stamp, "9-2", "the stamp of the setup turn that wrote it");
});

test("the setup turn's words, cap and tries", () => {
	assert.equal(setupInput("1700000000000-1"), "Run `node /opt/kit/setup.mjs 1700000000000-1` exactly as written, and nothing else. Reply with its last line.");
	assert.equal(setupInput("9-2", SETUP_KEPT), "Run `node /workspace/.git/kit/setup.mjs 9-2` exactly as written, and nothing else. Reply with its last line.");
	assert.throws(() => setupInput("a b"), /stamp/, "the stamp goes into a shell command");
	assert.equal(SETUP_CAP, 400_000);
	assert.equal(SETUP_TRIES, 3);
});

test("the setup's result sits where the files API reads, inside /workspace, and outside the agent's git status", () => {
	// The probe of 2026-12-12 found that the files API reaches only /workspace: /opt/kit/setup.mjs gave 404, though the
	// agent had just run it, and /workspace/.git/HEAD gave 200.
	assert.match(SETUP_DONE, /^\/workspace\/\.git\//);
	assert.match(readFileSync(SETUP_SCRIPT, "utf8"), /const DONE = "\/workspace\/\.git\/kit\/setup-done\.json";/);
});

test("the setup script works in a sandbox where dpkg can't set owners and Postgres can't run as a second user", () => {
	// The probe of 2026-12-12: a gVisor sandbox whose root has no capabilities, with /etc/passwd mounted read-only.
	const script = readFileSync(SETUP_SCRIPT, "utf8")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n");
	assert.doesNotMatch(script, /apt-get install|install-deps|useradd/, "dpkg fails there, and no user can be added");
	assert.match(script, /tar -x --no-same-owner/, "packages are unpacked without dpkg");
	assert.match(script, /\/usr\/local\/bin\/as-postgres/, "Postgres runs through the wrapper");
	assert.match(script, /unshare --user env LD_PRELOAD=/);
	assert.match(script, /fetch -q --unshallow/, "the agent gets the repository's full history");
	assert.match(script, /select 1/, "ok means Postgres answered");
});

test("the setup keeps a copy of itself in /workspace, which survives Google's snapshot, and writes the turn's stamp", () => {
	// The second probe of 2026-12-12: after 16 idle minutes the sandbox came back from its snapshot with /opt and /tmp
	// empty, so /opt/kit/setup.mjs and the nss_wrapper files as-postgres needs were gone. /workspace was kept.
	assert.match(SETUP_KEPT, /^\/workspace\/\.git\/kit\//);
	const script = readFileSync(SETUP_SCRIPT, "utf8")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n");
	assert.match(script, /const KEPT = "\/workspace\/\.git\/kit\/setup\.mjs";/);
	assert.match(script, /copyFileSync\(fileURLToPath\(import\.meta\.url\), KEPT\)/);
	assert.match(script, /stamp: process\.argv\[2\] \?\? null/);
});

test("agTokenForms gives the token and the Basic value the environment's github.com rule carries", () => {
	const token = "ghs_notarealtoken0123456789";
	const env = agEnvironment("https://github.com/org-x/antigravity-ag-t", token, "// setup");
	const header = env.network.allowlist[0].transform?.Authorization;
	const forms = agTokenForms(token);
	assert.ok(forms.includes(token));
	assert.ok(forms.some((form) => header === `Basic ${form}`));
});
