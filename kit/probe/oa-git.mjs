// node oa-git.mjs <repo-url> <nonce>: how git reaches GitHub from an OpenAI Agents API sandbox (harness trial, task
// #144). The sandbox's GITHUB_TOKEN holds a placeholder, which OpenAI's egress proxy swaps for the token on the way to
// github.com. The script pushes one commit, holding the nonce, to a branch per form:
// - probe-setup: through the git config that the session's setup commands wrote, as a run would push;
// - probe-bearer, probe-basic and probe-url: with each form given by hand and the global git config set aside.
// It also says whether /workspace holds a checkout of main, and whether npm and an address off the allowlist answer.
// It writes oa-git.json in the current folder and prints it on one line. The kit checks on GitHub which branches
// arrived. Nothing it writes holds the placeholder.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url, nonce] = process.argv.slice(2);
const token = process.env.GITHUB_TOKEN ?? "";
const hide = (text) => (token ? text.split(token).join("<GITHUB_TOKEN>") : text);
const tail = (text, n = 300) => (text.length > n ? `...${text.slice(-n)}` : text);
const run = (cmd, args, opts = {}) => {
	const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000, ...opts });
	return { code: r.status ?? -1, text: tail(hide(`${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim())) };
};
const out = { nonce, url, token: { set: token.length > 0, length: token.length }, setup: {}, pushes: {}, network: {} };

const header = run("git", ["config", "--global", "--get-all", "http.https://github.com/.extraheader"]);
const insteadOf = run("git", ["config", "--global", "--get-regexp", "^url\\..*\\.insteadof$"]);
out.setup.header = header.code === 0 ? (header.text.includes("<GITHUB_TOKEN>") ? "holds the placeholder" : header.text.includes("$GITHUB_TOKEN") ? "holds the text $GITHUB_TOKEN" : "set, without the placeholder") : "none";
out.setup.insteadOf = insteadOf.code === 0 ? (insteadOf.text.includes("<GITHUB_TOKEN>") ? "holds the placeholder" : "set, without the placeholder") : "none";
out.setup.workspace = run("git", ["-C", "/workspace", "rev-parse", "--abbrev-ref", "HEAD", "@{upstream}"]);
out.setup.identity = run("git", ["-C", "/workspace", "config", "user.email"]);

const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
const forms = {
	setup: { env: {}, config: [], remote: url },
	bearer: { env: { GIT_CONFIG_GLOBAL: "/dev/null" }, config: ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: bearer ${token}`], remote: url },
	basic: { env: { GIT_CONFIG_GLOBAL: "/dev/null" }, config: ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`], remote: url },
	url: { env: { GIT_CONFIG_GLOBAL: "/dev/null" }, config: [], remote: url.replace("https://", `https://x-access-token:${token}@`) },
};
for (const [name, form] of Object.entries(forms)) {
	const dir = mkdtempSync(join(tmpdir(), `oa-git-${name}-`));
	const env = { ...process.env, ...form.env, GIT_TERMINAL_PROMPT: "0" };
	const git = (...args) => run("git", ["-C", dir, "-c", "user.name=probe", "-c", "user.email=probe@localhost", ...form.config, ...args], { env });
	writeFileSync(join(dir, `probe-${name}.txt`), `${nonce}\n`);
	const steps = [git("init", "-q", "-b", `probe-${name}`), git("add", "."), git("commit", "-q", "-m", `probe ${name}`)];
	const push = git("push", "-q", form.remote, `HEAD:refs/heads/probe-${name}`);
	out.pushes[name] = { prepared: steps.every((s) => s.code === 0), code: push.code, text: push.text };
}

out.network.npm = run("npm", ["view", "react", "version"], { timeout: 60_000 });
try {
	const r = await fetch("https://example.com/", { signal: AbortSignal.timeout(20_000) });
	out.network.offList = `answered ${r.status}`;
} catch (error) {
	out.network.offList = `refused: ${tail(String(error?.cause ?? error), 160)}`;
}

writeFileSync("oa-git.json", `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out));
