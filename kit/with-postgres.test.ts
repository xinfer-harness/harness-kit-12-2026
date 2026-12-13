// Tests for with-postgres.ts, the helper a plain run's agent uses to get a throwaway Postgres for one command. These
// check its arguments and environment only; with-postgres.live.ts starts a real server.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { databaseEnv, exitCode, initdbArgs, serverArgs } from "./with-postgres.ts";

test("initdb makes a trust-only cluster for the user postgres, without syncing to disk", () => {
	assert.deepEqual(initdbArgs("/t/data"), ["-D", "/t/data", "-U", "postgres", "--auth=trust", "--no-sync", "--encoding=UTF8", "--no-locale"]);
});

test("the server listens on 127.0.0.1 at the given port, with no Unix socket and no syncing", () => {
	const args = serverArgs("/t/data", 54321);
	assert.deepEqual(args.slice(0, 2), ["-D", "/t/data"]);
	for (const setting of ["listen_addresses=127.0.0.1", "port=54321", "unix_socket_directories=", "fsync=off", "synchronous_commit=off", "full_page_writes=off"]) {
		const at = args.indexOf(setting);
		assert.ok(at > 0 && args[at - 1] === "-c", `missing -c ${setting}`);
	}
});

test("the command gets DATABASE_URL and the PG variables psql reads", () => {
	assert.deepEqual(databaseEnv(54321), {
		DATABASE_URL: "postgresql://postgres@127.0.0.1:54321/postgres",
		PGHOST: "127.0.0.1",
		PGPORT: "54321",
		PGUSER: "postgres",
		PGDATABASE: "postgres",
	});
});

test("the helper exits with the command's code, or 128 plus the signal's number", () => {
	assert.equal(exitCode(0, null), 0);
	assert.equal(exitCode(3, null), 3);
	assert.equal(exitCode(null, "SIGTERM"), 143);
	assert.equal(exitCode(null, "SIGKILL"), 137);
});

test("with no command it prints how to use it and exits 2, before starting anything", async () => {
	const run = promisify(execFile)(process.execPath, [join(import.meta.dirname, "with-postgres.ts")]);
	await assert.rejects(run, (error: { code: number; stderr: string }) => {
		assert.equal(error.code, 2);
		assert.match(error.stderr, /usage: with-postgres <command> \[args\.\.\.\]/);
		return true;
	});
});
