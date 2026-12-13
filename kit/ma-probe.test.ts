import assert from "node:assert/strict";
import { test } from "node:test";
import { type Probe, probeBlockers, probeRepoName } from "./ma-probe.ts";

const ok = (detail = "") => ({ ok: true, detail });
const failed = (detail: string) => ({ ok: false, detail });

function probe(checks: Probe["checks"] = {}): Probe {
	return {
		nonce: "n-1",
		checks: { user: ok("uid 0"), postgres: ok("16.9: select 1"), chromium: ok("Chromium 159"), docker: failed("no docker"), voice: failed("no mic"), ...checks },
	};
}

test("probeBlockers names each failed check and nothing else", () => {
	assert.deepEqual(probeBlockers(probe(), "n-1"), [], "docker and voice are information only");
	const pg = probeBlockers(probe({ postgres: failed("initdb: cannot be run as root") }), "n-1");
	assert.equal(pg.length, 1);
	assert.match(pg[0], /Postgres/);
	assert.match(pg[0], /cannot be run as root/);
	const both = probeBlockers(probe({ postgres: failed("no initdb"), chromium: failed("no browser") }), "n-1");
	assert.equal(both.length, 2);
	assert.match(both[1], /Chromium.*no browser/);
	const missing = probeBlockers({ nonce: "n-1", checks: { user: ok() } }, "n-1");
	assert.equal(missing.length, 2, "a check that never ran counts as failed");
});

test("a probe that didn't reach main, or an older probe's file, is the push blocker alone", () => {
	for (const p of [null, probe()]) {
		const blockers = probeBlockers(p, "n-2");
		assert.equal(blockers.length, 1);
		assert.match(blockers[0], /push/);
	}
});

test("each probe gets a repository of its own, named by the minute", () => {
	assert.equal(probeRepoName(new Date("2026-12-11T04:31:59Z")), "managed-agents-probe-202612110431");
});
