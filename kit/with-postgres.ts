#!/usr/bin/env node
// with-postgres <command> [args...]: runs one command with a throwaway PostgreSQL 16 server, and stops the server when
// the command ends. It makes a fresh, empty cluster in a temporary folder, starts it on a free port on 127.0.0.1 with
// no Unix socket, gives the command DATABASE_URL (and PGHOST, PGPORT, PGUSER and PGDATABASE, which psql reads), then
// stops the server and removes the cluster. It exits with the command's exit code.
//
// The harness trial's run kit copies this file into a plain run's folder and puts it on the agent's PATH. Inside Claude
// Code's sandbox on Linux, each command has its own localhost and can't open Unix sockets, so it can't reach the
// machine's Postgres service, and a server lives only as long as the command that started it. The file uses Node's
// built-in modules only, because the run folder holds nothing else of the kit's.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

const BIN = "/usr/lib/postgresql/16/bin";
const READY_MS = 30_000;
const STOP_MS = 15_000;
const USAGE = "usage: with-postgres <command> [args...]\nRuns the command with a fresh PostgreSQL 16 server at DATABASE_URL, and stops the server when the command ends.";

/** initdb's arguments: a cluster for the user postgres that trusts every local login, skipping the sync to disk. */
export function initdbArgs(dataDir: string): string[] {
	return ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-sync", "--encoding=UTF8", "--no-locale"];
}

/** The server's arguments: TCP on 127.0.0.1 only, no Unix socket (the sandbox blocks them), and no syncing to disk. */
export function serverArgs(dataDir: string, port: number): string[] {
	const settings = ["listen_addresses=127.0.0.1", `port=${port}`, "unix_socket_directories=", "fsync=off", "synchronous_commit=off", "full_page_writes=off"];
	return ["-D", dataDir, ...settings.flatMap((setting) => ["-c", setting])];
}

/** The variables the command gets, for a server on the given port. */
export function databaseEnv(port: number): Record<string, string> {
	return {
		DATABASE_URL: `postgresql://postgres@127.0.0.1:${port}/postgres`,
		PGHOST: "127.0.0.1",
		PGPORT: String(port),
		PGUSER: "postgres",
		PGDATABASE: "postgres",
	};
}

/** The command's exit code, or 128 plus the number of the signal that ended it, as a shell reports it. */
export function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
	if (code !== null) return code;
	const number = signal ? constants.signals[signal] : undefined;
	return number === undefined ? 1 : 128 + number;
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

function lastLines(file: string, count = 20): string {
	return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").slice(-count).join("\n") : "";
}

async function waitReady(port: number, exited: () => boolean): Promise<boolean> {
	const until = Date.now() + READY_MS;
	while (Date.now() < until && !exited()) {
		if (spawnSync(join(BIN, "pg_isready"), ["-q", "-h", "127.0.0.1", "-p", String(port)]).status === 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}

export async function main(argv: string[]): Promise<number> {
	if (argv.length === 0) {
		process.stderr.write(`${USAGE}\n`);
		return 2;
	}
	const dir = mkdtempSync(join(tmpdir(), "with-postgres-"));
	const data = join(dir, "data");
	const log = join(dir, "server.log");
	let server: ReturnType<typeof spawn> | null = null;
	let serverExited = false;
	try {
		const init = spawnSync(join(BIN, "initdb"), initdbArgs(data), { encoding: "utf8" });
		if (init.status !== 0) {
			process.stderr.write(`with-postgres: initdb failed:\n${`${init.stdout ?? ""}${init.stderr ?? ""}`.trim() || init.error?.message}\n`);
			return 1;
		}
		const port = await freePort();
		const logFd = openSync(log, "a");
		server = spawn(join(BIN, "postgres"), serverArgs(data, port), { stdio: ["ignore", logFd, logFd] });
		closeSync(logFd);
		server.once("exit", () => {
			serverExited = true;
		});
		server.once("error", () => {
			serverExited = true;
		});
		if (!(await waitReady(port, () => serverExited))) {
			process.stderr.write(`with-postgres: the server didn't start:\n${lastLines(log)}\n`);
			return 1;
		}
		const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env: { ...process.env, ...databaseEnv(port) } });
		const forward = (signal: NodeJS.Signals) => child.kill(signal);
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
		const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | Error>((resolve) => {
			child.once("error", resolve);
			child.once("exit", (code, signal) => resolve({ code, signal }));
		});
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, forward);
		if (ended instanceof Error) {
			process.stderr.write(`with-postgres: can't run ${argv[0]}: ${ended.message}\n`);
			return 127;
		}
		return exitCode(ended.code, ended.signal);
	} finally {
		if (server && !serverExited) {
			const stopped = new Promise((resolve) => server?.once("exit", resolve));
			server.kill("SIGINT");
			const timer = setTimeout(() => server?.kill("SIGKILL"), STOP_MS);
			await stopped;
			clearTimeout(timer);
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) process.exitCode = await main(process.argv.slice(2));
