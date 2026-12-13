import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { agentCoreInstructions } from "./ac-client.ts";
import { acRecordNames, agentCorePreflight, agentCoreSystem, environmentNoteRepository, sessionTracker } from "./ac-run.ts";
import { watchPushes } from "./ci.ts";
import { environmentNote } from "./claude-code.ts";

const dir = mkdtempSync(join(tmpdir(), "ac-run-test-"));
const file = (name: string, value: unknown) => {
	const path = join(dir, name);
	writeFileSync(path, JSON.stringify(value));
	return path;
};
const SETUP = {
	region: "us-east-2",
	accountId: "123456789012",
	profileArn: "arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc",
	modelId: "arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc",
	sandboxRoleArn: "arn:aws:iam::123456789012:role/harness-trial-agentcore-sandbox",
	kitRoleArn: "arn:aws:iam::123456789012:role/harness-trial-agentcore-kit",
	repositoryUri: "123456789012.dkr.ecr.us-east-2.amazonaws.com/harness-trial/agentcore-sandbox",
	imageUri: "123456789012.dkr.ecr.us-east-2.amazonaws.com/harness-trial/agentcore-sandbox:43451a343a46",
	budget: "tag",
};
const setup = file("setup.json", SETUP);
const noImage = file("no-image.json", { ...SETUP, imageUri: null });
const pass = file("pass.json", { shellInRepo: false, group3Blockers: [] });
const blocked = file("blocked.json", { shellInRepo: false, group3Blockers: ["group 3: the kit couldn't run a command while a turn ran"] });

test("the preflight refuses a stage with no setup, no image or no probe pass, naming the command that makes it", () => {
	assert.throws(() => agentCorePreflight(1, { setup: join(dir, "none.json"), probe: pass }), /trial:ac-setup/);
	assert.throws(() => agentCorePreflight(1, { setup: noImage, probe: pass }), /trial:ac-image/);
	assert.throws(() => agentCorePreflight(1, { setup, probe: join(dir, "none.json") }), /trial:probe agentcore/);
	assert.throws(() => agentCorePreflight("change", { setup, probe: pass }), /change/);
});

test("the preflight refuses group 3 when the probe blocked it, and only group 3", () => {
	assert.throws(() => agentCorePreflight(3, { setup, probe: blocked }), /group 3: the kit couldn't run a command/);
	assert.doesNotThrow(() => agentCorePreflight(2, { setup, probe: blocked }));
});

test("the system prompt is AgentCore's instructions, a blank line, then the note", () => {
	const instructions = agentCoreInstructions();
	const two = agentCorePreflight(2, { setup, probe: pass }).system;
	assert.ok(two.startsWith(`${instructions}\n\n`));
	assert.ok(two.endsWith(environmentNote(2, "agentcore")));
	assert.equal(two, `${instructions}\n\n${environmentNoteRepository()} ${environmentNote(2, "agentcore")}`);
	// Group 1 has no accounts, so no Postgres: the repository's note alone.
	assert.equal(agentCoreSystem(1, false), `${instructions}\n\n${environmentNoteRepository()}`);
	assert.equal(agentCoreSystem(1, true), instructions);
	assert.equal(agentCoreSystem(3, true), `${instructions}\n\n${environmentNote(3, "agentcore")}`);
	assert.match(environmentNoteRepository(), /\/mnt\/run\/repo/);
});

test("the tracker remembers the last loaded session for the CI and the next stage", async () => {
	const seen: string[] = [];
	const t = sessionTracker({ load: async (id) => void seen.push(`load ${id}`), pull: async (id) => (seen.push(`pull ${id}`), "a".repeat(40)), remember: (id) => seen.push(`remember ${id}`), mirrorHead: async () => "m".repeat(40) });
	assert.equal(await t.head(), "m".repeat(40), "no session yet: the code is in the mirror");
	await t.load("s1");
	assert.equal(await t.head(), "a".repeat(40));
	await t.load("s2");
	await t.pull("s2");
	assert.equal(t.current(), "s2");
	assert.deepEqual(seen, ["remember s1", "load s1", "pull s1", "remember s2", "load s2", "pull s2"]);
});

test("the tracker's pulls run one at a time", async () => {
	let running = 0;
	let most = 0;
	const t = sessionTracker({
		load: async () => {},
		pull: async () => {
			most = Math.max(most, ++running);
			await new Promise((r) => setTimeout(r, 5));
			running--;
			return null;
		},
		remember: () => {},
		mirrorHead: async () => null,
	});
	await t.load("s1");
	await Promise.all([t.head(), t.pull("s1"), t.head()]);
	assert.equal(most, 1);
});

test("the record names AWS's harness and Ergo, and keeps ids, not ARNs with the account", () => {
	const names = acRecordNames(SETUP as never, "arn:aws:bedrock-agentcore:us-east-2:123456789012:harness/harness_trial_ac_1-Abc123");
	assert.deepEqual(names, { harness: "agentcore-harness", model: "amazon.ergo-1.0", profileId: "abc", harnessId: "harness_trial_ac_1-Abc123", imageTag: "43451a343a46" });
	assert.doesNotMatch(JSON.stringify(names), /123456789012/);
});

const RUN_TS = join(import.meta.dirname, "run.ts");

test("nothing ac-run.ts loads imports run.ts, which loads it while its main() is still running", () => {
	// 2026-12-12: run.ts is the entry module, and its top-level await on main() was still pending when runStage imported
	// ac-run.ts, which imported values back from run.ts. Neither could finish, and Node exited 13 before group 1 began.
	// A test can't start trial:run to see it (a broken refusal would make a real run), so it follows the imports. Only
	// `import type` is erased: `import { type X }` still loads its module.
	const seen = new Set<string>();
	const reaches: string[] = [];
	const visit = (file: string, path: string[]) => {
		if (seen.has(file)) return;
		seen.add(file);
		const text = readFileSync(file, "utf8");
		const loads = [...text.matchAll(/^(?:import|export)(?!\s+type\s)[^;]*?from\s+"(\.[^"]+\.ts)"/gms), ...text.matchAll(/import\(\s*"(\.[^"]+\.ts)"\s*\)/g)];
		for (const [, spec] of loads) {
			const next = join(dirname(file), spec);
			if (next === RUN_TS) reaches.push([...path, file, next].map((p) => p.split("/").at(-1)).join(" → "));
			else visit(next, [...path, file]);
		}
	};
	visit(join(import.meta.dirname, "ac-run.ts"), []);
	assert.ok(seen.size > 10, "the walk followed ac-run.ts's imports");
	assert.deepEqual(reaches, []);
});

test("group 3's CI starts from the mirror's head, so the code the stage starts from gets no CI run", async () => {
	// Review, 2026-12-12: the watcher read its first head before a session was loaded, got null, and then ran the CI on
	// the starting commit, which a plain run's watcher doesn't. Only a commit the agent makes gets a run.
	const start = "a".repeat(40);
	const pushed = "b".repeat(40);
	let inSandbox = start;
	const t = sessionTracker({ load: async () => {}, pull: async () => inSandbox, remember: () => {}, mirrorHead: async () => start });
	const ran: string[] = [];
	let polls = 0;
	const watcher = watchPushes({
		head: t.head,
		runner: { run: async (head) => (ran.push(head), { ok: true, steps: [] }) as never, resultsAt: "" },
		sleep: async () => {
			polls++;
			if (polls === 1) await t.load("s1");
			if (polls === 3) inSandbox = pushed;
		},
		stopped: () => polls >= 5,
	});
	await watcher;
	assert.deepEqual(ran, [pushed]);
});
