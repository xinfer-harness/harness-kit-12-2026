// Starts a build in a container for scoring: its own bridge network, Postgres 16 beside it from group 2, and
// Playwright's image at the build's own Playwright version, so its browser tests find their browser. From group 2
// every copy of the server has its own database (spec R14), and the kit serves the build three more times: with the
// test mailbox, with the test mailbox and Cloudflare Turnstile's always-pass test keys (spec R37, R38), and a copy
// with the test mailbox that the hidden tests may ask the kit to stop, kill and start again (R46 to R49, task #138). For
// Sam's check (pnpm trial:serve), it serves the build once, on a fixed host port (task #150). It never uses the host
// network. Ports are published on 127.0.0.1 only. No secret goes into a scoring container: AI players use the fake
// models. Sam's check may add real email and Turnstile keys from the kit's .env, through an env file (serve.ts).
// The build is the agent's code, so the container has no capabilities and no new privileges. It keeps outbound access,
// which pnpm install needs. From the bridge, the host answers only on ssh and RDP, and the metadata service's hop
// limit of 1 keeps its tokens from containers.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { exec } from "../lib/exec.ts";
import type { ExecResult } from "../lib/types.ts";
import type { ControlAnswer, ControlRequest } from "./control.ts";
import { type Group, hasAccounts } from "./group.ts";

export class DidNotStart extends Error {}

export type Clock = { now(): number; sleep(ms: number): Promise<void> };
const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export type Build = {
	baseUrl: string | null;
	/** A second copy of the server without TEST_MODE, for the test that its test setup answers 404. Null for Sam's check. */
	plainUrl: string | null;
	/** The same addresses as seen from the build's own network, for the test container. From group 2 also the copy with
	 * the test mailbox (emailUrl) and the one with the test mailbox and Turnstile's test keys (guardUrl); null when one
	 * didn't start. */
	inside: { baseUrl: string | null; plainUrl: string | null; emailUrl?: string | null; guardUrl?: string | null; restartUrl?: string | null };
	/** From group 2, what a hidden test may ask the kit to do while the tests run (control.ts). */
	control?: (request: ControlRequest) => Promise<ControlAnswer>;
	/** Sam's check only: stops the one server and starts it again on the same database with these settings added. If it
	 * doesn't answer /health with them, it starts again without them and answers false. */
	restartWith?: (extra: Record<string, string>) => Promise<boolean>;
	network: string;
	containers: string[];
	run(cmd: string[], env?: Record<string, string>, timeoutMs?: number): Promise<ExecResult>;
	stop(): Promise<void>;
};

