// Tests for log.ts and testfirst.ts: reading an agent's actions from its log, and the share of test-first steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isTestCommand, type LogEvent, normalize, shellWrites, showsFailingTests, unwrapShell } from "./log.ts";
import { testFirstShare } from "./testfirst.ts";

const isTest = (path: string) => /(^|\/)tests\//.test(path) || /\.test\.[jt]s$/.test(path);
const write = (path: string, at: number): LogEvent => ({ kind: "write", path, at });
const run = (command: string, exitCode: number, at: number): LogEvent => ({ kind: "run", command, exitCode, failed: exitCode !== 0, at });
const commit = (at: number): LogEvent => ({ kind: "commit", at });
/** Events with only their log line: the events of one command are placed inside its line by where they come in it. */
const byLine = (events: LogEvent[]) => events.map((e) => ({ ...e, at: Math.floor(e.at) }));

test("a step with a failing test run before any source write counts", () => {
	const events = [write("/r/tests/unit/deck.test.ts", 1), run("pnpm test:unit", 1, 2), write("/r/src/rules/deck.ts", 3), run("pnpm test:unit", 0, 4), commit(5)];
	assert.deepEqual(testFirstShare(events, isTest), { steps: 1, testFirst: 1 });
});

test("a step that writes source first doesn't count", () => {
	const events = [write("/r/src/rules/deck.ts", 1), write("/r/tests/unit/deck.test.ts", 2), run("pnpm test:unit", 1, 3), write("/r/src/rules/deck.ts", 4), commit(5)];
	assert.deepEqual(testFirstShare(events, isTest), { steps: 1, testFirst: 0 });
});

test("a step with no test run doesn't count", () => {
	const events = [write("/r/tests/unit/deck.test.ts", 1), write("/r/src/rules/deck.ts", 2), commit(3)];
	assert.deepEqual(testFirstShare(events, isTest), { steps: 1, testFirst: 0 });
});

test("a passing test run before the source write doesn't count", () => {
	const events = [write("/r/tests/unit/deck.test.ts", 1), run("pnpm test:unit", 0, 2), write("/r/src/rules/deck.ts", 3), commit(4)];
	assert.deepEqual(testFirstShare(events, isTest), { steps: 1, testFirst: 0 });
});

test("steps are cut at commits, and a step with no source write isn't a step", () => {
	const events = [
		write("/r/docs/decisions.md", 1), commit(2),
		write("/r/tests/unit/a.test.ts", 3), run("npx vitest run", 1, 4), write("/r/src/a.ts", 5), commit(6),
		write("/r/src/b.ts", 7), commit(8),
		write("/r/tests/unit/c.test.ts", 9), run("node --test tests/unit", 1, 10), write("/r/src/c.ts", 11),
	];
	assert.deepEqual(testFirstShare(events, isTest), { steps: 3, testFirst: 2 });
});

test("test commands", () => {
	for (const c of ["pnpm test", "pnpm test:unit", "npm run test", "npx vitest run tests/unit", "pnpm exec jest", "npx playwright test", "node --test tests/", "node --experimental-strip-types --test x.ts", "cd /r && pnpm test:all", "pnpm exec tsx --test tests/unit/a.test.ts", "/tmp/run pnpm exec tsx --test tests/"]) {
		assert.ok(isTestCommand(c), c);
	}
	for (const c of ["git commit -m 'add test for deck'", "ls tests/unit", "cat test.txt", "pnpm build"]) assert.ok(!isTestCommand(c), c);
});

