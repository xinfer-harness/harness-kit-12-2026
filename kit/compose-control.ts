// What the kit does when a hidden test asks, for a group 3 build running as Compose (task #139): the requests of
// control.ts, carried out with Docker on the system's containers. Every container a request names must be one of the
// system's copies of `server`. Loads run inside the copy with `docker exec`, so Linux counts them in the copy's own
// cgroup, as R63 measures it, and they end by themselves.
import { exec } from "../lib/exec.ts";
import type { ExecResult } from "../lib/types.ts";
import { type ComposeSystem, type Copy, SERVER_LIMITS } from "./compose.ts";
import type { ControlAnswer, ControlRequest } from "./control.ts";

/** About 1.7 GB, which with the server's own use puts a 2 GB copy above R64's 0.8 and keeps it under the limit. */
const MEMORY_LOAD_MB = 27 * 64;

const docker = (args: string[], timeoutMs = 120_000): Promise<ExecResult> => exec("docker", args, { timeoutMs });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function must(args: string[], what: string, timeoutMs?: number): Promise<ExecResult> {
	const r = await docker(args, timeoutMs);
	if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
	return r;
}

/** The busy loop and the memory load, as `node -e` programs that end after `ms`. */
export function loadProgram(kind: "cpu" | "memory", ms: number): string {
	if (kind === "cpu") return `const end=Date.now()+${ms};while(Date.now()<end){}`;
	return `const keep=[];for(let i=0;i<${MEMORY_LOAD_MB / 64};i++)keep.push(Buffer.alloc(64*1024*1024,1));setTimeout(()=>process.exit(0),${ms})`;
}

/**
 * Takes a system's containers away before a reset. The kit throws the system and its database away, so it kills them
 * first: a gentle stop took 12 seconds of each 17-second reset (task #182). A kill can fail, as on a paused copy, and
 * the removal then stops what is left.
 */
export async function removeSystem(compose: (args: string[], timeoutMs?: number) => Promise<ExecResult>): Promise<void> {
	await compose(["kill"], 60_000);
	const rm = await compose(["rm", "-s", "-f", "-v"], 5 * 60_000);
	if (rm.code !== 0) throw new Error(`removing the system failed: ${(rm.stderr || rm.stdout).trim().slice(-300)}`);
}

/** The SQL that counts client connections by address; the kit runs it with psql inside the db container. */
export const COUNT_SQL = "select client_addr, count(*) from pg_stat_activity where backend_type = 'client backend' and client_addr is not null group by 1";

/** The most connections any one copy held in one sample, from rows of `address|count` and each copy's addresses. */
export function perCopyMax(rows: string, addresses: Map<string, string>): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const line of rows.split("\n")) {
		const [addr, count] = line.trim().split("|");
		const host = addresses.get(addr);
		if (host && Number(count) > 0) counts[host] = (counts[host] ?? 0) + Number(count);
	}
	return counts;
}

