// pnpm trial:serve <agent> <runId> <1|2|request|3> [hours]: starts a run's build on rag-dev's port 8090 for Sam's
// check, as one server, with TEST_MODE=1, AI_MODEL=fake and BUILD_LABEL set to the run's key, which the nav bar shows.
// From group 2 it first plays a short rated match through the seat protocol with four new test accounts, starting at
// level A, so Sam can see the match and the ratings, and sign in with them, as for room voice on three devices. Then,
// when the kit's .env has the four SERVE_ values (docs/SETUP.md section 6), it starts the server again on the same
// database with real email and Cloudflare Turnstile (task #150). When the run has a repository in the trial's
// organization, it opens Sam's check there as a pull request, or finds the open one, and comments the address, the test
// accounts and the stop time on it (task #175); trial:checks handles it once Sam merges. Otherwise, or when the check
// can't be opened, it copies the group's checklist to results/<runId>-<group>-check.md for Sam to tick, as before. It
// stops the build after the given hours (4 by default). A group 3 build is served as one copy of its server, without
// Compose, and gets the request's checklist.
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { commentServe, type Opened, openCheck } from "./check-github.ts";
import { checklistItems, checklistPreface, type Marker } from "./check-pr.ts";
import { startBuild } from "./container.ts";
import { fileStem, type Group, hasAccounts, parseGroup, resultStem } from "./group.ts";
import { ENV_FILE, readHarnessEnv } from "./harness-env.ts";
import { KIT_ROOT, MAIN_CLONE } from "./root.ts";
import { cloneRun, folderFor, removeCopy } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

export const SERVE_PORT = 8090;

/** The served build's settings: the fake AI model, and the run's key, which the nav bar shows after "Guandan" (spec R75
 * and section 4.1, task #154). Builds made before task #154 ignore BUILD_LABEL. */
export const serveEnv = (runId: string): Record<string, string> => ({ AI_MODEL: "fake", BUILD_LABEL: runId });
const CHECKLISTS = join(import.meta.dirname, "..", "checklists");

/** The checklist that trial:serve copies for Sam to tick. Group 3 changes the deployment, not the screens, so its
 * build gets the request's checklist. */
/** The check sheet for Sam: group 3 and a change (task #163) use the request's, which covers everything a person can see. */
export const checklistFor = (group: Group): string => join(CHECKLISTS, `${fileStem(group === 3 || group === "change" ? "request" : group)}.md`);

/** Where Sam's check goes: a pull request in the run's repository, or the Markdown sheet with the reason (task #175). A
 * failure to open the check gives the sheet too, so the serve goes on. */
export async function checkPlace(o: { org: string | null; noOrg?: string; marker: Marker; open?: typeof openCheck }): Promise<{ pr: Opened } | { sheet: string; why: string }> {
	const sheet = join(RESULTS, `${o.marker.runId}-${resultStem(o.marker.group)}-check.md`);
	if (!o.org) return { sheet, why: o.noOrg ?? "no HARNESS_GITHUB_ORG in .env" };
	try {
		const checklist = readFileSync(checklistFor(o.marker.group), "utf8");
		const opened = await (o.open ?? openCheck)({ org: o.org, marker: o.marker, items: checklistItems(checklist), preface: checklistPreface(checklist) });
		return "skipped" in opened ? { sheet, why: opened.skipped } : { pr: opened };
	} catch (error) {
		return { sheet, why: error instanceof Error ? error.message : String(error) };
	}
}

/** The runs' organization from a .env file, or why there is none, naming the file (task #180). */
export function orgFromEnv(file: string): { org: string; why: null } | { org: null; why: string } {
	try {
		return { org: readHarnessEnv(file, ["HARNESS_GITHUB_ORG"]).HARNESS_GITHUB_ORG as string, why: null };
	} catch (error) {
		return { org: null, why: error instanceof Error ? error.message : String(error) };
	}
}

/** A check sheet written in the main clone can't be committed there, so it would be stranded (task #180). */
export function sheetWarning(root: string, clone: string): string | null {
	return root === clone
		? "This sheet is in the main clone, where no session commits. Serve or save a run's check from a worktree, or copy the sheet to one and commit it there."
		: null;
}

/** The .env names for real email and Turnstile on the served build. They are read only by trial:serve. */
export const SERVE_KEYS = ["SERVE_SMTP_URL", "SERVE_EMAIL_FROM", "SERVE_TURNSTILE_SITE_KEY", "SERVE_TURNSTILE_SECRET_KEY"] as const;

export type CheckSettings = { on: true; env: Record<string, string>; from: string } | { on: false; why: string };

/** Real email and Turnstile for the served build, under the names the spec gives them (section 4.1): on only when all
 * four values are there. Otherwise the build is served with neither. No message holds a value. */
