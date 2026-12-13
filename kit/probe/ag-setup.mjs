// The kit's setup for a new Antigravity environment (task #167; design 2026-12-12, section 6). Every earlier run
// started with Postgres 16, Chromium's system libraries and pnpm ready, and Google's environments have no setup
// commands, so the kit's own turn runs this script with the sandbox's Node: node /opt/kit/setup.mjs.
//
// The probe of 2026-12-12 found a gVisor sandbox whose root has no capabilities: dpkg can't set a file's owner, so
// apt-get install fails, and /etc/passwd is mounted read-only, so no user can be added and Postgres, which refuses
// root, can't run as a second user. So this script:
// - installs Postgres 16.16's server programs from npm, as oa-2's environment did, and psql 16 from Ubuntu's packages,
//   unpacked with tar instead of dpkg;
// - unpacks nss_wrapper the same way, and writes /usr/local/bin/as-postgres, which runs a command in a user namespace
//   as uid 65534, named postgres through nss_wrapper. Root's files look like that user's own there;
// - installs pnpm, checks that Chromium's libraries are there (the image has Google Chrome, and Playwright's Chromium
//   ran without more), fetches the repository's full history through Google's proxy, and gives commits the identity a
//   plain run's have;
// - checks that Postgres starts through the wrapper and answers select 1, then stops it.
// It keeps a copy of itself in /workspace/.git/kit/setup.mjs: a restore from Google's snapshot after 15 idle minutes
// empties /opt and /tmp and keeps /workspace (second probe, 2026-12-12), so the kit runs the copy to set the
// environment up again after a long gap.
// It writes /workspace/.git/kit/setup-done.json last, with the stamp the kit gave it as its argument, which the kit reads through the files API: that API reaches only
// /workspace, and git doesn't list files inside .git.
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";

const DONE = "/workspace/.git/kit/setup-done.json";
const KEPT = "/workspace/.git/kit/setup.mjs";
const NSS = "/opt/kit/nss";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const errors = [];

const sh = (command) =>
	execSync(command, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20 * 60_000, env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } }).trim();
const tryOut = (command) => {
	try {
		return sh(command) || null;
	} catch {
		return null;
	}
};
const step = (name, run) => {
	try {
		run();
		return true;
	} catch (error) {
		errors.push(`${name}: ${String(error.stderr || error.message).trim().slice(-400)}`);
		return false;
	}
};
/** Ubuntu's packages, downloaded and unpacked into `into` without dpkg, which can't set owners here. */
const unpack = (packages, into) => {
	const dir = mkdtempSync("/tmp/kit-debs-");
	sh(`cd ${dir} && apt-get download -qq ${packages.join(" ")}`);
	sh(`mkdir -p ${into} && for d in ${dir}/*.deb; do dpkg-deb --fsys-tarfile "$d" | tar -x --no-same-owner -C ${into}; done`);
};

step("apt-get update", () => sh("apt-get update -qq"));
step("postgres 16", () => {
	sh(`npm install -g --silent @embedded-postgres/linux-${arch}@16.16.0-beta.19`);
	sh(`ln -sf "$(npm root -g)"/@embedded-postgres/linux-${arch}/native/bin/* /usr/local/bin/`);
});
step("psql", () => {
	unpack(["postgresql-client-16", "libpq5"], "/");
	sh("ln -sf /usr/lib/postgresql/16/bin/psql /usr/local/bin/psql");
});
const wrapper = step("as-postgres", () => {
	unpack(["libnss-wrapper"], NSS);
	const so = sh(`find ${NSS} -name 'libnss_wrapper.so*' | head -1`);
	if (!so) throw new Error("no libnss_wrapper.so in the package");
	writeFileSync(`${NSS}/passwd`, "root:x:0:0:root:/root:/bin/bash\npostgres:x:65534:65534:PostgreSQL:/tmp:/bin/sh\n");
	writeFileSync(`${NSS}/group`, "root:x:0:\npostgres:x:65534:\n");
	writeFileSync(
		"/usr/local/bin/as-postgres",
		`#!/bin/sh\n# Runs a command as the user postgres (uid 65534) in a user namespace: the sandbox's root can't switch users.\nexec unshare --user env LD_PRELOAD=${so} NSS_WRAPPER_PASSWD=${NSS}/passwd NSS_WRAPPER_GROUP=${NSS}/group "$@"\n`,
		{ mode: 0o755 },
	);
});
step("pnpm", () => sh("npm install -g --silent pnpm@10.33.0"));
const libs = ["libnss3", "libgbm", "libasound", "libatk-1.0", "libxkbcommon", "libcups"];
const chromiumDeps = step("chromium libraries", () => {
	const found = sh("ldconfig -p");
	const missing = libs.filter((lib) => !found.includes(`${lib}.so`));
	if (missing.length > 0) throw new Error(`missing: ${missing.join(", ")}`);
});
const history = step("full history", () => {
	if (sh("git -C /workspace rev-parse --is-shallow-repository") === "true") sh("git -C /workspace fetch -q --unshallow origin");
});
const identity = step("git identity", () => {
	sh("git -C /workspace config user.name agent");
	sh("git -C /workspace config user.email agent@localhost");
});
const answered =
	wrapper &&
	step("postgres check", () => {
		const data = mkdtempSync("/tmp/kit-pg-check-");
		sh(`as-postgres initdb -D ${data}/data -U postgres --auth=trust -E UTF8`);
		try {
			sh(`as-postgres pg_ctl -D ${data}/data -o "-k ${data} -c listen_addresses=127.0.0.1 -p 54331" -l ${data}/log -w -t 60 start`);
			const one = sh(`psql "postgresql://postgres@127.0.0.1:54331/postgres" -tAc "select 1"`);
			if (one !== "1") throw new Error(`select 1 gave ${one}`);
		} finally {
			tryOut(`as-postgres pg_ctl -D ${data}/data -m fast stop`);
			tryOut(`rm -rf ${data}`);
		}
	});

mkdirSync("/workspace/.git/kit", { recursive: true });
const kept = step("kept copy", () => {
	if (fileURLToPath(import.meta.url) !== KEPT) copyFileSync(fileURLToPath(import.meta.url), KEPT);
});
const postgres = tryOut("postgres --version");
const pnpm = tryOut("pnpm --version");
const ok = Boolean(postgres && /\b16\./.test(postgres) && answered && pnpm && chromiumDeps && history && identity && kept);
const done = { ok, postgres, pnpm, chromiumDeps, user: userInfo().username, arch, errors, stamp: process.argv[2] ?? null };
writeFileSync(DONE, `${JSON.stringify(done, null, 2)}\n`);
console.log(`setup ${ok ? "ok" : "failed"}: postgres ${postgres ?? "missing"}${answered ? " answered" : ""}, pnpm ${pnpm ?? "missing"}, chromium libraries ${chromiumDeps ? "there" : "missing"}${errors.length ? `; ${errors.length} errors` : ""}`);