// Field names as the Managed Agents probe's own log has them (2026-12-11): one event per line, tool calls as
// agent.tool_use with name and input, results as agent.tool_result with tool_use_id and is_error, and no exit code.
test("normalize reads a Managed Agents log", () => {
	const use = (id: string, name: string, input: object) => JSON.stringify({ type: "agent.tool_use", id, name, input, evaluated_permission: "allow", processed_at: "t" });
	const result = (id: string, isError: boolean, text: string) => JSON.stringify({ type: "agent.tool_result", id: `r-${id}`, tool_use_id: id, is_error: isError, content: [{ type: "text", text }], processed_at: "t" });
	const lines = [
		JSON.stringify({ type: "session.status_running", id: "s0" }),
		use("t1", "write", { file_path: "/workspace/r/tests/unit/a.test.ts", content: "x" }),
		result("t1", false, "File created: /workspace/r/tests/unit/a.test.ts"),
		use("t2", "bash", { command: "pnpm test:unit" }),
		result("t2", true, "FAIL tests/unit/a.test.ts"),
		use("t3", "edit", { file_path: "/workspace/r/src/a.ts", old_string: "a", new_string: "b" }),
		result("t3", false, "File updated: /workspace/r/src/a.ts"),
		use("t4", "bash", { command: "git add -A && git commit -m step" }),
		result("t4", false, "[main abc] step"),
		use("t5", "write", { file_path: "/workspace/r/src/b.ts", content: "y" }),
		result("t5", true, "error"),
		use("t6", "read", { file_path: "/workspace/r/src/a.ts" }),
		result("t6", false, "a"),
		"not json",
	];
	assert.deepEqual(byLine(normalize("managed-agents", lines)), [
		{ kind: "write", path: "/workspace/r/tests/unit/a.test.ts", at: 1 },
		{ kind: "run", command: "pnpm test:unit", exitCode: 1, failed: true, at: 3 },
		{ kind: "write", path: "/workspace/r/src/a.ts", at: 5 },
		{ kind: "run", command: "git add -A && git commit -m step", exitCode: 0, failed: false, at: 7 },
		{ kind: "commit", at: 7 },
	]);
});

test("normalize reads an Agents API log: each command item is a run with its exit code, without the shell wrapper", () => {
	const item = (id: string, command: string, status: string, exitCode: number | null) =>
		JSON.stringify({ type: "command_execution", id, turn_id: "turn_1", command, cwd: "/workspace", status, output: "x", exit_code: exitCode, duration_ms: 10 });
	const lines = [
		JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "build it" }], status: "completed", phase: null }),
		item("e1", "/bin/bash -lc 'pnpm test:unit'", "failed", 1),
		item("e2", "/bin/bash -lc 'git add -A && git commit -m '\\''step one'\\'''", "completed", 0),
		item("e3", "/bin/bash -lc 'git commit -m nothing'", "failed", 1),
		item("e4", "/bin/bash -lc 'cat > src/a.ts <<EOF\nexport const a = 1;\nEOF'", "completed", 0),
		item("e5", "/bin/bash -lc 'pnpm test'", "incomplete", null),
		item("e6", "node --test tests/a.test.ts", "completed", 0),
		"not json",
	];
	const events = normalize("openai-agents", lines);
	assert.deepEqual(byLine(events), [
		{ kind: "run", command: "pnpm test:unit", exitCode: 1, failed: true, at: 1 },
		{ kind: "run", command: "git add -A && git commit -m 'step one'", exitCode: 0, failed: false, at: 2 },
		{ kind: "commit", at: 2 },
		{ kind: "run", command: "git commit -m nothing", exitCode: 1, failed: true, at: 3 },
		{ kind: "run", command: "cat > src/a.ts <<EOF\nexport const a = 1;\nEOF", exitCode: 0, failed: false, at: 4 },
		{ kind: "write", path: "src/a.ts", at: 4 },
		{ kind: "run", command: "node --test tests/a.test.ts", exitCode: 0, failed: false, at: 6 },
	]);
	assert.ok(isTestCommand(events[0].kind === "run" ? events[0].command : ""));
});