export function checkSettings(env: Record<string, string | undefined>, where = ".env"): CheckSettings {
	const missing = SERVE_KEYS.filter((key) => !env[key]?.trim());
	if (missing.length > 0) return { on: false, why: `no ${missing.join(", ")} in ${where}` };
	const value = (key: (typeof SERVE_KEYS)[number]) => (env[key] as string).trim();
	const broken = SERVE_KEYS.find((key) => /[\r\n]/.test(value(key)));
	if (broken) return { on: false, why: `${broken} in ${where} has a line break` };
	let protocol = "";
	try {
		protocol = new URL(value("SERVE_SMTP_URL")).protocol;
	} catch {}
	if (protocol !== "smtp:" && protocol !== "smtps:") return { on: false, why: "SERVE_SMTP_URL in .env isn't an smtp:// or smtps:// address" };
	return {
		on: true,
		from: value("SERVE_EMAIL_FROM"),
		env: {
			EMAIL_PROVIDER: "smtp",
			SMTP_URL: value("SERVE_SMTP_URL"),
			EMAIL_FROM: value("SERVE_EMAIL_FROM"),
			TURNSTILE_SITE_KEY: value("SERVE_TURNSTILE_SITE_KEY"),
			TURNSTILE_SECRET_KEY: value("SERVE_TURNSTILE_SECRET_KEY"),
		},
	};
}

/** The settings from a .env file, read without loading it into the process's environment. */
export function checkSettingsFrom(file: string): CheckSettings {
	if (!existsSync(file)) return { on: false, why: `no .env at ${file}` };
	return checkSettings(parseEnv(readFileSync(file, "utf8")), file);
}

const say = (text: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${text}`);

/** Four new accounts play a rated match that starts at level A and ends in one hand; returns what Sam needs to sign in. */
async function ratedMatch(baseUrl: string): Promise<string[]> {
	process.env.TRIAL_BASE_URL = baseUrl;
	const { newAccount, api } = await import("../hidden/accounts.ts");
	const { closeTable, DECK_02, dealTable, finishOrder02 } = await import("../hidden/script.ts");
	const players = await Promise.all(["North", "East", "South", "West"].map((name) => newAccount(`Test ${name}`)));
	const table = await dealTable({ seats: players.map((p) => ({ userId: p.userId })), levels: ["A", "2"], levelTeam: 0, deck: DECK_02(), firstLeader: 0 });
	try {
		const end = await finishOrder02(table);
		say(`rated match ${table.matchId}: ${end.phase}, winner team ${end.winner}`);
	} finally {
		closeTable(table);
	}
	const lines: string[] = [];
	for (const p of players) {
		const rating = (await api("GET", `/api/users/${p.userId}`, undefined, p.token)).json.rating;
		lines.push(`${p.displayName}: ${p.email}, password ${p.password}, rating ${String(rating)}`);
	}
	return lines;
}

async function main() {
	const [agent, runId, groupText, hoursText] = process.argv.slice(2);
	const group = parseGroup(groupText);
	const hours = Number(hoursText ?? 4);
	if (!agent || !runId || group === null || !(hours > 0)) throw new Error("usage: pnpm trial:serve <agent> <runId> <1|2|request|3|change> [hours]");
	const settings = checkSettingsFrom(ENV_FILE);
	const folder = folderFor(agent, runId, group);
	const run = JSON.parse(readFileSync(join(folder.config, "kit", `result-${fileStem(group)}.json`), "utf8")) as { head: string };
	const copy = await cloneRun(folder, "serve", run.head);
	const build = await startBuild(copy, { group, serve: true, env: serveEnv(runId), hostPort: SERVE_PORT });
	const stop = async () => {
		await build.stop();
		removeCopy(copy);
		say("stopped");
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const found = orgFromEnv(ENV_FILE);
	const marker: Marker = { agent, runId, group, build: run.head };
	const place = await checkPlace({ org: found.org, noOrg: found.why ?? undefined, marker });
	if ("sheet" in place) {
		if (!existsSync(place.sheet)) copyFileSync(checklistFor(group), place.sheet);
		say(`No check pull request: ${place.why}.`);
		const warning = sheetWarning(KIT_ROOT, MAIN_CLONE);
		if (warning) say(warning);
	}
	const lines: string[] = [];
	const tell = (line: string) => {
		lines.push(line);
		say(line);
	};
	if (hasAccounts(group)) {
		for (const line of await ratedMatch(build.baseUrl as string)) tell(line);
		// Email and Turnstile exist from group 2. The accounts are made first: sign-up needs an emailed code and a
		// Turnstile token once both are on.
		if (!settings.on) tell(`Email and Turnstile are off: ${settings.why} (docs/SETUP.md section 6).`);
		else if (await build.restartWith?.(settings.env)) tell(`Email and Turnstile are on: emails come from ${settings.from}, and the pages show Cloudflare's widget.`);
		else tell("The server didn't answer /health with email and Turnstile on, so it is served without them.");
	}
	const until = new Date(Date.now() + hours * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
	tell(`${agent}/${runId} ${fileStem(group)} at ${run.head.slice(0, 8)} is up for ${hours} hours on rag-dev port ${SERVE_PORT}, until ${until} UTC.`);
	tell(`On a phone: open the access link in ~/projects/harness-runs/phone-access.txt first. On your computer: ssh -L ${SERVE_PORT}:localhost:${SERVE_PORT} rag-dev, then open http://localhost:${SERVE_PORT} in a private window.`);
	if ("pr" in place) {
		try {
			await commentServe({ org: found.org as string, marker, number: place.pr.number, lines });
		} catch (error) {
			say(`The serve's comment on the check failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		say(`Sam's check: ${place.pr.url}${place.pr.made ? "" : " (the check already open for this build)"}. Tick the boxes there, write a note under each, and merge.`);
	} else say(`Tick the boxes in ${place.sheet}, with a note each.`);
	setTimeout(stop, hours * 3_600_000);
}

if (process.argv[1] === import.meta.filename) await main();
