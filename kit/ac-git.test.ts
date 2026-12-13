import assert from "node:assert/strict";
import { test } from "node:test";
import { pieces } from "./ac-git.ts";

test("pieces cover the bytes once", () => {
	assert.deepEqual(pieces(600, 256), [
		{ skip: 0, count: 1 },
		{ skip: 1, count: 1 },
		{ skip: 2, count: 1 },
	]);
	assert.deepEqual(pieces(512, 256), [
		{ skip: 0, count: 1 },
		{ skip: 1, count: 1 },
	]);
	assert.deepEqual(pieces(0, 256), []);
	assert.throws(() => pieces(10, 0), /piece/);
});

// ac-1's group 2, 2026-12-12: AWS refused every piece of the load: "Value at 'body.command' failed to satisfy
// constraint: Member must have length less than or equal to 65536". A 64 KiB piece is 87,384 characters of base64.
test("every command that sends a file fits AWS's 65,536 characters, and its pieces join back into the file", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { randomBytes } = await import("node:crypto");
	const { writeCiResults } = await import("./ac-git.ts");
	const dir = join(mkdtempSync(join(tmpdir(), "ac-send-")), "run");
	mkdirSync(`${dir}-ci-results`, { recursive: true });
	const bytes = randomBytes(300 * 1024);
	writeFileSync(join(`${dir}-ci-results`, "latest.json"), bytes);
	const commands: string[] = [];
	await writeCiResults({ dir }, async (command) => (commands.push(command), { stdout: "", stderr: "", exitCode: 0 }));
	const sends = commands.filter((c) => c.includes("base64 -d"));
	assert.ok(sends.length > 1, "the file went in more than one piece");
	for (const c of commands) assert.ok(c.length <= 65_536, `a command of ${c.length} characters`);
	const joined = Buffer.concat(sends.map((c) => Buffer.from(/printf '%s' '([A-Za-z0-9+/=]*)'/.exec(c)?.[1] ?? "", "base64")));
	assert.ok(joined.equals(bytes));
});

test("a command longer than AWS takes is refused before it is sent", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { writeCiResults } = await import("./ac-git.ts");
	const dir = join(mkdtempSync(join(tmpdir(), "ac-send-")), "run");
	mkdirSync(`${dir}-ci-results`, { recursive: true });
	writeFileSync(join(`${dir}-ci-results`, "latest.json"), Buffer.alloc(40 * 1024, 7));
	let sent = 0;
	const root = `/mnt/${"x".repeat(3000)}`;
	await assert.rejects(writeCiResults({ dir }, async () => (sent++, { stdout: "", stderr: "", exitCode: 0 }), { root }), /longer than AWS takes/);
	assert.equal(sent, 1, "only the listing went out");
});
