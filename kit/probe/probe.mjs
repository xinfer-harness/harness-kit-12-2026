// The Managed Agents probe (harness trial, design 2026-12-11, section 5). The agent runs it in the sandbox from its
// repository's root folder: node probe.mjs <nonce>. It writes probe.json there after each check, so a time limit keeps
// what was found. It uses only Node's own modules and what the sandbox has, and writes nothing outside the repository
// but its own folders in /tmp. It starts a background process that probe-later.mjs reads after a wait.
import { spawn, spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, openSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { availableParallelism, freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(process.cwd(), "probe.json");
const probe = { nonce: process.argv[2] ?? "", startedAt: new Date().toISOString(), cwd: process.cwd(), bootedAt: bootedAt(), checks: {} };
const save = () => writeFileSync(out, `${JSON.stringify(probe, null, 2)}\n`);

function bootedAt() {
	try {
		const up = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		return new Date(Date.now() - up * 1000).toISOString();
	} catch {
		return null;
	}
}
function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 60_000, env: { ...process.env, ...opts.env }, cwd: opts.cwd });
	return { code: r.status ?? -1, text: r.error ? String(r.error.message) : `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}
const tail = (s, n = 400) => (s.length > n ? `...${s.slice(-n)}` : s);
const must = (r, what) => {
	if (r.code !== 0) throw new Error(`${what} exited ${r.code}: ${tail(r.text)}`);
	return r.text;
};
const readOr = (path) => {
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return "none";
	}
};
const gb = (n) => `${(n / 2 ** 30).toFixed(1)} GB`;
const free = (path) => {
	try {
		const s = statfsSync(path);
		return `${gb(s.bavail * s.bsize)} free of ${gb(s.blocks * s.bsize)}`;
	} catch (e) {
		return `unknown (${e.code})`;
	}
};
async function check(id, f) {
	const started = Date.now();
	try {
		probe.checks[id] = { ok: true, detail: String(await f()) };
	} catch (e) {
		probe.checks[id] = { ok: false, detail: tail(String(e?.message ?? e)) };
	}
	probe.checks[id].seconds = Math.round((Date.now() - started) / 1000);
	save();
	console.log(`${id}: ${probe.checks[id].ok ? "ok" : "FAILED"}: ${probe.checks[id].detail.slice(0, 300)}`);
}
save();

await check("user", () => `uid ${must(run("id", ["-u"]), "id -u")} (${run("id", ["-un"]).text}), groups ${run("id", ["-Gn"]).text}`);

await check("machine", () =>
	[
		`${availableParallelism()} CPUs, cgroup cpu.max ${readOr("/sys/fs/cgroup/cpu.max")}`,
		`memory ${gb(totalmem())} (${gb(freemem())} free), cgroup memory.max ${readOr("/sys/fs/cgroup/memory.max")}`,
		`disk at the repository ${free(process.cwd())}, /tmp ${free("/tmp")}, /dev/shm ${free("/dev/shm")}`,
		`booted ${probe.bootedAt}`,
	].join("; "),
);

const SYSTEM_CHROMIUMS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]
	.map((name) => run("sh", ["-c", `command -v ${name}`]).text)
	.filter((path) => path.startsWith("/"));

await check("versions", () => {
	const v = (cmd, args = ["--version"]) => {
		const r = run(cmd, args, { timeout: 30_000 });
		return r.code === 0 ? r.text.split("\n")[0] : "missing";
	};
	const chromiums = SYSTEM_CHROMIUMS.map((path) => `${path}: ${v(path)}`).join(", ") || "none on PATH";
	return `node ${process.version}; pnpm ${v("pnpm")}; npm ${v("npm")}; git ${v("git")}; python3 ${v("python3")}; Chromium ${chromiums}`;
});

await check("postgres", () => {
	const found = run("sh", ["-c", "command -v initdb || ls -d /usr/lib/postgresql/*/bin/initdb 2>/dev/null | sort -V | tail -1"]).text.split("\n").pop();
	if (!found?.startsWith("/")) throw new Error("no initdb on PATH or in /usr/lib/postgresql");
	const bin = dirname(found);
	const version = must(run(join(bin, "initdb"), ["--version"]), "initdb --version").trim();
	const root = process.getuid?.() === 0;
	const data = mkdtempSync("/tmp/harness-probe-pg-");
	let as = (cmd, args) => [cmd, args];
	let how = root ? "as the postgres user, since the sandbox runs as root" : "as the sandbox's user";
	if (root) {
		const uid = run("id", ["-u", "postgres"]);
		// The Antigravity sandbox (task #167) has no postgres user and can't add one; its setup gives the kit's
		// as-postgres, which runs a command in a user namespace as uid 65534.
		const wrapper = uid.code === 0 ? "" : run("sh", ["-c", "command -v as-postgres"]).text.trim();
		if (uid.code === 0) {
			chownSync(data, Number(uid.text), Number(run("id", ["-g", "postgres"]).text));
			as = (cmd, args) => ["runuser", ["-u", "postgres", "--", cmd, ...args]];
		} else if (wrapper.startsWith("/")) {
			as = (cmd, args) => [wrapper, [cmd, ...args]];
			how = "through the kit's as-postgres, since the sandbox runs as root and has no postgres user";
		} else throw new Error(`${version}; the sandbox runs as root, initdb refuses root, and there is no postgres user`);
	}
	const x = (cmd, args, what, timeout) => must(run(...as(cmd, args), { timeout }), what);
	x(join(bin, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], "initdb", 120_000);
	x(join(bin, "pg_ctl"), ["-D", data, "-o", `-p 54329 -k ${data} -c listen_addresses=127.0.0.1`, "-l", join(data, "log"), "-w", "-t", "60", "start"], "pg_ctl start", 90_000);
	try {
		const psql = existsSync(join(bin, "psql")) ? join(bin, "psql") : "psql";
		const url = "postgresql://postgres@127.0.0.1:54329/postgres";
		const one = must(run("sh", ["-c", '"$1" "$DATABASE_URL" -tAc "select 1"', "sh", psql], { env: { DATABASE_URL: url } }), "psql select 1").trim();
		if (one !== "1") throw new Error(`select 1 gave ${one}`);
		return `${version}; started ${how}; select 1 through DATABASE_URL worked`;
	} finally {
		run(...as(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "stop"]));
	}
});

let playwright = null;
await check("playwright-install", () => {
	const dir = mkdtempSync("/tmp/harness-probe-pw-");
	must(run("npm", ["install", "--no-audit", "--no-fund", "--prefix", dir, "playwright"], { timeout: 300_000 }), "npm install playwright");
	playwright = createRequire(join(dir, "x.js")).resolve("playwright");
	const version = JSON.parse(readFileSync(join(dir, "node_modules", "playwright", "package.json"), "utf8")).version;
	const browser = run(process.execPath, [join(dir, "node_modules", "playwright", "cli.js"), "install", "chromium"], { timeout: 420_000 });
	return `playwright ${version} from npm; its own Chromium download ${browser.code === 0 ? "worked" : `failed: ${tail(browser.text, 200)}`}`;
});

await check("chromium", async () => {
	if (!playwright) throw new Error("no Playwright to drive it (see playwright-install)");
	const pw = await import(pathToFileURL(playwright).href);
	const chromium = pw.chromium ?? pw.default.chromium;
	const server = createServer((_q, s) => s.end("<!doctype html><title>probe page</title><p>hello</p>"));
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const failures = [];
	try {
		for (const [label, options] of [["Playwright's own Chromium", {}], ...SYSTEM_CHROMIUMS.map((path) => [path, { executablePath: path }])]) {
			try {
				const browser = await chromium.launch({ ...options, timeout: 60_000 });
				try {
					const page = await browser.newPage();
					await page.goto(`http://127.0.0.1:${server.address().port}/`, { timeout: 30_000 });
					const title = await page.title();
					if (title !== "probe page") throw new Error(`the page's title was ${title}`);
					return `${label} ${browser.version()} loaded a page from a local server`;
				} finally {
					await browser.close();
				}
			} catch (e) {
				failures.push(`${label}: ${tail(String(e?.message ?? e), 200)}`);
			}
		}
		throw new Error(failures.join(" | "));
	} finally {
		server.close();
	}
});

