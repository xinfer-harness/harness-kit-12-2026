// Tests for compose-control.ts's parts that need no Docker; compose.live.ts runs each request on the fixture.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecResult } from "../lib/types.ts";
import { COUNT_SQL, loadProgram, perCopyMax, removeSystem } from "./compose-control.ts";
import { DOWN_ARGS } from "./compose.ts";

test("the loads end by themselves after the time asked", () => {
	const cpu = loadProgram("cpu", 30_000);
	assert.match(cpu, /Date\.now\(\)\+30000/);
	const started = Date.now();
	new Function(loadProgram("cpu", 50))();
	assert.ok(Date.now() - started >= 50 && Date.now() - started < 1000, "the busy loop ran for its time and stopped");
	const memory = loadProgram("memory", 20_000);
	assert.match(memory, /i<27;/, "27 buffers of 64 MB, about 1.7 GB");
	assert.match(memory, /setTimeout\(\(\)=>process\.exit\(0\),20000\)/);
});

test("connections are counted per copy by the copy's addresses, and other clients don't count", () => {
	const addresses = new Map([["172.20.0.5", "a1"], ["172.21.0.5", "a1"], ["172.20.0.6", "b2"]]);
	const rows = "172.20.0.5|4\n172.21.0.5|2\n172.20.0.6|9\n172.20.0.9|30\n";
	assert.deepEqual(perCopyMax(rows, addresses), { a1: 6, b2: 9 });
	assert.deepEqual(perCopyMax("", addresses), {});
	assert.match(COUNT_SQL, /backend_type = 'client backend' and client_addr is not null group by 1$/);
});

/** A stand-in for a system's `docker compose`: it records each call's arguments and answers with the code given for it. */
function recorder(codes: Record<string, number> = {}) {
	const calls: string[] = [];
	const compose = async (args: string[]): Promise<ExecResult> => {
		calls.push(args.join(" "));
		return { code: codes[args[0]] ?? 0, stdout: "", stderr: `${args[0]} answered` };
	};
	return { calls, compose };
}

test("a reset kills the system before it removes it, and a failed kill still removes it (task #182)", async () => {
	const quick = recorder();
	await removeSystem(quick.compose);
	assert.deepEqual(quick.calls, ["kill", "rm -s -f -v"]);
	const paused = recorder({ kill: 1 });
	await removeSystem(paused.compose);
	assert.deepEqual(paused.calls, ["kill", "rm -s -f -v"], "a kill that fails, as on a paused copy, still goes on to the removal");
	await assert.rejects(removeSystem(recorder({ rm: 1 }).compose), /removing the system failed: rm answered/);
});

test("taking a system down doesn't wait for its containers to stop (task #182)", () => {
	assert.deepEqual(DOWN_ARGS, ["down", "-v", "--remove-orphans", "--timeout", "0"]);
});
