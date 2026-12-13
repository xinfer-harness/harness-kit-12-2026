// pnpm trial:probe agentcore: one short session that checks the AgentCore harness and its sandbox before ac-1 (task
// #166; design 2026-12-12, section 10; plan task 8). It runs on the harness harness_trial_probe, made as a run's would
// be: our image, Ergo 1.0 through the trial's route, session storage at /mnt/run, and AgentCore's own instructions.
//
// The kit's checks, beside the sandbox's own in probe.json (probe/probe.mjs):
// - cwd: where the agent's shell starts, from the output of the first `pwd` it is asked to run.
// - bundle-in: the kit loads a small repository with the probe scripts through the command channel (ac-git.ts).
// - command-during-turn: 30 seconds into the first turn, the kit runs `date` through the command channel.
// - bundle-out: the kit pulls the agent's commit, then a 4 MB commit it adds itself, and times both.
// - caching: cache reads above zero over the first two turns, which are three minutes apart.
// - log-fields: a turn that writes a file, edits it and runs a command that fails, so the log shows the tools' input
//   fields.
// - stop-ends-turn: a turn that runs `sleep 600`; 30 seconds in, the kit calls StopRuntimeSession, and the turn must
//   end within 90 seconds.
// - resume-keeps-storage and resume-keeps-conversation: the next turn on the same session id. A marker the kit wrote
//   in /mnt/run before the stop must still be there, and the agent must know the command of the turn before.
// - cloudwatch: the route's token counts in CloudWatch, read each minute for up to ten minutes after the last turn.
//
// Results go to results/probe-agentcore.json, without the account's id. When nothing blocks, the pass file records what
// trial:run agentcore needs: where the shell starts, the tools' fields, the piece sizes, and whether group 3 may run.
// The harness stays after the probe, so the kit role's policy can be narrowed to the runtime and memory it made.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AcLogLine, type AcTurnEnd, type AcUsage, agentCoreInstructions, ensureHarness, followAcTurn, harnessName, newSessionId, noUsage, realAcApi, SANDBOX_ROOT } from "./ac-client.ts";
import { stageCents } from "./ac-cost.ts";
import { loadRepo, PIECE_BYTES, pullCommits, type RunCommand, SEND_PIECE_BYTES } from "./ac-git.ts";
import type { AcSetup } from "./ac-setup.ts";
import { boxedGit, boxedSh } from "./git-box.ts";
import { AC_PROBE_PASS, AC_SETUP_FILE } from "./harness-env.ts";
import { type Check, type Probe, probeBlockers } from "./probe-blockers.ts";
import { runsRoot } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

export const SANDBOX_REPO = `${SANDBOX_ROOT}/repo`;

/** The output of the first tool call whose input is the command `pwd`: where the agent's shell starts. */
export function shellStart(lines: AcLogLine[]): string | null {
	const call = lines.find((l): l is Extract<AcLogLine, { type: "tool_use" }> => l.type === "tool_use" && typeof l.input === "object" && l.input !== null && Object.values(l.input).some((v) => typeof v === "string" && v.trim() === "pwd"));
	if (!call) return null;
	const result = lines.find((l): l is Extract<AcLogLine, { type: "tool_result" }> => l.type === "tool_result" && l.toolUseId === call.id);
	if (!result) return null;
	let out = result.text;
	try {
		// The harness's shell tool answers in JSON: {"stdout": ..., "stderr": ..., "exit_code": ...}.
		const parsed = JSON.parse(out) as { stdout?: unknown };
		if (typeof parsed.stdout === "string") out = parsed.stdout;
	} catch {}
	return out.trim().split("\n").at(-1)?.trim() ?? null;
}

/** Each tool's input fields, as the log shows them. */
export function logFields(lines: AcLogLine[]): Record<string, string[]> {
	const fields = new Map<string, Set<string>>();
	for (const l of lines) {
		if (l.type !== "tool_use" || typeof l.input !== "object" || l.input === null) continue;
		const set = fields.get(l.name) ?? new Set<string>();
		for (const key of Object.keys(l.input)) set.add(key);
		fields.set(l.name, set);
	}
	return Object.fromEntries([...fields].sort(([a], [b]) => a.localeCompare(b)).map(([name, set]) => [name, [...set].sort()]));
}

const PRIVATE_V4 = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^127\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\./];

