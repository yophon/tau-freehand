// Wires the FreeHand model-facing side onto a tau Agent through one extension:
//   message_end  — usable messages go into the transcript; a usable reply accepts a pending edit;
//                  a rejected request built from an edit reverts it and asks the host for one more run
//   turn_end     — adopt an edit made during the turn, attach notes and the meter to the last tool result, save
//   context      — adopt an edit made between turns, repair tool pairs, save, and send the transcript as is
//   session_before_compact — cancelled: the model manages its own context (FreeHand's default)
import type {
	AgentMessage,
	AgentOptions,
	FileSystem,
	InlineExtension,
	Shell,
	Tool,
	ToolResultMessage,
} from "@yophon/tau-kernel";
import { createBashTool } from "./bash-tool.ts";
import { formatMeter, type MeterState, newMeter, recordUsage } from "./meter.ts";
import { joinPath } from "./paths.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { type ContextItem, Transcript } from "./transcript.ts";

export interface FreehandOptions {
	fs: FileSystem;
	shell: Shell;
	/** The session's directory (absolute). Holds transcript.json, meta.json, .state/ and log/. */
	sessionDir: string;
	/** Where commands run. */
	workdir: string;
	/** One line about the machine for the prompt, e.g. "Windows 11, Git Bash; node is available." */
	environment?: string;
	bashTimeoutSeconds?: number;
	toolOutputMaxChars?: number;
	/** Shown in the meter when known. */
	contextWindow?: number;
	/** The meter line after each turn with tool calls; default on. */
	meter?: boolean;
	/** Labels for assistant messages the model writes into its transcript without them. */
	model?: { api: string; provider: string; model: string };
	now?: () => number;
}

export interface FreehandCounters {
	edits: number;
	unusableEdits: number;
	reverts: number;
	repairs: number;
}

export interface FreehandMeta {
	version: 1;
	meter: MeterState;
	counters: FreehandCounters;
}

export interface FreehandSession {
	readonly sessionDir: string;
	readonly transcriptPath: string;
	readonly outputsDir: string;
	readonly systemPrompt: string;
	readonly tools: Tool[];
	/** Load it into the Agent's ExtensionRegistry (with any others the host has). */
	readonly extension: InlineExtension;
	readonly transcript: Transcript;
	readonly meter: MeterState;
	readonly counters: FreehandCounters;
	/** True when an existing transcript was loaded. */
	readonly resumed: boolean;
	/** The Agent settings FreeHand's contract needs; spread into `new Agent({...})`. */
	agentOptions(): Pick<AgentOptions, "systemPrompt" | "tools" | "permissionMode" | "toolExecution" | "compaction">;
	/** After a run: true once when a rejected edit was reverted and the model should get another request (`agent.resume()`). */
	takeRerun(): boolean;
	/** Write the transcript and meta.json. */
	flush(): Promise<void>;
	/** The meter line as of now. */
	meterLine(): string;
}

/** An API error that says the request itself was refused (as opposed to the network or the service failing). */
export function rejectsRequest(errorMessage: string | undefined): boolean {
	return errorMessage !== undefined && /\bHTTP (400|413|422)\b/.test(errorMessage);
}

function pad3(value: number): string {
	return String(value).padStart(3, "0");
}

function note(text: string, now: number): ContextItem {
	return { role: "custom", customType: "freehand_note", content: text, display: false, timestamp: now };
}

