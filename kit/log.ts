// An agent's actions, read from its log: the files it wrote, the shell commands it ran with their exit codes, and its
// commits. A command that runs tests failed when it exited non-zero, or when its output shows failing tests: agents
// send most test runs through a pipe, which exits with the last command's status (task #149). A file counts as written when a file tool wrote it, or when a shell command did: a redirect such as a
// here-document's, tee, sed -i, cp, mv, or a Python or Node script that writes files (task #146). `at` is the log line
// of the call, so events keep the order the agent made them in. The events of one shell command share its line and keep
// the order they have in the command's text: `at` is the line plus the place in the command, as a fraction.
export type LogEvent =
	| { kind: "write"; path: string; at: number }
	| { kind: "run"; command: string; exitCode: number; failed: boolean; at: number }
	| { kind: "commit"; at: number };

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const TEST_RUNS = [
	/(^|[\s;&|(])(pnpm|npm|yarn|bun)\s+(run\s+|exec\s+)?test(:[\w:-]+)?\b/g,
	/(^|[\s;&|(/])(vitest|jest)(\s|$)/g,
	/(^|[\s;&|(/])playwright\s+test\b/g,
	/(^|[\s;&|(])node\s+(\S+\s+)*--test\b/g,
	/(^|[\s;&|(/])tsx\s+(\S+\s+)*--test\b/g,
];

/** Where the last test run starts in a command's text, or null when it runs none. */
function lastTestRun(text: string): number | null {
	let last: number | null = null;
	for (const pattern of TEST_RUNS) for (const m of text.matchAll(pattern)) last = Math.max(last ?? 0, m.index + m[1].length);
	return last;
}

/** A command that runs tests: a package script named test, vitest, jest, playwright test, node --test or tsx --test. Text inside a
 * here-document's body is data, not a command. */
export function isTestCommand(command: string): boolean {
	return lastTestRun(hereDocs(command).text) !== null;
}

/** Where a command's git commit starts in its text, or null when it has none. */
const commitAt = (text: string) => {
	const m = text.match(/(^|[\s;&|(])git\s+(-\S+\s+(\S+\s+)?)*commit\b/);
	return m?.index === undefined ? null : m.index + m[1].length;
};

/** git's line for a commit it made, such as "[main 1a2b3c4] subject". A command that commits and then fails, such as
 * `git commit && pnpm test`, still made the commit. */
const COMMIT_LINE = /^\[[^\]\s]+( \(root-commit\))? [0-9a-f]{7,}\] /m;

/** A test runner's count of failed tests, as vitest, jest, Playwright and node's test runner print it at the end. */
const FAILED_COUNTS = [/^\s*Test(?:s| Files)\s+[1-9]\d* failed\b/m, /^\s*Tests:\s+[1-9]\d* failed\b/m, /^\s*[1-9]\d* failed\s*$/m, /^\s*[#ℹ] fail [1-9]\d*\s*$/m];
/** The same summaries with tests passed and none failed. */
const PASSED_COUNTS = [/^\s*Tests\s+\d+ passed\b/m, /^\s*Tests:\s+\d+ passed\b/m, /^\s*\d+ passed \(/m, /^\s*[#ℹ] fail 0\s*$/m];
/** Lines that show a test file failed to load: vitest's FAIL for the whole file and its Failed Suites header, and an
 * import a test file names that can't be found, such as a source file not written yet. vitest's count of tests leaves
 * such a file out, so one of these lines shows failing tests even beside a count with none failed. */
const FAILED_FILES = [
	/^\s*FAIL\s+(\S+) \[ \1 \]/m,
	/⎯ Failed Suites [1-9]\d* ⎯/,
	/Cannot find module '[^']+' imported from \S*\btests?\//,
	/Failed to resolve import "[^"]+" from "\S*\btests?\//,
];
/** Lines printed only for a failing test: vitest's FAIL, × and Failed Tests header, Playwright's ✘, node's ✖, TAP's not
 * ok unless the test is marked TODO or SKIP, and a failed assertion or expect. */
const FAILED_LINES = [
	/^\s*FAIL\s+\S/m,
	/^\s*×\s/m,
	/⎯ Failed Tests [1-9]\d* ⎯/,
	/^\s*✘\s/m,
	/^\s*✖\s/m,
	/^\s*not ok \d+\b(?!.*#\s*(?:todo|skip))/im,
	/^\s*AssertionError\b/m,
	/^\s*Error: expect\(.*\)\.\w+\(.*\) failed/m,
];

/** Whether a test run's output shows failing tests. A count of failed tests decides, then a test file that failed to
 * load. Next a count with none failed decides, such as a flaky test that passed on retry. With no count, as when grep
 * or head kept only some lines, a line that only a failing test prints decides. Other errors, such as TypeScript's,
 * aren't read as a failing test. */
export function showsFailingTests(output: string): boolean {
	const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
	if (FAILED_COUNTS.some((p) => p.test(plain)) || FAILED_FILES.some((p) => p.test(plain))) return true;
	if (PASSED_COUNTS.some((p) => p.test(plain))) return false;
	return FAILED_LINES.some((p) => p.test(plain));
}

/** The events of one shell command: the files it writes, the run, and the commit when it made one, each placed in the
 * command's line by where it comes in the command's text. The run sits at the command's last test run, since the exit
 * code is the end's; a command with no test run has its run at the start. A command that runs tests failed when it
 * exited non-zero or its output shows failing tests; any other command, when it exited non-zero. */
function commandEvents(command: string, exitCode: number, at: number, output: string): LogEvent[] {
	const { text } = hereDocs(command);
	const place = (pos: number) => at + pos / (text.length + 1);
	const events: LogEvent[] = shellWrites(command).map((w) => ({ kind: "write", path: w.path, at: place(w.pos) }));
	const testRun = lastTestRun(text);
	events.push({ kind: "run", command, exitCode, failed: exitCode !== 0 || (testRun !== null && showsFailingTests(output)), at: place(testRun ?? 0) });
	const commit = commitAt(text);
	if (commit !== null && (exitCode === 0 || COMMIT_LINE.test(output))) events.push({ kind: "commit", at: place(commit) });
	return events;
}

/** A command's text with each here-document's body taken out, and the bodies in the order their << operators come. */
function hereDocs(command: string): { text: string; bodies: string[] } {
	const kept: string[] = [];
	const bodies: string[] = [];
	const pending: { delimiter: string; tabs: boolean; lines: string[] }[] = [];
	for (const line of command.split("\n")) {
		const doc = pending[0];
		if (doc) {
			if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) {
				bodies.push(doc.lines.join("\n"));
				pending.shift();
			} else doc.lines.push(line);
			continue;
		}
		kept.push(line);
		for (const m of line.matchAll(/(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w-]*))/g)) {
			pending.push({ delimiter: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-", lines: [] });
		}
	}
	for (const doc of pending) bodies.push(doc.lines.join("\n"));
	return { text: kept.join("\n"), bodies };
}

type Token = { word: string; pos: number } | { op: string; pos: number };

/** A command's words and operators, outside quotes. Quotes and backslashes are taken out of words, as the shell does; a
 * newline is a ; and a # at a word's start begins a comment. */
function tokens(text: string): Token[] {
	const out: Token[] = [];
	// Set inside the closures below too, so its type is given in full and not narrowed to null.
	let word = null as string | null;
	let start = 0;
	const end = () => {
		if (word !== null) out.push({ word, pos: start });
		word = null;
	};
	const add = (c: string, at: number) => {
		if (word === null) {
			word = "";
			start = at;
		}
		word += c;
	};
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "'") {
			const close = text.indexOf("'", i + 1);
			const stop = close < 0 ? text.length : close;
			add(text.slice(i + 1, stop), i);
			i = stop;
		} else if (c === '"') {
			add("", i);
			for (i++; i < text.length && text[i] !== '"'; i++) {
				if (text[i] === "\\" && i + 1 < text.length && "$`\"\\\n".includes(text[i + 1])) {
					if (text[i + 1] !== "\n") word += text[i + 1];
					i++;
				} else word += text[i];
			}
		} else if (c === "\\") {
			if (text[i + 1] !== "\n") add(text[i + 1] ?? "", i);
			i++;
		} else if (c === "#" && word === null) {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (c === "\n") {
			end();
			out.push({ op: ";", pos: i });
		} else if (/\s/.test(c)) end();
		else if (/[<>|&;()]/.test(c)) {
			// A number just before > or < is the stream it redirects, not a word.
			if (word !== null && /^\d+$/.test(word) && /[<>]/.test(c) && start + word.length === i) word = null;
			else end();
			let op = c;
			while (i + 1 < text.length && /[<>|&;-]/.test(text[i + 1]) && OPERATORS.has(op + text[i + 1])) op += text[++i];
			out.push({ op, pos: i - op.length + 1 });
		} else add(c, i);
	}
	end();
	return out;
}

const OPERATORS = new Set(["||", "&&", ";;", ">>", ">|", ">&", "&>", "&>>", "<<", "<<-", "<<<", "<&", "<>", "|&"]);
const SEPARATORS = new Set(["|", "||", "&&", ";", ";;", "&", "|&", "(", ")"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>"]);
const INTERPRETERS = new Set(["python", "python3", "node", "tsx", "bun", "deno"]);
const SCRIPT_WRITES = /\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"][wax]b?\+?['"]|\.write_(?:text|bytes)\(|\b(?:writeFileSync|appendFileSync|writeFile|appendFile)\(/;
const PATH_LITERAL = /(['"`])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z]{1,5})\1/g;

/** The paths a script names, when it writes files: every quoted path with an extension. A script that reads one file and
 * writes another counts both. */
const scriptWrites = (script: string, pos: number) =>
	SCRIPT_WRITES.test(script) ? [...new Set([...script.matchAll(PATH_LITERAL)].map((m) => m[2]))].map((path) => ({ path, pos })) : [];

/** The files a shell command writes, each with where it comes in the command's text (here-document bodies taken out):
 * a redirect to a file, tee's files, sed -i's files, cp's and mv's last path, and the paths a Python or Node script
 * names when it writes files, whether it comes in a here-document or after -c or -e. A redirect to a stream or to
 * /dev/null isn't a write. Text in quotes or in a here-document's body isn't read as a command. */
export function shellWrites(command: string): { path: string; pos: number }[] {
	const { text, bodies } = hereDocs(command);
	const writes: { path: string; pos: number }[] = [];
	let simple: Token[] = [];
	let docs = 0;
	const finish = () => {
		const words: { word: string; pos: number }[] = [];
		let script: string | null = null;
		for (let k = 0; k < simple.length; k++) {
			const t = simple[k];
			if ("word" in t) {
				words.push(t);
				continue;
			}
			const target = simple[k + 1];
			if (target && "word" in target) {
				k++;
				if (WRITE_REDIRECTS.has(t.op) && target.word !== "/dev/null") writes.push({ path: target.word, pos: target.pos });
				if (t.op === "<<" || t.op === "<<-") script = bodies[docs++] ?? null;
			}
		}
		const args = words.slice(words.findIndex((w) => !/^\w+=/.test(w.word)));
		const name = args[0]?.word.split("/").pop() ?? "";
		const rest = args.slice(1);
		if (name === "tee") writes.push(...rest.filter((w) => !w.word.startsWith("-")).map((w) => ({ path: w.word, pos: w.pos })));
		if (name === "sed" && rest.some((w) => /^-[a-zA-Z]*i/.test(w.word) || w.word.startsWith("--in-place"))) {
			let scripted = false;
			const files: typeof rest = [];
			for (let k = 0; k < rest.length; k++) {
				const w = rest[k].word;
				if (w === "-e" || w === "-f" || w === "--expression" || w === "--file") {
					scripted = true;
					k++;
				} else if (w.startsWith("--expression=") || w.startsWith("--file=")) scripted = true;
				else if (w.startsWith("-")) continue;
				else if (!scripted) scripted = true;
				else files.push(rest[k]);
			}
			writes.push(...files.map((w) => ({ path: w.word, pos: w.pos })));
		}
		if (name === "cp" || name === "mv") {
			const paths = rest.filter((w) => !w.word.startsWith("-"));
			if (paths.length >= 2) writes.push({ path: paths[paths.length - 1].word, pos: paths[paths.length - 1].pos });
		}
		if (INTERPRETERS.has(name)) {
			const inline = rest.findIndex((w) => w.word === "-c" || w.word === "-e" || w.word === "--eval");
			if (inline >= 0 && rest[inline + 1]) writes.push(...scriptWrites(rest[inline + 1].word, args[0].pos));
			if (script !== null) writes.push(...scriptWrites(script, args[0].pos));
		}
		simple = [];
	};
	for (const t of tokens(text)) {
		if ("op" in t && SEPARATORS.has(t.op)) finish();
		else simple.push(t);
	}
	finish();
	return writes;
}

type Block = { type?: string; id?: string; name?: string; input?: { command?: string; file_path?: string; notebook_path?: string }; tool_use_id?: string; is_error?: boolean; content?: unknown };

const text = (content: unknown) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map((c: { text?: string }) => c?.text ?? "").join("\n") : "";

/** A Managed Agents log: one session event per line, as the kit's adapter writes them. Calls are agent.tool_use events,
 * with the tools bash, write and edit; results are agent.tool_result events, which say is_error but no exit code, so a
 * failed command counts as exit 1. */
function normalizeManaged(lines: string[]): LogEvent[] {
	const calls = new Map<string, { at: number; name: string; input: Block["input"] }>();
	const events: LogEvent[] = [];
	lines.forEach((line, at) => {
		let event: { type?: string; id?: string; name?: string; input?: Block["input"]; tool_use_id?: string; is_error?: boolean; content?: unknown };
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		if (event.type === "agent.tool_use" && event.id && event.name) calls.set(event.id, { at, name: event.name, input: event.input });
		if (event.type !== "agent.tool_result" || !event.tool_use_id) return;
		const call = calls.get(event.tool_use_id);
		if (!call) return;
		const exitCode = event.is_error ? 1 : 0;
		if ((call.name === "write" || call.name === "edit") && call.input?.file_path && !event.is_error) events.push({ kind: "write", path: call.input.file_path, at: call.at });
		if (call.name === "bash" && typeof call.input?.command === "string") events.push(...commandEvents(call.input.command, exitCode, call.at, text(event.content)));
	});
	return events.sort((a, b) => a.at - b.at);
}

type AgStepLine = { step?: { type?: string; id?: string; call_id?: string; name?: string; is_error?: boolean; result?: unknown; arguments?: { language?: string; code?: unknown; TargetFile?: unknown } } };

/** An Antigravity log: one step per line, as the kit's adapter writes them, `{ interaction, index, step }` (task #167).
 * Code executions are code_execution_call and code_execution_result steps; a result says is_error but no exit code, so a
 * failed one counts as exit 1. A Python or Node execution is read as that script run from the shell, so the writes it
 * names count. The agent's file tools are function_call and function_result steps, and a call whose arguments name a
 * TargetFile writes it, as write_to_file and replace_file_content do. */
function normalizeAntigravity(lines: string[]): LogEvent[] {
	const calls = new Map<string, { at: number; step: NonNullable<AgStepLine["step"]> }>();
	const events: LogEvent[] = [];
	lines.forEach((line, at) => {
		let step: AgStepLine["step"];
		try {
			step = (JSON.parse(line) as AgStepLine).step;
		} catch {
			return;
		}
		if (!step?.type) return;
		if ((step.type === "code_execution_call" || step.type === "function_call") && step.id) calls.set(step.id, { at, step });
		if ((step.type !== "code_execution_result" && step.type !== "function_result") || !step.call_id) return;
		const call = calls.get(step.call_id);
		if (!call) return;
		const args = call.step.arguments;
		if (call.step.type === "function_call") {
			if (typeof args?.TargetFile === "string" && !step.is_error) events.push({ kind: "write", path: args.TargetFile, at: call.at });
			return;
		}
		if (typeof args?.code !== "string") return;
		const language = (args.language ?? "bash").toLowerCase();
		const command = language === "python" ? `python3 - <<'KIT_CODE_END'\n${args.code}\nKIT_CODE_END` : /^(javascript|js|node)$/.test(language) ? `node --input-type=module <<'KIT_CODE_END'\n${args.code}\nKIT_CODE_END` : args.code;
		events.push(...commandEvents(command, step.is_error ? 1 : 0, call.at, typeof step.result === "string" ? step.result : ""));
	});
	return events.sort((a, b) => a.at - b.at);
}

/** An AgentCore harness log: one line per call, result, text or stop, as the kit's adapter writes them (ac-client.ts).
 * The tools are shell {command}, write and edit {path} (probe of 2026-12-12). A shell result is JSON with its stdout,
 * stderr and exit_code, and its status says success even when the command failed, so the exit code comes from the JSON;
 * a result that isn't JSON counts as exit 1 when its status is error. */
function normalizeAgentCore(lines: string[]): LogEvent[] {
	const calls = new Map<string, { at: number; name: string; input: { command?: unknown; path?: unknown } }>();
	const events: LogEvent[] = [];
	lines.forEach((line, at) => {
		let entry: { type?: string; id?: string; name?: string; input?: { command?: unknown; path?: unknown }; toolUseId?: string; status?: string; text?: string };
		try {
			entry = JSON.parse(line);
		} catch {
			return;
		}
		if (entry.type === "tool_use" && entry.id && entry.name) calls.set(entry.id, { at, name: entry.name, input: entry.input ?? {} });
		if (entry.type !== "tool_result" || !entry.toolUseId) return;
		const call = calls.get(entry.toolUseId);
		if (!call) return;
		const failed = entry.status === "error";
		if ((call.name === "write" || call.name === "edit") && typeof call.input.path === "string" && !failed) events.push({ kind: "write", path: call.input.path, at: call.at });
		if (call.name !== "shell" || typeof call.input.command !== "string") return;
		const raw = entry.text ?? "";
		let exitCode = failed ? 1 : 0;
		let output = raw;
		try {
			const result = JSON.parse(raw) as { stdout?: unknown; stderr?: unknown; exit_code?: unknown };
			if (typeof result.exit_code === "number") exitCode = result.exit_code;
			output = [result.stdout, result.stderr].filter((part) => typeof part === "string").join("\n");
		} catch {}
		events.push(...commandEvents(call.input.command, exitCode, call.at, output));
	});
	return events.sort((a, b) => a.at - b.at);
}

export type LogSource = "claude-code" | "managed-agents" | "openai-agents" | "antigravity" | "agentcore";

export function normalize(source: LogSource, lines: string[]): LogEvent[] {
	if (source === "managed-agents") return normalizeManaged(lines);
	if (source === "agentcore") return normalizeAgentCore(lines);
	if (source === "openai-agents") return normalizeOpenAi(lines);
	if (source === "antigravity") return normalizeAntigravity(lines);
	const calls = new Map<string, { at: number; name: string; input: Block["input"] }>();
	const events: LogEvent[] = [];
	lines.forEach((line, at) => {
		let event: { type?: string; message?: { content?: unknown } };
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		const blocks = Array.isArray(event.message?.content) ? (event.message.content as Block[]) : [];
		for (const block of blocks) {
			if (event.type === "assistant" && block.type === "tool_use" && block.id && block.name) {
				calls.set(block.id, { at, name: block.name, input: block.input });
			}
			if (event.type === "user" && block.type === "tool_result" && block.tool_use_id) {
				const call = calls.get(block.tool_use_id);
				if (!call) continue;
				const exitCode = block.is_error ? Number(text(block.content).match(/^Exit code (\d+)/)?.[1] ?? 1) : 0;
				const path = call.input?.file_path ?? call.input?.notebook_path;
				if (WRITE_TOOLS.has(call.name) && path && !block.is_error) events.push({ kind: "write", path, at: call.at });
				if (call.name === "Bash" && typeof call.input?.command === "string") events.push(...commandEvents(call.input.command, exitCode, call.at, text(block.content)));
			}
		}
	});
	return events.sort((a, b) => a.at - b.at);
}

/** The Agents API runs each command as /bin/bash -lc <word>, the word quoted in single quotes ('\\'' or '"'"' for a quote
 * inside) or in double quotes. This gives the command inside, with the shell's quoting undone. A command that isn't one
 * word after the shell stays as it is, unless OpenAI's redaction of a secret broke its quoting: then it is the text
 * between the first and the last quote, with the quotes inside put back as well as they can be. */
export function unwrapShell(command: string): string {
	const word = command.match(/^\/bin\/(?:ba)?sh -l?c ([\s\S]*)$/)?.[1];
	if (word === undefined) return command;
	let out = "";
	for (let i = 0; i < word.length; i++) {
		const c = word[i];
		if (c === "'") {
			const close = word.indexOf("'", i + 1);
			if (close < 0) return redacted(command, word);
			out += word.slice(i + 1, close);
			i = close;
		} else if (c === '"') {
			for (i++; i < word.length && word[i] !== '"'; i++) {
				if (word[i] === "\\" && i + 1 < word.length && "$`\"\\\n".includes(word[i + 1])) {
					if (word[i + 1] !== "\n") out += word[i + 1];
					i++;
				} else out += word[i];
			}
			if (i >= word.length) return redacted(command, word);
		} else if (c === "\\") out += word[++i] ?? "";
		else if (/\s/.test(c)) return redacted(command, word);
		else out += c;
	}
	return out;
}

function redacted(command: string, word: string): string {
	if (!command.includes("[REDACTED")) return command;
	const quote = word[0];
	if (quote !== "'" && quote !== '"') return command;
	const inner = word.slice(1, word.endsWith(quote) && word.length > 1 ? -1 : undefined);
	return quote === "'" ? inner.split("'\\''").join("'").split(`'"'"'`).join("'") : inner.replace(/\\\n/g, "").replace(/\\([$`"\\])/g, "$1");
}

/** An Agents API log: one session item per line, as the kit's adapter writes them when each is done. A command_execution
 * item is a run with its exit code; one with no exit code, such as a cancelled one, is left out. The API has no item for
 * its file editor's writes, so the only writes this log shows are the shell's. */
function normalizeOpenAi(lines: string[]): LogEvent[] {
	const events: LogEvent[] = [];
	lines.forEach((line, at) => {
		let item: { type?: string; command?: unknown; exit_code?: unknown; output?: unknown };
		try {
			item = JSON.parse(line);
		} catch {
			return;
		}
		if (item.type !== "command_execution" || typeof item.command !== "string" || typeof item.exit_code !== "number") return;
		events.push(...commandEvents(unwrapShell(item.command), item.exit_code, at, typeof item.output === "string" ? item.output : ""));
	});
	return events.sort((a, b) => a.at - b.at);
}