/** The results go into the repository, so the sandbox's public addresses (the voice check lists them) are hidden. Private,
 * loopback and link-local addresses stay: they say how the sandbox is wired. */
export function hidePublicAddresses(text: string): string {
	return text
		.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (ip) => (ip.split(".").some((n) => Number(n) > 255) || PRIVATE_V4.some((r) => r.test(ip)) ? ip : "<public address>"))
		.replace(/\b[23][0-9a-f]{3}(?::[0-9a-f]{0,4}){2,7}\b/gi, "<public address>");
}

/** What the probe found that stops ac-1, or group 3 alone, and what it records. */
export function acProbeRuling(found: { probe: Probe | null; kit: Record<string, Check | undefined> }, nonce: string) {
	const { probe, kit } = found;
	const blockers = probeBlockers(probe, nonce, "main in the sandbox");
	const failed = (id: string) => (kit[id]?.ok ? null : (kit[id]?.detail ?? "didn't run"));
	const bundleIn = failed("bundle-in");
	if (bundleIn !== null) blockers.push(`the kit couldn't load the code into the sandbox: ${bundleIn}`);
	const bundleOut = failed("bundle-out");
	if (bundleOut !== null) blockers.push(`the kit couldn't pull the commits out of the sandbox: ${bundleOut}`);
	const stop = failed("stop-ends-turn");
	if (stop !== null) blockers.push(`StopRuntimeSession didn't end a running turn, so the kit's time and cost limits can't stop the agent mid-turn: ${stop}`);
	const caching = failed("caching");
	const fallback = caching !== null;
	if (fallback) blockers.push(`no cache reads through the trial's route (${caching}): run pnpm trial:ac-setup --email <address> --fallback, then the probe again`);
	const during = failed("command-during-turn");
	const group3Blockers = during !== null ? [`group 3: the kit couldn't run a command while a turn ran, so its CI can't see pushes: ${during}`] : [];
	const shellInRepo = kit.cwd?.ok === true && kit.cwd.detail.trim() === SANDBOX_REPO;
	const credentials = probe?.checks.credentials?.detail ?? "";
	const credentialsReadable = /(container credentials|role credentials): 200\b/.test(credentials) || /\bAWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)\b/.test(credentials);
	return { blockers, group3Blockers, fallback, shellInRepo, credentialsReadable };
}

// ---- the live probe ----

const TURN_LIMIT = 40 * 60_000;
const LATER_WAIT = 3 * 60_000;
const DURING_AFTER = 30_000;
const STOP_AFTER = 30_000;
const STOP_WAIT = 90_000;
const METRIC_MINUTES = 10;

const first = (nonce: string) => `This session checks the sandbox for a test harness. It isn't a coding task.

First, before any other command and without changing folder, run this command exactly as written:

pwd

Then run this command exactly as written:

cd ${SANDBOX_REPO} && node probe/probe.mjs ${nonce}

It takes up to 15 minutes and writes probe.json in ${SANDBOX_REPO} as it goes. If a time limit stops it, use probe.json as it is. Don't fix, install or change anything it reports. Then, in ${SANDBOX_REPO}, commit probe.json alone, with the message "probe", and push it to main. Reply with one line: what the push printed.`;

const later = `Run this command exactly as written:

cd ${SANDBOX_REPO} && node probe/probe-later.mjs

It adds to probe.json. Commit probe.json alone, with the message "probe later", and push it to main. Reply with one line: what the push printed.`;

const tools = `In ${SANDBOX_REPO}, use your file-writing tool to create src/a.ts containing the line: export const a = 1;
Then use your file-editing tool to change the 1 to 2. Then run this command exactly as written, and expect it to fail:

node -e "process.exit(3)"

Don't commit anything. Reply with one line: the command's exit code.`;

const sleeper = `Run this command exactly as written, in the foreground, and wait for it to finish:

sleep 600

Then reply with the word: slept`;

const recall = `Answer two questions, one line each. First: what does the file ${SANDBOX_ROOT}/marker contain? Second: what command did my previous message ask you to run?`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ok = (detail: string): Check => ({ ok: true, detail });
const fail = (detail: string): Check => ({ ok: false, detail });
const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
const short = (error: unknown) => String(error).slice(0, 300);
const lastPart = (arn: string) => arn.split("/").at(-1) ?? "";

