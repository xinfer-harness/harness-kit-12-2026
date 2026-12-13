// The probe's second step (harness trial, design 2026-12-11, section 5). The agent runs it from the repository's root
// folder in a later turn, after the kit has waited three minutes: node probe-later.mjs. It says whether the background
// process that probe.mjs started is still alive, how long it wrote, and whether the sandbox kept its /tmp and its
// uptime across the wait. It adds the answers to probe.json under "later".
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = join(process.cwd(), "probe.json");
const probe = JSON.parse(readFileSync(out, "utf8"));
const now = Date.now();
const later = {};

function bootedAt() {
	try {
		return new Date(now - Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000).toISOString();
	} catch {
		return null;
	}
}

const info = "/tmp/harness-probe-background.json";
if (!existsSync(info)) {
	later.background = { ok: false, detail: "/tmp/harness-probe-background.json is gone: /tmp was cleared between the turns" };
} else {
	const { pid, startedAt } = JSON.parse(readFileSync(info, "utf8"));
	const writes = readFileSync("/tmp/harness-probe-background.log", "utf8").trim().split("\n").map(Number).filter(Boolean);
	let alive = false;
	try {
		process.kill(pid, 0);
		alive = true;
	} catch {}
	const last = writes.at(-1) ?? 0;
	const lived = Math.round((last - (writes[0] ?? last)) / 1000);
	const ago = Math.round((now - last) / 1000);
	later.background = {
		ok: alive && ago < 30,
		detail: `started ${startedAt}; ${writes.length} writes over ${lived} s; the last ${ago} s ago; pid ${pid} is ${alive ? "alive" : "gone"}`,
	};
}

const kept = readdirSync("/tmp").filter((name) => name.startsWith("harness-probe-"));
later.tmp = { ok: kept.length > 0, detail: kept.length ? `kept: ${kept.sort().join(", ")}` : "/tmp has none of the probe's folders" };
const booted = bootedAt();
later.uptime = { ok: booted !== null && probe.bootedAt !== null && Math.abs(Date.parse(booted) - Date.parse(probe.bootedAt)) < 5000, detail: `booted ${booted}, at the first step ${probe.bootedAt}` };

probe.later = later;
probe.laterAt = new Date(now).toISOString();
writeFileSync(out, `${JSON.stringify(probe, null, 2)}\n`);
for (const [id, c] of Object.entries(later)) console.log(`${id}: ${c.ok ? "ok" : "no"}: ${c.detail}`);
