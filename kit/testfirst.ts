// The share of steps done test-first. A step runs from one commit to the next, and only a step that writes a non-test
// file under src/ is a step. It counts as test-first when a test file is written, then a test command fails (it exits
// non-zero or its output shows failing tests, log.ts), and only after that is a non-test file under src/ written.
// Reported, never a gate.
import { isTestCommand, type LogEvent } from "./log.ts";

export function testFirstShare(events: LogEvent[], isTest: (path: string) => boolean): { steps: number; testFirst: number } {
	const segments: LogEvent[][] = [[]];
	for (const event of events) {
		if (event.kind === "commit") segments.push([]);
		else segments.at(-1)?.push(event);
	}
	let steps = 0;
	let testFirst = 0;
	for (const segment of segments) {
		const firstSource = segment.find((e) => e.kind === "write" && !isTest(e.path) && /(^|\/)src\//.test(e.path));
		if (!firstSource) continue;
		steps++;
		const before = segment.filter((e) => e.at < firstSource.at);
		const testWrite = before.find((e) => e.kind === "write" && isTest(e.path));
		const failingRun = testWrite && before.find((e) => e.kind === "run" && e.at > testWrite.at && e.failed && isTestCommand(e.command));
		if (failingRun) testFirst++;
	}
	return { steps, testFirst };
}