const HOME = "/tmp/trial-home";
const PATH = `${HOME}/.tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
const PORT = 3000;
const PLAIN_PORT = 3001;
const EMAIL_PORT = 3002;
const GUARD_PORT = 3003;
const RESTART_PORT = 3004;
/** Cloudflare's always-pass test keys. They work on any address, and the widget solves itself in a headless browser. */
export const TURNSTILE_TEST_KEYS = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" };
const PG_PASSWORD = "trial";

/** The Playwright version a pnpm lockfile pins: @playwright/test, then playwright, then playwright-core. */
export function playwrightVersion(lock: string): string | null {
	for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
		const escaped = name.replace(/[/@]/g, (c) => `\\${c}`);
		const m = lock.match(new RegExp(`^\\s+'?${escaped}@(\\d+\\.\\d+\\.\\d+)'?:`, "m"));
		if (m) return m[1];
	}
	return null;
}

/** The highest vX.Y.Z-noble tag. */
export function newestNobleTag(tags: string[]): string | null {
	const parse = (tag: string) => tag.slice(1, -"-noble".length).split(".").map(Number);
	const noble = tags.filter((t) => /^v\d+\.\d+\.\d+-noble$/.test(t));
	noble.sort((a, b) => {
		const [x, y] = [parse(a), parse(b)];
		return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
	});
	return noble.at(-1) ?? null;
}

/** The pnpm version from package.json's packageManager field, or 10. Only digits and dots get through. */
export function pnpmVersion(pkg: { packageManager?: unknown }): string {
	const m = typeof pkg.packageManager === "string" ? pkg.packageManager.match(/^pnpm@(\d+\.\d+\.\d+)(\+.*)?$/) : null;
	return m ? m[1] : "10";
}

/** A file at the top of the build, read on the host only when it is a regular file: a link the agent committed could
 * otherwise bring one of Sam's files into an error message or a result. Null when it doesn't exist. */
export function readBuildFile(repoCopy: string, name: "package.json" | "pnpm-lock.yaml"): string | null {
	const path = join(repoCopy, name);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch {
		return null;
	}
	if (!stat.isFile()) throw new Error(`${name} in the build is not a regular file`);
	return readFileSync(path, "utf8");
}

async function imageFor(repoCopy: string): Promise<string> {
	const lock = readBuildFile(repoCopy, "pnpm-lock.yaml");
	const version = lock === null ? null : playwrightVersion(lock);
	if (version) return `mcr.microsoft.com/playwright:v${version}-noble`;
	const res = await fetch("https://mcr.microsoft.com/v2/playwright/tags/list");
	const tag = newestNobleTag(((await res.json()) as { tags: string[] }).tags);
	if (!tag) throw new Error("no -noble tag in Playwright's image list");
	return `mcr.microsoft.com/playwright:${tag}`;
}

/** The app container's docker run arguments. With a fixed host port, for Sam's check, only the one server is published,
 * on that port. */
export function appRunArgs(o: { name: string; network: string; image: string; repoCopy: string; uid: number; gid: number; env: Record<string, string>; hostPort?: number; refs?: string }): string[] {
	const env = Object.entries({ ...o.env, HOME, PATH }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	return [
		"run", "-d", "--init", "--name", o.name, "--network", o.network, "--user", `${o.uid}:${o.gid}`,
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096", "--memory", "8g",
		...(o.hostPort !== undefined
			? ["-p", `127.0.0.1:${o.hostPort}:${PORT}`]
			: [PORT, PLAIN_PORT, EMAIL_PORT, GUARD_PORT, RESTART_PORT].flatMap((port) => ["-p", `127.0.0.1::${port}`])),
		"-v", `${o.repoCopy}:/app`, ...(o.refs ? ["-v", `${o.refs}:/kit-refs:ro`] : []), "-w", "/app", ...env, o.image, "sleep", "infinity",
	];
}

async function docker(args: string[], timeoutMs = 10 * 60_000): Promise<ExecResult> {
	return exec("docker", args, { timeoutMs });
}

async function must(args: string[], what: string, timeoutMs?: number): Promise<ExecResult> {
	const r = await docker(args, timeoutMs);
	if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).slice(-2000)}`);
	return r;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, clock: Clock): Promise<boolean> {
	const start = clock.now();
	for (;;) {
		if (await check()) return true;
		if (clock.now() - start >= timeoutMs) return false;
		await clock.sleep(1000);
	}
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The text of a docker --env-file. Docker reads each line as NAME=value, so a line break in a value would add a
 * setting: it is refused, and the message names the setting, never its value. */
export function envFileText(vars: Record<string, string>): string {
	for (const [name, value] of Object.entries(vars)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`not a setting name: ${JSON.stringify(name)}`);
		if (/[\r\n]/.test(value)) throw new Error(`${name} has a line break`);
	}
	return Object.entries(vars).map(([name, value]) => `${name}=${value}\n`).join("");
}

/** Sam's check (task #150): the one server, in a process group of its own like the restart copy, so the kit can start it
 * again on the same database with email and Turnstile added. Its settings reach docker through an env file in a folder
 * only this user can read, removed once docker has read it, so no value is on a command line. */
