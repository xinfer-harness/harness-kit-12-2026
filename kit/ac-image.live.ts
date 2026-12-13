// Builds the AgentCore sandbox's image on rag-dev and checks what the run and the harness need in it (plan task 2). It
// needs Docker with buildx, and takes a few minutes the first time. It pushes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { buildImage } from "./ac-image.ts";

test("the image has what the run and the harness need", { timeout: 30 * 60_000 }, async () => {
	const image = await buildImage("harness-trial-agentcore-sandbox:live-test");
	const script = [
		"node --version",
		"pnpm --version",
		"/usr/lib/postgresql/16/bin/initdb --version",
		"id -u postgres",
		"for p in bash sh sleep base64 cat dirname env ls mkdir rm tar git; do command -v $p >/dev/null && echo has-$p; done",
		"touch /tmp/w && echo tmp-writable",
		"ls /var/lib/postgresql/16/main 2>/dev/null && echo has-main-cluster || echo no-main-cluster",
		"ldconfig -p | grep -c libnss3",
	].join("; ");
	const r = await exec("docker", ["run", "--rm", "--platform", "linux/arm64", "--entrypoint", "bash", image, "-lc", script], { timeoutMs: 120_000 });
	assert.equal(r.code, 0, r.stderr);
	const out = r.stdout;
	assert.match(out, /^v24\.23\.0$/m);
	assert.match(out, /^10\.33\.0$/m);
	assert.match(out, /initdb \(PostgreSQL\) 16\./);
	assert.match(out, /^\d+$/m);
	for (const p of ["bash", "sh", "sleep", "base64", "cat", "dirname", "env", "ls", "mkdir", "rm", "tar", "git"]) assert.match(out, new RegExp(`^has-${p}$`, "m"));
	assert.match(out, /^tmp-writable$/m);
	assert.match(out, /^no-main-cluster$/m);
	// Chromium's libraries, from playwright install-deps.
	assert.match(out, /^[1-9]\d*$/m);
});
