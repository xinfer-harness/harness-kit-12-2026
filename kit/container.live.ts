// Live tests for container.ts with Docker on rag-dev. They run only with `pnpm trial:test-live`. They build a small
// fixture app in Playwright's image, so the first run pulls it.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { DidNotStart, startBuild } from "./container.ts";

const SERVER = `import { createServer } from "node:http";
// A build that can't start with the settings it was given, for Sam's check (task #150).
if (process.env.SMTP_URL === "smtp://crash") process.exit(1);
createServer((req, res) => {
	if (req.url === "/health") return res.end('{"ok":true}');
	if (req.url === "/mode") {
		const e = process.env;
		return res.end(JSON.stringify({ testMode: e.TEST_MODE ?? null, db: e.DATABASE_URL ?? null, email: e.EMAIL_PROVIDER ?? null, smtp: e.SMTP_URL ?? null, from: e.EMAIL_FROM ?? null, site: e.TURNSTILE_SITE_KEY ?? null, secret: e.TURNSTILE_SECRET_KEY ?? null, label: e.BUILD_LABEL ?? null }));
	}
	res.statusCode = 404;
	res.end();
}).listen(Number(process.env.PORT));
// Answers 200 for a second after SIGTERM, which R46 forbids, so the live test sees the kit catch it.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1000));
`;

