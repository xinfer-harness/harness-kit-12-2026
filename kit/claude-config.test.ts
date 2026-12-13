// Tests for claude-config.ts: the Claude Code config folder a plain run gets, and the environment its process gets.
// A temporary folder stands in for the home folder and the run folder.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentEnv, claudeArgs, makeRunTemp, writeClaudeConfig } from "./claude-config.ts";

const made: string[] = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A fake home with Sam's Claude config folder, a projects folder and a run folder. */
function setup() {
	const root = mkdtempSync(join(tmpdir(), "claude-config-"));
	made.push(root);
	const home = join(root, "home");
	const claudeDir = join(home, ".claude");
	mkdirSync(join(claudeDir, "plugins"), { recursive: true });
	writeFileSync(join(claudeDir, ".credentials.json"), '{"token":"stand-in"}');
	writeFileSync(join(claudeDir, "CLAUDE.md"), "Sam's rules");
	for (const repo of ["ai-native", "rag-chatbot", "harness-runs"]) mkdirSync(join(home, "projects", repo), { recursive: true });
	const runDir = join(home, "projects", "harness-runs", "plain-claude-code", "cc-1");
	mkdirSync(runDir, { recursive: true });
	return { home, runDir };
}

type Settings = {
	permissions: { defaultMode: string; allow: string[]; deny: string[] };
	sandbox: {
		credentials: { envVars: { name: string; mode: string }[] };
		enabled: boolean;
		failIfUnavailable: boolean;
		autoAllowBashIfSandboxed: boolean;
		allowUnsandboxedCommands: boolean;
		filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
		network: { allowedDomains: string[]; allowLocalBinding: boolean };
	};
};

function settingsOf(configDir: string): Settings {
	return JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
}

test("writes only settings, and no login file", () => {
	const { home, runDir } = setup();
	const configDir = writeClaudeConfig(runDir, { home });
	assert.equal(configDir, join(runDir, "config"));
	assert.deepEqual(readdirSync(configDir).sort(), ["settings.json"]);
});

test("settings deny reads of ai-native and secrets", () => {
	const { home, runDir } = setup();
	const { permissions } = settingsOf(writeClaudeConfig(runDir, { home }));
	for (const tool of ["Read", "Edit"]) {
		for (const path of [
			`//${home.slice(1)}/projects/ai-native/**`,
			`//${home.slice(1)}/projects/ai-native-wt/**`,
			`//${home.slice(1)}/projects/ai-native-daily/**`,
			`//${home.slice(1)}/projects/harness-kit/**`,
			`//${home.slice(1)}/projects/harness-kit-wt/**`,
			`//${home.slice(1)}/projects/rag-chatbot/**`,
			`//${home.slice(1)}/.ssh/**`,
			`//${home.slice(1)}/.aws/**`,
			`//${home.slice(1)}/.config/**`,
			`//${home.slice(1)}/.claude/**`,
			"**/.env",
			`//${runDir.slice(1)}/config/**`,
		]) {
			assert.ok(permissions.deny.includes(`${tool}(${path})`), `missing deny ${tool}(${path})`);
		}
	}
	// The run's own folder is never denied, or the agent couldn't read its own repository.
	const repoFile = `/${runDir}/repo/src/index.ts`;
	const covers = (rule: string) => {
		const path = rule.replace(/^(Read|Edit)\(/, "").replace(/\)$/, "");
		return path.startsWith("//") && repoFile.startsWith(path.replace(/\*\*$/, ""));
	};
	assert.ok(!permissions.deny.some(covers), "the run's repository must stay readable");
	// The shell's view: the whole home is unreadable except the run folder, and the run's config stays unreadable.
	const { filesystem } = settingsOf(join(runDir, "config")).sandbox;
	assert.ok(filesystem.denyRead.includes(home));
	assert.ok(filesystem.denyRead.includes(join(runDir, "config")));
	// From group 3 the kit's CI writes its results beside the run folder, where the agent's commands read but can't write.
	assert.deepEqual(filesystem.allowRead, [runDir, `${runDir}-ci-results`]);
	assert.deepEqual(filesystem.allowWrite, [runDir]);
});

test("the run's .local/share and .local/state exist before the sandbox starts, so pnpm can write its store", () => {
	const { home, runDir } = setup();
	writeClaudeConfig(runDir, { home });
	for (const dir of [".local/share", ".local/state"]) assert.ok(statSync(join(runDir, dir)).isDirectory(), dir);
});

