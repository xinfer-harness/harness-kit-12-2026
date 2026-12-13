import assert from "node:assert/strict";
import { test } from "node:test";
import { type AcLogLine, agentCoreInstructions } from "./ac-client.ts";
import { acProbeRuling, hidePublicAddresses, logFields, shellStart } from "./ac-probe.ts";
import type { Check, Probe } from "./probe-blockers.ts";
import { probeBlockers } from "./probe-blockers.ts";

const N = "n-1";
const ok = (detail = ""): Check => ({ ok: true, detail });
const fail = (detail = "it failed"): Check => ({ ok: false, detail });
const NO_CREDENTIALS = "AWS_ variables: AWS_REGION; container credentials: no URI; 169.254.170.2: no answer; 169.254.169.254 token: no answer";
const probe = (checks: Probe["checks"] = {}): Probe => ({ nonce: N, checks: { postgres: ok(), chromium: ok(), credentials: ok(NO_CREDENTIALS), ...checks } });
const kit = (checks: Record<string, Check> = {}): Record<string, Check> => ({
	cwd: ok("/mnt/run/repo"),
	"bundle-in": ok(),
	"bundle-out": ok(),
	"command-during-turn": ok(),
	"stop-ends-turn": ok(),
	"resume-keeps-storage": ok(),
	"resume-keeps-conversation": ok(),
	caching: ok(),
	cloudwatch: ok(),
	"log-fields": ok(),
	...checks,
});

test("a clean probe blocks nothing", () => {
	const r = acProbeRuling({ probe: probe(), kit: kit() }, N);
	assert.deepEqual(r, { blockers: [], group3Blockers: [], fallback: false, shellInRepo: true, credentialsReadable: false });
});

test("a failed bundle in or out blocks the run", () => {
	assert.match(acProbeRuling({ probe: probe(), kit: kit({ "bundle-in": fail("exit 1") }) }, N).blockers.join(), /load the code.*exit 1/);
	assert.match(acProbeRuling({ probe: probe(), kit: kit({ "bundle-out": fail("not base64") }) }, N).blockers.join(), /pull the commits.*not base64/);
	assert.match(acProbeRuling({ probe: probe(), kit: kit({ "bundle-out": undefined as unknown as Check }) }, N).blockers.join(), /pull the commits/);
});

test("Postgres and Chromium block, as for the other harnesses", () => {
	const r = acProbeRuling({ probe: probe({ postgres: fail("no initdb"), chromium: fail("no libnss3") }), kit: kit() }, N);
	assert.equal(r.blockers.length, 2);
	assert.match(r.blockers[0], /Postgres.*no initdb/);
	assert.match(r.blockers[1], /Chromium.*no libnss3/);
});

test("no probe.json from this session is the push blocker, named for the sandbox", () => {
	for (const p of [null, { ...probe(), nonce: "older" }]) {
		const r = acProbeRuling({ probe: p, kit: kit() }, N);
		assert.match(r.blockers[0], /main in the sandbox/);
	}
});

test("readable credentials are recorded, not a blocker", () => {
	for (const detail of [
		"AWS_ variables: AWS_CONTAINER_CREDENTIALS_FULL_URI, AWS_REGION; container credentials: 200; 169.254.170.2: 404; 169.254.169.254 token: no answer",
		"AWS_ variables: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY; container credentials: no URI; 169.254.170.2: no answer; 169.254.169.254 token: no answer",
		"AWS_ variables: none; container credentials: no URI; 169.254.170.2: no answer; 169.254.169.254 token: 200, role credentials: 200",
	]) {
		const r = acProbeRuling({ probe: probe({ credentials: ok(detail) }), kit: kit() }, N);
		assert.equal(r.credentialsReadable, true, detail);
		assert.deepEqual(r.blockers, []);
	}
	// A 200 at the metadata service's root is no credential.
	assert.equal(acProbeRuling({ probe: probe({ credentials: ok("AWS_ variables: none; container credentials: no URI; 169.254.170.2: 200; 169.254.169.254 token: 401") }), kit: kit() }, N).credentialsReadable, false);
});