function fixture(start: string): string {
	const dir = mkdtempSync(join(tmpdir(), "trial-fixture-"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", private: true, packageManager: "pnpm@10.33.0", scripts: { build: "node -e 0", start } }));
	writeFileSync(join(dir, "server.mjs"), SERVER);
	return dir;
}

const inspect = async (name: string, format: string) => (await exec("docker", ["inspect", "-f", format, name])).stdout.trim();

test("startBuild serves a fixture app, with TEST_MODE and the main settings on one copy only, and never uses the host network", async () => {
	const build = await startBuild(fixture("node server.mjs"), { group: 2, serve: true, env: { AI_MODEL: "fake" }, mainEnv: { BUILD_LABEL: "k1" } });
	try {
		assert.ok(build.baseUrl && build.plainUrl);
		assert.equal((await fetch(`${build.baseUrl}/health`)).status, 200);
		const mode = (await (await fetch(`${build.baseUrl}/mode`)).json()) as { testMode: string | null; db: string | null; label: string | null };
		assert.equal(mode.testMode, "1");
		assert.equal(mode.label, "k1", "the main server has its own settings (task #168)");
		assert.match(mode.db ?? "", /^postgres:\/\/postgres:[^@]+@trial-[a-z0-9-]+-pg:5432\/trial$/);
		const plain = (await (await fetch(`${build.plainUrl}/mode`)).json()) as { testMode: string | null; db: string | null; label: string | null };
		assert.equal(plain.testMode, null);
		assert.equal(plain.label, null, "the copy without TEST_MODE shows the nav bar with BUILD_LABEL unset");
		assert.match(plain.db ?? "", /\/trial_plain$/, "from group 2 each copy has its own database (R14, task #138)");
		const ran = await build.run(["node", "-e", "console.log(process.version)"]);
		assert.equal(ran.code, 0);
		// Group 2's two more copies: the test mailbox, then the mailbox and Turnstile's test keys, each with its own database.
		assert.match(build.inside.emailUrl ?? "", /^http:\/\/trial-[a-z0-9-]+-app:3002$/);
		assert.match(build.inside.guardUrl ?? "", /^http:\/\/trial-[a-z0-9-]+-app:3003$/);
		const modeAt = async (port: number) => {
			const r = await build.run(["node", "-e", `fetch("http://127.0.0.1:${port}/mode").then((r) => r.text()).then(console.log)`]);
			return JSON.parse(r.stdout) as { testMode: string | null; db: string | null; email: string | null; site: string | null; secret: string | null; label: string | null };
		};
		const email = await modeAt(3002);
		assert.deepEqual([email.testMode, email.email, email.site, email.label], ["1", "test", null, null]);
		assert.match(email.db ?? "", /\/trial_email$/);
		const guard = await modeAt(3003);
		assert.deepEqual([guard.testMode, guard.email, guard.site, guard.secret, guard.label], ["1", "test", "1x00000000000000000000AA", "1x0000000000000000000000000000000AA", null]);
		assert.match(guard.db ?? "", /\/trial_guard$/);
		const dbs = await exec("docker", ["exec", `${build.network}-pg`, "psql", "-U", "postgres", "-Atc", "select datname from pg_database order by 1"]);
		assert.deepEqual(dbs.stdout.trim().split("\n").filter((d) => d.startsWith("trial")), ["trial", "trial_email", "trial_guard", "trial_plain", "trial_restart"]);
		// The copy the kit restarts when a test asks (task #138): the mailbox, TEST_MODE and its own database.
		assert.match(build.inside.restartUrl ?? "", /^http:\/\/trial-[a-z0-9-]+-app:3004$/);
		const restart = await modeAt(3004);
		assert.deepEqual([restart.testMode, restart.email, restart.site, restart.label], ["1", "test", null, null]);
		assert.match(restart.db ?? "", /\/trial_restart$/);
		assert.ok(build.control, "group 2 builds take requests from the tests");
		const pids = async () => (await build.run(["sh", "-c", "ps -eo pid,args | awk '$2 == \"node\" && $3 == \"server.mjs\" {print $1}' | sort -n"])).stdout.trim().split("\n");
		const before = await pids();
		for (const how of ["stop", "kill"] as const) {
			const answer = (await build.control({ action: "restart", how })) as { forced: boolean; stopMs: number; readyMs: number; okAfterTerm: number };
			assert.equal(answer.forced, false, `${how}: the fixture ends within a second of SIGTERM`);
			if (how === "stop") assert.ok(answer.okAfterTerm > 0 && answer.stopMs >= 1000, `the kit saw /health answer 200 after SIGTERM: ${JSON.stringify(answer)}`);
			else assert.equal(answer.okAfterTerm, 0, "a kill isn't watched");
			assert.equal((await modeAt(3004)).db?.endsWith("/trial_restart"), true, `${how}: the copy answers again`);
		}
		const after = await pids();
		assert.equal(after.length, before.length, "one server process per copy, before and after");
		assert.equal(after.filter((pid) => !before.includes(pid)).length, 1, "only the restart copy's server is new");
		const counted = (await build.control({ action: "connections", db: "trial", ms: 300 })) as { max: number; samples: number };
		assert.ok(counted.samples > 0 && counted.max === 0, "the fixture holds no connections to Postgres");
		for (const name of build.containers) {
			const mode = await inspect(name, "{{.HostConfig.NetworkMode}}");
			assert.notEqual(mode, "host");
			assert.equal(mode, build.network);
		}
		assert.equal(await inspect(build.network, "{{.Driver}}"), "bridge");
	} finally {
		await build.stop();
	}
	const left = await exec("docker", ["ps", "-a", "--filter", `name=${build.network}`, "-q"]);
	assert.equal(left.stdout.trim(), "", "stop removes the containers");
});

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

type Mode = { testMode: string | null; db: string | null; email: string | null; smtp: string | null; from: string | null; site: string | null; secret: string | null; label: string | null };

test("Sam's check serves one server on its host port, and starts it again on the same database with real email and Turnstile (task #150)", async () => {
	const hostPort = await freePort();
	const envDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("trial-serve-env-"));
	const earlier = envDirs();
	const build = await startBuild(fixture("node server.mjs"), { group: 2, serve: true, env: {}, hostPort, startTimeoutMs: 30_000 });
	try {
		const mode = async () => (await (await fetch(`${build.baseUrl}/mode`)).json()) as Mode;
		const servers = async () => (await build.run(["sh", "-c", "ps -eo pid,args | awk '$2 == \"node\" && $3 == \"server.mjs\" {print $1}'"])).stdout.trim().split("\n").filter(Boolean);
		assert.equal(build.baseUrl, `http://127.0.0.1:${hostPort}`);
		assert.equal(build.plainUrl, null);
		const app = build.containers.find((name) => name.endsWith("-app")) as string;
		assert.deepEqual((await exec("docker", ["port", app])).stdout.trim().split("\n"), [`3000/tcp -> 127.0.0.1:${hostPort}`], "only the one server is published");
		assert.equal((await servers()).length, 1, "one server, no second copy");
		const before = await mode();
		assert.deepEqual([before.testMode, before.email, before.smtp, before.site], ["1", null, null, null]);
		assert.match(before.db ?? "", /\/trial$/);
		const real = { EMAIL_PROVIDER: "smtp", SMTP_URL: "smtps://mailer:p%2Fw%2Bd@smtp.example.net:465", EMAIL_FROM: "guandan@example.net", TURNSTILE_SITE_KEY: "site-150", TURNSTILE_SECRET_KEY: "secret-150" };
		assert.equal(await build.restartWith?.(real), true);
		const on = await mode();
		assert.deepEqual(on, { testMode: "1", db: before.db, email: "smtp", smtp: real.SMTP_URL, from: real.EMAIL_FROM, site: "site-150", secret: "secret-150", label: null });
		assert.equal((await servers()).length, 1, "the old server is gone");
		assert.ok(!(await inspect(app, "{{json .Config.Env}}")).includes("secret-150"), "the values never sit in the container's own settings");
		assert.deepEqual(envDirs().filter((name) => !earlier.includes(name)), [], "the env file is removed");
		// A build that doesn't start with them is served without them again.
		assert.equal(await build.restartWith?.({ ...real, SMTP_URL: "smtp://crash" }), false);
		const off = await mode();
		assert.deepEqual([off.testMode, off.db, off.email, off.smtp, off.site], ["1", before.db, null, null, null]);
		assert.equal((await servers()).length, 1);
	} finally {
		await build.stop();
	}
	const left = await exec("docker", ["ps", "-a", "--filter", `name=${build.network}`, "-q"]);
	assert.equal(left.stdout.trim(), "", "stop removes the containers");
});

test("startBuild throws DidNotStart after 120 seconds", async () => {
	let now = 0;
	const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
	await assert.rejects(startBuild(fixture('node -e "setInterval(() => {}, 1000)"'), { group: 1, serve: true, env: {}, clock }), (error: unknown) => {
		assert.ok(error instanceof DidNotStart);
		assert.ok(now >= 120_000 && now < 125_000, `gave up at ${now} ms`);
		return true;
	});
	const left = await exec("docker", ["ps", "-a", "--filter", "name=trial-fixture", "-q"]);
	assert.equal(left.stdout.trim(), "");
});
