// Tests for container.ts's pure parts: which Playwright image a build gets, which pnpm, and the docker arguments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appRunArgs, envFileText, newestNobleTag, playwrightVersion, pnpmVersion, startBuild } from "./container.ts";

test("playwright version comes from the lockfile, @playwright/test first", () => {
	const lock = "packages:\n\n  playwright-core@1.58.2:\n    resolution: {}\n\n  '@playwright/test@1.58.1':\n    resolution: {}\n";
	assert.equal(playwrightVersion(lock), "1.58.1");
	assert.equal(playwrightVersion("packages:\n\n  playwright@1.57.0:\n"), "1.57.0");
	assert.equal(playwrightVersion("packages:\n\n  left-pad@1.3.0:\n"), null);
});

test("newest noble tag ignores other tags", () => {
	assert.equal(newestNobleTag(["v1.9.0-noble", "v1.65.2-noble", "v1.65.10-noble", "v1.66.0-jammy", "next-noble", "latest"]), "v1.65.10-noble");
});

test("pnpm version comes from packageManager, and nothing else gets through", () => {
	assert.equal(pnpmVersion({ packageManager: "pnpm@10.33.0+sha512.abc" }), "10.33.0");
	assert.equal(pnpmVersion({ packageManager: "npm@10.0.0" }), "10");
	assert.equal(pnpmVersion({ packageManager: "pnpm@10; rm -rf /" }), "10");
	assert.equal(pnpmVersion({}), "10");
});

test("the app container joins its own bridge network, never the host's", () => {
	const args = appRunArgs({ name: "trial-x-app", network: "trial-x", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: { A: "1" } });
	assert.ok(!args.some((a) => /host/.test(a) && a !== "/r"), args.join(" "));
	assert.equal(args[args.indexOf("--network") + 1], "trial-x");
	assert.ok(["127.0.0.1::3000", "127.0.0.1::3001", "127.0.0.1::3002", "127.0.0.1::3003"].every((p) => args.includes(p)), "ports published on loopback only");
	const published = args.filter((_, i) => args[i - 1] === "-p");
	assert.ok(published.every((p) => p.startsWith("127.0.0.1:")), published.join(" "));
	assert.ok(!args.includes("--privileged"));
	assert.deepEqual(args.slice(-3), ["img", "sleep", "infinity"]);
});

test("the app container runs without capabilities or new privileges, with process and memory caps", () => {
	const args = appRunArgs({ name: "a", network: "n", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: {} });
	const after = (flag: string) => args[args.indexOf(flag) + 1];
	assert.equal(after("--cap-drop"), "ALL");
	assert.equal(after("--security-opt"), "no-new-privileges");
	assert.equal(after("--pids-limit"), "4096");
	assert.equal(after("--memory"), "8g");
});

const publishedPorts = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === "-p" ? [a] : []));

test("Sam's check publishes its one server on the fixed host port, on loopback, and nothing else (task #150)", () => {
	const args = appRunArgs({ name: "a", network: "n", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: {}, hostPort: 8090 });
	assert.deepEqual(publishedPorts(args), ["127.0.0.1:8090:3000"]);
});

test("scoring publishes every copy of the server on a random loopback port", () => {
	const args = appRunArgs({ name: "a", network: "n", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: {} });
	assert.deepEqual(publishedPorts(args), ["127.0.0.1::3000", "127.0.0.1::3001", "127.0.0.1::3002", "127.0.0.1::3003", "127.0.0.1::3004"]);
});

test("the served server's settings go into an env file, one per line, and a line break in a value is refused", () => {
	assert.equal(envFileText({ PORT: "3000", SMTP_URL: "smtps://u:p%2B@h:465" }), "PORT=3000\nSMTP_URL=smtps://u:p%2B@h:465\n");
	assert.throws(() => envFileText({ X: "a\nEMAIL_PROVIDER=test" }), (e: Error) => /X/.test(e.message) && !e.message.includes("EMAIL_PROVIDER=test"));
	assert.throws(() => envFileText({ X: "a\rb" }));
	assert.throws(() => envFileText({ "BAD NAME": "a" }));
});

test("the public projects for the copying scan are mounted read-only at /kit-refs", () => {
	const args = appRunArgs({ name: "a", network: "n", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: {}, refs: "/cache/refs" });
	assert.ok(args.includes("/cache/refs:/kit-refs:ro"));
	const without = appRunArgs({ name: "a", network: "n", image: "img", repoCopy: "/r", uid: 1001, gid: 1001, env: {} });
	assert.ok(!without.some((a) => a.includes("/kit-refs")));
});

test("the build's package.json and lockfile are read only as regular files, never through a link", async () => {
	const { mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { readBuildFile } = await import("./container.ts");
	const outside = join(mkdtempSync(join(tmpdir(), "secret-")), "id_rsa");
	writeFileSync(outside, "-----BEGIN PRIVATE KEY-----\n");
	const dir = mkdtempSync(join(tmpdir(), "build-"));
	writeFileSync(join(dir, "package.json"), '{"name":"x"}');
	assert.equal(readBuildFile(dir, "package.json"), '{"name":"x"}');
	assert.equal(readBuildFile(dir, "pnpm-lock.yaml"), null);
	symlinkSync(outside, join(dir, "pnpm-lock.yaml"));
	assert.throws(() => readBuildFile(dir, "pnpm-lock.yaml"), (e: Error) => /not a regular file/.test(e.message) && !e.message.includes("BEGIN"));
});

test("a build started without its setup can't serve, and says so before it starts anything (task #182)", async () => {
	await assert.rejects(startBuild("/nonexistent-copy", { group: 1, serve: true, env: {}, setup: false }), /without its setup a build can't serve/);
});
