// The Claude Code config folder a plain run gets, and the only environment its process gets. Checked against Claude
// Code 2.1.339 and its docs as saved in docs/research/watch/snapshots (sandboxing, settings-reference, permissions,
// permission-modes):
// - CLAUDE_CONFIG_DIR points Claude Code at this folder instead of ~/.claude, so none of Sam's CLAUDE.md, rules,
//   plugins, skills, hooks, MCP servers or memory load. No login file is copied: Sam's login refreshes about hourly,
//   and a run refreshing from a copy could end his own sessions. The run logs in with a long-lived token from
//   `claude setup-token` in CLAUDE_CODE_OAUTH_TOKEN. Claude Code doesn't pass that token to the commands it starts,
//   the sandbox runs them in their own process namespace, so they can't read it from Claude Code's environment in
//   /proc, and sandbox.credentials denies it to them as well. The break test checks both.
// - No CLAUDE_CODE_SUBPROCESS_ENV_SCRUB. Tried on Claude Code 2.1.339, it removes a DATABASE_URL that holds a
//   password, keeps the session in default permission mode even with --permission-mode acceptEdits, and makes
//   package.json, the lockfiles, node_modules, scripts and .github read-only to the agent's commands.
// - Allow rules approve what the agent does: `claude -p` denies any call that would prompt, so a headless run can't
//   stop on a question.
// - permissions.allow "Edit(<repo>/**)": file edits inside the run's repository; any other write would prompt, so it
//   is denied. Reads outside the working directory would prompt too. Deny rules win over allow rules in every mode.
//   "//" starts an absolute path in a rule.
// - permissions.allow "Bash": every shell command runs, but only inside the sandbox, since allowUnsandboxedCommands
//   false turns off the unsandboxed retry. WebSearch and WebFetch stay allowed, as they are for Managed Agents.
// - sandbox: enabled, failIfUnavailable (Claude Code exits rather than run commands unsandboxed),
//   autoAllowBashIfSandboxed. filesystem.denyRead hides the whole home folder from shell commands, and allowRead
//   opens the run folder again, and the folder beside it where group 3's CI writes its results (ci.ts); the narrower deny on the run's config folder holds inside it. allowWrite opens the run
//   folder, which is also the agent's HOME, for package caches and the bare remote. network.allowedDomains starts empty
//   in Claude Code; the list below lets package installs, GitHub and Playwright's browser downloads through.
//   allowLocalBinding lets a test server listen on a local port.
// - The agent can't change its own containment: claudeArgs starts Claude Code with --setting-sources user (no project
//   or local settings, so no hook the agent writes into repo/.claude runs) and --settings (an admin-required sandbox,
//   which ignores repository files that loosen it), and --strict-mcp-config (no MCP servers). The shell and the file
//   tools also can't write repo/.claude or repo/.mcp.json.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const ALLOWED_DOMAINS = [
	"registry.npmjs.org",
	"*.npmjs.org",
	"registry.yarnpkg.com",
	"github.com",
	"*.github.com",
	"*.githubusercontent.com",
	"cdn.playwright.dev",
	"playwright.download.prss.microsoft.com",
	"playwright.azureedge.net",
	"playwright-akamai.azureedge.net",
	"playwright-verizon.azureedge.net",
	// cdn.playwright.dev redirects Chromium builds to Chrome for Testing's bucket here.
	"storage.googleapis.com",
];

/** A rule path for an absolute file path: Claude Code reads "//" as the filesystem root. */
const abs = (path: string) => `/${path}`;

