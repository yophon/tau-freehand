import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@yophon/tau-host-node";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	ExtensionRegistry,
	emptyUsage,
	messageText,
	type TransportRequest,
	type Usage,
} from "@yophon/tau-kernel";
import { BashShell, locateBash } from "../../cli/src/bash-shell.ts";
import { type FreehandOptions, type FreehandSession, openFreehand, toSlashes } from "../src/index.ts";

export function tempDir(prefix = "tfh-"): string {
	return toSlashes(mkdtempSync(join(tmpdir(), prefix)));
}

export function usage(input: number, output: number, cacheRead = 0): Usage {
	return { ...emptyUsage(), input, output, cacheRead, totalTokens: input + output + cacheRead };
}

export function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	used: Usage = usage(100, 10),
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "fake",
		provider: "fake",
		model: "fake",
		usage: used,
		stopReason,
		timestamp: Date.now(),
	};
}

export const bashCall = (id: string, command: string, timeout?: number): ChatStreamEvent[] => [
	{
		type: "response_end",
		message: assistant(
			[{ type: "toolCall", id, name: "bash", arguments: timeout ? { command, timeout_s: timeout } : { command } }],
			"toolUse",
		),
	},
];

export const reply = (text: string): ChatStreamEvent[] => [
	{ type: "text_delta", delta: text },
	{ type: "response_end", message: assistant([{ type: "text", text }], "stop") },
];

/** A turn that fails the way a transport reports an HTTP error. */
export const fail = (error: Error): ChatStreamEvent[] & { error: Error } => Object.assign([], { error });

export interface Scripted {
	transport: ChatTransport;
	/** What each request sent, system messages left out. */
	requests: AgentMessage[][];
}

export function scripted(turns: (ChatStreamEvent[] & { error?: Error })[]): Scripted {
	const requests: AgentMessage[][] = [];
	let call = 0;
	const transport: ChatTransport = async function* (request: TransportRequest) {
		requests.push(JSON.parse(JSON.stringify(request.messages.filter((m) => m.role !== "system"))));
		const turn = turns[call++];
		if (!turn) throw new Error("scripted transport ran out of turns");
		if (turn.error) throw turn.error;
		yield* turn;
	};
	return { transport, requests };
}

export interface Rig {
	fh: FreehandSession;
	agent: Agent;
	requests: AgentMessage[][];
	dir: string;
	workdir: string;
}

export async function rig(
	turns: (ChatStreamEvent[] & { error?: Error })[],
	options: Partial<FreehandOptions> & { dir?: string; workdir?: string; agent?: Partial<AgentOptions> } = {},
): Promise<Rig> {
	const dir = options.dir ?? tempDir("tfh-session-");
	const { agent: _agent, dir: _dir, workdir: _workdir, ...freehand } = options;
	const workdir = options.workdir ?? tempDir("tfh-work-");
	const fh = await openFreehand({
		fs: new NodeFileSystem(workdir),
		shell: new BashShell({ bash: locateBash()!, cwd: workdir }),
		sessionDir: dir,
		workdir,
		...freehand,
	});
	const { transport, requests } = scripted(turns);
	const agent = new Agent({
		model: { id: "fake", provider: "openai-compat", api: "openai-completions" },
		transport,
		extensions: await ExtensionRegistry.load([fh.extension]),
		retry: { enabled: false },
		...fh.agentOptions(),
		...options.agent,
	});
	return { fh, agent, requests, dir, workdir };
}

/** One prompt, plus the extra runs the harness asks for after a reverted edit. */
export async function run(r: Rig, prompt: string): Promise<void> {
	for await (const _ of r.agent.prompt(prompt)) {
		// drain
	}
	while (r.fh.takeRerun()) {
		for await (const _ of r.agent.resume()) {
			// drain
		}
	}
}

export function texts(messages: readonly AgentMessage[]): string[] {
	return messages.map((m) => `${m.role}: ${messageText(m)}`);
}
