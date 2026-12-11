import { release } from "node:os";
import { createInterface } from "node:readline";
import { createRetry, type RetryEvent } from "@yophon/tau-ext-retry";
import { type FreehandSession, openFreehand, toSlashes } from "@yophon/tau-freehand-core";
import { NodeFileSystem } from "@yophon/tau-host-node";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	ExtensionRegistry,
	messageText,
	type ThinkingLevel,
} from "@yophon/tau-kernel";
import { createOpenAICompatTransport, createOpenAIResponsesTransport } from "@yophon/tau-providers";
import { type CliArgs, parseArgs, USAGE } from "./args.ts";
import { type BashLocation, BashShell, locateBash } from "./bash-shell.ts";
import {
	latestSession,
	newSessionId,
	readInfo,
	type SessionInfo,
	sessionDir,
	sessionHome,
	writeInfo,
} from "./sessions.ts";

export const VERSION = "0.0.0";

export interface Output {
	write(text: string): unknown;
	isTTY?: boolean;
}

export interface CliIo {
	stdout: Output;
	stderr: Output;
	stdin: NodeJS.ReadableStream & { isTTY?: boolean };
	env: NodeJS.ProcessEnv;
	cwd: string;
	/** Tests: a scripted transport instead of a real endpoint. */
	transport?: ChatTransport;
	/** Tests: a bash other than the one found on this machine. */
	bash?: BashLocation;
	/** How an interrupt (Ctrl+C) reaches a one-shot run; returns the unsubscribe. Default: process SIGINT. */
	onInterrupt?: (handler: () => void) => () => void;
}

interface Endpoint {
	baseUrl: string;
	apiKey: string | undefined;
	apiKeyEnv: string;
	model: string;
}

function resolveEndpoint(args: CliArgs, env: NodeJS.ProcessEnv, testing: boolean): Endpoint | { error: string } {
	const model = args.model ?? env.TFH_MODEL ?? env.TAU_MODEL;
	const baseUrl =
		args.baseUrl ??
		env.TFH_BASE_URL ??
		env.TAU_BASE_URL ??
		(args.api === "responses" ? "https://api.openai.com/v1" : undefined);
	const apiKeyEnv = args.apiKeyEnv ?? (env.TFH_API_KEY !== undefined ? "TFH_API_KEY" : "TAU_API_KEY");
	const apiKey = env[apiKeyEnv];
	if (testing) return { baseUrl: baseUrl ?? "https://unused.test/v1", apiKey, apiKeyEnv, model: model ?? "test-model" };
	if (!model) return { error: "no model: pass --model or set TFH_MODEL (or TAU_MODEL)" };
	if (!baseUrl) return { error: "no endpoint: pass --base-url or set TFH_BASE_URL (or TAU_BASE_URL)" };
	if (args.api === "responses" && !apiKey) return { error: `no API key in $${apiKeyEnv}` };
	return { baseUrl, apiKey, apiKeyEnv, model };
}

const dim = (out: Output, text: string) => (out.isTTY ? `\x1b[2m${text}\x1b[22m` : text);
const red = (out: Output, text: string) => (out.isTTY ? `\x1b[31m${text}\x1b[39m` : text);
const firstLine = (text: string, max = 200) => {
	const line = text.split("\n")[0] ?? "";
	return line.length > max || text.includes("\n") ? `${line.slice(0, max)} …` : line;
};

async function describeMachine(shell: BashShell): Promise<string> {
	const os =
		process.platform === "win32"
			? `Windows (${release()})`
			: process.platform === "darwin"
				? `macOS (${release()})`
				: `${process.platform} (${release()})`;
	let uname = "";
	try {
		uname = (await shell.exec("uname -sr", { timeoutSeconds: 15 })).stdout.trim();
	} catch {
		// Described without it.
	}
	const bash = uname ? `bash on ${uname}` : "bash";
	return `${os}; ${bash}; node ${process.version} is available.`;
}

/** What a run shows: the agent's events and, since tau P76, the retry extension's. */
type ShownEvent = AgentEvent | RetryEvent;