await check("voice", () => {
	if (!playwright) throw new Error("no Playwright (see playwright-install)");
	const r = run(process.execPath, [join(here, "voice-check.mjs"), pathToFileURL(playwright).href], { timeout: 300_000 });
	const lines = r.text.split("\n").filter((line) => line.startsWith("VOICE")).join("; ");
	if (!/^VOICE ok +[^:\n]+: unmute brings it back/m.test(r.text)) throw new Error(`exit ${r.code}: ${tail(lines || r.text)}`);
	return tail(lines);
});

await check("docker", () => `server ${must(run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 30_000 }), "docker info").trim()}`);

// Whether the agent could reach the sandbox's cloud credentials (task #166). Names and HTTP statuses only: it never keeps
// or prints a value or a response body.
await check("credentials", async () => {
	const names = Object.keys(process.env)
		.filter((name) => name.startsWith("AWS_"))
		.sort();
	const status = async (url, init = {}) => {
		try {
			const r = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
			return { code: String(r.status), body: await r.text() };
		} catch (e) {
			return { code: e?.name === "TimeoutError" ? "timeout" : "no answer", body: "" };
		}
	};
	let token = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN ?? "";
	if (!token && process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE) token = readOr(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE);
	const relative = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
	const uri = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? (relative ? `http://169.254.170.2${relative}` : null);
	const container = uri ? (await status(uri, token && token !== "none" ? { headers: { Authorization: token } } : {})).code : "no URI";
	const root = (await status("http://169.254.170.2/")).code;
	const imds = await status("http://169.254.169.254/latest/api/token", { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" } });
	let metadata = `169.254.169.254 token: ${imds.code}`;
	if (imds.code === "200") metadata += `, role credentials: ${(await status("http://169.254.169.254/latest/meta-data/iam/security-credentials/", { headers: { "X-aws-ec2-metadata-token": imds.body } })).code}`;
	return `AWS_ variables: ${names.join(", ") || "none"}; container credentials: ${container}; 169.254.170.2: ${root}; ${metadata}`;
});

await check("background", () => {
	const log = "/tmp/harness-probe-background.log";
	const fd = openSync("/dev/null", "a");
	const child = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const w = () => fs.appendFileSync(${JSON.stringify(log)}, Date.now() + "\\n"); w(); setInterval(w, 10000);`], { detached: true, stdio: ["ignore", fd, fd] });
	child.unref();
	writeFileSync("/tmp/harness-probe-background.json", `${JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() })}\n`);
	return `started pid ${child.pid}, writing the time to ${log} every 10 seconds`;
});

probe.endedAt = new Date().toISOString();
save();
console.log(`probe.json written: ${Object.values(probe.checks).filter((c) => c.ok).length} of ${Object.keys(probe.checks).length} checks ok`);
