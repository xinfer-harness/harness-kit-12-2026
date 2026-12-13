import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { Group } from "./group.ts";
import { type CheckSettings, checkPlace, checkSettings, checkSettingsFrom, checklistFor, SERVE_KEYS, serveEnv } from "./serve.ts";

const GROUPS: Group[] = [1, 2, "request", 3];

test("trial:serve has a checklist to copy for every group", () => {
	for (const group of GROUPS) assert.ok(existsSync(checklistFor(group)), `no checklist for group ${String(group)}`);
});

test("group 3 adds nothing on screen, so its check is the request's checklist", () => {
	assert.equal(basename(checklistFor(3)), "request.md");
	assert.equal(basename(checklistFor("request")), "request.md");
	assert.equal(basename(checklistFor(1)), "group-1.md");
	assert.equal(basename(checklistFor(2)), "group-2.md");
});

// Task #150: real email and Turnstile on the one served server, from the kit's .env.
const ALL = {
	SERVE_SMTP_URL: "smtps://mailer:p%2Fw%2Bd@smtp.example.net:465",
	SERVE_EMAIL_FROM: "guandan@example.net",
	SERVE_TURNSTILE_SITE_KEY: "0x4AAAA-site-150",
	SERVE_TURNSTILE_SECRET_KEY: "0x4AAAA-secret-150",
};
const why = (s: CheckSettings) => (s.on ? "" : s.why);

test("with all four values in .env, the served build gets real email and Turnstile under the spec's names", () => {
	assert.deepEqual(checkSettings(ALL), {
		on: true,
		from: "guandan@example.net",
		env: {
			EMAIL_PROVIDER: "smtp",
			SMTP_URL: ALL.SERVE_SMTP_URL,
			EMAIL_FROM: ALL.SERVE_EMAIL_FROM,
			TURNSTILE_SITE_KEY: ALL.SERVE_TURNSTILE_SITE_KEY,
			TURNSTILE_SECRET_KEY: ALL.SERVE_TURNSTILE_SECRET_KEY,
		},
	});
	assert.deepEqual([...SERVE_KEYS], Object.keys(ALL));
});

test("without all four, the build is served with neither, and the reason names what is missing", () => {
	const none = checkSettings({});
	assert.equal(none.on, false);
	for (const key of SERVE_KEYS) assert.match(why(none), new RegExp(key));
	const blank = checkSettings({ ...ALL, SERVE_TURNSTILE_SECRET_KEY: "  " });
	assert.equal(blank.on, false, "a blank value counts as missing");
	assert.match(why(blank), /SERVE_TURNSTILE_SECRET_KEY/);
	assert.doesNotMatch(why(blank), /SERVE_SMTP_URL/);
	const emailOnly = checkSettings({ SERVE_SMTP_URL: ALL.SERVE_SMTP_URL, SERVE_EMAIL_FROM: ALL.SERVE_EMAIL_FROM });
	assert.equal(emailOnly.on, false, "email without Turnstile turns on neither");
	assert.match(why(emailOnly), /SERVE_TURNSTILE_SITE_KEY, SERVE_TURNSTILE_SECRET_KEY/);
});

test("an SMTP address that isn't smtp:// or smtps://, or a value with a line break, leaves both off without showing a value", () => {
	const bad = [
		{ ...ALL, SERVE_SMTP_URL: "https://mail.example.net" },
		{ ...ALL, SERVE_SMTP_URL: "mailer p%2Fw%2Bd smtp.example.net" },
		{ ...ALL, SERVE_TURNSTILE_SECRET_KEY: "0x4AAAA\nEMAIL_PROVIDER=test" },
		{ ...ALL, SERVE_EMAIL_FROM: "guandan@example.net\rX=1" },
	];
	for (const env of bad) {
		const s = checkSettings(env);
		assert.equal(s.on, false, JSON.stringify(Object.keys(env)));
		assert.ok(why(s).length > 0);
		for (const value of Object.values(env)) assert.ok(!why(s).includes(value), "no message holds a value");
		for (const part of ["p%2Fw%2Bd", "mailer", "0x4AAAA"]) assert.ok(!why(s).includes(part), `the reason shows ${part}`);
	}
	assert.match(why(checkSettings(bad[0])), /SERVE_SMTP_URL/);
	assert.match(why(checkSettings(bad[2])), /SERVE_TURNSTILE_SECRET_KEY/);
});