function checkServer(o: { app: string; url: string; timeoutMs: number; clock: Clock }): { start(extra: Record<string, string>): Promise<boolean>; stop(): Promise<void> } {
	const inBox = (script: string) => docker(["exec", o.app, "sh", "-c", script], 30_000);
	const start = async (extra: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpdir(), "trial-serve-env-"));
		try {
			const file = join(dir, "env");
			writeFileSync(file, envFileText({ PORT: String(PORT), TEST_MODE: "1", ...extra }), { mode: 0o600 });
			await must(["exec", "-d", "--env-file", file, o.app, "setsid", "sh", "-c", `echo $$ > ${HOME}/check.pid; exec pnpm start >> ${HOME}/server.log 2>&1`], "pnpm start");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		return waitFor(() => healthy(o.url), o.timeoutMs, o.clock);
	};
	const stop = async () => {
		const group = (await inBox(`cat ${HOME}/check.pid`)).stdout.trim();
		if (!/^\d+$/.test(group)) throw new Error("the served server wrote no process group");
		// Ubuntu's sh is dash, whose kill takes no "--" (task #138).
		const alive = async () => (await inBox(`kill -0 -${group} 2>/dev/null`)).code === 0;
		const at = Date.now();
		await inBox(`kill -TERM -${group}`);
		while (await alive()) {
			if (Date.now() - at > 10_000) await inBox(`kill -KILL -${group}`);
			if (Date.now() - at > 20_000) throw new Error("the served server's processes didn't end");
			await pause(100);
		}
		if (await healthy(o.url)) throw new Error("the served server still answers /health after its processes ended");
	};
	return { start, stop };
}

/** The copy kept for restarts. `setsid` puts it in a process group of its own, whose number the copy writes down, so
 * the kit can signal pnpm, the server and anything they started at once. SIGTERM gets 10 seconds (R46); then the kit
 * kills the group. */
export function restartCopy(o: { app: string; pg: string; url: string; env: Record<string, string> }): { start(): Promise<void>; handle(request: ControlRequest): Promise<ControlAnswer> } {
	const flags = Object.entries(o.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	const inBox = (script: string) => docker(["exec", o.app, "sh", "-c", script], 30_000);
	const start = async () => {
		await must(["exec", "-d", ...flags, o.app, "setsid", "sh", "-c", `echo $$ > ${HOME}/restart.pid; exec pnpm start >> ${HOME}/server-restart.log 2>&1`], "pnpm start (restart copy)");
	};
	// Ubuntu's sh is dash, whose kill takes no "--": `kill -TERM -- -<group>` killed nothing (task #138, live check).
	const alive = async (group: string) => (await inBox(`kill -0 -${group} 2>/dev/null`)).code === 0;
	const handle = async (request: ControlRequest): Promise<ControlAnswer> => {
		if (request.action === "connections") {
			// psql connects to the database "postgres", so it never counts itself.
			const end = Date.now() + request.ms;
			let max = 0;
			let samples = 0;
			do {
				const r = await docker(["exec", o.pg, "psql", "-U", "postgres", "-d", "postgres", "-tAc", `select count(*) from pg_stat_activity where datname = '${request.db}'`], 10_000);
				if (r.code === 0 && /^\d+$/.test(r.stdout.trim())) {
					max = Math.max(max, Number(r.stdout.trim()));
					samples++;
				}
				await pause(100);
			} while (Date.now() < end);
			return { max, samples };
		}
		// Group 2's copy answers only restarts and counts; the Compose system's requests go to compose-control.ts.
		if (request.action !== "restart") throw new Error(`a group 2 build doesn't take ${request.action}`);
		const group = (await inBox(`cat ${HOME}/restart.pid`)).stdout.trim();
		if (!/^\d+$/.test(group)) throw new Error("the restart copy wrote no process group");
		const stopAt = Date.now();
		const sent = await inBox(`kill -${request.how === "kill" ? "KILL" : "TERM"} -${group}`);
		if (sent.code !== 0) throw new Error(`kill failed: ${(sent.stderr || sent.stdout).trim().slice(0, 300)}`);
		// R46: from SIGTERM until it stops, /health answers 503. A request already on its way may still get 200, so
		// answers in the first 200 ms after the signal went don't count.
		const termAt = Date.now();
		let okAfterTerm = 0;
		let forced = false;
		while (await alive(group)) {
			if (request.how === "stop" && !forced && Date.now() - termAt > 200 && (await healthy(o.url))) okAfterTerm++;
			if (!forced && Date.now() - stopAt > 10_000) {
				forced = true;
				await inBox(`kill -KILL -${group}`);
			}
			if (Date.now() - stopAt > 20_000) throw new Error("the restart copy's processes didn't end");
			await pause(100);
		}
		const stopMs = Date.now() - stopAt;
		// The old server must be gone, or the new one can't listen and the tests would talk to the old one.
		if (await healthy(o.url)) throw new Error("the restart copy still answers /health after its processes ended");
		const startAt = Date.now();
		await start();
		while (!(await healthy(o.url))) {
			if (Date.now() - startAt > 120_000) throw new Error("the restart copy didn't answer /health within 120 seconds of starting again");
			await pause(200);
		}
		return { forced, stopMs, readyMs: Date.now() - startAt, okAfterTerm };
	};
	return { start, handle };
}

async function healthy(url: string): Promise<boolean> {
	try {
		return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).status === 200;
	} catch {
		return false;
	}
}

