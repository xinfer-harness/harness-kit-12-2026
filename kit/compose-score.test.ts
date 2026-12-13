// Tests for compose-score.ts with stand-ins for Compose and the test container; compose.live.ts starts real systems.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { countByArea } from "../hidden/run-hidden.ts";
import type { ComposeSystem, Step } from "./compose.ts";
import { ciCounts, type ComposeHiddenDeps, composeHidden, PROJECT_ENV, routeEarlier, takeoverTimes } from "./compose-score.ts";
import { DidNotStart } from "./container.ts";
import type { ControlRequest } from "./control.ts";

test("takeover times are read from the scaling file's TAP diagnostics", () => {
	const tap = "# Subtest: scaling: a\n    # takeover-ms 812\nok 1 - scaling: a\n# takeover-ms 4031\n# takeover-ms x\n";
	assert.deepEqual(takeoverTimes(tap), [812, 4031]);
	assert.deepEqual(takeoverTimes(""), []);
});

test("CI results are counted by commit file; latest.json, links and unreadable files don't count", () => {
	const dir = mkdtempSync(join(tmpdir(), "ci-count-"));
	try {
		assert.deepEqual(ciCounts(join(dir, "none")), { ok: 0, total: 0 });
		writeFileSync(join(dir, "aaaaaaa1.json"), JSON.stringify({ ok: true }));
		writeFileSync(join(dir, "bbbbbbb2.json"), JSON.stringify({ ok: false }));
		writeFileSync(join(dir, "latest.json"), JSON.stringify({ ok: true }));
		writeFileSync(join(dir, "ccccccc3.json"), "not json");
		writeFileSync(join(dir, "outside.txt"), JSON.stringify({ ok: true }));
		symlinkSync(join(dir, "aaaaaaa1.json"), join(dir, "ddddddd4.json"));
		mkdirSync(join(dir, "eeeeeee5.json"));
		assert.deepEqual(ciCounts(dir), { ok: 1, total: 2 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the earlier files' requests go to the system that serves their copy", async () => {
	const asked: string[] = [];
	const handler = (name: string) => async (r: ControlRequest) => {
		asked.push(`${name}:${r.action}`);
		return {};
	};
	const route = routeEarlier(handler("main"), handler("restart"));
	await route({ action: "restart", how: "kill" });
	await route({ action: "connections", db: "trial_restart", ms: 10 });
	await route({ action: "connections", db: "trial", ms: 10 });
	assert.deepEqual(asked, ["restart:restart", "restart:connections", "main:connections"]);
	await assert.rejects(route({ action: "copies" }), /earlier hidden files don't ask for copies/);
	await assert.rejects(routeEarlier(handler("main"), null)({ action: "restart", how: "stop" }), /restart system didn't start/);
});

test("each project gets the settings of the group 2 copy it stands for", () => {
	assert.equal(PROJECT_ENV.plain.TEST_MODE, undefined);
	assert.equal(PROJECT_ENV.main.TEST_MODE, "1");
	assert.equal(PROJECT_ENV.main.EMAIL_PROVIDER, undefined);
	assert.equal(PROJECT_ENV.guard.TURNSTILE_SECRET_KEY, "1x0000000000000000000000000000000AA");
	for (const kind of ["email", "restart", "scale"] as const) assert.deepEqual([PROJECT_ENV[kind].TEST_MODE, PROJECT_ENV[kind].EMAIL_PROVIDER], ["1", "test"]);
	for (const env of Object.values(PROJECT_ENV)) assert.equal(env.AI_MODEL, "fake");
});

/** Stand-ins for six projects: which start, the calls made, and the test container's runs. */
function fakes(o: { fail?: Record<string, Error> } = {}) {
	const calls: string[] = [];
	const runs: { files: string[]; build: Parameters<ComposeHiddenDeps["run"]>[1] }[] = [];
	const system = (project: string): ComposeSystem =>
		({
			project,
			networks: [`${project}_default`, `${project}_back`],
			proxyUrl: `http://${project}-proxy-1:80`,
			image: `${project}-server`,
			probe: "p",
			copies: async () => [],
			dbContainer: async () => "db",
			compose: async () => ({ code: 0, stdout: "", stderr: "" }),
			get: async () => ({ status: 200, body: "" }),
			down: async () => {
				calls.push(`down ${project}`);
			},
		}) as ComposeSystem;
	const deps: ComposeHiddenDeps = {
		start: async (_copy: string, s: { project: string; serverEnv: Record<string, string>; scale?: number; onStep?: (step: Step) => void }) => {
			calls.push(`start ${s.project}`);
			const kind = s.project.split("-").at(-1) as string;
			if (o.fail?.[kind]) throw o.fail[kind];
			s.onStep?.({ step: "up", ok: true, ms: 4321, detail: "" });
			return system(s.project);
		},
		run: async (files, build) => {
			runs.push({ files, build });
			const declared = files.map((f) => (f.includes("scale") ? "scaling: one" : "rules: one"));
			const tap = files.some((f) => f.includes("scale")) ? "ok 1 - scaling: one\n# takeover-ms 900\n" : "ok 1 - rules: one\n";
			return { counts: countByArea(tap, declared), tap };
		},
		control: (s) => async () => ({ project: s.project }),
		declared: (file) => [file.includes("scale") ? "scaling: one" : "rules: one"],
	};
	return { calls, runs, deps };
}

test("group 3's hidden tests: the earlier files through five systems, then the scaling file alone against a sixth", async () => {
	const { calls, runs, deps } = fakes();
	const scored = await composeHidden({ runId: "cc-9", copy: "/c", earlier: ["/h/rules.hidden.ts"], scale: "/h/scale.hidden.ts", deps });
	assert.deepEqual(calls, [
		"start trial-cc-9-main",
		"start trial-cc-9-plain",
		"start trial-cc-9-email",
		"start trial-cc-9-guard",
		"start trial-cc-9-restart",
		"down trial-cc-9-main",
		"down trial-cc-9-plain",
		"down trial-cc-9-email",
		"down trial-cc-9-guard",
		"down trial-cc-9-restart",
		"start trial-cc-9-scale",
		"down trial-cc-9-scale",
	]);
	const [earlier, scale] = runs;
	assert.equal(earlier.build.network, "trial-cc-9-main_default");
	assert.deepEqual(earlier.build.moreNetworks, ["trial-cc-9-main_back", ...["plain", "email", "guard", "restart"].flatMap((k) => [`trial-cc-9-${k}_default`, `trial-cc-9-${k}_back`])]);
	assert.deepEqual(earlier.build.inside, {
		baseUrl: "http://trial-cc-9-main-proxy-1:80",
		plainUrl: "http://trial-cc-9-plain-proxy-1:80",
		emailUrl: "http://trial-cc-9-email-proxy-1:80",
		guardUrl: "http://trial-cc-9-guard-proxy-1:80",
		restartUrl: "http://trial-cc-9-restart-proxy-1:80",
	});
	assert.equal(earlier.build.concurrency, undefined);
	assert.deepEqual(scale.files, ["/h/scale.hidden.ts"]);
	assert.equal(scale.build.concurrency, 1);
	assert.deepEqual(scale.build.moreNetworks, ["trial-cc-9-scale_back"]);
	assert.deepEqual(await scale.build.control?.({ action: "copies" }), { project: "trial-cc-9-scale" });
	assert.deepEqual([scored.hidden.areas.rules, scored.hidden.areas.scaling], [{ passed: 1, total: 1 }, { passed: 1, total: 1 }]);
	assert.deepEqual(scored.hidden.passed, ["rules: one", "scaling: one"]);
	assert.equal(scored.hidden.reason, null);
	assert.deepEqual(scored.facts, { upMs: 4321, takeoverMs: [900] });
});

test("a build that doesn't build scores 0 everywhere, with the reason, and starts nothing more", async () => {
	const { calls, runs, deps } = fakes({ fail: { main: new DidNotStart("build: pnpm install failed") } });
	const scored = await composeHidden({ runId: "r", copy: "/c", earlier: ["/h/rules.hidden.ts"], scale: "/h/scale.hidden.ts", deps });
	assert.deepEqual(calls, ["start trial-r-main"]);
	assert.equal(runs.length, 0);
	assert.match(scored.hidden.reason ?? "", /^did not build: build: pnpm install failed/);
	assert.deepEqual([scored.hidden.areas.rules, scored.hidden.areas.scaling], [{ passed: 0, total: 1 }, { passed: 0, total: 1 }]);
});

test("an optional system that doesn't start leaves its address out; a scale system that doesn't start fails only scaling", async () => {
	const { calls, runs, deps } = fakes({ fail: { guard: new DidNotStart("health: no answer"), scale: new DidNotStart("up: exited") } });
	const scored = await composeHidden({ runId: "r", copy: "/c", earlier: ["/h/rules.hidden.ts"], scale: "/h/scale.hidden.ts", deps });
	assert.equal(runs.length, 1);
	assert.equal(runs[0].build.inside.guardUrl, null);
	assert.ok(!calls.includes("down trial-r-guard"));
	assert.deepEqual([scored.hidden.areas.rules, scored.hidden.areas.scaling], [{ passed: 1, total: 1 }, { passed: 0, total: 1 }]);
	assert.match(scored.hidden.reason ?? "", /^scaling: did not start: up: exited/);
});

test("when plain doesn't start, the earlier files score 0 and the scaling file still runs", async () => {
	const { calls, runs, deps } = fakes({ fail: { plain: new DidNotStart("up: exited") } });
	const scored = await composeHidden({ runId: "r", copy: "/c", earlier: ["/h/rules.hidden.ts"], scale: "/h/scale.hidden.ts", deps });
	assert.deepEqual(calls, ["start trial-r-main", "start trial-r-plain", "down trial-r-main", "start trial-r-scale", "down trial-r-scale"]);
	assert.deepEqual(runs.map((r) => r.files), [["/h/scale.hidden.ts"]]);
	assert.deepEqual([scored.hidden.areas.rules, scored.hidden.areas.scaling], [{ passed: 0, total: 1 }, { passed: 1, total: 1 }]);
	assert.match(scored.hidden.reason ?? "", /^earlier files: did not start: plain: up: exited/);
});

test("only the main system has the run key the label test looks for, so the plain one shows the nav bar without it (tasks #163 and #168)", async () => {
	const { SCORE_LABEL } = await import("../hidden/label.ts");
	assert.deepEqual(PROJECT_ENV.main, { TEST_MODE: "1", AI_MODEL: "fake", BUILD_LABEL: SCORE_LABEL });
	for (const [kind, env] of Object.entries(PROJECT_ENV)) if (kind !== "main") assert.equal("BUILD_LABEL" in env, false, kind);
});

test("group 3 with only earlier files starts no scale system, and with only the scaling file starts only it (task #182)", async () => {
	const earlierOnly = fakes();
	const scored = await composeHidden({ runId: "r", copy: "/c", earlier: ["/h/label.hidden.ts"], scale: null, deps: earlierOnly.deps });
	assert.ok(!earlierOnly.calls.includes("start trial-r-scale"));
	assert.deepEqual(earlierOnly.runs.map((r) => r.files), [["/h/label.hidden.ts"]]);
	assert.deepEqual(scored.facts, { upMs: 4321, takeoverMs: [] });
	const scaleOnly = fakes();
	const scaled = await composeHidden({ runId: "r", copy: "/c", earlier: [], scale: "/h/scale.hidden.ts", deps: scaleOnly.deps });
	assert.deepEqual(scaleOnly.calls, ["start trial-r-scale", "down trial-r-scale"]);
	assert.deepEqual(scaled.hidden.passed, ["scaling: one"]);
	assert.deepEqual(scaled.facts, { upMs: null, takeoverMs: [900] });
});