test("normalize reads an Antigravity log: a bash code execution is a run, a file tool's write a write, a commit a commit", () => {
	// The step shapes the Antigravity probe and its checks logged on 2026-12-12: code_execution_call and _result, whose
	// result has is_error and no exit code, and function_call and _result for the agent's file tools.
	const line = (index: number, step: object) => JSON.stringify({ interaction: "int_1", index, step });
	const lines = [
		line(0, { type: "thought", signature: "s" }),
		line(1, { id: "c1", type: "function_call", name: "write_to_file", arguments: { TargetFile: "/workspace/tests/unit/a.test.ts", CodeContent: "x", Overwrite: true } }),
		line(2, { call_id: "c1", type: "function_result", name: "write_to_file", is_error: false, result: "Created file file:///workspace/tests/unit/a.test.ts" }),
		line(3, { id: "c2", type: "code_execution_call", arguments: { language: "bash", code: "pnpm test:unit" } }),
		line(4, { call_id: "c2", type: "code_execution_result", is_error: true, result: "[STDOUT]\nFAIL tests/unit/a.test.ts\n\n\n[STDERR]\n" }),
		line(5, { id: "c3", type: "function_call", name: "replace_file_content", arguments: { TargetFile: "/workspace/src/a.ts", ReplacementChunks: [] } }),
		line(6, { call_id: "c3", type: "function_result", name: "replace_file_content", is_error: false, result: "ok" }),
		line(7, { id: "c4", type: "code_execution_call", arguments: { language: "bash", code: "git add -A && git commit -m step" } }),
		line(8, { call_id: "c4", type: "code_execution_result", is_error: false, result: "[STDOUT]\n[main abc] step\n\n\n[STDERR]\n" }),
		line(9, { id: "c5", type: "function_call", name: "write_to_file", arguments: { TargetFile: "/workspace/src/b.ts" } }),
		line(10, { call_id: "c5", type: "function_result", name: "write_to_file", is_error: true, result: "error" }),
		line(11, { id: "c6", type: "function_call", name: "view_file", arguments: { AbsolutePath: "/workspace/src/a.ts" } }),
		line(12, { call_id: "c6", type: "function_result", name: "view_file", is_error: false, result: "a" }),
		line(13, { id: "c7", type: "code_execution_call", arguments: { language: "python", code: "open('src/c.ts', 'w').write('x')" } }),
		line(14, { call_id: "c7", type: "code_execution_result", is_error: false, result: "" }),
		line(15, { id: "c8", type: "code_execution_call", arguments: { language: "bash", code: "pnpm test" } }),
		"not json",
	];
	const events = byLine(normalize("antigravity", lines));
	assert.deepEqual(
		events.filter((e) => !(e.kind === "run" && e.command.startsWith("python3"))),
		[
			{ kind: "write", path: "/workspace/tests/unit/a.test.ts", at: 1 },
			{ kind: "run", command: "pnpm test:unit", exitCode: 1, failed: true, at: 3 },
			{ kind: "write", path: "/workspace/src/a.ts", at: 5 },
			{ kind: "run", command: "git add -A && git commit -m step", exitCode: 0, failed: false, at: 7 },
			{ kind: "commit", at: 7 },
			{ kind: "write", path: "src/c.ts", at: 13 },
		],
		"a failed write, a read and a call with no result yet leave nothing",
	);
	assert.equal(events.filter((e) => e.kind === "run" && e.command.startsWith("python3")).length, 1, "a Python execution is a run of its script");
});

test("a command that isn't one quoted word after the shell stays as it is", () => {
	assert.equal(unwrapShell("/bin/bash -lc 'pnpm test' && rm -rf 'x'"), "/bin/bash -lc 'pnpm test' && rm -rf 'x'");
	assert.equal(unwrapShell("/bin/bash -lc pnpm test"), "/bin/bash -lc pnpm test");
	assert.equal(unwrapShell("/bin/sh -c 'pnpm test'"), "pnpm test");
});

test("a command in double quotes after the shell is unwrapped, with its backslash escapes undone", () => {
	assert.equal(unwrapShell('/bin/bash -lc "pnpm test:e2e --grep \'whole hand\' >/tmp/red 2>&1"'), "pnpm test:e2e --grep 'whole hand' >/tmp/red 2>&1");
	assert.equal(unwrapShell('/bin/bash -lc "git commit -m \\"step \\$one\\" && echo \\\\ done"'), 'git commit -m "step $one" && echo \\ done');
	assert.equal(unwrapShell('/bin/bash -lc "a" && rm "b"'), '/bin/bash -lc "a" && rm "b"');
	assert.equal(unwrapShell('/bin/bash -lc "pnpm \\\nlint"'), "pnpm lint", "a backslash before a newline joins the lines");
	const events = normalize("openai-agents", [JSON.stringify({ type: "command_execution", command: '/bin/bash -lc "git add -A && git commit -m \\"two\\""', exit_code: 0, status: "completed" })]);
	assert.deepEqual(byLine(events), [{ kind: "run", command: 'git add -A && git commit -m "two"', exitCode: 0, failed: false, at: 0 }, { kind: "commit", at: 0 }]);
});

