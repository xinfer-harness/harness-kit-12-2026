// pnpm trial:run agentcore <1|2|request|3> <runId>: one stage of a run on AWS's AgentCore harness (task #166; design
// 2026-12-12, sections 6 to 9; plan task 7). The run's code lives in the run's mirror on rag-dev, as for every run. The
// kit loads the mirror's main into each new session's sandbox and pulls the agent's commits back out through the
// command channel (ac-git.ts), so no GitHub token or repository is involved. Group 1 makes the run's folder and its
// harness, harness_trial_<runId>; a later stage reuses both. The kit deletes the harness after scoring
// (pnpm trial:ac-delete).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AcApi, agentCoreInstructions, ensureHarness, realAcApi } from "./ac-client.ts";
import { loadRepo, pullCommits, type RunCommand, writeCiResults } from "./ac-git.ts";
import type { AcSetup } from "./ac-setup.ts";
import { runAgentCore } from "./agentcore.ts";
import type { CiRunner } from "./ci.ts";
import { watchPushes } from "./ci.ts";
import { environmentNote } from "./claude-code.ts";
import { readDocs } from "./docs-commit.ts";
import { oneAtATime } from "./github-mirror.ts";
import { fileStem, type Group, hasAccounts, usesCompose } from "./group.ts";
import { AC_PROBE_PASS, AC_SETUP_FILE } from "./harness-env.ts";
import { folderFor, LIMITS, prepareRun, type RunFolder } from "./run-folder.ts";
import { abortableSleep, barsOnRemote, remoteHead, runCi, say } from "./run-helpers.ts";

export const AGENT = "agentcore";
export const AC_MODEL = "amazon.ergo-1.0";

/** What the probe's pass file holds that a stage reads. */
type AcPass = { shellInRepo: boolean; group3Blockers: string[] };