export async function openFreehand(options: FreehandOptions): Promise<FreehandSession> {
	const now = options.now ?? Date.now;
	const { fs } = options;
	const sessionDir = joinPath(options.sessionDir);
	const transcriptPath = joinPath(sessionDir, "transcript.json");
	const outputsDir = joinPath(sessionDir, "log", "outputs");
	const metaPath = joinPath(sessionDir, "meta.json");
	const journalPath = joinPath(sessionDir, "log", "journal.jsonl");
	const labels = options.model ?? { api: "unknown", provider: "unknown", model: "unknown" };
	const meterOn = options.meter ?? true;

	const transcript = new Transcript(
		fs,
		transcriptPath,
		joinPath(sessionDir, ".state", "transcript.last_good.json"),
		() => ({
			now: now(),
			...labels,
		}),
	);
	const resumed = await transcript.load();

	let meter = newMeter(now());
	const counters: FreehandCounters = { edits: 0, unusableEdits: 0, reverts: 0, repairs: 0 };
	try {
		const meta = JSON.parse(await fs.readTextFile(metaPath)) as Partial<FreehandMeta>;
		if (meta.meter) meter = { ...meter, ...meta.meter };
		if (meta.counters) Object.assign(counters, meta.counters);
	} catch {
		// A new session.
	}

	let journalWrites: Promise<void> = Promise.resolve();
	const journal = (kind: string, fields: Record<string, unknown> = {}): void => {
		const line = `${JSON.stringify({ t: new Date(now()).toISOString(), kind, ...fields })}\n`;
		journalWrites = journalWrites.then(() => fs.appendFile(journalPath, line)).catch(() => undefined);
	};

	let callIndex = 0;
	let rerun = false;
	let pendingNotes: string[] = [];

	const tools: Tool[] = [
		createBashTool({
			shell: options.shell,
			fs,
			workdir: options.workdir,
			nextOutputPath: () => joinPath(outputsDir, `t${pad3(meter.turn)}_c${++callIndex}.txt`),
			...(options.bashTimeoutSeconds !== undefined ? { defaultTimeoutSeconds: options.bashTimeoutSeconds } : {}),
			...(options.toolOutputMaxChars !== undefined ? { toolOutputMaxChars: options.toolOutputMaxChars } : {}),
			now,
		}),
	];
	const systemPrompt = buildSystemPrompt({
		transcriptPath,
		outputsDir,
		workdir: options.workdir,
		...(options.environment ? { environment: options.environment } : {}),
	});

	const meterLine = () => formatMeter(meter, now(), options.contextWindow);

	const saveMeta = async (): Promise<void> => {
		const meta: FreehandMeta = { version: 1, meter, counters };
		await fs.writeTextFile(metaPath, `${JSON.stringify(meta, null, 1)}\n`);
	};

	const flush = async (): Promise<void> => {
		await transcript.save();
		await saveMeta();
		await journalWrites;
	};

	const adopt = async (when: string): Promise<void> => {
		const result = await transcript.adoptIfEdited();
		if (!result) return;
		pendingNotes.push(result.note);
		if (result.adopted) counters.edits += 1;
		else counters.unusableEdits += 1;
		journal(result.adopted ? "transcript_edit" : "transcript_edit_unusable", { when, note: result.note });
	};

	const onMessage = (message: AgentMessage): void => {
		if (message.role !== "assistant") {
			transcript.append(message);
			return;
		}
		if (message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length") {
			recordUsage(meter, message.usage);
			callIndex = 0;
			transcript.append(message);
			if (transcript.editPending) {
				transcript.accept();
				journal("transcript_edit_accepted");
			}
			return;
		}
		if (message.stopReason === "error") {
			journal("model_error", { error: message.errorMessage?.slice(0, 2000) });
			if (transcript.editPending && rejectsRequest(message.errorMessage)) {
				const reverted = transcript.revert(message.errorMessage ?? "rejected");
				if (reverted) {
					pendingNotes.push(reverted);
					counters.reverts += 1;
					rerun = true;
					journal("transcript_revert");
				}
			}
			return;
		}
		journal(`model_${message.stopReason}`);
	};

	const onTurnEnd = async (toolResults: readonly ToolResultMessage[]): Promise<void> => {
		await adopt("mid-turn");
		if (toolResults.length > 0) {
			const lines = [...pendingNotes];
			if (meterOn) lines.push(meterLine());
			if (lines.length && transcript.attachToLastToolResult(lines.join("\n"))) pendingNotes = [];
		}
		await flush();
	};

	const onContext = async (): Promise<AgentMessage[]> => {
		await adopt("between turns");
		if (pendingNotes.length) {
			transcript.items.push(note(pendingNotes.join("\n"), now()));
			pendingNotes = [];
		}
		const repaired = transcript.repair();
		if (repaired) {
			counters.repairs += repaired;
			journal("tool_pairs_repaired", { changes: repaired });
		}
		await transcript.save();
		return transcript.snapshot();
	};

	const extension: InlineExtension = {
		name: "tau-freehand",
		factory: (api) => {
			api.on("message_end", (event) => {
				onMessage(event.message);
				return undefined;
			});
			api.on("turn_end", async (event) => {
				await onTurnEnd(event.toolResults);
				return undefined;
			});
			api.on("context", async () => ({ messages: await onContext() }));
			api.on("session_before_compact", () => ({ cancel: true }));
			api.on("agent_settled", async () => {
				await flush();
			});
		},
	};

	return {
		sessionDir,
		transcriptPath,
		outputsDir,
		systemPrompt,
		tools,
		extension,
		transcript,
		get meter() {
			return meter;
		},
		counters,
		resumed,
		agentOptions: () => ({
			systemPrompt,
			tools,
			// FreeHand has no approval step and no sandbox: the boundary is drawn around the process.
			permissionMode: "bypass",
			toolExecution: "sequential",
			compaction: { enabled: false },
		}),
		takeRerun() {
			const value = rerun;
			rerun = false;
			return value;
		},
		flush,
		meterLine,
	};
}