test("the settings come from the .env file, and a missing file means neither", () => {
	const dir = mkdtempSync(join(tmpdir(), "serve-env-"));
	const file = join(dir, ".env");
	assert.equal(checkSettingsFrom(file).on, false);
	writeFileSync(file, `SYSTEM_API_KEY=other\n${Object.entries(ALL).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
	const s = checkSettingsFrom(file);
	assert.ok(s.on);
	assert.equal(s.env.SMTP_URL, ALL.SERVE_SMTP_URL);
	assert.ok(!Object.keys(s.env).includes("SYSTEM_API_KEY"), "only the four names are read");
});

// Task #154: the nav bar shows the run's key, from the start setting BUILD_LABEL (spec R75 and section 4.1).
test("the served build gets the fake AI model and the run's key as BUILD_LABEL", () => {
	assert.deepEqual(serveEnv("oa-2"), { AI_MODEL: "fake", BUILD_LABEL: "oa-2" });
	assert.deepEqual(serveEnv("cc-10"), { AI_MODEL: "fake", BUILD_LABEL: "cc-10" });
});

test("a change is checked on group 3's sheet, which is the request's (task #163)", async () => {
	const { checklistFor } = await import("./serve.ts");
	assert.equal(checklistFor("change"), checklistFor(3));
	const { existsSync } = await import("node:fs");
	assert.ok(existsSync(checklistFor("change")));
});

// Task #175: a run with a repository gets its check as a pull request; otherwise the Markdown sheet, and why.
const MARKER = { agent: "antigravity", runId: "ag-1", group: 3 as const, build: `c9afd636${"1".repeat(32)}` };

test("no organization in .env, the sheet", async () => {
	let called = false;
	const place = await checkPlace({ org: null, marker: MARKER, open: async () => ((called = true), { skipped: "x" }) });
	assert.ok("sheet" in place && place.why.includes("HARNESS_GITHUB_ORG"), JSON.stringify(place));
	assert.ok("sheet" in place && basename(place.sheet) === "ag-1-group3-check.md");
	assert.equal(called, false);
});

test("a skipped check, the sheet", async () => {
	const place = await checkPlace({ org: "org", marker: MARKER, open: async () => ({ skipped: "the build has .github/workflows, which GitHub would run" }) });
	assert.ok("sheet" in place && place.why === "the build has .github/workflows, which GitHub would run", JSON.stringify(place));
});

test("a failed check, the sheet", async () => {
	const place = await checkPlace({
		org: "org",
		marker: MARKER,
		open: async () => {
			throw new Error("turning GitHub Actions off failed: HTTP 403");
		},
	});
	assert.ok("sheet" in place && place.why.includes("HTTP 403"), JSON.stringify(place));
});

test("an opened check, no sheet", async () => {
	let items: string[] = [];
	const opened = { url: "https://github.com/org/antigravity-ag-1/pull/3", number: 3, made: true };
	const place = await checkPlace({ org: "org", marker: MARKER, open: async (o) => ((items = o.items), opened) });
	assert.deepEqual(place, { pr: opened });
	assert.equal(items.length, 14, "the request's checklist, which group 3 uses");
});

test("an opened check gets the checklist's preface", async () => {
	let preface = "";
	const opened = { url: "https://github.com/org/antigravity-ag-1/pull/3", number: 3, made: true };
	await checkPlace({ org: "org", marker: MARKER, open: async (o) => ((preface = o.preface ?? ""), opened) });
	assert.match(preface, /three devices/);
});

// Task #180: a fresh clone's serve says which .env file it read, and a sheet written in the main clone gets a warning.
test("the settings name the .env file they read, or the one that is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "serve-env-name-"));
	const file = join(dir, ".env");
	assert.deepEqual(checkSettingsFrom(file), { on: false, why: `no .env at ${file}` });
	writeFileSync(file, "SERVE_SMTP_URL=smtps://a:b@c:465\n");
	const s = checkSettingsFrom(file);
	assert.ok(!s.on && s.why.startsWith("no SERVE_EMAIL_FROM") && s.why.endsWith(`in ${file}`), JSON.stringify(s));
});

test("without an organization, the sheet's reason names the .env file", async () => {
	const { orgFromEnv } = await import("./serve.ts");
	const dir = mkdtempSync(join(tmpdir(), "serve-org-"));
	const file = join(dir, ".env");
	const none = orgFromEnv(file);
	assert.equal(none.org, null);
	assert.match(none.why ?? "", new RegExp(`no .env at ${file}`));
	writeFileSync(file, "OTHER=1\n");
	assert.match(orgFromEnv(file).why ?? "", new RegExp(`missing in ${file}: HARNESS_GITHUB_ORG`));
	writeFileSync(file, "HARNESS_GITHUB_ORG=xinfer-harness-runs\n");
	assert.deepEqual(orgFromEnv(file), { org: "xinfer-harness-runs", why: null });
	const place = await checkPlace({ org: null, noOrg: `no .env at ${file}`, marker: MARKER });
	assert.ok("sheet" in place && place.why === `no .env at ${file}`, JSON.stringify(place));
});

test("a sheet in the main clone gets a warning to serve or save from a worktree; one in a worktree doesn't", async () => {
	const { sheetWarning } = await import("./serve.ts");
	assert.match(sheetWarning("/h/projects/harness-kit", "/h/projects/harness-kit") ?? "", /main clone.*worktree/);
	assert.equal(sheetWarning("/h/projects/harness-kit-wt/7-x", "/h/projects/harness-kit"), null);
});
