import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { type Compactor, createCompaction } from "@yophon/tau-ext-compaction";
import { Agent, ExtensionRegistry, TauError } from "@yophon/tau-kernel";
import { bashCall, fail, reply, rig, run, scripted, texts } from "./helpers.ts";

const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { items: { role: string }[] };

/** A node script in the workdir that rewrites the first user message of the transcript it is given. */
function editScript(workdir: string): string {
	const path = `${workdir}/edit.mjs`;
	writeFileSync(
		path,
		`import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
const data = JSON.parse(readFileSync(file, "utf8"));
const user = data.items.find((item) => item.role === "user");
user.content = [{ type: "text", text: "EDITED" }];
writeFileSync(file, JSON.stringify(data));
console.log("edited");
`,
	);
	return path;
}

describe("a run", () => {
	it("sends the transcript, attaches the meter to the last tool result and keeps the file current", async () => {
		const r = await rig([bashCall("c1", "echo hi"), reply("done")]);
		await run(r, "say hi");

		assert.equal(r.requests.length, 2);
		assert.deepEqual(texts(r.requests[0]!), ["user: say hi"]);
		const second = r.requests[1]!;
		assert.deepEqual(
			second.map((m) => m.role),
			["user", "assistant", "toolResult"],
		);
		const result = texts(second)[2]!;
		assert.match(result, /^toolResult: hi\n\[exit 0, [\d.]+s\]/);
		assert.match(
			result,
			/\[harness\] turn 1 \| context 100 tokens \| total in 100 \(cached 0\) out 10 \| [\d.]+ min elapsed$/,
		);

		const file = read(r.fh.transcriptPath);
		assert.deepEqual(
			file.items.map((i) => i.role),
			["user", "assistant", "toolResult", "assistant"],
		);
		assert.match(readFileSync(`${r.dir}/log/outputs/t001_c1.txt`, "utf8"), /^\$ echo hi\nhi\n$/);
		const meta = JSON.parse(readFileSync(`${r.dir}/meta.json`, "utf8"));
		assert.equal(meta.meter.turn, 2);
		assert.match(r.fh.systemPrompt, new RegExp(r.fh.transcriptPath));
	});

	it("adopts an edit the model makes during a turn, keeping this turn's messages after it", async () => {
		const workdir = (await import("./helpers.ts")).tempDir("tfh-work-");
		const script = editScript(workdir);
		const r = await rig([bashCall("c1", `node ${script} TRANSCRIPT`), reply("done")], { workdir });
		// The command needs the transcript path, which exists only once the session is open.
		r.fh.tools[0]!.execute = (
			(original) =>
			(args, ...rest) =>
				original({ ...args, command: String(args.command).replace("TRANSCRIPT", r.fh.transcriptPath) }, ...rest)
		)(r.fh.tools[0]!.execute.bind(r.fh.tools[0]));
		await run(r, "original question");

		const second = texts(r.requests[1]!);
		assert.equal(second[0], "user: EDITED");
		assert.equal(second.length, 3);
		assert.match(
			second[2]!,
			/\[harness\] loaded your edited transcript\.json \(1 -> 1 items, 2 newer kept after it\)\.\n\[harness\] turn 1/,
		);
		assert.equal(r.fh.counters.edits, 1);
		assert.equal(r.fh.transcript.editPending, false, "the next request went through");
	});

	it("reverts an edit the API rejects, tells the model and runs again", async () => {
		const workdir = (await import("./helpers.ts")).tempDir("tfh-work-");
		const script = editScript(workdir);
		const r = await rig(
			[bashCall("c1", "EDIT"), fail(new TauError("http_error", "HTTP 400: messages[0] is invalid")), reply("done")],
			{ workdir },
		);
		r.fh.tools[0]!.execute = (
			(original) =>
			(args, ...rest) =>
				original({ ...args, command: `node ${script} ${r.fh.transcriptPath}` }, ...rest)
		)(r.fh.tools[0]!.execute.bind(r.fh.tools[0]));
		await run(r, "original question");

		assert.equal(r.requests.length, 3);
		assert.equal(texts(r.requests[1]!)[0], "user: EDITED");
		const third = texts(r.requests[2]!);
		assert.equal(third[0], "user: original question");
		assert.deepEqual(
			r.requests[2]!.map((m) => m.role),
			["user", "assistant", "toolResult", "custom"],
		);
		assert.match(
			third[3]!,
			/the API rejected the request built from your edited transcript \(HTTP 400: messages\[0\] is invalid\)/,
		);
		assert.equal(r.fh.counters.reverts, 1);
		const file = read(r.fh.transcriptPath);
		assert.equal(file.items.at(-1)?.role, "assistant");
		assert.equal(JSON.stringify(file.items[0]).includes("original question"), true);
	});

	it("keeps the transcript when an edit cannot be used, and says why", async () => {
		const r = await rig([bashCall("c1", "BREAK"), reply("done")]);
		r.fh.tools[0]!.execute = (
			(original) =>
			(args, ...rest) =>
				original({ ...args, command: `echo '{"items": [' > ${r.fh.transcriptPath}` }, ...rest)
		)(r.fh.tools[0]!.execute.bind(r.fh.tools[0]));
		await run(r, "question");

		const second = texts(r.requests[1]!);
		assert.equal(second[0], "user: question");
		assert.match(second[2]!, /was edited but could not be used \(not valid JSON/);
		assert.equal(read(r.fh.transcriptPath).items.length, 4, "the file was rewritten");
		assert.equal(r.fh.counters.unusableEdits, 1);
	});

	it("does not add a meter after a reply without tool calls", async () => {
		const r = await rig([reply("just text")]);
		await run(r, "hello");
		const file = read(r.fh.transcriptPath);
		assert.deepEqual(
			file.items.map((i) => i.role),
			["user", "assistant"],
		);
	});
});

describe("resume", () => {
	it("a new session on the same directory continues from the transcript and the meter", async () => {
		const first = await rig([bashCall("c1", "echo one"), reply("first done")]);
		await run(first, "first task");

		const second = await rig([reply("second done")], { dir: first.dir });
		assert.equal(second.fh.resumed, true);
		assert.equal(second.fh.meter.turn, 2);
		await run(second, "second task");
		assert.deepEqual(
			texts(second.requests[0]!).map((t) => t.split("\n")[0]),
			["user: first task", "assistant: ", "toolResult: one", "assistant: first done", "user: second task"],
		);
		assert.equal(second.fh.meter.turn, 3);
	});

	it("an edit made between two prompts (by a person) is picked up before the next request", async () => {
		const r = await rig([reply("ok"), reply("ok again")]);
		await run(r, "first");
		writeFileSync(r.fh.transcriptPath, JSON.stringify({ items: [] }));
		await run(r, "second");
		assert.deepEqual(
			texts(r.requests[1]!).map((t) => t.replace(/\(.*\)/, "(…)")),
			["user: second", "custom: [harness] loaded your edited transcript.json (…)."],
		);
	});
});

describe("context overflow", () => {
	const overflow = () => fail(new TauError("http_error", "HTTP 400: prompt is too long: 300000 tokens"));

	it("with compaction installed (tau's ext-compaction), it would compact and run the turn again (the control for the next test)", async () => {
		const { transport, requests } = scripted([bashCall("c1", "echo one"), reply("first"), overflow(), reply("again")]);
		let compacted = 0;
		const compactor: Compactor<string> = {
			prepare: (path) => path.at(-1)?.id,
			compact: async (firstKeptEntryId) => {
				compacted++;
				return { summary: "summary", firstKeptEntryId, tokensBefore: 0 };
			},
		};
		const agent = new Agent({
			model: { id: "fake", provider: "openai-compat", api: "openai-completions" },
			transport,
			retry: { enabled: false },
			tools: [],
			extensions: await ExtensionRegistry.load([createCompaction({ policy: compactor }).extension]),
		});
		for (const prompt of ["first", "second"]) {
			for await (const _ of agent.prompt(prompt)) {
				// drain
			}
		}
		assert.equal(compacted, 1, "the overflow went to the compactor");
		assert.equal(requests.length, 4, "the turn ran again after compacting");
	});

	it("installs no compactor, so tau never compacts behind the model's back: the run ends with the error", async () => {
		const r = await rig([bashCall("c1", "echo one"), reply("first"), overflow(), reply("unused")]);
		await run(r, "first");
		await run(r, "second");
		assert.equal(r.requests.length, 3, "no summary call and no second attempt");
		assert.deepEqual(
			read(r.fh.transcriptPath).items.map((i) => i.role),
			["user", "assistant", "toolResult", "assistant", "user"],
		);
	});
});
