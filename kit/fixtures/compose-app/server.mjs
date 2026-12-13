// R63's /health from the container's cgroup files, and three connections to Postgres held open, so the kit can count
// them. FIXTURE_EXIT=1 makes it exit at once, for the kit's test of a server that never gets ready.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, hostname } from "node:os";
import pg from "pg";

if (process.env.FIXTURE_EXIT === "1") process.exit(3);
const read = (name) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8").trim();
const cpus = () => {
	const [quota, period] = read("cpu.max").split(" ");
	return quota === "max" ? availableParallelism() : Number(quota) / Number(period);
};
const usage = () => Number(/usage_usec (\d+)/.exec(read("cpu.stat"))[1]);
const samples = [];
setInterval(() => {
	samples.push({ at: Date.now(), usec: usage() });
	while (samples.length > 6) samples.shift();
}, 1000);
const cpu = () => {
	if (samples.length < 2) return 0;
	const a = samples[0];
	const b = samples[samples.length - 1];
	return (b.usec - a.usec) / 1000 / (b.at - a.at) / cpus();
};
const memory = () => {
	const max = read("memory.max");
	return max === "max" ? 0 : Number(read("memory.current")) / Number(max);
};
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const held = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
let stopping = false;
const server = createServer((req, res) => {
	if (req.url.split("?")[0] === "/health") {
		res.statusCode = stopping ? 503 : 200;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ ok: !stopping, copy: hostname(), cpu: Math.round(cpu() * 100) / 100, memory: Math.round(memory() * 100) / 100, tables: 0 }));
		return;
	}
	res.statusCode = 404;
	res.end();
}).listen(3000);
process.on("SIGTERM", () => {
	stopping = true;
	setTimeout(() => {
		for (const client of held) client.release();
		server.close();
		pool.end().then(() => process.exit(0));
	}, 1000);
});
