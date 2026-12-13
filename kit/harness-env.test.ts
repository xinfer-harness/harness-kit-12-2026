import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENV_FILE, harnessEnv, readHarnessEnv } from "./harness-env.ts";

test("harnessEnv names every missing variable and no value", () => {
	const env = { HARNESS_A: "secret-a", HARNESS_B: "" };
	assert.throws(
		() => harnessEnv(["HARNESS_A", "HARNESS_B", "HARNESS_C"], env),
		(error: Error) => {
			assert.match(error.message, /missing in \.env: HARNESS_B, HARNESS_C/);
			assert.ok(!error.message.includes("secret-a"), "no value in the message");
			return true;
		},
	);
});

test("harnessEnv gives the values when every name is set", () => {
	assert.deepEqual(harnessEnv(["HARNESS_A"], { HARNESS_A: "a", OTHER: "o" }), { HARNESS_A: "a" });
});

test("readHarnessEnv takes only the names asked for, and leaves the process's environment alone", () => {
	const file = join(mkdtempSync(join(tmpdir(), "env-")), ".env");
	writeFileSync(file, "HARNESS_X=one\nGH_TOKEN_FOR_THIS_TEST=zzz\n# a comment\nHARNESS_Y='two words'\n");
	assert.deepEqual(readHarnessEnv(file, ["HARNESS_X", "HARNESS_Y"]), { HARNESS_X: "one", HARNESS_Y: "two words" });
	assert.equal(process.env.GH_TOKEN_FOR_THIS_TEST, undefined);
	assert.equal(process.env.HARNESS_X, undefined);
});

test("readHarnessEnv names a missing .env file", () => {
	assert.throws(() => readHarnessEnv("/nonexistent/.env", ["HARNESS_X"]), /no \.env at \/nonexistent\/\.env/);
});

test("the kit reads its keys from .env at its own repository's root (task #179)", async () => {
	const { KIT_ROOT } = await import("./root.ts");
	assert.equal(ENV_FILE, join(KIT_ROOT, ".env"));
	assert.ok(existsSync(join(KIT_ROOT, "package.json")) && existsSync(join(KIT_ROOT, "kit", "root.ts")), "KIT_ROOT is the repository's root");
});

test("readHarnessEnv names the file when a value is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "harness-env-file-"));
	const file = join(dir, ".env");
	writeFileSync(file, "HARNESS_A=a\n");
	assert.throws(() => readHarnessEnv(file, ["HARNESS_A", "HARNESS_B"]), (error: Error) => error.message.includes(`missing in ${file}: HARNESS_B`) && !error.message.includes("=a"));
	assert.throws(() => readHarnessEnv(join(dir, "none", ".env"), ["HARNESS_A"]), new RegExp(`no .env at ${join(dir, "none", ".env")}`));
});
