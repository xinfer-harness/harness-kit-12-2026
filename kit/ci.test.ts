// Tests for ci.ts with fakes in place of Docker and git.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type CiResult, ciMiss, ciOnce, ciRunner, watchPushes, writeCiResult } from "./ci.ts";
import type { ComposeSystem, Step } from "./compose.ts";
import { DidNotStart } from "./container.ts";

const ok = (step: Step["step"]): Step => ({ step, ok: true, ms: 5, detail: "" });
const result = (commit: string, passed = true): CiResult => ({ commit, at: "2026-12-10T15:00:00.000Z", ok: passed, steps: [ok("policy")] });

const cleanup = (dir: string) => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(`${dir}-ci-results`, { recursive: true, force: true });
};

test("a result goes to the commit's file and to latest.json, beside the run folder, not in it", () => {
	const dir = mkdtempSync(join(tmpdir(), "ci-test-"));
	try {
		writeCiResult({ dir }, result("aaaaaaa1"));
		writeCiResult({ dir }, result("bbbbbbb2", false));
		assert.equal(JSON.parse(readFileSync(`${dir}-ci-results/aaaaaaa1.json`, "utf8")).commit, "aaaaaaa1");
		assert.equal(JSON.parse(readFileSync(`${dir}-ci-results/latest.json`, "utf8")).commit, "bbbbbbb2");
		assert.throws(() => writeCiResult({ dir }, result("../../x")), /not a commit/);
	} finally {
		cleanup(dir);
	}
});

test("the kit writes no result through a link", () => {
	const dir = mkdtempSync(join(tmpdir(), "ci-test-"));
	const elsewhere = mkdtempSync(join(tmpdir(), "ci-elsewhere-"));
	try {
		symlinkSync(elsewhere, `${dir}-ci-results`);
		assert.throws(() => writeCiResult({ dir }, result("aaaaaaa1")), /is a link/);
	} finally {
		rmSync(`${dir}-ci-results`, { force: true });
		cleanup(dir);
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

test("a job that starts the system stops it, removes the copy and passes", async () => {
	const calls: string[] = [];
	const r = await ciOnce("c1", {
		clone: async (head) => (calls.push(`clone ${head}`), "/copy"),
		start: async (_copy, onStep) => {
			for (const s of ["policy", "build", "up", "health"] as const) onStep(ok(s));
			return { down: async () => void calls.push("down") } as unknown as ComposeSystem;
		},
		remove: (copy) => void calls.push(`remove ${copy}`),
		now: () => new Date("2026-12-10T15:00:00Z"),
	});
	assert.deepEqual(calls, ["clone c1", "down", "remove /copy"]);
	assert.equal(r.ok, true);
	assert.deepEqual(r.steps.map((s) => s.step), ["policy", "build", "up", "health"]);
});

test("a failed step fails the job and keeps its detail; a failed checkout fails it too", async () => {
	const failed = await ciOnce("c2", {
		clone: async () => "/copy",
		start: async (_copy, onStep) => {
			onStep(ok("policy"));
			onStep({ step: "build", ok: false, ms: 9, detail: "ERR_PNPM_NO_LOCKFILE" });
			throw new DidNotStart("build: ERR_PNPM_NO_LOCKFILE");
		},
		remove: () => {},
		now: () => new Date(),
	});
	assert.equal(failed.ok, false);
	assert.deepEqual(failed.steps.map((s) => `${s.step}:${s.ok}`), ["policy:true", "build:false"]);
	assert.match(ciMiss(failed) ?? "", /^the kit's CI failed on c2 at build: ERR_PNPM_NO_LOCKFILE/);
	const lost = await ciOnce("c3", { clone: async () => { throw new Error("no such commit"); }, start: async () => { throw new Error("not reached"); }, remove: () => {}, now: () => new Date() });
	assert.equal(lost.ok, false);
	assert.match(lost.steps[0].detail, /couldn't run the commit: no such commit/);
	assert.equal(ciMiss(result("c4")), null);
});

test("ciMiss names where the agent reads the result: its folder on rag-dev, or a remote agent's branch", () => {
	const failed: CiResult = { commit: "c5c5c5c5c5", at: "t", ok: false, steps: [{ step: "health", ok: false, ms: 1, detail: "502" }] };
	assert.match(ciMiss(failed) ?? "", /\(see \$HOME-ci-results\/latest\.json\)$/);
	assert.match(ciMiss(failed, "latest.json on the branch ci-results") ?? "", /\(see latest\.json on the branch ci-results\)$/);
});

test("the runner runs one job at a time and gives a known head its result without a job", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ci-test-"));
	try {
		let running = 0;
		let most = 0;
		const jobs: string[] = [];
		const runner = ciRunner({ dir }, async (head) => {
			running++;
			most = Math.max(most, running);
			jobs.push(head);
			await new Promise((r) => setTimeout(r, 20));
			running--;
			return result(head);
		});
		const [a, b, again] = await Promise.all([runner.run("aaaaaaa1"), runner.run("bbbbbbb2"), runner.run("aaaaaaa1")]);
		assert.equal(most, 1, "never two jobs at once");
		assert.deepEqual(jobs, ["aaaaaaa1", "bbbbbbb2"]);
		assert.deepEqual([a.commit, b.commit, again.commit], ["aaaaaaa1", "bbbbbbb2", "aaaaaaa1"]);
		assert.equal(JSON.parse(readFileSync(`${dir}-ci-results/latest.json`, "utf8")).commit, "bbbbbbb2");
	} finally {
		cleanup(dir);
	}
});

test("a job that throws becomes a failed result, and the runner goes on", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ci-test-"));
	try {
		const runner = ciRunner({ dir }, async (head) => {
			if (head === "ccccccc3") throw new Error("docker daemon gone");
			return result(head);
		});
		const broken = await runner.run("ccccccc3");
		assert.equal(broken.ok, false);
		assert.match(broken.steps[0].detail, /the kit's CI broke: Error: docker daemon gone/);
		assert.equal((await runner.run("ddddddd4")).ok, true);
	} finally {
		cleanup(dir);
	}
});

test("the watcher survives a head it can't read and a runner that throws", async () => {
	let polls = 0;
	const jobs: string[] = [];
	const said: string[] = [];
	await watchPushes({
		head: async () => {
			polls++;
			if (polls === 1 || polls === 3) throw new Error("git box failed");
			return polls < 5 ? "bbbbbbb2" : "ccccccc3";
		},
		runner: {
			run: async (head) => {
				jobs.push(head);
				if (head === "bbbbbbb2") throw new Error("boom");
				return result(head);
			},
		},
		sleep: async () => {},
		stopped: () => polls >= 8,
		say: (text) => said.push(text),
	});
	assert.deepEqual(jobs, ["bbbbbbb2", "ccccccc3"]);
	assert.ok(said.some((line) => /the kit's CI broke: Error: boom/.test(line)), said.join("\n"));
});

test("the watcher skips the kit's own commit, and pushes during a job give one job on the newest", async () => {
	const heads = ["kit", "kit", "b", "c", "d", "d", "d"];
	let polls = 0;
	const jobs: string[] = [];
	let stop = false;
	await watchPushes({
		head: async () => heads[Math.min(polls++, heads.length - 1)],
		runner: {
			run: async (head) => {
				jobs.push(head);
				// While b's job runs, c and then d are pushed: the next polls see d only.
				if (head === "b") polls = 5;
				return result(head);
			},
		},
		sleep: async () => {
			if (polls >= heads.length) stop = true;
		},
		stopped: () => stop,
	});
	assert.deepEqual(jobs, ["b", "d"]);
});
