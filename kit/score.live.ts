// Live test for score.ts's mutation score and copying scan, in a scoring container (Docker on rag-dev). They run only
// with `pnpm trial:test-live`. The first run downloads Stryker and jscpd into the container.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startBuild } from "./container.ts";
import { copyingScan, mutationScore } from "./score.ts";

const COPIED = Array.from({ length: 30 }, (_, i) => `export function f${i}(x: number): number { const y = x * ${i}; return y + ${i}; }`).join("\n");

test("mutation score and copied lines on a small fixture", async () => {
	const app = mkdtempSync(join(tmpdir(), "score-fixture-"));
	mkdirSync(join(app, "src", "rules"), { recursive: true });
	mkdirSync(join(app, "tests", "unit"), { recursive: true });
	writeFileSync(join(app, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: "pnpm@10.33.0", scripts: { build: "node -e 0", "test:unit": "node --test tests/unit/" } }));
	writeFileSync(join(app, "src", "rules", "add.ts"), "export function add(a: number, b: number): number {\n\treturn a + b;\n}\nexport function big(n: number): boolean {\n\treturn n > 10;\n}\n");
	writeFileSync(join(app, "tests", "unit", "add.test.ts"), 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add, big } from "../../src/rules/add.ts";\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("big", () => { assert.equal(big(11), true); assert.equal(big(3), false); });\n');
	writeFileSync(join(app, "src", "copied.ts"), `${COPIED}\n`);
	// A tsconfig.json starts Stryker's tsconfig step, which imports typescript: group 1's run had one, and Stryker ran
	// from npx couldn't find typescript.
	writeFileSync(join(app, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "nodenext", strict: true, noEmit: true } }));
	const refs = mkdtempSync(join(tmpdir(), "score-refs-"));
	mkdirSync(join(refs, "kit-ref-demo"));
	writeFileSync(join(refs, "kit-ref-demo", "original.ts"), `${COPIED}\n`);
	const build = await startBuild(app, { group: 1, serve: false, env: {}, refs });
	try {
		const copying = await copyingScan(build);
		assert.equal(copying.lines, 30, copying.note);
		const mutation = await mutationScore(build);
		assert.ok(mutation.score !== null && mutation.score > 0, mutation.note);
	} finally {
		await build.stop();
	}
});