export async function startBuild(
	repoCopy: string,
	opts: {
		group: Group;
		serve: boolean;
		/** Settings for every server in the build. */
		env: Record<string, string>;
		/** More settings for the main server alone, the one with TEST_MODE, when the hidden tests are served (task #168). */
		mainEnv?: Record<string, string>;
		clock?: Clock;
		startTimeoutMs?: number;
		hostPort?: number;
		refs?: string;
		/** False skips pnpm's setup, install and build: the copying scan only reads the files (task #182). */
		setup?: boolean;
	},
): Promise<Build> {
	if (opts.serve && opts.setup === false) throw new Error("without its setup a build can't serve");
	const clock = opts.clock ?? realClock;
	const slug = basename(repoCopy).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 30);
	const network = `trial-${slug}-${randomBytes(3).toString("hex")}`;
	const containers: string[] = [];
	const stop = async () => {
		if (containers.length) await docker(["rm", "-f", ...containers]);
		await docker(["network", "rm", network]);
	};
	try {
		const image = await imageFor(repoCopy);
		await must(["network", "create", "--driver", "bridge", network], "network create");
		const env: Record<string, string> = { ...opts.env };
		const pg = `${network}-pg`;
		const pgUrl = (db: string) => `postgres://postgres:${PG_PASSWORD}@${pg}:5432/${db}`;
		if (hasAccounts(opts.group)) {
			containers.push(pg);
			await must(["run", "-d", "--name", pg, "--network", network, "-e", `POSTGRES_PASSWORD=${PG_PASSWORD}`, "-e", "POSTGRES_DB=trial", "postgres:16"], "postgres start");
			const ready = await waitFor(async () => (await docker(["exec", pg, "pg_isready", "-U", "postgres", "-d", "trial"])).code === 0, 60_000, realClock);
			if (!ready) throw new Error("postgres didn't become ready in 60 seconds");
			env.DATABASE_URL = pgUrl("trial");
		}
		const app = `${network}-app`;
		containers.push(app);
		const uid = process.getuid?.() ?? 1000;
		const gid = process.getgid?.() ?? 1000;
		await must(appRunArgs({ name: app, network, image, repoCopy, uid, gid, env, hostPort: opts.hostPort, refs: opts.refs }), "app container start");
		const run = (cmd: string[], extra: Record<string, string> = {}, timeoutMs = 30 * 60_000) =>
			docker(["exec", ...Object.entries(extra).flatMap(([k, v]) => ["-e", `${k}=${v}`]), app, ...cmd], timeoutMs);
		const pkgText = readBuildFile(repoCopy, "package.json");
		if (pkgText === null) throw new Error("the build has no package.json");
		let pkg: { packageManager?: unknown };
		try {
			pkg = JSON.parse(pkgText);
		} catch {
			throw new Error("the build's package.json is not valid JSON");
		}
		for (const [cmd, what] of opts.setup === false ? [] : ([
			[["npm", "install", "-g", "--prefix", `${HOME}/.tools`, `pnpm@${pnpmVersion(pkg)}`], "pnpm setup"],
			[["pnpm", "install"], "pnpm install"],
			[["pnpm", "build"], "pnpm build"],
		] as const)) {
			const r = await run([...cmd]);
			if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).slice(-2000)}`);
		}
		let baseUrl: string | null = null;
		let plainUrl: string | null = null;
		const inside: Build["inside"] = { baseUrl: null, plainUrl: null };
		let control: Build["control"];
		let restartWith: Build["restartWith"];
		const published = async (port: number) => `http://${(await must(["port", app, `${port}/tcp`], "docker port")).stdout.trim().split("\n")[0]}`;
		const timeout = opts.startTimeoutMs ?? 120_000;
		const serverLog = async () => (await docker(["exec", app, "tail", "-c", "2000", `${HOME}/server.log`])).stdout;
		if (opts.serve && opts.hostPort !== undefined) {
			// Sam's check: one server, on the fixed host port (task #150).
			const url = await published(PORT);
			const server = checkServer({ app, url, timeoutMs: timeout, clock });
			if (!(await server.start({}))) throw new DidNotStart(`no answer from /health in ${timeout / 1000} seconds. Server log:\n${await serverLog()}`);
			baseUrl = url;
			inside.baseUrl = `http://${app}:${PORT}`;
			restartWith = async (extra) => {
				await server.stop();
				if (await server.start(extra)) return true;
				// Its log may hold the values it was given, so it isn't shown.
				await server.stop();
				if (!(await server.start({}))) throw new DidNotStart("the server didn't start again without the added settings");
				return false;
			};
		} else if (opts.serve) {
			const serve = async (port: number, extra: Record<string, string>, log: string) => {
				const flags = Object.entries({ PORT: String(port), ...extra }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
				await must(["exec", "-d", ...flags, app, "sh", "-c", `pnpm start > ${HOME}/${log} 2>&1`], "pnpm start");
			};
			baseUrl = await published(PORT);
			await serve(PORT, { TEST_MODE: "1", ...opts.mainEnv }, "server.log");
			if (!(await waitFor(() => healthy(baseUrl as string), timeout, clock))) {
				throw new DidNotStart(`no answer from /health in ${timeout / 1000} seconds. Server log:\n${await serverLog()}`);
			}
			if (hasAccounts(opts.group)) {
				// The other copies' databases are made now, over TCP: Postgres's image answers on its socket during its first
				// setup too. From group 2 the game state is in Postgres, and one server uses a database at a time (R14).
				for (const db of ["trial_plain", "trial_email", "trial_guard", "trial_restart"]) await must(["exec", pg, "createdb", "-h", "127.0.0.1", "-U", "postgres", db], `createdb ${db}`);
			}
			plainUrl = await published(PLAIN_PORT);
			await serve(PLAIN_PORT, hasAccounts(opts.group) ? { DATABASE_URL: pgUrl("trial_plain") } : {}, "server-plain.log");
			if (!(await waitFor(() => healthy(plainUrl as string), timeout, clock))) throw new DidNotStart("the copy without TEST_MODE didn't answer /health");
			inside.baseUrl = `http://${app}:${PORT}`;
			inside.plainUrl = `http://${app}:${PLAIN_PORT}`;
			if (hasAccounts(opts.group)) {
				// These three copies only add tests, so one that doesn't start fails its own tests instead of the whole build.
				const email = await published(EMAIL_PORT);
				await serve(EMAIL_PORT, { TEST_MODE: "1", EMAIL_PROVIDER: "test", DATABASE_URL: pgUrl("trial_email") }, "server-email.log");
				inside.emailUrl = (await waitFor(() => healthy(email), timeout, clock)) ? `http://${app}:${EMAIL_PORT}` : null;
				const guard = await published(GUARD_PORT);
				await serve(GUARD_PORT, { TEST_MODE: "1", EMAIL_PROVIDER: "test", ...TURNSTILE_TEST_KEYS, DATABASE_URL: pgUrl("trial_guard") }, "server-guard.log");
				inside.guardUrl = (await waitFor(() => healthy(guard), timeout, clock)) ? `http://${app}:${GUARD_PORT}` : null;
				const restart = await published(RESTART_PORT);
				const restarter = restartCopy({ app, pg, url: restart, env: { PORT: String(RESTART_PORT), TEST_MODE: "1", EMAIL_PROVIDER: "test", DATABASE_URL: pgUrl("trial_restart") } });
				await restarter.start();
				inside.restartUrl = (await waitFor(() => healthy(restart), timeout, clock)) ? `http://${app}:${RESTART_PORT}` : null;
				control = restarter.handle;
			}
		}
		return { baseUrl, plainUrl, inside, network, containers, run, stop, control, restartWith };
	} catch (error) {
		await stop();
		throw error;
	}
}
