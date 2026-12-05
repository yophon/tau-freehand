import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { BashShell, locateBash } from "../../cli/src/bash-shell.ts";
import {
	buildSystemPrompt,
	type ContextItem,
	createBashTool,
	formatMeter,
	groupDigits,
	joinPath,
	MISSING_RESULT_TEXT,
	newMeter,
	parseTranscript,
	recordUsage,
	rejectsRequest,
	repairToolPairs,
	truncateMiddle,
} from "../src/index.ts";
import { tempDir, usage } from "./helpers.ts";

const defaults = { now: 1, api: "a", provider: "p", model: "m" };

function bash(maxChars?: number) {
	const workdir = tempDir("tfh-bash-");
	let n = 0;
	const tool = createBashTool({
		shell: new BashShell({ bash: locateBash()!, cwd: workdir }),
		fs: new NodeFileSystem(workdir),
		workdir,
		nextOutputPath: () => joinPath(workdir, "out", `c${++n}.txt`),
		...(maxChars ? { toolOutputMaxChars: maxChars } : {}),
	});
	return { tool, workdir };
}

const resultText = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map((part) => part.text ?? "").join("");

describe("bash tool", () => {
	it("returns the output and the exit code, and saves the full output with the command", async () => {
		const { tool, workdir } = bash();
		const result = await tool.execute({ command: "echo one; echo two >&2; exit 3" });
		const text = resultText(result);
		assert.match(text, /^one\ntwo\n\[exit 3, \d+\.\ds\]$/);
		assert.equal(result.isError, false);
		assert.equal(readFileSync(`${workdir}/out/c1.txt`, "utf8"), "$ echo one; echo two >&2; exit 3\none\ntwo\n");
	});

	it("runs every command in bash, even one that names a Windows drive path", async () => {
		const { tool, workdir } = bash();
		// tau's NodeShell would hand this one to cmd.exe on Windows: it mentions C:/…
		const result = await tool.execute({ command: `echo "bash=$BASH_VERSION" ${workdir}/x` });
		assert.match(resultText(result), /^bash=\d/);
	});

	it("kills a command at the model's timeout", async () => {
		const { tool } = bash();
		const started = Date.now();
		const result = await tool.execute({ command: "echo started; sleep 20", timeout_s: 1 });
		assert.match(resultText(result), /started\n\[killed after 1s timeout\]$/);
		assert.ok(Date.now() - started < 15_000, "did not wait for the command");
	});

	it("refuses a timeout out of range without running anything", async () => {
		const { tool, workdir } = bash();
		for (const timeout_s of [0, 86_401, "soon"]) {
			const result = await tool.execute({ command: "touch ran", timeout_s });
			assert.equal(result.isError, true);
			assert.match(resultText(result), /the command was not run/);
		}
		assert.throws(() => readFileSync(`${workdir}/ran`));
	});

	it("cuts long output in the middle and names the full file", async () => {
		const { tool, workdir } = bash(100);
		const result = await tool.execute({ command: "for i in $(seq 1 200); do echo line$i; done" });
		const text = resultText(result);
		assert.match(text, /^line1\n/);
		assert.match(text, new RegExp(`chars truncated; full output: ${workdir}/out/c1\\.txt`));
		assert.match(text, /line200\n\[exit 0/);
	});
});

describe("pieces", () => {
	it("truncateMiddle keeps the limit's worth of head and tail", () => {
		assert.equal(truncateMiddle("abcdef", 10), "abcdef");
		assert.equal(truncateMiddle("abcdefghij", 4, "/f"), "ab\n…[6 chars truncated; full output: /f]…\nij");
	});

	it("the meter counts cached input as context and shows cost only when known", () => {
		const meter = newMeter(0);
		recordUsage(meter, usage(1000, 50, 4000));
		recordUsage(meter, usage(200, 30, 5000));
		assert.equal(
			formatMeter(meter, 90_000, 200_000),
			"[harness] turn 2 | context 5,200 / 200,000 tokens | total in 10,200 (cached 9,000) out 80 | 1.5 min elapsed",
		);
		meter.costUsd = 0.123;
		assert.match(formatMeter(meter, 0), /out 80 \| \$0\.12 \|/);
		assert.equal(groupDigits(1234567), "1,234,567");
		assert.equal(groupDigits(999), "999");
	});

	it("the prompt names the transcript and stays short", () => {
		const prompt = buildSystemPrompt({
			transcriptPath: "/s/transcript.json",
			outputsDir: "/s/log/outputs",
			workdir: "/w",
		});
		assert.match(prompt, /\/s\/transcript\.json/);
		assert.ok(prompt.split(/\s+/).length < 330, `prompt is ${prompt.split(/\s+/).length} words`);
	});

	it("rejectsRequest tells a refused request from a failed service", () => {
		assert.equal(rejectsRequest("HTTP 400: invalid messages"), true);
		assert.equal(rejectsRequest("HTTP 429: slow down"), false);
		assert.equal(rejectsRequest("HTTP 500: oops"), false);
		assert.equal(rejectsRequest(undefined), false);
	});
});

describe("parseTranscript", () => {
	it("takes a bare array, turns string content into parts and fills assistant fields", () => {
		const parsed = parseTranscript(
			JSON.stringify([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "hello" },
			]),
			defaults,
		);
		assert.ok("items" in parsed);
		const [user, reply] = parsed.items;
		assert.deepEqual(user, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 });
		assert.equal(reply?.role, "assistant");
		assert.ok(reply?.role === "assistant" && reply.model === "m" && reply.stopReason === "stop");
	});

	it("names what is wrong", () => {
		assert.deepEqual(Object.hasOwn(parseTranscript("{", defaults), "error"), true);
		assert.match(
			(parseTranscript('{"items":[{"role":"system","content":"x"}]}', defaults) as { error: string }).error,
			/items\[0\] has role "system"/,
		);
		assert.match(
			(parseTranscript('{"items":[{"role":"user","content":[{"type":"image"}]}]}', defaults) as { error: string })
				.error,
			/image part without/,
		);
	});
});

describe("repairToolPairs", () => {
	const call = (id: string): ContextItem => ({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
		api: "a",
		provider: "p",
		model: "m",
		usage: usage(0, 0),
		stopReason: "toolUse",
		timestamp: 0,
	});
	const result = (id: string): ContextItem => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 0,
	});
	const user: ContextItem = { role: "user", content: "next", timestamp: 0 };

	it("leaves a well-formed transcript alone", () => {
		const items = [call("a"), result("a"), user];
		assert.deepEqual(repairToolPairs(items, 0), { items, changes: 0 });
	});

	it("drops a result whose call is gone and answers a call left without one", () => {
		const repaired = repairToolPairs([result("x"), call("a"), user, result("a")], 0);
		assert.equal(repaired.changes, 3);
		assert.deepEqual(
			repaired.items.map((i) => i.role),
			["assistant", "toolResult", "user"],
		);
		const stand = repaired.items[1];
		assert.ok(stand?.role === "toolResult" && stand.toolCallId === "a" && stand.isError);
		assert.equal((stand.content[0] as { text: string }).text, MISSING_RESULT_TEXT);
	});
});