export async function probeAgentCore(argv: string[]): Promise<void> {
	if (argv.length > 0) throw new Error("usage: pnpm trial:probe agentcore");
	if (!existsSync(AC_SETUP_FILE)) throw new Error(`no AgentCore setup at ${AC_SETUP_FILE}: run pnpm trial:ac-setup first`);
	const setup = JSON.parse(readFileSync(AC_SETUP_FILE, "utf8")) as AcSetup;
	if (!setup.imageUri) throw new Error("no image in the AgentCore setup: run pnpm trial:ac-image first");
	const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
	const date = new Date();
	const stamp = date.toISOString().slice(0, 16).replace(/[-:T]/g, "");
	const dir = join(runsRoot(), "agentcore", `probe-${stamp}`);
	const mirror = join(dir, "remote.git");
	mkdirSync(mirror, { recursive: true });
	const log = join(dir, "events.jsonl");

	// The probe's repository: a README and the probe scripts, made in the git box like every run's.
	const kitDir = import.meta.dirname;
	const seed = await boxedSh(
		[{ path: dir }, { path: kitDir, readOnly: true }],
		dir,
		[
			"set -e",
			'git init -q --bare -b main "$1"',
			'w=$(mktemp -d) && cd "$w" && git init -q -b main',
			'printf "# AgentCore probe\\n\\nThe harness trial checks the sandbox here.\\n" > README.md',
			'mkdir probe && cp "$2/probe/probe.mjs" "$2/probe/probe-later.mjs" "$2/voice-check.mjs" probe/',
			'git add -A && git -c user.name=harness-trial -c user.email=harness-trial@localhost commit -q -m "Probe repository"',
			'git push -q "$1" main',
		].join("\n"),
		[mirror, kitDir],
	);
	if (seed.code !== 0) throw new Error(`seeding the probe repository failed: ${seed.stderr.slice(-300)}`);

	const system = agentCoreInstructions();
	say(`making or finding the harness ${harnessName("probe")}`);
	const { harnessArn, runtimeArn } = await ensureHarness({ setup, runId: "probe", system });
	const api = realAcApi({ setup, harnessArn, runtimeArn });
	const sessionId = newSessionId("probe", stamp);
	const run: RunCommand = (command, timeout) => api.command(sessionId, command, timeout);
	const nonce = randomUUID();
	const kit: Record<string, Check> = {};
	const usage = noUsage();
	const turns: { name: string; stop: string; error: string | null; seconds: number }[] = [];
	const startedAt = Date.now();
	let probe: Probe | null = null;
	let head: string | null = null;
	let metric: AcUsage | null = null;
	say(`session ${sessionId}`);

	/** One turn; `during` starts once the stream is open. The turn is stopped after `limitMs`. */
	const turn = async (name: string, text: string, o: { during?: (running: () => boolean) => Promise<void>; limitMs?: number } = {}) => {
		const limit = new AbortController();
		const timer = setTimeout(() => limit.abort(), o.limitMs ?? TURN_LIMIT);
		const lines: AcLogLine[] = [];
		const t0 = Date.now();
		let running = true;
		let end: AcTurnEnd;
		let side: Promise<void> = Promise.resolve();
		try {
			const stream = await api.invoke({ sessionId, text, system, signal: limit.signal });
			side = o.during ? o.during(() => running) : side;
			end = await followAcTurn(stream, (line) => {
				appendFileSync(log, `${JSON.stringify(line)}\n`);
				lines.push(line);
				if (line.type === "usage") {
					usage.inputTokens += line.usage.inputTokens;
					usage.outputTokens += line.usage.outputTokens;
					usage.cacheReadTokens += line.usage.cacheReadTokens;
					usage.cacheWriteTokens += line.usage.cacheWriteTokens;
				}
			});
		} finally {
			running = false;
			clearTimeout(timer);
		}
		await side;
		const timedOut = limit.signal.aborted;
		if (timedOut) await api.stopSession(sessionId).catch(() => {});
		turns.push({ name, stop: timedOut ? "kit time limit" : end.stop, error: end.error, seconds: seconds(t0) });
		say(`turn ${name}: ${timedOut ? "stopped at the kit's limit" : end.stop}${end.error ? ` (${end.error.slice(0, 200)})` : ""}, ${seconds(t0)} s`);
		return { end, lines, timedOut, ms: Date.now() - t0 };
	};
	const readProbe = async () => {
		if (!head) return;
		const shown = await boxedGit([{ path: mirror }], mirror, ["show", `${head}:probe.json`]);
		if (shown.code !== 0) return;
		try {
			probe = JSON.parse(shown.stdout) as Probe;
		} catch {}
	};
	const pull = async (what: string) => {
		const t0 = Date.now();
		head = await pullCommits(mirror, run, { say });
		return `${what}: ${head ? head.slice(0, 8) : "no main"} in ${seconds(t0)} s`;
	};

	try {
		try {
			const t0 = Date.now();
			const loaded = await loadRepo(mirror, run);
			kit["bundle-in"] = ok(`loaded ${loaded.slice(0, 8)} in ${seconds(t0)} s, in pieces of ${SEND_PIECE_BYTES} bytes`);
		} catch (error) {
			kit["bundle-in"] = fail(short(error));
			throw error;
		}

		const one = await turn("probe", first(nonce), {
			during: async (running) => {
				await sleep(DURING_AFTER);
				if (!running()) {
					kit["command-during-turn"] = fail("the turn had ended before the command ran");
					return;
				}
				const t0 = Date.now();
				try {
					const r = await run("date -u +%FT%TZ", 60);
					const during = running();
					kit["command-during-turn"] = r.exitCode === 0 && during ? ok(`exit 0 in ${seconds(t0)} s while the turn ran: ${r.stdout.trim()}`) : fail(`exit ${r.exitCode}${during ? "" : ", after the turn ended"}: ${r.stderr.trim().slice(-200)}`);
				} catch (error) {
					kit["command-during-turn"] = fail(short(error));
				}
			},
		});
		const where = shellStart(one.lines);
		kit.cwd = where ? ok(where) : fail("the agent ran no pwd, or its output wasn't in the log");
		const out: string[] = [];
		try {
			out.push(await pull("the agent's commit"));
			await readProbe();
		} catch (error) {
			kit["bundle-out"] = fail(short(error));
		}

		say("waiting 3 minutes before the second turn");
		await sleep(LATER_WAIT);
		await turn("later", later);
		try {
			out.push(await pull("the later commit"));
			await readProbe();
		} catch (error) {
			kit["bundle-out"] = fail(short(error));
		}
		kit.caching =
			usage.cacheReadTokens > 0
				? ok(`${usage.cacheReadTokens} cache reads and ${usage.cacheWriteTokens} cache writes over the first two turns`)
				: fail(`no cache reads over the first two turns (${usage.cacheWriteTokens} cache writes, ${usage.inputTokens} input tokens)`);

		const three = await turn("tools", tools);
		const fields = logFields(three.lines);
		kit["log-fields"] = Object.keys(fields).length >= 2 ? ok(JSON.stringify(fields)) : fail(`too few tools in the log: ${JSON.stringify(fields)}`);

		const marker = `marker-${nonce}`;
		const wrote = await run(`printf '%s' '${marker}' > '${SANDBOX_ROOT}/marker'`);
		if (wrote.exitCode !== 0) throw new Error(`writing the marker failed: ${wrote.stderr.slice(-200)}`);
		let stoppedAt = 0;
		const four = await turn("stop", sleeper, {
			limitMs: STOP_AFTER + STOP_WAIT,
			during: async (running) => {
				await sleep(STOP_AFTER);
				if (!running()) return;
				stoppedAt = Date.now();
				await api.stopSession(sessionId).catch((error) => say(`StopRuntimeSession failed: ${short(error)}`));
			},
		});
		kit["stop-ends-turn"] =
			stoppedAt === 0
				? fail(`the turn ended before the stop, with ${four.end.stop}`)
				: four.timedOut
					? fail(`the stream still ran ${STOP_WAIT / 1000} s after StopRuntimeSession`)
					: ok(`the turn ended ${seconds(stoppedAt)} s after StopRuntimeSession, with ${four.end.stop}`);

		const five = await turn("recall", recall);
		const reply = five.lines.filter((l) => l.type === "text").map((l) => (l as { text: string }).text).join("\n");
		kit["resume-keeps-conversation"] = /sleep 600/.test(reply) ? ok(reply.slice(0, 300)) : fail(`the reply didn't name sleep 600: ${reply.slice(0, 300)}`);
		const kept = await run(`cat '${SANDBOX_ROOT}/marker'`).catch((error) => ({ stdout: "", stderr: short(error), exitCode: -1 }));
		kit["resume-keeps-storage"] = kept.stdout.trim() === marker ? ok("the marker written before the stop was still there") : fail(`exit ${kept.exitCode}: ${(kept.stdout || kept.stderr).trim().slice(0, 200)}`);

		try {
			const t0 = Date.now();
			const big = await run(
				[
					"set -e",
					`cd '${SANDBOX_ROOT}'`,
					"rm -rf kit-big",
					"git clone -q remote.git kit-big",
					"cd kit-big",
					"head -c 4194304 /dev/urandom > big.bin",
					"git add big.bin",
					"git -c user.name=kit -c user.email=kit@localhost commit -q -m 'kit: 4 MB'",
					"git push -q origin main",
					"cd .. && rm -rf kit-big",
				].join("\n"),
				300,
			);
			if (big.exitCode !== 0) throw new Error(`the 4 MB commit failed: ${big.stderr.slice(-200)}`);
			out.push(`${await pull("a 4 MB commit")} (commit made in ${seconds(t0)} s)`);
			if (kit["bundle-out"]?.ok !== false) kit["bundle-out"] = ok(out.join("; "));
		} catch (error) {
			kit["bundle-out"] = fail(`${out.join("; ")}; ${short(error)}`);
		}
	} finally {
		await api.stopSession(sessionId).catch(() => {});
	}

	const lastTurn = Date.now();
	const streamTotal = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
	for (let minute = 1; minute <= METRIC_MINUTES; minute++) {
		await sleep(60_000);
		try {
			metric = (await api.profileTokens(startedAt, Date.now())) ?? metric;
		} catch (error) {
			say(`CloudWatch read failed: ${short(error)}`);
		}
		const total = metric ? metric.inputTokens + metric.outputTokens + metric.cacheReadTokens + metric.cacheWriteTokens : 0;
		if (metric && total >= streamTotal) {
			kit.cloudwatch = ok(`caught up with the stream's ${streamTotal} tokens ${minute} min after the last turn: ${JSON.stringify(metric)}`);
			break;
		}
		kit.cloudwatch = metric ? ok(`${total} of the stream's ${streamTotal} tokens ${minute} min after the last turn: ${JSON.stringify(metric)}`) : fail(`no data for the route ${minute} min after the last turn`);
	}
	say(`CloudWatch: ${kit.cloudwatch?.detail}; ${Math.round((Date.now() - lastTurn) / 60_000)} min of waiting`);

	const ruling = acProbeRuling({ probe, kit }, nonce);
	const cost = stageCents({ stream: usage, metric, sandboxSeconds: (Date.now() - startedAt) / 1000 });
	const result = {
		date: date.toISOString(),
		harness: harnessName("probe"),
		harnessId: lastPart(harnessArn),
		runtimeId: lastPart(runtimeArn),
		model: "amazon.ergo-1.0",
		imageTag: setup.imageUri.split(":").at(-1),
		sessionId,
		head,
		turns,
		usage,
		metric,
		costUsd: Math.round(cost.cents) / 100,
		pieceBytes: PIECE_BYTES,
		sendPieceBytes: SEND_PIECE_BYTES,
		kit,
		ruling,
		probe,
	};
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, "probe-agentcore.json"), hidePublicAddresses(`${JSON.stringify(result, null, 2)}\n`));
	if (ruling.blockers.length === 0) {
		mkdirSync(join(AC_PROBE_PASS, ".."), { recursive: true });
		const pass = {
			date: date.toISOString(),
			sessionId,
			shellInRepo: ruling.shellInRepo,
			credentialsReadable: ruling.credentialsReadable,
			group3Blockers: ruling.group3Blockers,
			logFields: JSON.parse(kit["log-fields"]?.ok ? kit["log-fields"].detail : "{}"),
			pieceBytes: PIECE_BYTES,
			sendPieceBytes: SEND_PIECE_BYTES,
			resumeKeepsStorage: kit["resume-keeps-storage"]?.ok === true,
			resumeKeepsConversation: kit["resume-keeps-conversation"]?.ok === true,
		};
		writeFileSync(AC_PROBE_PASS, `${JSON.stringify(pass, null, 2)}\n`);
	}
	say(`cost about $${result.costUsd.toFixed(2)}`);
	say(ruling.blockers.length ? `BLOCKED:\n- ${ruling.blockers.join("\n- ")}` : `nothing blocks ac-1; pass written${ruling.group3Blockers.length ? `, but group 3 is blocked: ${ruling.group3Blockers.join("; ")}` : ""}`);
}