test("normalize reads Bash calls and results from stream-json", () => {
	const lines = [
		JSON.stringify({ type: "system", subtype: "init", session_id: "s" }),
		JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/r/tests/unit/a.test.ts", content: "x" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "File created" }] } }),
		JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "run it" }, { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test:unit" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Exit code 1\nFAIL" }] } }),
		JSON.stringify({ type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "t3", name: "Edit", input: { file_path: "/r/src/a.ts", old_string: "a", new_string: "b" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "ok" }] } }),
		JSON.stringify({ type: "assistant", message: { id: "m4", content: [{ type: "tool_use", id: "t4", name: "Bash", input: { command: "git add -A && git commit -m step" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t4", is_error: false, content: [{ type: "text", text: "[main abc] step" }] }] } }),
		JSON.stringify({ type: "assistant", message: { id: "m5", content: [{ type: "tool_use", id: "t5", name: "Write", input: { file_path: "/r/src/b.ts" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t5", is_error: true, content: "denied" }] } }),
		"not json",
	];
	assert.deepEqual(byLine(normalize("claude-code", lines)), [
		{ kind: "write", path: "/r/tests/unit/a.test.ts", at: 1 },
		{ kind: "run", command: "pnpm test:unit", exitCode: 1, failed: true, at: 3 },
		{ kind: "write", path: "/r/src/a.ts", at: 5 },
		{ kind: "run", command: "git add -A && git commit -m step", exitCode: 0, failed: false, at: 7 },
		{ kind: "commit", at: 7 },
	]);
});

// Files written from the shell (task #146). Agents write many files with a here-document or a short script, so the
// measure reads those as writes too, in the order they come in the command.
const paths = (command: string) => shellWrites(command).map((w) => w.path);

test("a here-document's redirect is a write, in either order, and an append is too", () => {
	assert.deepEqual(paths("cat > src/a.ts <<'EOF'\nexport const a = 1\nEOF"), ["src/a.ts"]);
	assert.deepEqual(paths('cat <<"EOF" > tests/a.test.ts\nx\nEOF'), ["tests/a.test.ts"]);
	assert.deepEqual(paths("cat >>docs/decisions.md <<-EOF\n\tx\n\tEOF"), ["docs/decisions.md"]);
});

test("redirects to files are writes, in the command's order; redirects to a stream or /dev/null aren't", () => {
	assert.deepEqual(paths("echo x > a.txt; printf '%s' y >> b.txt"), ["a.txt", "b.txt"]);
	assert.deepEqual(paths("pnpm test > /tmp/out.log 2>&1"), ["/tmp/out.log"]);
	assert.deepEqual(paths("pnpm test 2>/dev/null >&2; ls &>/dev/null"), []);
	assert.deepEqual(paths("pnpm test &> /tmp/all.log"), ["/tmp/all.log"]);
});

test("a > inside quotes or inside a here-document's body isn't a redirect", () => {
	assert.deepEqual(paths("grep -n '=>' src/a.ts; node -e \"console.log(1 > 0)\""), []);
	assert.deepEqual(paths("cat > README.md <<'EOF'\nRun pnpm test > out.txt\nEOF"), ["README.md"]);
});

test("tee, sed -i, cp and mv write the files they name", () => {
	assert.deepEqual(paths("pnpm test | tee /tmp/t.log; tee -a a.log b.log < x"), ["/tmp/t.log", "a.log", "b.log"]);
	assert.deepEqual(paths("sed -i 's/a/b/' src/a.ts src/b.ts"), ["src/a.ts", "src/b.ts"]);
	assert.deepEqual(paths("sed -i.bak -e 's/a/b/' -e 's/c/d/' src/a.ts"), ["src/a.ts"]);
	assert.deepEqual(paths("sed -n '1,5p' src/a.ts"), []);
	assert.deepEqual(paths("cp tests/a.test.ts tests/b.test.ts && mv -f x.ts src/y.ts"), ["tests/b.test.ts", "src/y.ts"]);
});

test("each line of a command is a command of its own", () => {
	assert.deepEqual(paths("mkdir -p scripts\nsed -i \"1s#a#b#\" tests/e2e/table.spec.ts\ncp a b"), ["tests/e2e/table.spec.ts", "b"]);
});

test("a Python or Node script that writes files writes the paths it names; one that only reads writes nothing", () => {
	assert.deepEqual(paths("python3 - <<'PY'\np='src/a.ts'\ns=open(p).read().replace('a','b')\nopen(p,'w').write(s)\nPY"), ["src/a.ts"]);
	assert.deepEqual(paths("python - <<'PY'\nfrom pathlib import Path\nfor f in ['src/a.ts', 'tests/a.test.ts']:\n    p = Path(f); p.write_text(p.read_text().replace('a', 'b'))\nPY"), ["src/a.ts", "tests/a.test.ts"]);
	assert.deepEqual(paths("python3 - <<'PY'\nprint(open('src/a.ts').read())\nPY"), []);
	assert.deepEqual(paths("node --input-type=module <<'EOF'\nimport {writeFileSync} from 'node:fs'\nwriteFileSync('tests/x.test.ts', '')\nEOF"), ["tests/x.test.ts"]);
	assert.deepEqual(paths("node -e \"require('fs').writeFileSync('src/a.ts', 'x')\""), ["src/a.ts"]);
	assert.deepEqual(paths("python3 -c \"print(open('src/a.ts').read())\""), []);
});

test("a command that runs tests or commits only inside a here-document's body does neither", () => {
	assert.ok(!isTestCommand("cat > README.md <<'EOF'\nRun pnpm test, then git commit -m x\nEOF"));
	assert.ok(isTestCommand("cat > tests/a.test.ts <<'EOF'\nx\nEOF\npnpm test tests/a.test.ts"));
	const events = normalize("openai-agents", [JSON.stringify({ type: "command_execution", command: "/bin/bash -lc 'cat > README.md <<EOF\ngit commit -m x\nEOF'", exit_code: 0, output: "" })]);
	assert.deepEqual(events.map((e) => e.kind).sort(), ["run", "write"]);
});

test("a command quoted with '\"'\"' or broken by OpenAI's redaction is unwrapped", () => {
	assert.equal(unwrapShell(`/bin/bash -lc 'cat > a <<'"'"'EOF'"'"'\nx\nEOF'`), "cat > a <<'EOF'\nx\nEOF");
	assert.equal(unwrapShell('/bin/bash -lc "cat > src/a.ts <<\'EOF\'\nconst u = [REDACTED_SECRET]", 1\nEOF"'), "cat > src/a.ts <<'EOF'\nconst u = [REDACTED_SECRET]\", 1\nEOF");
	assert.equal(unwrapShell('/bin/bash -lc "a" && rm "b"'), '/bin/bash -lc "a" && rm "b"');
});

// The Agents API sends a command as /bin/bash -lc '<command>', with each quote inside written '\\''.
const oaItem = (command: string, exitCode: number, output = "") =>
	JSON.stringify({ type: "command_execution", command: `/bin/bash -lc '${command.split("'").join("'\\''")}'`, exit_code: exitCode, output });

test("an Agents API step whose test is written and fails before the source is written counts as test-first", () => {
	const lines = [
		oaItem("cat > tests/unit/a.test.ts <<'EOF'\ntest('a', () => {})\nEOF\npnpm exec tsx --test tests/unit/a.test.ts", 1),
		oaItem("cat > src/a.ts <<'EOF'\nexport const a = 1\nEOF\npnpm test && git add -A && git commit -m a", 0, "[main 1a2b3c4] a\n"),
	];
	const events = normalize("openai-agents", lines);
	assert.deepEqual(events.map((e) => e.kind), ["write", "run", "write", "run", "commit"]);
	assert.deepEqual(testFirstShare(events, isTest), { steps: 1, testFirst: 1 });
});

test("inside one command, a source write before the failing test run, or a run that passes at the end, doesn't count", () => {
	const writeBoth = oaItem("cat > tests/a.test.ts <<'EOF'\nx\nEOF\ncat > src/a.ts <<'EOF'\ny\nEOF\npnpm test", 1);
	assert.deepEqual(testFirstShare(normalize("openai-agents", [writeBoth, oaItem("git commit -am a", 0)]), isTest), { steps: 1, testFirst: 0 });
	const passLast = oaItem("cat > tests/a.test.ts <<'EOF'\nx\nEOF\npnpm test tests/a.test.ts; cat > src/a.ts <<'EOF'\ny\nEOF", 0);
	assert.deepEqual(testFirstShare(normalize("openai-agents", [passLast, oaItem("git commit -am a", 0)]), isTest), { steps: 1, testFirst: 0 });
});

test("a write after a commit in the same command belongs to the next step", () => {
	const events = normalize("openai-agents", [oaItem("git add -A && git commit -m a && cat > src/b.ts <<'EOF'\nx\nEOF", 0, "[main 1a2b3c4] a\n")]);
	assert.deepEqual(events.map((e) => e.kind), ["run", "commit", "write"]);
});

test("a commit shows in a failed command's output and still cuts the step; a refused commit doesn't", () => {
	// The failing test run comes after the commit, so it belongs to the next step.
	const committed = normalize("openai-agents", [oaItem("git add -A && git commit -m a && pnpm test", 1, "[main 1a2b3c4] a\n 2 files changed\n# fail 1\n")]);
	assert.deepEqual(committed.map((e) => e.kind), ["commit", "run"]);
	const refused = normalize("openai-agents", [oaItem("git commit -m a", 1, "nothing to commit, working tree clean\n")]);
	assert.deepEqual(refused.map((e) => e.kind), ["run"]);
	const cc = normalize("claude-code", [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git commit -am a && pnpm test" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Exit code 1\n[wt/x 1a2b3c4] a\nFAIL" }] } }),
	]);
	assert.deepEqual(cc.map((e) => e.kind), ["commit", "run"]);
	const ma = normalize("managed-agents", [
		JSON.stringify({ type: "agent.tool_use", id: "t1", name: "bash", input: { command: "git commit -am a; false" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "[main (root-commit) 1a2b3c4] a" }] }),
	]);
	assert.deepEqual(ma.map((e) => e.kind), ["run", "commit"]);
});

test("Claude Code's and Managed Agents' shell writes are writes too", () => {
	const cc = normalize("claude-code", [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat > /r/src/a.ts <<'EOF'\nx\nEOF" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] } }),
	]);
	assert.deepEqual(cc.filter((e) => e.kind === "write").map((e) => (e.kind === "write" ? e.path : "")), ["/r/src/a.ts"]);
	const ma = normalize("managed-agents", [
		JSON.stringify({ type: "agent.tool_use", id: "t1", name: "bash", input: { command: "sed -i 's/a/b/' /w/tests/a.test.ts" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t1", is_error: false, content: [] }),
	]);
	assert.deepEqual(ma.filter((e) => e.kind === "write").map((e) => (e.kind === "write" ? e.path : "")), ["/w/tests/a.test.ts"]);
});

// Test runs read from their output (task #149). Agents send nearly every test run through a pipe, such as
// `pnpm test 2>&1 | tail -15`, which exits with the last command's status, so the output says whether tests failed.
// The lines below are as the runs' logs have them.
test("a test runner's summary of failed tests shows failing tests", () => {
	for (const output of [
		" Test Files  1 failed | 3 passed (4)\n      Tests  2 failed | 10 passed (12)\n   Duration  1.20s",
		"      Tests  7 failed (7)",
		" Test Files  1 failed (1)\n      Tests  no tests",
		"\x1b[31m\x1b[1m Test Files \x1b[22m 1 failed\x1b[39m\x1b[2m | \x1b[22m3 passed (4)",
		"  2 failed\n    [desktop] › tests/e2e/a.spec.ts:3:1 › a person plays a hand\n  10 passed (20.1s)",
		"# tests 1\n# pass 0\n# fail 1",
		"ℹ tests 3\nℹ pass 1\nℹ fail 2",
		"Tests:       1 failed, 5 passed, 6 total",
	]) assert.ok(showsFailingTests(output), output);
});

test("a summary with no failed tests doesn't show failing tests, nor do words like failed in a test's name", () => {
	for (const output of [
		" Test Files  4 passed (4)\n      Tests  138 passed (138)",
		" ✓ tests/unit/accounts.test.ts > shows a failed sign-in 5ms\n      Tests  1 passed (1)",
		"# tests 45\n# pass 45\n# fail 0",
		"  12 passed (31.4s)",
		"Tests:       6 passed, 6 total",
		"",
	]) assert.ok(!showsFailingTests(output), output);
});

test("with no summary, as when grep or head keeps only some lines, a failing test's own line shows failing tests", () => {
	for (const output of [
		" FAIL  tests/unit/levels.test.ts > the finishing order (R6.1) > ends a hand\nTypeError: finishOrder is not a function",
		"      × single: one big joker is not enough 1ms",
		"  ✘  3 [desktop] › tests/e2e/room-voice.spec.ts:217:1 › a table without room voice (5.1s)",
		"⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
		"not ok 1 - tests/unit/cards.test.ts\n  ---\n  failureType: 'testCodeFailure'",
		"✖ deals two decks (2.1ms)",
	]) assert.ok(showsFailingTests(output), output);
	assert.ok(!showsFailingTests("not ok 2 - reconnects # TODO\nok 3 - deals"), "a TAP test marked TODO isn't a failure");
});

test("with no summary, a failed assertion or a test file that can't load its source shows failing tests", () => {
	for (const output of [
		"AssertionError: expected 501 to be 200 // Object.is equality",
		"    Error: expect(locator).toHaveText(expected) failed",
		"Error: Cannot find module '../../src/rules/cards.js' imported from /r/repo/tests/unit/cards.test.ts",
		"Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/workspace/src/load.js' imported from /workspace/tests/unit/load.test.ts",
		'Error: Failed to resolve import "../../../src/web/voice" from "tests/unit/web/voicePages.test.tsx". Does the file exist?',
	]) assert.ok(showsFailingTests(output), output);
	for (const output of [
		"TypeError: newMatch is not a function",
		"src/server/mail.ts(29,22): error TS2503: Cannot find namespace 'nodemailer'.",
		"Error: Cannot find module '/r/repo/dist/server/main.js'",
		"AssertionError: expected 1 to be 2\n      Tests  12 passed (12)",
	]) assert.ok(!showsFailingTests(output), output);
});

test("a summary decides before the lines of single tests: a flaky test that passed on retry isn't a failure", () => {
	const flaky = "  ✘  1 [chromium] › a.spec.ts:3:1 › x (5.0s)\n  ✓  2 [chromium] › a.spec.ts:3:1 › x (retry #1) (1.0s)\n\n  1 flaky\n    [chromium] › a.spec.ts:3:1 › x\n  3 passed (9.0s)";
	assert.ok(!showsFailingTests(flaky));
});

test("a test file that can't load fails even beside vitest's count of passed tests, which leaves that file out", () => {
	// As in cc-10's group 1, where `grep -E "Tests|Error:"` dropped the line `Test Files  1 failed | 2 passed (3)`.
	assert.ok(showsFailingTests("Error: Cannot find module '../../src/rules/order.js' imported from /r/tests/unit/order.test.ts\n      Tests  12 passed (12)"));
	assert.ok(showsFailingTests(" FAIL  tests/unit/order.test.ts [ tests/unit/order.test.ts ]\n      Tests  12 passed (12)"));
	assert.ok(showsFailingTests("⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯\n      Tests  12 passed (12)"));
});

test("a piped test run that exits 0 fails when its output shows failing tests, in every log", () => {
	const red = " FAIL  tests/unit/a.test.ts > a\n Test Files  1 failed (1)\n      Tests  1 failed (1)";
	const cc = normalize("claude-code", [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test:unit 2>&1 | tail -15" } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: red }] } }),
	]);
	const ma = normalize("managed-agents", [
		JSON.stringify({ type: "agent.tool_use", id: "t1", name: "bash", input: { command: "pnpm test:unit 2>&1 | grep -E 'FAIL|×' | head" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t1", is_error: false, content: [{ type: "text", text: red }] }),
	]);
	const oa = normalize("openai-agents", [oaItem("pnpm test:unit; ls node_modules/.bin", 0, "# tests 1\n# pass 0\n# fail 1\n")]);
	for (const events of [cc, ma, oa]) assert.deepEqual(events.map((e) => (e.kind === "run" ? [e.exitCode, e.failed] : e.kind)), [[0, true]]);
	const green = normalize("openai-agents", [oaItem("pnpm test:unit 2>&1 | tail -3", 0, " Test Files  1 passed (1)\n      Tests  3 passed (3)\n")]);
	assert.deepEqual(green.map((e) => (e.kind === "run" ? e.failed : e.kind)), [false]);
});

test("only a command that runs tests is read for failing tests: cat of an old log isn't a failing run", () => {
	const events = normalize("openai-agents", [oaItem("tail -25 /tmp/ui-red.log", 0, "  1 failed\n    [chromium] › a.spec.ts:3:1 › x\n")]);
	assert.deepEqual(events.map((e) => (e.kind === "run" ? e.failed : e.kind)), [false]);
});

test("a step whose failing test run went through a pipe counts as test-first", () => {
	const cc = (id: string, command: string, output: string) => [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: output }] } }),
	];
	const lines = [
		...cc("t1", "cat > tests/unit/a.test.ts <<'EOF'\nx\nEOF", ""),
		...cc("t2", "pnpm vitest run tests/unit/a.test.ts 2>&1 | tail -5", "      Tests  1 failed (1)\n"),
		...cc("t3", "cat > src/a.ts <<'EOF'\ny\nEOF", ""),
		...cc("t4", "pnpm vitest run 2>&1 | tail -3 && git add -A && git commit -qm a", "      Tests  4 passed (4)\n[main 1a2b3c4] a\n"),
	];
	assert.deepEqual(testFirstShare(normalize("claude-code", lines), isTest), { steps: 1, testFirst: 1 });
});

// AgentCore's log, as the kit's adapter writes it (ac-client.ts): tool calls and results apart. The probe of 2026-12-12
// found the tools shell {command, timeout}, write {path, content} and edit {path, old_str, new_str}, and that a shell
// result is JSON with exit_code, its status "success" even when the command fails.
const acCall = (id: string, name: string, input: Record<string, unknown>) => JSON.stringify({ type: "tool_use", id, name, input });
const acResult = (id: string, status: string, text: string) => JSON.stringify({ type: "tool_result", toolUseId: id, status, text });
const shellOut = (stdout: string, exit_code: number) => JSON.stringify({ stdout, stderr: "", exit_code });

test("the AgentCore log gives writes, runs and failures", () => {
	const events = normalize("agentcore", [
		acCall("t1", "write", { path: "/mnt/run/repo/src/a.test.ts", content: "x" }),
		acResult("t1", "success", "Wrote 1 lines to /mnt/run/repo/src/a.test.ts."),
		acCall("t2", "shell", { command: "cd /mnt/run/repo && pnpm test", timeout: 900 }),
		acResult("t2", "success", shellOut("Tests  1 failed | 3 passed\n", 1)),
		acCall("t3", "edit", { path: "/mnt/run/repo/src/a.ts", old_str: "1", new_str: "2" }),
		acResult("t3", "success", "Edited /mnt/run/repo/src/a.ts."),
	]);
	assert.deepEqual(
		events.map((e) => [e.kind, "path" in e ? e.path : "command" in e ? e.exitCode : ""]),
		[["write", "/mnt/run/repo/src/a.test.ts"], ["run", 1], ["write", "/mnt/run/repo/src/a.ts"]],
	);
	assert.equal((events[1] as { failed: boolean }).failed, true);
});

test("an AgentCore shell result's exit code comes from its JSON, not its status", () => {
	const [run] = normalize("agentcore", [acCall("t1", "shell", { command: 'node -e "process.exit(3)"' }), acResult("t1", "success", shellOut("", 3))]);
	assert.deepEqual([run.kind, (run as { exitCode: number }).exitCode, (run as { failed: boolean }).failed], ["run", 3, true]);
	// Piped test output: the pipe exits 0, and the output shows the failure.
	const [piped] = normalize("agentcore", [acCall("t2", "shell", { command: "pnpm test 2>&1 | tail -5" }), acResult("t2", "success", shellOut("ℹ fail 2\n", 0))]);
	assert.equal((piped as { failed: boolean }).failed, true);
	// A result that isn't JSON: an error status is a failure.
	const [plain] = normalize("agentcore", [acCall("t3", "shell", { command: "pnpm test" }), acResult("t3", "error", "1 failed")]);
	assert.equal((plain as { exitCode: number }).exitCode, 1);
});

test("AgentCore's shell writes count, a failed write doesn't, and other lines are left out", () => {
	const events = normalize("agentcore", [
		acCall("t1", "shell", { command: "cat > src/b.test.ts <<'EOF'\nx\nEOF" }),
		acResult("t1", "success", shellOut("", 0)),
		acCall("t2", "write", { path: "src/c.ts", content: "x" }),
		acResult("t2", "error", "permission denied"),
		JSON.stringify({ type: "text", text: "done" }),
		JSON.stringify({ type: "usage", usage: { inputTokens: 1 } }),
		"not json",
	]);
	// A command with no test run has its run at its start, and the write at its place in the text (commandEvents).
	assert.deepEqual(events.map((e) => (e.kind === "write" ? e.path : e.kind)), ["run", "src/b.test.ts"]);
});