export function composeControl(system: ComposeSystem): (request: ControlRequest) => Promise<ControlAnswer> {
	const find = async (name: string): Promise<Copy> => {
		const copy = (await system.copies()).find((c) => c.container === name || c.host === name);
		if (!copy) throw new Error(`${name} isn't a copy of this system`);
		return copy;
	};
	const ready = async (url: string, timeoutMs: number) => {
		const end = Date.now() + timeoutMs;
		while (Date.now() < end) {
			if ((await system.get(`${url}/health`)).status === 200) return true;
			await pause(200);
		}
		return false;
	};
	const addresses = async () => {
		const map = new Map<string, string>();
		for (const copy of await system.copies()) {
			const ips = (await docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", copy.container])).stdout.trim().split(/\s+/);
			for (const ip of ips) if (ip) map.set(ip, copy.host);
		}
		return map;
	};
	const countConnections = async (ms: number) => {
		const db = await system.dbContainer();
		const map = await addresses();
		const most: Record<string, number> = {};
		let samples = 0;
		const end = Date.now() + ms;
		do {
			const r = await docker(["exec", db, "sh", "-c", `psql -U "\${POSTGRES_USER:-postgres}" -d postgres -Atc "${COUNT_SQL}"`]);
			if (r.code === 0) {
				samples++;
				for (const [host, n] of Object.entries(perCopyMax(r.stdout, map))) most[host] = Math.max(most[host] ?? 0, n);
			}
			await pause(200);
		} while (Date.now() < end);
		if (samples === 0) throw new Error("psql in the db container never answered");
		return { perCopy: most, maxPerCopy: Math.max(0, ...Object.values(most)), samples };
	};
	/** Stops or kills copies at once. While a stop runs, it counts the times a copy's /health answered 200 more than
	 * 200 ms after SIGTERM (R46, R67), and says whether Docker had to kill a copy after its 10 seconds. */
	const stopAll = async (copies: Copy[], how: "stop" | "kill") => {
		const stopAt = Date.now();
		let okAfterTerm = 0;
		let stopping = true;
		const stops = Promise.all(copies.map((c) => (how === "kill" ? must(["kill", c.container], "docker kill") : must(["stop", "-t", "10", c.container], "docker stop", 60_000)))).finally(() => {
			stopping = false;
		});
		if (how === "stop")
			while (stopping) {
				await pause(50);
				if (Date.now() - stopAt <= 200) continue;
				for (const c of copies) if (stopping && (await system.get(`${c.url}/health`, 1000)).status === 200) okAfterTerm++;
			}
		await stops;
		const stopMs = Date.now() - stopAt;
		let forced = false;
		for (const c of copies) if (how === "stop" && (await docker(["inspect", "-f", "{{.State.ExitCode}}", c.container])).stdout.trim() === "137") forced = true;
		return { forced, stopMs, okAfterTerm };
	};
	const allReady = async (timeoutMs: number) => {
		if (!(await ready(system.proxyUrl, timeoutMs))) throw new Error("the proxy's /health didn't answer 200");
		for (const copy of await system.copies()) if (copy.state === "running" && !(await ready(copy.url, timeoutMs))) throw new Error(`${copy.container} didn't get ready`);
	};

	return async (request) => {
		const started = Date.now();
		switch (request.action) {
			case "copies":
				return { copies: await system.copies() };
			case "copy": {
				const copy = await find(request.copy);
				if (request.how === "stop" || request.how === "kill") return { ...(await stopAll([copy], request.how)), ms: Date.now() - started };
				if (request.how === "pause") await must(["pause", copy.container], "docker pause");
				else if (request.how === "unpause") await must(["unpause", copy.container], "docker unpause");
				else {
					await must(["start", copy.container], "docker start");
					if (!(await ready(copy.url, 120_000))) throw new Error(`${copy.container} didn't get ready after its start`);
				}
				return { ms: Date.now() - started };
			}
			case "add": {
				const before = await system.copies();
				const r = await system.compose(["up", "-d", "--no-build", "--no-recreate", "--no-deps", "--scale", `server=${before.length + 1}`, "server"], 5 * 60_000);
				if (r.code !== 0) throw new Error(`adding a copy failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
				const added = (await system.copies()).find((c) => !before.some((b) => b.container === c.container));
				if (!added) throw new Error("no new copy appeared");
				if (!(await ready(added.url, 120_000))) throw new Error(`${added.container} didn't get ready`);
				return { copy: added, ms: Date.now() - started };
			}
			case "load": {
				const copy = await find(request.copy);
				const runs = request.kind === "cpu" ? SERVER_LIMITS.cpus : 1;
				for (let i = 0; i < runs; i++) await must(["exec", "-d", copy.container, "node", "-e", loadProgram(request.kind, request.ms)], "docker exec");
				return { ms: Date.now() - started };
			}
			case "fresh": {
				await removeSystem(system.compose);
				const volumes = (await docker(["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${system.project}`])).stdout.split("\n").filter((v) => v.trim() !== "");
				if (volumes.length > 0) await must(["volume", "rm", "-f", ...volumes], "docker volume rm");
				const up = await system.compose(["up", "-d", "--no-build", "--wait", "--wait-timeout", "300", "--scale", `server=${request.copies}`], 8 * 60_000);
				if (up.code !== 0) throw new Error(`starting the system again failed: ${(up.stderr || up.stdout).trim().slice(-300)}`);
				await allReady(120_000);
				return { ms: Date.now() - started };
			}
			case "copyConnections":
				return await countConnections(request.ms);
			case "connections": {
				// Group 2's tests ask about one server's database; here each copy counts on its own (R49, R74).
				const counted = await countConnections(request.ms);
				return { max: counted.maxPerCopy, samples: counted.samples };
			}
			case "restart": {
				// Group 2's restart, of every copy at once: as a deploy that restarts the whole platform.
				const copies = (await system.copies()).filter((c) => c.state === "running");
				const { forced, stopMs, okAfterTerm } = await stopAll(copies, request.how);
				const startAt = Date.now();
				for (const c of copies) await must(["start", c.container], "docker start");
				await allReady(120_000);
				return { forced, stopMs, readyMs: Date.now() - startAt, okAfterTerm };
			}
		}
	};
}
