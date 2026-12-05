import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { TauError } from "@yophon/tau-kernel";
import { bashCall, fail, reply, scripted, tempDir, texts } from "../../core/test/helpers.ts";
import { parseArgs, runCli } from "../src/index.ts";

function sink() {
	let text = "";
	return {
		out: {
			write(chunk: string) {
				text += chunk;
				return true;
			},
		},
		text: () => text,
	};
}

async function cli(
	argv: string[],
	turns: Parameters<typeof scripted>[0],
	env: Record<string, string> = {},
	cwd?: string,
) {
	const stdout = sink();
	const stderr = sink();
	const { transport, requests } = scripted(turns);
	const home = env.TFH_HOME ?? tempDir("tfh-home-");
	const code = await runCli(argv, {
		stdout: stdout.out,
		stderr: stderr.out,
		stdin: Readable.from([]),
		env: { ...process.env, TFH_HOME: home, ...env },
		cwd: cwd ?? tempDir("tfh-cwd-"),
		transport,
		onInterrupt: () => () => undefined,
	});
	return { code, stdout: stdout.text(), stderr: stderr.text(), requests, home };
}

describe("parseArgs", () => {
	it("reads -p with a task, with -, and with nothing after it", () => {
		assert.equal((parseArgs(["-p", "fix it"]) as { print: string }).print, "fix it");
		assert.equal((parseArgs(["-p", "-"]) as { print: string }).print, "-");
		assert.equal((parseArgs(["-p", "--json"]) as { print: string; json: boolean }).print, "-");
	});

	it("refuses what it does not know and combinations that make no sense", () => {
		assert.match((parseArgs(["--nope"]) as { error: string }).error, /unknown argument/);
		assert.match((parseArgs(["--json"]) as { error: string }).error, /needs -p/);
		assert.match((parseArgs(["--api", "grpc"]) as { error: string }).error, /chat or responses/);
		assert.match((parseArgs(["-c", "--resume", "x"]) as { error: string }).error, /either/);
		assert.match((parseArgs(["--bash-timeout", "0"]) as { error: string }).error, /positive whole number/);
	});
});

describe("tfh -p", () => {
	it("puts activity on stderr and only the final reply on stdout", async () => {
		const r = await cli(["-p", "say hi"], [bashCall("c1", "echo hi"), reply("All done.")]);
		assert.equal(r.code, 0);
		assert.equal(r.stdout, "All done.\n");
		assert.match(r.stderr, /\$ echo hi\n {2}\[exit 0, [\d.]+s\]/);
		assert.match(r.stderr, /\[harness\] turn 1 \| context 100 tokens/);
	});

	it("--json writes one event per line, starting with the session and ending with the outcome", async () => {
		const r = await cli(["-p", "say hi", "--json"], [bashCall("c1", "echo hi"), reply("All done.")]);
		assert.equal(r.code, 0);
		const lines = r.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(lines[0].type, "session");
		assert.ok(existsSync(lines[0].transcript));
		assert.ok(lines.some((l) => l.type === "tool_result"));
		assert.deepEqual(
			{ ...lines.at(-1), meter: undefined },
			{ type: "done", status: "done", reply: "All done.", meter: undefined },
		);
	});

	it("-c continues the latest session started in the same directory", async () => {
		const cwd = tempDir("tfh-cwd-");
		const first = await cli(["-p", "first task"], [reply("first reply")], {}, cwd);
		const second = await cli(
			["-c", "-p", "second task", "--json"],
			[reply("second reply")],
			{ TFH_HOME: first.home },
			cwd,
		);
		assert.equal(second.code, 0);
		assert.equal(JSON.parse(second.stdout.split("\n")[0]!).resumed, true);
		assert.deepEqual(texts(second.requests[0]!), ["user: first task", "assistant: first reply", "user: second task"]);
		const none = await cli(["-c", "-p", "x"], [], { TFH_HOME: first.home }, tempDir("tfh-elsewhere-"));
		assert.equal(none.code, 2);
		assert.match(none.stderr, /no session to continue/);
	});

	it("exits 1 when the model request fails for good", async () => {
		const r = await cli(["-p", "task"], [fail(new TauError("http_error", "HTTP 401: bad key"))]);
		assert.equal(r.code, 1);
		assert.equal(r.stdout, "");
		assert.match(r.stderr, /error: HTTP 401: bad key/);
	});

	it("keeps the model's API key out of the commands' environment and tells them where the session is", async () => {
		const r = await cli(
			["-p", "task", "--api-key-env", "MY_SECRET_KEY", "--model", "m-test"],
			[bashCall("c1", 'echo "key=${MY_SECRET_KEY:-none} session=${TFH_SESSION:+set}"'), reply("ok")],
			{ MY_SECRET_KEY: "sk-test-not-real" },
		);
		assert.equal(r.code, 0);
		const dir = `${r.home}/sessions/${readdir(r.home)}`;
		assert.match(readFileSync(`${dir}/log/outputs/t001_c1.txt`, "utf8"), /key=none session=set/);
		const session = JSON.parse(readFileSync(`${dir}/session.json`, "utf8"));
		assert.equal(session.model, "m-test");
	});
});

function readdir(home: string): string {
	return readdirSync(`${home}/sessions`)[0]!;
}