/** Text written for a person: streamed replies, `$ command` lines, results, the meter. */
function humanRenderer(io: CliIo, fh: FreehandSession, meter: boolean, headless: boolean) {
	const replyOut = headless ? io.stderr : io.stdout;
	let midLine = false;
	const endLine = () => {
		if (midLine) replyOut.write("\n");
		midLine = false;
	};
	return (event: ShownEvent): void => {
		switch (event.type) {
			case "text_delta":
				if (headless) return; // A one-shot run prints replies whole, below.
				replyOut.write(event.delta);
				midLine = !event.delta.endsWith("\n");
				return;
			case "tool_start": {
				endLine();
				const command = typeof event.toolCall.arguments.command === "string" ? event.toolCall.arguments.command : "";
				io.stderr.write(`${dim(io.stderr, `$ ${firstLine(command)}`)}\n`);
				return;
			}
			case "tool_result": {
				const text = event.result.content.map((part) => ("text" in part ? part.text : "")).join("");
				const last = text.trimEnd().split("\n").at(-1) ?? "";
				io.stderr.write(`${dim(io.stderr, `  ${last}`)}\n`);
				return;
			}
			case "assistant_message": {
				endLine();
				const message = event.message;
				if (message.stopReason === "error") {
					io.stderr.write(`${red(io.stderr, `error: ${message.errorMessage ?? "the request failed"}`)}\n`);
					return;
				}
				if (message.stopReason === "aborted") {
					io.stderr.write(`${dim(io.stderr, "interrupted")}\n`);
					return;
				}
				// A one-shot run shows the text that came with tool calls as activity.
				if (headless && message.stopReason === "toolUse") {
					const text = messageText(message).trim();
					if (text) io.stderr.write(`${text}\n`);
				}
				if (meter) io.stderr.write(`${dim(io.stderr, fh.meterLine())}\n`);
				return;
			}
			case "auto_retry_start":
				io.stderr.write(
					`${dim(io.stderr, `retrying in ${Math.round(event.delayMs / 1000)}s (attempt ${event.attempt}/${event.maxAttempts}): ${firstLine(event.errorMessage)}`)}\n`,
				);
				return;
			default:
				return;
		}
	};
}

interface TaskOutcome {
	last: AssistantMessage | undefined;
}

