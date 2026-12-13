import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureRunRepo, fetchWithRetry, markRepoFailed, gitHubEnv, mirrorPushes, netBoxArgs, oneAtATime, redact, remoteMounts, runRepoUrl } from "./github-mirror.ts";

test("netBoxArgs uses the bridge network and passes the header by name only", () => {
	const args = netBoxArgs([{ path: "/tmp/m" }], "/tmp/m", "git", ["fetch", "-q", "https://github.com/o/r"]);
	const at = args.indexOf("--network");
	assert.equal(args[at + 1], "bridge");
	assert.equal(args.filter((a) => a === "--network").length, 1, "one network flag only");
	const value = args.indexOf("GIT_CONFIG_VALUE_0");
	assert.ok(value > 0 && args[value - 1] === "-e", "the header goes in by name");
	assert.ok(!args.some((a) => a.startsWith("GIT_CONFIG_VALUE_0=")), "no value in the arguments");
	assert.ok(!args.some((a) => /basic/i.test(a)), "no header text in the arguments");
	assert.ok(args.includes("GIT_CONFIG_KEY_0=http.https://github.com/.extraheader"));
});

test("runRepoUrl names the run's repository in the organization", () => {
	assert.equal(runRepoUrl("xinfer-harness-runs", "managed-agents", "ma-1"), "https://github.com/xinfer-harness-runs/managed-agents-ma-1");
	assert.throws(() => runRepoUrl("a/b", "managed-agents", "ma-1"), /organization/);
	assert.throws(() => runRepoUrl("", "managed-agents", "ma-1"), /organization/);
});

test("gitHubEnv carries the token as a basic header for x-access-token", () => {
	const env = gitHubEnv("abc123", { PATH: "/usr/bin" });
	assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:abc123").toString("base64")}`);
	assert.equal(env.PATH, "/usr/bin");
});

test("redact removes the token and its header from an error", () => {
	const b64 = Buffer.from("x-access-token:abc123").toString("base64");
	const text = redact(`fatal: AUTHORIZATION: basic ${b64} failed for abc123`, "abc123");
	assert.ok(!text.includes("abc123") && !text.includes(b64), text);
});

test("fetchWithRetry tries three times a minute apart, then gives unreachable", async () => {
	const sleeps: number[] = [];
	let tries = 0;
	const out = await fetchWithRetry(
		async () => {
			tries++;
			throw new Error("Could not resolve host: github.com");
		},
		async (ms) => {
			sleeps.push(ms);
		},
	);
	assert.equal(out, "unreachable");
	assert.equal(tries, 3);
	assert.deepEqual(sleeps, [60_000, 60_000]);
});

test("fetchWithRetry says why each try failed", async () => {
	const said: string[] = [];
	const out = await fetchWithRetry(
		async () => {
			throw new Error("Could not resolve host: github.com");
		},
		async () => {},
		3,
		(text) => said.push(text),
	);
	assert.equal(out, "unreachable");
	assert.equal(said.length, 3);
	assert.match(said[0], /try 1 of 3.*Could not resolve host/);
	assert.match(said[2], /try 3 of 3/);
});

test("oneAtATime starts a call only after the one before it has ended, failed or not", async () => {
	const log: string[] = [];
	let release: () => void = () => {};
	const f = oneAtATime(async (name: string) => {
		log.push(`start ${name}`);
		if (name === "a") await new Promise<void>((r) => (release = r));
		if (name === "b") throw new Error("b failed");
		log.push(`end ${name}`);
		return name;
	});
	const a = f("a");
	const b = f("b");
	const c = f("c");
	b.catch(() => {});
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(log, ["start a"]);
	release();
	assert.equal(await a, "a");
	await assert.rejects(b, /b failed/);
	assert.equal(await c, "c");
	assert.deepEqual(log, ["start a", "end a", "start b", "start c", "end c"]);
});

test("fetchWithRetry gives the head, or null for no main, as soon as a fetch works", async () => {
	let tries = 0;
	const head = "a".repeat(40);
	assert.equal(await fetchWithRetry(async () => (++tries === 1 ? Promise.reject(new Error("timeout")) : head), async () => {}), head);
	assert.equal(tries, 2);
	assert.equal(await fetchWithRetry(async () => null, async () => {}), null);
});

// Task #169: a plain run's repository in the organization.
const ACTIONS_OFF = (repo: string) => ["api", "-X", "PUT", `repos/${repo}/actions/permissions`, "-F", "enabled=false"];

