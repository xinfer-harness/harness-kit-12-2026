// Code in and out of the AgentCore sandbox (task #166; design 2026-12-12, section 7; plan task 4). The sandbox has no
// way to reach rag-dev, and the run has no GitHub repository (Sam's option A), so the kit carries git itself, with
// InvokeAgentRuntimeCommand: shell commands in the sandbox, outside the agent, with no model and no tokens.
//
// - loadRepo: a bundle of the mirror's main goes in, in base64 pieces, and becomes the sandbox's bare repository
//   <root>/remote.git and its working copy <root>/repo, whose origin is the bare one. The agent pushes there.
// - pullCommits: the sandbox's main comes back as a bundle, in pieces, and is fetched into the mirror in the git box,
//   like fetchMain: every head seen is kept under refs/kit/seen, and a force-push is reported.
// - writeCiResults: group 3's CI results go into <root>/ci-results/.
//
// The sandbox's answers are data. Every value the kit puts in a command is single-quoted and can't hold a quote; a
// piece read back must be base64 of the expected length, and a head must be a commit id. The kit never runs a command
// whose text comes from the sandbox, and git on the bundles runs only in the git box.
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AcCommandResult, SANDBOX_ROOT } from "./ac-client.ts";
import { ciDir } from "./ci.ts";
import { boxedSh } from "./git-box.ts";
import type { RunFolder } from "./run-folder.ts";

export { SANDBOX_ROOT };
/** The size of a piece read out of the sandbox. The probe checks it. */
export const PIECE_BYTES = 256 * 1024;
/** The longest command InvokeAgentRuntimeCommand takes, in characters (ac-1's group 2, 2026-12-12). */
export const COMMAND_MAX_CHARS = 65_536;
/** The size of a piece sent in. Its base64, 61,440 characters, is part of the command's text, which leaves about 4,000
 * for the rest of the command under AWS's limit. */
export const SEND_PIECE_BYTES = 45 * 1024;

export type RunCommand = (command: string, timeoutSeconds?: number) => Promise<AcCommandResult>;

const BASE64 = /^[A-Za-z0-9+/=]*$/;
const SHA = /^[0-9a-f]{40}$/;
const CI_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** A value for a command, in single quotes. */
function q(value: string): string {
	if (value.includes("'") || value.includes("\0")) throw new Error(`a value for a sandbox command can't hold a quote: ${JSON.stringify(value.slice(0, 80))}`);
	return `'${value}'`;
}

export function pieces(size: number, pieceBytes: number): { skip: number; count: number }[] {
	if (!Number.isInteger(pieceBytes) || pieceBytes <= 0) throw new Error(`bad piece size: ${pieceBytes}`);
	const out: { skip: number; count: number }[] = [];
	for (let skip = 0; skip * pieceBytes < size; skip++) out.push({ skip, count: 1 });
	return out;
}

async function must(run: RunCommand, command: string, what: string, timeoutSeconds?: number): Promise<string> {
	if (command.length > COMMAND_MAX_CHARS) throw new Error(`${what}: a command of ${command.length} characters is longer than AWS takes (${COMMAND_MAX_CHARS})`);
	const r = await run(command, timeoutSeconds);
	if (r.exitCode !== 0) throw new Error(`${what} in the sandbox failed (exit ${r.exitCode}): ${r.stderr.trim().slice(-300)}`);
	return r.stdout;
}

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";

/** Writes bytes to a file in the sandbox, a piece per command. The file appears whole, by a rename, or not at all. */
async function sendFile(run: RunCommand, bytes: Buffer, target: string, pieceBytes: number): Promise<void> {
	const part = `${target}.part`;
	const all = pieces(bytes.length, pieceBytes);
	if (all.length === 0) all.push({ skip: 0, count: 1 });
	for (const [n, { skip }] of all.entries()) {
		const b64 = bytes.subarray(skip * pieceBytes, (skip + 1) * pieceBytes).toString("base64");
		if (!BASE64.test(b64)) throw new Error("a piece isn't base64");
		const lines = ["set -e"];
		if (n === 0) lines.push(`mkdir -p ${q(dirname(target))}`);
		lines.push(`printf '%s' ${q(b64)} | base64 -d ${n === 0 ? ">" : ">>"} ${q(part)}`);
		if (n === all.length - 1) lines.push(`test "$(stat -c %s ${q(part)})" = ${q(String(bytes.length))}`, `mv -f ${q(part)} ${q(target)}`);
		await must(run, lines.join("\n"), `writing ${target}`);
	}
}