/** One prompt, plus the extra runs the harness asks for after it reverted a rejected edit. */
async function runTask(
	agent: Agent,
	fh: FreehandSession,
	text: string,
	render: (event: ShownEvent) => void,
): Promise<TaskOutcome> {
	let last: AssistantMessage | undefined;
	const see = (event: AgentEvent) => {
		if (event.type === "assistant_message") last = event.message;
		render(event);
	};
	for await (const event of agent.prompt(text)) see(event);
	while (fh.takeRerun()) {
		for await (const event of agent.resume()) see(event);
	}
	return { last };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
	let text = "";
	stream.setEncoding("utf8");
	for await (const chunk of stream) text += chunk;
	return text;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
	const parsed = parseArgs(argv);
	if ("error" in parsed) {
		io.stderr.write(`tfh: ${parsed.error}\n`);
		return 2;
	}
	const args = parsed;
	if (args.help) {
		io.stdout.write(`${USAGE}\n`);
		return 0;
	}
	if (args.version) {
		io.stdout.write(`tfh ${VERSION}\n`);
		return 0;
	}
	const endpoint = resolveEndpoint(args, io.env, io.transport !== undefined);
	if ("error" in endpoint) {
		io.stderr.write(`tfh: ${endpoint.error}\n`);
		return 2;
	}
	const bash = io.bash ?? locateBash();
	if (!bash) {
		io.stderr.write("tfh: bash not found. On Windows, install Git for Windows (Git Bash).\n");
		return 2;
	}

	// The session: new, the latest one here (-c), or one by id (--resume).
	const home = sessionHome(args.home, io.env);
	let info: SessionInfo | undefined;
	if (args.resume) {
		info = readInfo(sessionDir(home, args.resume));
		if (!info) {
			io.stderr.write(`tfh: no session ${args.resume} in ${home}/sessions\n`);
			return 2;
		}
	} else if (args.continueLast) {
		info = latestSession(home, io.cwd);
		if (!info) {
			io.stderr.write(`tfh: no session to continue in ${io.cwd}\n`);
			return 2;
		}
	}
	const now = new Date();
	const id = info?.id ?? newSessionId(now);
	const workdir = toSlashes(info?.cwd ?? io.cwd);
	const dir = sessionDir(home, id);

	// Commands get this process's environment, minus the model key, plus where the session is.
	const shellEnv: NodeJS.ProcessEnv = { ...io.env, TFH_SESSION: dir };
	delete shellEnv[endpoint.apiKeyEnv];
	const shell = new BashShell({ bash, cwd: workdir, env: shellEnv });
	const api = args.api === "responses" ? "openai-responses" : "openai-completions";
	const provider = args.api === "responses" ? "openai" : "openai-compat";
	const fh = await openFreehand({
		fs: new NodeFileSystem(workdir),
		shell,
		sessionDir: dir,
		workdir,
		environment: await describeMachine(shell),
		...(args.bashTimeout ? { bashTimeoutSeconds: args.bashTimeout } : {}),
		...(args.contextWindow ? { contextWindow: args.contextWindow } : {}),
		meter: args.meter,
		model: { api, provider, model: endpoint.model },
	});
	const created = info?.createdAt ?? now.toISOString();
	const touch = () =>
		writeInfo(dir, {
			id,
			cwd: workdir,
			createdAt: created,
			updatedAt: new Date().toISOString(),
			model: endpoint.model,
			api: args.api,
		});
	touch();

	const platform = defaultPlatform();
	const transport =
		io.transport ??
		(args.api === "responses"
			? createOpenAIResponsesTransport(
					{ apiKey: endpoint.apiKey ?? "", model: endpoint.model, baseUrl: endpoint.baseUrl },
					platform,
				)
			: createOpenAICompatTransport(
					{
						baseUrl: endpoint.baseUrl,
						...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
						model: endpoint.model,
						api,
						provider,
						...(args.contextWindow ? { contextWindow: args.contextWindow } : {}),
					},
					platform,
				));
	// tau P76: the kernel retries nothing; @yophon/tau-ext-retry waits and runs a failed turn again
	// (registered last), its events shown where the kernel's auto_retry_start used to be.
	let showRetry: (event: RetryEvent) => void = () => undefined;
	const retry = createRetry({ onEvent: (event) => showRetry(event) });
	const agent = new Agent({
		model: {
			id: endpoint.model,
			api,
			provider,
			...(args.contextWindow ? { contextWindow: args.contextWindow } : {}),
		},
		transport,
		platform,
		extensions: await ExtensionRegistry.load([fh.extension, retry.extension]),
		...(args.thinking ? { thinkingLevel: (args.thinking === "off" ? "none" : args.thinking) as ThinkingLevel } : {}),
		...fh.agentOptions(),
	});

	// One task: -p.
	if (args.print !== undefined) {
		const task = args.print === "-" ? (await readAll(io.stdin)).trim() : args.print;
		if (!task) {
			io.stderr.write("tfh: the task is empty\n");
			return 2;
		}
		const onInterrupt =
			io.onInterrupt ??
			((handler: () => void) => {
				process.on("SIGINT", handler);
				return () => process.off("SIGINT", handler);
			});
		const stop = onInterrupt(() => agent.abort("Interrupted"));
		const json = (value: unknown) => io.stdout.write(`${JSON.stringify(value)}\n`);
		const render = args.json ? (event: ShownEvent) => json(event) : humanRenderer(io, fh, args.meter, true);
		showRetry = render;
		if (args.json) json({ type: "session", id, dir, transcript: fh.transcriptPath, resumed: fh.resumed });
		else io.stderr.write(`${dim(io.stderr, `session ${id} · ${fh.transcriptPath}`)}\n`);
		let outcome: TaskOutcome;
		try {
			outcome = await runTask(agent, fh, task, render);
		} finally {
			stop();
			await fh.flush();
			touch();
		}
		const last = outcome.last;
		const status =
			last?.stopReason === "aborted" ? "aborted" : last?.stopReason === "error" || !last ? "error" : "done";
		const reply = last && status === "done" ? messageText(last) : "";
		if (args.json)
			json({
				type: "done",
				status,
				reply,
				meter: fh.meterLine(),
				...(last?.errorMessage ? { error: last.errorMessage } : {}),
			});
		else if (reply) io.stdout.write(reply.endsWith("\n") ? reply : `${reply}\n`);
		return status === "done" ? 0 : status === "aborted" ? 130 : 1;
	}

	// Interactive.
	const render = humanRenderer(io, fh, args.meter, false);
	showRetry = render;
	io.stderr.write(
		`${dim(io.stderr, `tfh ${VERSION} · ${fh.resumed ? "continuing" : "new"} session ${id} · ${endpoint.model}\ncontext: ${fh.transcriptPath}\nCtrl+C interrupts a reply; on an empty prompt it exits. /exit, /meter, /context.`)}\n`,
	);
	const rl = createInterface({
		input: io.stdin,
		output: io.stdout as unknown as NodeJS.WritableStream,
		terminal: io.stdin.isTTY === true,
	});
	rl.setPrompt("› ");
	let running: Promise<void> | undefined;
	rl.on("SIGINT", () => {
		if (running) agent.abort("Interrupted");
		else rl.close();
	});
	rl.on("line", (line) => {
		const text = line.trim();
		if (running) {
			// Typed during a reply: it joins the current turn.
			if (text) {
				void agent.steer(text);
				io.stderr.write(`${dim(io.stderr, "(added to the current turn)")}\n`);
			}
			return;
		}
		if (!text) {
			rl.prompt();
			return;
		}
		if (text === "/exit" || text === "/quit") {
			rl.close();
			return;
		}
		if (text === "/meter" || text === "/context") {
			io.stderr.write(`${text === "/meter" ? fh.meterLine() : fh.transcriptPath}\n`);
			rl.prompt();
			return;
		}
		running = runTask(agent, fh, text, render)
			.then(() => undefined)
			.catch((error: unknown) => {
				io.stderr.write(`${red(io.stderr, `error: ${error instanceof Error ? error.message : String(error)}`)}\n`);
			})
			.finally(() => {
				running = undefined;
				touch();
				if (!closed) rl.prompt();
			});
	});
	let closed = false;
	rl.prompt();
	await new Promise<void>((resolve) =>
		rl.on("close", () => {
			closed = true;
			resolve();
		}),
	);
	// Input ended (Ctrl+D, or the end of piped input): a reply in progress finishes. Ctrl+C is how to stop one.
	if (running) await running;
	await fh.flush();
	touch();
	return 0;
}
