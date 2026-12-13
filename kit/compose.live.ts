// Live tests for compose.ts and the kit's control steps for group 3, on the fixture in fixtures/compose-app: a small
// server that reports R63's load from its cgroup files and holds three Postgres connections, nginx, and postgres:16.
// They need Docker and pull node:24-slim and nginx:1.29-alpine. Run with pnpm trial:test-live.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { ciDir } from "./ci.ts";
import { type Copy, startCompose } from "./compose.ts";
import { composeControl } from "./compose-control.ts";
import { DidNotStart } from "./container.ts";
import { runCi } from "./run.ts";
import { folderFor } from "./run-folder.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "compose-app");

function fixtureCopy(change?: (compose: string) => string): string {
	const dir = mkdtempSync(join(tmpdir(), "trial-compose-live-"));
	cpSync(FIXTURE, dir, { recursive: true });
	if (change) writeFileSync(join(dir, "compose.yaml"), change(readFileSync(join(dir, "compose.yaml"), "utf8")));
	return dir;
}

const containersOf = async (project: string) =>
	(await exec("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Names}} {{.Ports}}"])).stdout.trim();

test("the fixture starts with two copies that only the kit's probe reaches, and down leaves nothing", { timeout: 15 * 60_000 }, async () => {
	const dir = fixtureCopy();
	const project = "trial-livetest-compose";
	const steps: string[] = [];
	const system = await startCompose(dir, { project, serverEnv: { TEST_MODE: "1" }, onStep: (s) => steps.push(`${s.step}:${s.ok}`) });
	try {
		assert.deepEqual(steps, ["policy:true", "build:true", "up:true", "health:true"]);
		const copies = await system.copies();
		assert.equal(copies.length, 2);
		for (const copy of copies) {
			const health = await system.get(`${copy.url}/health`);
			assert.equal(health.status, 200, copy.container);
			assert.equal(JSON.parse(health.body).copy, copy.host, "the copy's /health names its container's host name");
		}
		const env = JSON.parse((await exec("docker", ["inspect", "-f", "{{json .Config.Env}}", copies[0].container])).stdout) as string[];
		assert.ok(env.includes("TEST_MODE=1"), "the kit's settings reach the server");
		const limits = (await exec("docker", ["inspect", "-f", "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{json .HostConfig.SecurityOpt}}", copies[0].container])).stdout.trim();
		assert.equal(limits, '2000000000 2147483648 4096 ["no-new-privileges:true"]');
		assert.doesNotMatch(await containersOf(project), /->/, "no port is published on the host");
		const proxied = await system.get(`${system.proxyUrl}/health?copy=${copies[1].host}`);
		assert.equal(JSON.parse(proxied.body).copy, copies[1].host, "the proxy sends copy= to that copy");
	} finally {
		await system.down();
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(await containersOf(project), "", "down leaves no container");
	const volumes = (await exec("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`])).stdout.trim();
	assert.equal(volumes, "", "down leaves no volume");
});

test("a host folder in compose.yaml is refused before any container exists", { timeout: 5 * 60_000 }, async () => {
	const dir = fixtureCopy((c) => c.replace("    depends_on:\n      db:", "    volumes:\n      - /etc:/hostetc:ro\n    depends_on:\n      db:"));
	const project = "trial-livetest-refused";
	const steps: { step: string; ok: boolean; detail: string }[] = [];
	try {
		await assert.rejects(startCompose(dir, { project, serverEnv: {}, onStep: (s) => steps.push(s) }), (error) => error instanceof DidNotStart && /^policy: /.test(error.message));
		assert.equal(steps.length, 1);
		assert.match(steps[0].detail, /^services\.server\.volumes\[0\]: the kit refuses a host folder/);
		assert.doesNotMatch(steps[0].detail, /\/etc/, "no value from the file");
		assert.equal(await containersOf(project), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a server that exits at once ends the start with the failing step, and leaves nothing", { timeout: 15 * 60_000 }, async () => {
	const dir = fixtureCopy();
	const project = "trial-livetest-exits";
	const steps: { step: string; ok: boolean; detail: string }[] = [];
	try {
		await assert.rejects(startCompose(dir, { project, serverEnv: { FIXTURE_EXIT: "1" }, onStep: (s) => steps.push(s), healthMs: 20_000 }), DidNotStart);
		const failed = steps.find((s) => !s.ok);
		assert.ok(failed && (failed.step === "up" || failed.step === "health"), JSON.stringify(steps));
		assert.match(failed.detail, /server|503|nothing/);
		assert.equal(await containersOf(project), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the kit's control steps act on the fixture's copies, and a memory load makes a copy busy without killing it", { timeout: 20 * 60_000 }, async () => {
	const dir = fixtureCopy();
	const project = "trial-livetest-control";
	const system = await startCompose(dir, { project, serverEnv: {} });
	const control = composeControl(system);
	const health = async (url: string) => {
		const got = await system.get(`${url}/health`, 3000);
		return { status: got.status, ...(got.status === 200 ? (JSON.parse(got.body) as { copy: string; cpu: number; memory: number }) : {}) };
	};
	const until = async (what: string, check: () => Promise<boolean>, ms: number) => {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			if (await check()) return;
			await new Promise((r) => setTimeout(r, 500));
		}
		throw new Error(`not within ${ms / 1000} seconds: ${what}`);
	};
	const state = async (container: string) => (await exec("docker", ["inspect", "-f", "{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}", container])).stdout.trim();
	try {
		const [a, b] = (await control({ action: "copies" })).copies as Copy[];
		assert.ok(a && b, "two copies");
		const counted = await control({ action: "copyConnections", ms: 1500 });
		assert.deepEqual(counted.perCopy, { [a.host]: 3, [b.host]: 3 }, "each copy's three connections, by its addresses");
		assert.equal((await control({ action: "connections", db: "trial", ms: 1000 })).max, 3, "group 2's count is the most any one copy held");

		await control({ action: "load", copy: a.container, kind: "memory", ms: 20_000 });
		await until("a's memory above 0.8", async () => ((await health(a.url)).memory ?? 0) > 0.8, 15_000);
		await new Promise((r) => setTimeout(r, 22_000));
		assert.equal(await state(a.container), "running false 0", "the load ended by itself, and the copy wasn't killed");
		await until("a's memory back under 0.5", async () => ((await health(a.url)).memory ?? 1) < 0.5, 15_000);
		await control({ action: "load", copy: b.container, kind: "cpu", ms: 15_000 });
		await until("b's cpu above 0.8", async () => ((await health(b.url)).cpu ?? 0) > 0.8, 15_000);

		const added = (await control({ action: "add" })).copy as Copy;
		assert.equal(((await control({ action: "copies" })).copies as Copy[]).length, 3);
		assert.equal((await health(added.url)).copy, added.host, "the added copy answers");
		const stopped = await control({ action: "copy", copy: added.container, how: "stop" });
		assert.deepEqual([stopped.forced, stopped.okAfterTerm], [false, 0], "a stop counts no 200 after SIGTERM from a copy that answers 503");
		await control({ action: "copy", copy: added.container, how: "start" });
		assert.equal((await health(added.url)).status, 200, "started again");
		await control({ action: "copy", copy: a.container, how: "pause" });
		assert.equal((await health(a.url)).status, 0, "a paused copy doesn't answer");
		await control({ action: "copy", copy: a.container, how: "unpause" });
		assert.equal((await health(a.url)).status, 200, "it answers again once unpaused");
		await control({ action: "copy", copy: b.container, how: "kill" });
		assert.match(await state(b.container), /^exited /);
		await control({ action: "copy", copy: b.container, how: "start" });
		await assert.rejects(control({ action: "copy", copy: `${project}-db-1`, how: "kill" }), /isn't a copy of this system/);

		const restarted = await control({ action: "restart", how: "stop" });
		assert.deepEqual([restarted.forced, restarted.okAfterTerm], [false, 0]);
		const volume = async () => (await exec("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`])).stdout.trim();
		const created = async () => (await exec("docker", ["volume", "inspect", "-f", "{{.CreatedAt}}", await volume()])).stdout.trim();
		const before = await created();
		await new Promise((r) => setTimeout(r, 1100));
		await control({ action: "fresh", copies: 1 });
		const running = ((await control({ action: "copies" })).copies as Copy[]).filter((c) => c.state === "running");
		assert.equal(running.length, 1, "one copy after a fresh start");
		assert.notEqual(await created(), before, "the database's volume was made again");
		assert.equal((await health(system.proxyUrl)).status, 200, "the proxy answers after a fresh start");
	} finally {
		await system.down();
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(await containersOf(project), "");
});

test("the kit's CI runs a pushed commit's compose.yaml and writes the result beside the run", { timeout: 20 * 60_000 }, async () => {
	const top = mkdtempSync(join(tmpdir(), "trial-ci-live-"));
	const folder = folderFor("plain-claude-code", "livetest", 3, join(top, "harness-runs"));
	mkdirSync(folder.dir, { recursive: true });
	const work = fixtureCopy();
	const git = async (cwd: string, ...args: string[]) => {
		const r = await exec("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
		if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const push = async (message: string) => {
		await git(work, "add", "-A");
		await git(work, "commit", "-q", "-m", message);
		await git(work, "push", "-q", folder.remote, "main");
		return git(work, "rev-parse", "HEAD");
	};
	try {
		await git(top, "init", "-q", "--bare", "-b", "main", folder.remote);
		await git(work, "init", "-q", "-b", "main");
		const head = await push("the fixture");
		const runner = runCi(folder);
		const passed = await runner.run(head);
		assert.equal(passed.ok, true, JSON.stringify(passed.steps));
		assert.deepEqual(passed.steps.map((s) => s.step), ["policy", "build", "up", "health"]);
		const results = ciDir(folder);
		assert.ok(existsSync(join(results, `${head}.json`)), "a result named by the commit");
		assert.equal(JSON.parse(readFileSync(join(results, "latest.json"), "utf8")).commit, head);
		assert.equal(await containersOf("trial-livetest-ci"), "", "the CI's system is removed after its check");
		writeFileSync(join(work, "compose.yaml"), readFileSync(join(work, "compose.yaml"), "utf8").replace("    depends_on:\n      db:", "    volumes:\n      - /etc:/hostetc:ro\n    depends_on:\n      db:"));
		const next = await push("a host folder");
		const refused = await runner.run(next);
		assert.equal(refused.ok, false);
		assert.deepEqual(refused.steps.map((s) => [s.step, s.ok]), [["policy", false]]);
		assert.equal(JSON.parse(readFileSync(join(results, "latest.json"), "utf8")).commit, next, "latest.json follows the newest push");
		assert.ok(!existsSync(`${folder.dir}-ci`), "the CI's clone is removed");
	} finally {
		rmSync(top, { recursive: true, force: true });
		rmSync(work, { recursive: true, force: true });
	}
});