test("settings turn the sandbox on with auto-allow", () => {
	const { home, runDir } = setup();
	const { permissions, sandbox } = settingsOf(writeClaudeConfig(runDir, { home }));
	assert.equal(sandbox.enabled, true);
	assert.equal(sandbox.failIfUnavailable, true);
	assert.equal(sandbox.autoAllowBashIfSandboxed, true);
	assert.equal(sandbox.allowUnsandboxedCommands, false);
	assert.deepEqual(sandbox.filesystem.allowWrite, [runDir]);
	assert.equal(sandbox.filesystem.denyWrite[0], join(runDir, "config"));
	assert.equal(sandbox.network.allowLocalBinding, true);
	// Playwright's CDN redirects Chromium downloads to Chrome for Testing on storage.googleapis.com.
	for (const domain of ["registry.npmjs.org", "github.com", "cdn.playwright.dev", "storage.googleapis.com"]) {
		assert.ok(sandbox.network.allowedDomains.includes(domain), domain);
	}
	assert.ok(!sandbox.network.allowedDomains.some((d) => d.includes("169.254") || d.includes("amazonaws")));
	// The sandbox keeps the login token out of every command's environment.
	assert.deepEqual(sandbox.credentials.envVars, [{ name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" }]);
	// An allow rule approves edits, inside the repository only, whatever the permission mode.
	assert.equal(permissions.defaultMode, undefined);
	assert.deepEqual(permissions.allow, ["Bash", "WebSearch", "WebFetch", `Edit(/${join(runDir, "repo")}/**)`]);
});

test("extra allowed domains are added", () => {
	const { home, runDir } = setup();
	const { sandbox } = settingsOf(writeClaudeConfig(runDir, { home, extraAllowedDomains: ["example.org"] }));
	assert.ok(sandbox.network.allowedDomains.includes("example.org"));
});

test("agent env holds only allowed names", () => {
	const saved = { ...process.env };
	process.env.SYSTEM_API_KEY = "secret-1";
	process.env.GH_TOKEN = "secret-2";
	process.env.AWS_CONFIG_FILE = "/somewhere";
	try {
		const env = agentEnv("/runs/cc-1", "oauth-stand-in", "/tmp/harness-cc-1-x");
		assert.deepEqual(Object.keys(env).sort(), [
			"CLAUDE_CODE_OAUTH_TOKEN",
			"CLAUDE_CODE_TMPDIR",
			"CLAUDE_CONFIG_DIR",
			"HOME",
			"LANG",
			"PATH",
		]);
		// The token reaches Claude Code itself. No env scrub: on Claude Code 2.1.339 it also removes a DATABASE_URL that
		// holds a password, keeps the session in default mode and makes package.json and node_modules read-only.
		assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "oauth-stand-in");
		assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
		assert.equal(env.HOME, "/runs/cc-1");
		assert.equal(env.CLAUDE_CONFIG_DIR, "/runs/cc-1/config");
		// The run's Claude Code keeps its temp files in the run's own temp folder: on 2026-12-08 a run's Claude Code
		// cleared /tmp/claude-<uid>/s, the scratch folders of every other session of the same user.
		assert.equal(env.CLAUDE_CODE_TMPDIR, "/tmp/harness-cc-1-x");
		// No DATABASE_URL: a sandboxed command can't reach the machine's Postgres; with-postgres sets one per command.
		assert.equal(env.DATABASE_URL, undefined);
		// The temp folder's bin, which holds with-postgres, comes last, after the machine's own folders.
		assert.equal(env.PATH.split(":").at(-1), "/tmp/harness-cc-1-x/bin");
		assert.ok(!Object.values(env).some((value) => value?.includes("secret")));
	} finally {
		process.env = saved;
	}
});

test("a run's temp folder is new, outside the run folder, and holds with-postgres in its bin", () => {
	const { home, runDir } = setup();
	writeClaudeConfig(runDir, { home });
	// The agent can write its run folder, so nothing the kit or Claude Code writes outside the sandbox goes there.
	assert.ok(!readdirSync(runDir).includes("bin"));
	const temp = makeRunTemp("cc-1");
	made.push(temp);
	const other = makeRunTemp("cc-1");
	made.push(other);
	assert.notEqual(temp, other);
	assert.ok(!temp.startsWith(runDir));
	assert.match(temp, /\/harness-cc-1-[^/]+$/);
	const link = join(temp, "bin", "with-postgres");
	assert.ok(lstatSync(link).isSymbolicLink());
	assert.equal(readlinkSync(link), "with-postgres.ts");
	const copy = join(temp, "bin", "with-postgres.ts");
	assert.equal(readFileSync(copy, "utf8"), readFileSync(join(import.meta.dirname, "with-postgres.ts"), "utf8"));
	assert.equal(statSync(copy).mode & 0o111, 0o111);
	// The sandbox lets the agent write only its run folder, so the helper stays as the kit wrote it.
	const { sandbox } = settingsOf(join(runDir, "config"));
	assert.deepEqual(sandbox.filesystem.allowWrite, [runDir]);
});

test("the agent can't write project settings, hooks or MCP servers", () => {
	const { home, runDir } = setup();
	const { permissions, sandbox } = settingsOf(writeClaudeConfig(runDir, { home }));
	const repo = join(runDir, "repo");
	for (const path of [join(repo, ".claude"), join(repo, ".mcp.json")]) {
		assert.ok(sandbox.filesystem.denyWrite.includes(path), `shell may write ${path}`);
	}
	for (const rule of [`Edit(/${repo}/.claude/**)`, `Edit(/${repo}/.mcp.json)`]) {
		assert.ok(permissions.deny.includes(rule), `missing deny ${rule}`);
	}
});

test("claude runs with only the run's settings and no MCP servers", () => {
	const args = claudeArgs("/runs/cc-1/config");
	assert.deepEqual(args, ["--setting-sources", "user", "--settings", "/runs/cc-1/config/settings.json", "--strict-mcp-config"]);
});
