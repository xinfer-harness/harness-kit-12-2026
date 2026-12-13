// Live test for with-postgres.ts: starts real throwaway PostgreSQL 16 servers on this machine, through a symlink the
// way a run folder holds the helper. Needs the postgresql-16 package. Each call gets its own TMPDIR, so the test can
// check that the cluster is removed. Run with `pnpm trial:test-live`.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "with-postgres-live-"));
after(() => rmSync(root, { recursive: true, force: true }));
const helper = join(root, "with-postgres");
symlinkSync(join(import.meta.dirname, "with-postgres.ts"), helper);

/** Runs the helper with a fresh TMPDIR; returns its exit code, output and that TMPDIR. */
function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string; tmp: string }> {
	const tmp = mkdtempSync(join(root, "tmp-"));
	return new Promise((resolve) => {
		execFile(helper, args, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmp } }, (error, stdout, stderr) => {
			const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
			resolve({ code, stdout, stderr, tmp });
		});
	});
}

test("a command reaches the server through the PG variables and through DATABASE_URL", async () => {
	const plain = await run(["psql", "-X", "-A", "-t", "-c", "select 40 + 2"]);
	assert.equal(plain.code, 0, plain.stderr);
	assert.equal(plain.stdout.trim(), "42");
	const url = await run(["sh", "-c", `psql "$DATABASE_URL" -X -A -t -c 'select current_user'`]);
	assert.equal(url.code, 0, url.stderr);
	assert.equal(url.stdout.trim(), "postgres");
});

test("the helper exits with the command's code, then the server is stopped and the cluster removed", async () => {
	const failed = await run(["sh", "-c", "echo $PGPORT; exit 3"]);
	assert.equal(failed.code, 3);
	const port = failed.stdout.trim();
	assert.match(port, /^\d+$/);
	assert.notEqual(spawnSync("/usr/lib/postgresql/16/bin/pg_isready", ["-q", "-h", "127.0.0.1", "-p", port]).status, 0, "the server is still up");
	assert.deepEqual(readdirSync(failed.tmp), []);
});

test("every call starts with an empty database", async () => {
	const first = await run(["psql", "-X", "-v", "ON_ERROR_STOP=1", "-c", "create table kept (n int)"]);
	assert.equal(first.code, 0, first.stderr);
	const second = await run(["psql", "-X", "-A", "-t", "-c", "select count(*) from pg_tables where tablename = 'kept'"]);
	assert.equal(second.stdout.trim(), "0");
});

test("a command that doesn't exist exits 127 with a message, and still cleans up", async () => {
	const missing = await run(["no-such-command-here"]);
	assert.equal(missing.code, 127);
	assert.match(missing.stderr, /can't run no-such-command-here/);
	assert.deepEqual(readdirSync(missing.tmp), []);
});
