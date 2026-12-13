// Tests for control.ts and hidden/kit-control.ts together: a hidden test's request reaches the kit's handler through
// the folder, and the answer comes back; anything else in the folder is refused or left alone.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { askKit } from "../hidden/kit-control.ts";
import { type ControlRequest, parseRequest, serveControl } from "./control.ts";

test("parseRequest takes only the two actions, with their fields checked", () => {
	assert.deepEqual(parseRequest('{"action":"restart","how":"kill"}'), { action: "restart", how: "kill" });
	assert.deepEqual(parseRequest('{"action":"restart","how":"stop","extra":1}'), { action: "restart", how: "stop" });
	assert.deepEqual(parseRequest('{"action":"connections","db":"trial_restart","ms":500}'), { action: "connections", db: "trial_restart", ms: 500 });
	for (const text of [
		"not json",
		"null",
		'{"action":"restart","how":"reboot"}',
		'{"action":"connections","db":"trial\'; drop table x; --","ms":5}',
		'{"action":"connections","db":"trial","ms":600000}',
		'{"action":"connections","db":"trial","ms":"5"}',
		'{"action":"shell","cmd":"id"}',
	]) {
		assert.equal(parseRequest(text), null, text);
	}
});

test("group 3's requests are taken with their fields checked", () => {
	const ok: [string, unknown][] = [
		['{"action":"copies"}', { action: "copies" }],
		['{"action":"copy","copy":"trial-cc-9-scale-server-2","how":"pause"}', { action: "copy", copy: "trial-cc-9-scale-server-2", how: "pause" }],
		['{"action":"copy","copy":"a1b2c3d4e5f6","how":"kill"}', { action: "copy", copy: "a1b2c3d4e5f6", how: "kill" }],
		['{"action":"add"}', { action: "add" }],
		['{"action":"load","copy":"trial-cc-9-scale-server-1","kind":"cpu","ms":60000}', { action: "load", copy: "trial-cc-9-scale-server-1", kind: "cpu", ms: 60000 }],
		['{"action":"load","copy":"trial-cc-9-scale-server-1","kind":"memory","ms":240000}', { action: "load", copy: "trial-cc-9-scale-server-1", kind: "memory", ms: 240000 }],
		['{"action":"fresh","copies":3}', { action: "fresh", copies: 3 }],
		['{"action":"copyConnections","ms":20000}', { action: "copyConnections", ms: 20000 }],
	];
	for (const [text, want] of ok) assert.deepEqual(parseRequest(text), want, text);
	for (const text of [
		'{"action":"copy","copy":"x; docker rm -f all","how":"stop"}',
		'{"action":"copy","copy":"-f","how":"stop"}',
		'{"action":"copy","copy":"trial-cc-9-scale-server-1","how":"exec"}',
		'{"action":"load","copy":"trial-cc-9-scale-server-1","kind":"disk","ms":1000}',
		'{"action":"load","copy":"trial-cc-9-scale-server-1","kind":"cpu","ms":300001}',
		'{"action":"fresh","copies":0}',
		'{"action":"fresh","copies":5}',
		'{"action":"fresh","copies":2.5}',
		'{"action":"copyConnections","ms":60001}',
	]) {
		assert.equal(parseRequest(text), null, text);
	}
});

test("a request goes through the folder to the handler, and its answer comes back", async () => {
	const dir = mkdtempSync(join(tmpdir(), "control-test-"));
	const seen: ControlRequest[] = [];
	const control = serveControl(dir, async (request) => {
		seen.push(request);
		return request.action === "restart" ? { forced: false, stopMs: 12, readyMs: 34 } : { max: 3, samples: 9 };
	}, 10);
	try {
		assert.deepEqual(await askKit({ action: "restart", how: "kill" }, 5_000, dir), { ok: true, forced: false, stopMs: 12, readyMs: 34 });
		assert.deepEqual(await askKit({ action: "connections", db: "trial", ms: 0 }, 5_000, dir), { ok: true, max: 3, samples: 9 });
		await assert.rejects(askKit({ action: "shell", cmd: "id" }, 5_000, dir), /doesn't know this request/);
		assert.deepEqual(seen, [{ action: "restart", how: "kill" }, { action: "connections", db: "trial", ms: 0 }]);
		writeFileSync(join(dir, "BAD NAME.req.json"), '{"action":"restart","how":"kill"}');
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(seen.length, 2, "a request whose name isn't an id is left alone");
		assert.ok(readdirSync(dir).includes("BAD NAME.req.json"));
	} finally {
		await control.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a handler's error comes back as the answer, and the kit goes on answering", async () => {
	const dir = mkdtempSync(join(tmpdir(), "control-test-"));
	let calls = 0;
	const control = serveControl(dir, async () => {
		calls++;
		if (calls === 1) throw new Error("the restart copy didn't answer /health within 120 seconds of starting again");
		return { forced: true, stopMs: 10_100, readyMs: 1 };
	}, 10);
	try {
		await assert.rejects(askKit({ action: "restart", how: "stop" }, 5_000, dir), /didn't answer \/health/);
		assert.equal((await askKit<{ forced: boolean }>({ action: "restart", how: "stop" }, 5_000, dir)).forced, true);
	} finally {
		await control.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("askKit without a control folder says so", async () => {
	await assert.rejects(askKit({ action: "restart", how: "kill" }, 100, null), /control folder isn't there/);
});
