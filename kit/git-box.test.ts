// Tests for git-box.ts: git on a repository the agent controls runs in a throwaway container, never on the host.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boxArgs, GIT_IMAGE } from "./git-box.ts";

test("the box has no network, no capabilities, and only the paths it is given, at the same place", () => {
	const args = boxArgs([{ path: "/runs/a/repo" }, { path: "/runs/a/remote.git", readOnly: true }], "/runs/a/repo", "git", ["status"]);
	const after = (flag: string) => args[args.indexOf(flag) + 1];
	assert.equal(after("--network"), "none");
	assert.equal(after("--cap-drop"), "ALL");
	assert.equal(after("--security-opt"), "no-new-privileges");
	assert.equal(after("-w"), "/runs/a/repo");
	assert.equal(after("--entrypoint"), "git");
	const mounts = args.filter((_, i) => args[i - 1] === "-v");
	assert.deepEqual(mounts, ["/runs/a/repo:/runs/a/repo", "/runs/a/remote.git:/runs/a/remote.git:ro"]);
	assert.ok(args.includes("--rm"));
	assert.deepEqual(args.slice(-2), [GIT_IMAGE, "status"]);
});

test("a path with a colon or a relative path is refused", () => {
	assert.throws(() => boxArgs([{ path: "/runs/a:b" }], "/runs", "git", []), /path/);
	assert.throws(() => boxArgs([{ path: "runs/a" }], "/runs", "git", []), /path/);
});

test("a mount must be a real folder with no link anywhere in its path", async () => {
	const { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { realpathSync } = await import("node:fs");
	const { assertRealDirs } = await import("./git-box.ts");
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "box-")));
	mkdirSync(join(dir, "run", "repo"), { recursive: true });
	assertRealDirs([{ path: join(dir, "run", "repo") }]);
	symlinkSync(join(dir, "run"), join(dir, "linked-run"));
	assert.throws(() => assertRealDirs([{ path: join(dir, "linked-run", "repo") }]), /not a real folder/);
	symlinkSync(dir, join(dir, "run", "remote.git"));
	assert.throws(() => assertRealDirs([{ path: join(dir, "run", "remote.git") }]), /not a real folder/);
	writeFileSync(join(dir, "run", "file"), "x");
	assert.throws(() => assertRealDirs([{ path: join(dir, "run", "file") }]), /not a real folder/);
	assert.throws(() => assertRealDirs([{ path: join(dir, "run", "missing") }]), /not a real folder/);
});
