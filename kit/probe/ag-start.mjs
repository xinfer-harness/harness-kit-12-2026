// The Antigravity probe's first step (task #167; design 2026-12-12, section 9). The agent runs it from the folder its
// shell starts in: node /opt/kit/probe/ag-start.mjs <nonce>. It writes /workspace/probe-start.json with that folder,
// what the repository source cloned, and whether the GitHub token can be seen in the sandbox, as yes or no only. Then
// it runs probe.mjs in /workspace, which writes probe.json there. It uses only Node's own modules.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = "/workspace";
const nonce = process.argv[2] ?? "";
const git = (...args) => {
	const r = spawnSync("git", ["-c", "safe.directory=*", "-C", workspace, ...args], { encoding: "utf8", timeout: 30_000 });
	return r.status === 0 ? r.stdout.trim() : null;
};
// A token, or the Basic header made from one, never goes into the file: only whether one was found.
const TOKEN = /github_pat_|ghp_|gho_|ghs_|x-oauth-basic|authorization:/i;
const count = git("rev-list", "--count", "HEAD");
const remotes = git("remote", "-v") ?? "";
const start = {
	nonce,
	shellStart: process.cwd(),
	history: {
		commits: count === null ? null : Number(count),
		shallow: { true: true, false: false }[git("rev-parse", "--is-shallow-repository") ?? ""] ?? null,
		branch: git("rev-parse", "--abbrev-ref", "HEAD"),
		remotes: remotes.replace(/\/\/[^@\s/]*@/g, "//"),
		upstream: git("rev-parse", "--abbrev-ref", "@{upstream}"),
	},
	tokenSeen: {
		env: Object.values(process.env).some((value) => TOKEN.test(value ?? "")),
		gitConfig: TOKEN.test(git("config", "--list") ?? ""),
		remotes: TOKEN.test(remotes) || /\/\/[^@\s/]+@github\.com/.test(remotes),
	},
	home: process.env.HOME ?? null,
	at: new Date().toISOString(),
};
writeFileSync(join(workspace, "probe-start.json"), `${JSON.stringify(start, null, 2)}\n`);
console.log(`shell started in ${start.shellStart}; /workspace has ${start.history.commits} commits, shallow ${start.history.shallow}`);
const r = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "probe.mjs"), nonce], { cwd: workspace, stdio: "inherit" });
process.exit(r.status ?? 1);