/** Reads a file of `size` bytes out of the sandbox, a piece per command. */
async function readFile(run: RunCommand, source: string, size: number, pieceBytes: number): Promise<Buffer> {
	const parts: Buffer[] = [];
	for (const { skip, count } of pieces(size, pieceBytes)) {
		const b64 = (await must(run, `dd if=${q(source)} bs=${pieceBytes} skip=${skip} count=${count} status=none | base64 -w0`, `reading ${source}`)).trim();
		if (!BASE64.test(b64)) throw new Error(`a piece of ${source} isn't base64`);
		const part = Buffer.from(b64, "base64");
		const want = Math.min(pieceBytes, size - skip * pieceBytes);
		if (part.length !== want) throw new Error(`a piece of ${source} has ${part.length} bytes, not ${want}`);
		parts.push(part);
	}
	return Buffer.concat(parts);
}

const scratch = (stem: string) => realpathSync(mkdtempSync(join(tmpdir(), `ac-${stem}-`)));

/** Loads the mirror's main into the sandbox as <root>/remote.git and <root>/repo; returns the head loaded. Whatever
 * was there before goes. */
export async function loadRepo(mirror: string, run: RunCommand, o: { root?: string; pieceBytes?: number } = {}): Promise<string> {
	const root = o.root ?? SANDBOX_ROOT;
	const work = scratch("load");
	try {
		const script = 'set -e\ngit bundle create -q "$1/main.bundle" refs/heads/main\ngit rev-parse refs/heads/main';
		const made = await boxedSh([{ path: mirror, readOnly: true }, { path: work }], mirror, script, [work]);
		const head = lastLine(made.stdout);
		if (made.code !== 0 || !SHA.test(head)) throw new Error(`bundling the mirror's main failed: ${made.stderr.trim().slice(-300)}`);
		const bundle = `${root}/in.bundle`;
		await sendFile(run, readFileSync(join(work, "main.bundle")), bundle, o.pieceBytes ?? SEND_PIECE_BYTES);
		const remote = `${root}/remote.git`;
		const repo = `${root}/repo`;
		const load = [
			"set -e",
			`rm -rf ${q(remote)} ${q(repo)}`,
			`git init -q --bare -b main ${q(remote)}`,
			`git -C ${q(remote)} fetch -q --no-tags ${q(bundle)} +refs/heads/main:refs/heads/main`,
			`git clone -q ${q(remote)} ${q(repo)}`,
			// The identity a plain run's repository has (run-folder.ts).
			`git -C ${q(repo)} config user.name agent`,
			`git -C ${q(repo)} config user.email agent@localhost`,
			`rm -f ${q(bundle)}`,
			`git -C ${q(remote)} rev-parse refs/heads/main`,
		].join("\n");
		const loaded = lastLine(await must(run, load, "loading the repository", 600));
		if (loaded !== head) throw new Error(`the sandbox loaded ${loaded.slice(0, 80)}, not ${head}`);
		return head;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Brings the sandbox's main into the mirror and returns its head, like fetchMain; null when the sandbox has no main. */
export async function pullCommits(mirror: string, run: RunCommand, o: { root?: string; pieceBytes?: number; say?: (text: string) => void } = {}): Promise<string | null> {
	const root = o.root ?? SANDBOX_ROOT;
	const remote = `${root}/remote.git`;
	const said = lastLine(await must(run, `git -C ${q(remote)} rev-parse -q --verify refs/heads/main || echo none`, "reading main"));
	if (said === "none") return null;
	if (!SHA.test(said)) throw new Error(`the sandbox's main isn't a commit id: ${JSON.stringify(said.slice(0, 80))}`);
	const look = await boxedSh([{ path: mirror, readOnly: true }], mirror, 'echo "main $(git rev-parse -q --verify refs/heads/main || true)"\nif git cat-file -e "$1^{commit}" 2>/dev/null; then echo have; else echo lack; fi', [said]);
	if (look.code !== 0) throw new Error(`reading the mirror failed: ${look.stderr.trim().slice(-300)}`);
	const mirrorHead = look.stdout.split("\n").find((l) => l.startsWith("main "))?.slice(5).trim() ?? "";
	const work = scratch("pull");
	try {
		let bundle = "";
		if (lastLine(look.stdout) === "lack") {
			const out = `${root}/out.bundle`;
			const create = (since: string) => `git -C ${q(remote)} bundle create -q ${q(out)} refs/heads/main${since ? ` ${q(`^${since}`)}` : ""}`;
			const make = [
				"set -e",
				`rm -f ${q(out)}`,
				SHA.test(mirrorHead) ? `if git -C ${q(remote)} cat-file -e ${q(`${mirrorHead}^{commit}`)} 2>/dev/null; then ${create(mirrorHead)}; else ${create("")}; fi` : create(""),
				`stat -c %s ${q(out)}`,
			].join("\n");
			const size = lastLine(await must(run, make, "bundling main", 600));
			if (!/^\d{1,10}$/.test(size)) throw new Error(`the sandbox's bundle size isn't a number: ${JSON.stringify(size.slice(0, 80))}`);
			bundle = join(work, "main.bundle");
			writeFileSync(bundle, await readFile(run, out, Number(size), o.pieceBytes ?? PIECE_BYTES));
			await must(run, `rm -f ${q(out)}`, "removing the bundle");
		}
		const script = [
			"set -e",
			"old=$(git rev-parse -q --verify refs/heads/main || true)",
			'if [ -n "$2" ]; then',
			'  git fetch -q --no-tags "$2" +refs/heads/main:refs/kit/incoming',
			"  head=$(git rev-parse refs/kit/incoming)",
			"  git update-ref -d refs/kit/incoming",
			"else",
			'  head="$1"',
			'  git cat-file -e "$head^{commit}"',
			"fi",
			'git update-ref refs/heads/main "$head"',
			'git update-ref "refs/kit/seen/$head" "$head"',
			'if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$head"; then echo "forced $old"; fi',
			'echo "$head"',
		].join("\n");
		const fetched = await boxedSh([{ path: mirror }, { path: work, readOnly: true }], mirror, script, [said, bundle]);
		if (fetched.code !== 0) throw new Error(`fetching the sandbox's main into the mirror failed: ${fetched.stderr.trim().slice(-300)}`);
		const lines = fetched.stdout.trim().split("\n");
		const forced = lines.find((l) => l.startsWith("forced "))?.slice("forced ".length);
		if (forced) o.say?.(`main in the sandbox was force-pushed: ${forced.slice(0, 8)} is no longer in it; the kit keeps the heads it saw under refs/kit/seen`);
		const head = lastLine(fetched.stdout);
		if (!SHA.test(head)) throw new Error(`pullCommits: unexpected output ${JSON.stringify(head.slice(0, 80))}`);
		return head;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Copies the run's CI results into <root>/ci-results/: latest.json every time, and each commit's file once. Files whose
 * names start with a dot are half-written and stay behind. */
export async function writeCiResults(folder: Pick<RunFolder, "dir">, run: RunCommand, o: { root?: string } = {}): Promise<void> {
	const root = o.root ?? SANDBOX_ROOT;
	const dir = ciDir(folder);
	const target = `${root}/ci-results`;
	const there = new Set((await must(run, `mkdir -p ${q(target)} && ls -1A ${q(target)}`, "listing the CI results")).split("\n").map((l) => l.trim()));
	const names = readdirSync(dir)
		.filter((name) => CI_NAME.test(name) && lstatSync(join(dir, name)).isFile())
		.filter((name) => name === "latest.json" || !there.has(name))
		.sort((a, b) => Number(a === "latest.json") - Number(b === "latest.json") || a.localeCompare(b));
	for (const name of names) await sendFile(run, readFileSync(join(dir, name)), `${target}/${name}`, SEND_PIECE_BYTES);
}