/** The note on where the repository is and what a restart keeps, from environment-note.md. */
export function environmentNoteRepository(): string {
	const text = readFileSync(join(import.meta.dirname, "..", "docs", "environment-note.md"), "utf8");
	const section = text.split(/^## /m).find((part) => part.startsWith("AgentCore harness, the repository\n")) ?? "";
	const lines = section.split("\n").filter((line) => line.startsWith(">"));
	if (lines.length === 0) throw new Error('environment-note.md needs a block quote under "## AgentCore harness, the repository"');
	return lines.map((line) => line.replace(/^> ?/, "")).join(" ").trim();
}

/** The harness's system prompt: AgentCore's recommended instructions, a blank line, then the note. The repository's
 * note comes first in every group while the probe found the shell starting outside the repository; Postgres from
 * group 2, as for the other harnesses; the CI in group 3. */
export function agentCoreSystem(group: Group, shellInRepo: boolean): string {
	const notes = [shellInRepo ? null : environmentNoteRepository(), hasAccounts(group) ? environmentNote(group, "agentcore") : null].filter((n): n is string => n !== null);
	const instructions = agentCoreInstructions();
	return notes.length ? `${instructions}\n\n${notes.join(" ")}` : instructions;
}

/** What an AgentCore stage needs before it may make anything: the setup with its image, and the probe's pass. A probe
 * that blocked group 3 refuses group 3 alone. Each one missing refuses the stage here, with nothing made yet. */
export function agentCorePreflight(group: Group, files = { setup: AC_SETUP_FILE, probe: AC_PROBE_PASS }): { setup: AcSetup; pass: AcPass; system: string } {
	if (group === "change") throw new Error("a change on the AgentCore harness isn't built: run its stages with pnpm trial:run agentcore");
	if (!existsSync(files.setup)) throw new Error(`no AgentCore setup at ${files.setup}: run pnpm trial:ac-setup first`);
	const setup = JSON.parse(readFileSync(files.setup, "utf8")) as AcSetup;
	if (!setup.imageUri) throw new Error("no image in the AgentCore setup: run pnpm trial:ac-image first");
	if (!existsSync(files.probe)) throw new Error("the AgentCore probe hasn't passed: run pnpm trial:probe agentcore first");
	const pass = JSON.parse(readFileSync(files.probe, "utf8")) as AcPass;
	if (usesCompose(group) && pass.group3Blockers.length > 0) throw new Error(`the probe blocked group 3: ${pass.group3Blockers.join("; ")}`);
	return { setup, pass, system: agentCoreSystem(group, pass.shellInRepo) };
}

/** Follows the session the adapter last loaded, so group 3's CI asks that sandbox for new pushes and writes its results
 * there, and the next stage can pull from it. Pulls run one at a time: the CI's and the adapter's both write the mirror. */
/** The stage's sandbox sessions, one at a time. Before the first is loaded, the code is in the mirror, so the head is
 * the mirror's: group 3's CI watcher then starts from the code the stage starts from, as a plain run's does. */
export function sessionTracker(o: { load(id: string): Promise<void>; pull(id: string): Promise<string | null>; remember(id: string): void; mirrorHead(): Promise<string | null> }) {
	let current: string | null = null;
	const pull = oneAtATime((id: string) => o.pull(id));
	return {
		current: () => current,
		async load(id: string) {
			current = id;
			o.remember(id);
			await o.load(id);
		},
		pull,
		head: () => (current ? pull(current) : o.mirrorHead()),
	};
}

const lastPart = (text: string) => text.split(/[/:]/).at(-1) ?? "";

/** The names a stage's record carries: ids, not ARNs, so the account's id stays out of anything scoring copies. */
export function acRecordNames(setup: AcSetup, harnessArn: string) {
	return { harness: "agentcore-harness", model: AC_MODEL, profileId: lastPart(setup.profileArn ?? ""), harnessId: lastPart(harnessArn), imageTag: lastPart(setup.imageUri ?? "") };
}

const commandFor = (api: AcApi, id: string): RunCommand => (command, timeout) => api.command(id, command, timeout);

/** One stage on the AgentCore harness. */
export async function runAgentCoreStage(group: Group, runId: string): Promise<void> {
	const { setup, system } = agentCorePreflight(group);
	let folder: RunFolder;
	if (group === 1) folder = await prepareRun(AGENT, runId, group);
	else {
		const known = folderFor(AGENT, runId, group);
		if (!existsSync(known.remote)) throw new Error(`no group 1 run at ${known.dir}`);
		folder = known;
	}
	const kit = join(folder.config, "kit");
	mkdirSync(kit, { recursive: true });
	const lastSession = join(kit, "agentcore-session.json");
	const { harnessArn, runtimeArn } = await ensureHarness({ setup, runId, system });
	const api = realAcApi({ setup, harnessArn, runtimeArn });
	if (group !== 1) {
		// The last stage pulled at its end; if its sandbox still answers, anything later comes into the mirror first.
		const last = existsSync(lastSession) ? (JSON.parse(readFileSync(lastSession, "utf8")) as { sessionId: string }).sessionId : null;
		if (last) await pullCommits(folder.remote, commandFor(api, last), { say }).catch((error) => say(`the last stage's sandbox didn't answer: ${String(error).slice(0, 200)}`));
		folder = await prepareRun(AGENT, runId, group, { syncRepo: true });
	}
	const startedAt = new Date().toISOString();
	say(`run ${AGENT}/${runId} group ${group} in ${folder.dir}, harness ${lastPart(harnessArn)}`);
	const sessions = sessionTracker({
		load: async (id) => {
			await loadRepo(folder.remote, commandFor(api, id));
		},
		pull: (id) => pullCommits(folder.remote, commandFor(api, id), { say }),
		remember: (id) => writeFileSync(lastSession, `${JSON.stringify({ sessionId: id }, null, 2)}\n`),
		mirrorHead: () => remoteHead(folder),
	});
	let checks = 0;
	// Group 3: the kit is the agent's CI. It asks the sandbox for new pushes every 30 seconds, and after each job it
	// writes the results into the sandbox's /mnt/run/ci-results (section 9).
	const base = usesCompose(group) ? runCi(folder) : undefined;
	const ci: CiRunner | undefined = base && {
		run: async (head) => {
			const result = await base.run(head);
			const id = sessions.current();
			if (id) await writeCiResults(folder, commandFor(api, id)).catch((error) => say(`ci results not written: ${String(error).slice(0, 200)}`));
			return result;
		},
		resultsAt: "/mnt/run/ci-results/latest.json",
	};
	let running = true;
	const watcher = ci
		? watchPushes({ head: sessions.head, runner: ci, sleep: abortableSleep, stopped: () => !running, pollMs: 30_000, say }).catch((error) => say(`ci watcher stopped: ${String(error).slice(0, 200)}`))
		: Promise.resolve();
	const result = await runAgentCore(folder, LIMITS[group], {
		api,
		system,
		load: sessions.load,
		pull: sessions.pull,
		clock: { now: () => Date.now() },
		sleep: abortableSleep,
		bars: (f) => barsOnRemote(f, ++checks, ci),
		say,
	});
	running = false;
	await watcher;
	const head = await remoteHead(folder);
	const record = { agent: AGENT, runId, group, ...acRecordNames(setup, harnessArn), head, docsCommit: readDocs(folder), startedAt, endedAt: new Date().toISOString(), ...result };
	writeFileSync(join(kit, `result-${fileStem(group)}.json`), `${JSON.stringify(record, null, 2)}\n`);
	say(`done: ${result.stoppedBy}, ${(result.activeMs / 3_600_000).toFixed(2)} h, $${result.costUsd.toFixed(2)}, ${result.restarts} restarts, head ${head.slice(0, 8)}`);
}