test("ensureRunRepo makes the repository only when gh can't find it, and turns GitHub Actions off either way", async () => {
	const calls: string[][] = [];
	const gh = (found: boolean) => async (args: string[]) => {
		calls.push(args);
		return args[1] === "view" ? { code: found ? 0 : 1, stdout: "", stderr: found ? "" : "Could not resolve to a Repository" } : { code: 0, stdout: "", stderr: "" };
	};
	assert.equal(await ensureRunRepo("org", "plain-claude-code-cc-11", gh(true)), "there");
	assert.deepEqual(calls, [["repo", "view", "org/plain-claude-code-cc-11", "--json", "name"], ACTIONS_OFF("org/plain-claude-code-cc-11")]);
	calls.length = 0;
	assert.equal(await ensureRunRepo("org", "plain-claude-code-cc-12", gh(false)), "made");
	assert.deepEqual(calls.map((c) => c.slice(0, 3)), [["repo", "view", "org/plain-claude-code-cc-12"], ["repo", "create", "org/plain-claude-code-cc-12"], ["api", "-X", "PUT"]]);
	assert.ok(calls[1].includes("--private"), "private");
	assert.deepEqual(calls[2], ACTIONS_OFF("org/plain-claude-code-cc-12"));
	await assert.rejects(ensureRunRepo("org", "a/b", gh(true)), /bad repository/);
	const failing = async (args: string[]) => (args[1] === "view" ? { code: 1, stdout: "", stderr: "not found" } : { code: 1, stdout: "", stderr: "no permission" });
	await assert.rejects(ensureRunRepo("org", "x", failing), /gh repo create org\/x failed: no permission/);
	// An agent's workflow file would run on GitHub's machines, outside the sandbox: no push before Actions is off.
	const actionsFail = async (args: string[]) => (args[0] === "api" ? { code: 1, stdout: "", stderr: "HTTP 403" } : { code: 0, stdout: "", stderr: "" });
	await assert.rejects(ensureRunRepo("org", "x", actionsFail), /GitHub Actions not turned off for org\/x: HTTP 403/);
});

test("mirrorPushes pushes each new head once, and a failed push is said and tried again at the next look", async () => {
	const heads = ["a", "a", "b", "b", "b", "c"];
	let looks = 0;
	const pushed: string[] = [];
	const said: string[] = [];
	let failNext = false;
	await mirrorPushes({
		head: async () => heads[looks++],
		push: async () => {
			const head = heads[looks - 1];
			if (head === "b" && !failNext) {
				failNext = true;
				throw new Error("GitHub said no");
			}
			pushed.push(head);
		},
		sleep: async () => {},
		stopped: () => looks >= heads.length,
		say: (t) => said.push(t),
	});
	assert.deepEqual(pushed, ["a", "b", "c"]);
	assert.equal(said.length, 1);
	assert.match(said[0], /not pushed to GitHub: Error: GitHub said no/);
});

test("mirrorPushes goes on when the head can't be read, and sleeps a minute between looks by default", async () => {
	const sleeps: number[] = [];
	let looks = 0;
	const pushed: string[] = [];
	await mirrorPushes({
		head: async () => {
			looks++;
			if (looks === 1) throw new Error("box failed");
			return "a";
		},
		push: async () => void pushed.push("a"),
		sleep: async (ms) => void sleeps.push(ms),
		stopped: () => looks >= 3,
		say: () => {},
	});
	assert.deepEqual(pushed, ["a"]);
	assert.deepEqual(sleeps, [60_000, 60_000, 60_000].slice(0, sleeps.length));
	assert.ok(sleeps.length >= 2);
});

test("the box reads a plain run's remote through its run folder, read-only, never by mounting remote.git itself", () => {
	assert.deepEqual(remoteMounts("/runs/plain-claude-code/cc-12/remote.git"), [{ path: "/runs/plain-claude-code/cc-12", readOnly: true }]);
	assert.throws(() => remoteMounts("/runs/plain-claude-code/cc-12"), /not a run's remote\.git/);
	assert.throws(() => remoteMounts("/runs/plain-claude-code/cc-12/repo"), /not a run's remote\.git/);
});

test("markRepoFailed sets the repository's description and adds the topic failed with Sam's gh login (task #166)", async () => {
	const calls: string[][] = [];
	const ok = async (args: string[]) => {
		calls.push(args);
		return { code: 0, stdout: "", stderr: "" };
	};
	await markRepoFailed("org", "agentcore-ac-1", "Failed: why.", ok);
	assert.deepEqual(calls, [["repo", "edit", "org/agentcore-ac-1", "--description", "Failed: why.", "--add-topic", "failed"]]);
	await assert.rejects(markRepoFailed("org", "a/b", "d", ok), /bad repository/);
	await assert.rejects(markRepoFailed("org", "x", "d".repeat(351), ok), /longer than GitHub's 350 characters/);
	assert.equal(calls.length, 1, "refused before gh");
	const failing = async () => ({ code: 1, stdout: "", stderr: "HTTP 403" });
	await assert.rejects(markRepoFailed("org", "x", "d", failing), /gh repo edit org\/x failed: HTTP 403/);
});
