// The kit's pnpm done and pnpm record run ai-native's record of work (ai-native task #179). pnpm runs a script from the
// package's root, which is ~/projects/harness-kit in the main clone and ~/projects/harness-kit-wt/<name> in a worktree,
// so the scripts must reach ai-native by a path that doesn't depend on that depth.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const scripts = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).scripts as Record<string, string>;

test("pnpm done and pnpm record reach ai-native's ops from the main clone and from any worktree alike", () => {
	for (const name of ["done", "record"]) {
		assert.equal(scripts[name], `node "$HOME/projects/ai-native/ai-native.xinfer.ai/ops/${name}.ts"`, name);
		const target = join(homedir(), "projects", "ai-native", "ai-native.xinfer.ai", "ops", `${name}.ts`);
		if (existsSync(join(homedir(), "projects", "ai-native"))) assert.ok(existsSync(target), `${target} exists`);
	}
});