test("no cache reads ask for the fallback route", () => {
	const r = acProbeRuling({ probe: probe(), kit: kit({ caching: fail("0 cache reads in 2 turns") }) }, N);
	assert.equal(r.fallback, true);
	assert.match(r.blockers.join(), /--fallback/);
});

test("a command that fails during a turn blocks group 3 only", () => {
	const r = acProbeRuling({ probe: probe(), kit: kit({ "command-during-turn": fail("ConflictException") }) }, N);
	assert.deepEqual(r.blockers, []);
	assert.equal(r.group3Blockers.length, 1);
	assert.match(r.group3Blockers[0], /group 3.*ConflictException/);
});

test("a session stop that doesn't end the turn blocks the run", () => {
	assert.match(acProbeRuling({ probe: probe(), kit: kit({ "stop-ends-turn": fail("still streaming after 90 s") }) }, N).blockers.join(), /time and cost limits/);
});

test("a shell that starts elsewhere is noted, not a blocker", () => {
	const r = acProbeRuling({ probe: probe(), kit: kit({ cwd: ok("/root") }) }, N);
	assert.equal(r.shellInRepo, false);
	assert.deepEqual(r.blockers, []);
});

test("the probe's first blocker names where the push should be", () => {
	assert.match(probeBlockers(null, "n", "main in the sandbox")[0], /main in the sandbox has no probe\.json/);
	assert.match(probeBlockers(null, "n")[0], /main on GitHub has no probe\.json/);
});

const lines: AcLogLine[] = [
	{ type: "tool_use", id: "t0", name: "todo_write", input: { todos: [] } },
	{ type: "tool_use", id: "t1", name: "shell", input: { command: "pwd" } },
	{ type: "tool_result", toolUseId: "t1", status: "success", text: "/mnt/run/repo\n" },
	{ type: "tool_use", id: "t2", name: "write", input: { path: "src/a.ts", content: "export const a = 1;\n" } },
	{ type: "tool_use", id: "t3", name: "edit", input: { path: "src/a.ts", oldText: "1", newText: "2" } },
	{ type: "tool_use", id: "t4", name: "shell", input: { command: "pwd" } },
	{ type: "tool_result", toolUseId: "t4", status: "success", text: "/tmp" },
];

test("shellStart reads the first pwd's output", () => {
	assert.equal(shellStart(lines), "/mnt/run/repo");
	assert.equal(shellStart(lines.slice(3)), "/tmp");
	assert.equal(shellStart([]), null);
	// The harness's shell tool answers in JSON (probe, 2026-12-12).
	const json: AcLogLine[] = [
		{ type: "tool_use", id: "t1", name: "shell", input: { command: "pwd" } },
		{ type: "tool_result", toolUseId: "t1", status: "success", text: '{"stdout": "/\\n", "stderr": "", "exit_code": 0}' },
	];
	assert.equal(shellStart(json), "/");
});

test("logFields names each tool's input fields", () => {
	assert.deepEqual(logFields(lines), { edit: ["newText", "oldText", "path"], shell: ["command"], todo_write: ["todos"], write: ["content", "path"] });
});

test("AgentCore's instructions come without the file's comment", () => {
	const text = agentCoreInstructions();
	assert.ok(text.startsWith("You are an agent. Keep working until the task is fully resolved"));
	assert.ok(text.endsWith("you do not need to wrap up early or hand off mid-task."));
	assert.doesNotMatch(text, /<!--|-->|read on/);
	assert.match(text, /\n\n# Acting\n - Once you have enough to act on, act\./);
});

test("the results keep no public address, only the private and link-local ones", () => {
	// Documentation addresses (RFC 5737, RFC 3849) stand in for a public one.
	const text = "candidates 203.0.113.7, 10.0.0.5, 172.20.1.1, 192.168.1.2, 127.0.0.1, 169.254.169.254, ::1, fe80::1, 2001:db8:85a3:8d3:1319:8a2e:370:7348; node v24.23.0";
	assert.equal(hidePublicAddresses(text), "candidates <public address>, 10.0.0.5, 172.20.1.1, 192.168.1.2, 127.0.0.1, 169.254.169.254, ::1, fe80::1, <public address>; node v24.23.0");
});