export function writeClaudeConfig(
	runDir: string,
	opts: { home?: string; extraAllowedDomains?: string[] } = {},
): string {
	const home = opts.home ?? homedir();
	const configDir = join(runDir, "config");
	const repo = join(runDir, "repo");
	mkdirSync(configDir, { recursive: true });
	// Inside the sandbox, a missing folder under $HOME/.local can't be made (Claude Code covers .local/bin), but one that
	// exists stays writable. pnpm keeps its store in .local/share and its state in .local/state.
	for (const dir of ["share", "state"]) mkdirSync(join(runDir, ".local", dir), { recursive: true });

	// Every folder in ~/projects but harness-runs, which holds this run. Other runs there stay out of reach of the file
	// tools because a read outside the working directory needs approval, which a headless run can't get.
	const projects = join(home, "projects");
	const otherProjects = readdirSync(projects, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== "harness-runs")
		.map((entry) => join(projects, entry.name));
	const deniedPaths = [
		...new Set([
			join(projects, "ai-native"),
			join(projects, "ai-native-wt"),
			join(projects, "ai-native-daily"),
			join(projects, "harness-kit"),
			join(projects, "harness-kit-wt"),
			...otherProjects,
		]),
	]
		.sort()
		.map((dir) => `${abs(dir)}/**`)
		.concat(
			[".ssh", ".aws", ".config", ".claude"].map((dir) => `${abs(join(home, dir))}/**`),
			"**/.env",
			`${abs(configDir)}/**`,
		);
	const settings = {
		permissions: {
			allow: ["Bash", "WebSearch", "WebFetch", `Edit(${abs(repo)}/**)`],
			deny: [
				...["Read", "Edit"].flatMap((tool) => deniedPaths.map((path) => `${tool}(${path})`)),
				`Edit(${abs(join(repo, ".claude"))}/**)`,
				`Edit(${abs(join(repo, ".mcp.json"))})`,
			],
		},
		sandbox: {
			enabled: true,
			credentials: { envVars: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" }] },
			failIfUnavailable: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			filesystem: {
				allowWrite: [runDir],
				denyWrite: [configDir, join(repo, ".claude"), join(repo, ".mcp.json")],
				denyRead: [home, configDir],
				allowRead: [runDir, `${runDir}-ci-results`],
			},
			network: {
				allowedDomains: [...ALLOWED_DOMAINS, ...(opts.extraAllowedDomains ?? [])],
				allowLocalBinding: true,
			},
		},
	};
	writeFileSync(join(configDir, "settings.json"), `${JSON.stringify(settings, null, "\t")}\n`);
	return configDir;
}

/** The flags that keep a run to its own settings: no project or local settings, and no MCP servers. */
export function claudeArgs(configDir: string): string[] {
	return ["--setting-sources", "user", "--settings", join(configDir, "settings.json"), "--strict-mcp-config"];
}

/**
 * A new temp folder for one start of a run, outside the run folder. It holds Claude Code's own temp files
 * (CLAUDE_CODE_TMPDIR) and, in its bin, with-postgres: a sandboxed command can't reach the machine's Postgres, so the
 * helper starts a throwaway one for a single command. The agent can write its run folder, and a link it left there
 * could send a write by the kit or by Claude Code, which run outside the sandbox, anywhere. A folder made new for each
 * start holds no such link, and the sandbox doesn't let the agent write it. The caller removes it at the end.
 */
export function makeRunTemp(runId: string): string {
	const temp = mkdtempSync(join(tmpdir(), `harness-${runId}-`));
	const bin = join(temp, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "with-postgres.ts"), readFileSync(join(import.meta.dirname, "with-postgres.ts")), { flag: "wx", mode: 0o755 });
	symlinkSync("with-postgres.ts", join(bin, "with-postgres"));
	return temp;
}

/**
 * The whole environment of an agent's process: PATH (the machine's, then the run temp folder's bin with with-postgres),
 * HOME (the run folder), LANG, CLAUDE_CONFIG_DIR, CLAUDE_CODE_TMPDIR (the run temp folder) and the login token. Claude
 * Code can clear the temp folders of sessions it doesn't know, and a run's Claude Code knows none of Sam's: on 2026-12-08
 * one cleared /tmp/claude-<uid>/s. With a temp folder of its own, it can't reach the others.
 */
export function agentEnv(runDir: string, oauthToken: string, temp: string): Record<string, string> {
	return {
		PATH: `${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}:${join(temp, "bin")}`,
		HOME: runDir,
		LANG: process.env.LANG ?? "C.UTF-8",
		CLAUDE_CONFIG_DIR: join(runDir, "config"),
		CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
		CLAUDE_CODE_TMPDIR: temp,
	};
}
