// The model's context as a file it can edit (FreeHand's transcript.json, in tau's message format).
//
// - `items` is exactly what the next request sends (after the kernel adds the system prompt).
// - The file is rewritten before every request and after every turn. If its text differs from what we
//   last wrote, someone (the model, through bash, or a person) edited it: the edited items are adopted,
//   followed by the items appended since the file was written (this turn's reply and tool results).
// - An edit stays "pending" until a request built from it succeeds. If the API rejects it, the last
//   accepted transcript comes back, again followed by the newer items, and the model is told why.
import { type AgentMessage, emptyUsage, type FileSystem } from "@yophon/tau-kernel";

export type ContextItem = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" | "custom" }>;

const CONTEXT_ROLES = new Set(["user", "assistant", "toolResult", "custom"]);

/** Fields filled in when the model writes an assistant message without them. */
export interface ItemDefaults {
	now: number;
	api: string;
	provider: string;
	model: string;
}

export function isContextItem(message: AgentMessage): message is ContextItem {
	return CONTEXT_ROLES.has(message.role);
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text and image parts; a bare string becomes one text part. Returns an error string when a part is malformed. */
function mediaParts(value: unknown, where: string): unknown[] | string {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) return `${where}.content must be a string or an array of parts`;
	for (const [index, part] of value.entries()) {
		if (!isObject(part)) return `${where}.content[${index}] is not an object`;
		if (part.type === "text") {
			if (typeof part.text !== "string") return `${where}.content[${index}] is a text part without a "text" string`;
		} else if (part.type === "image") {
			if (typeof part.data !== "string" || typeof part.mimeType !== "string") {
				return `${where}.content[${index}] is an image part without "data" and "mimeType" strings`;
			}
		} else {
			return `${where}.content[${index}] has type ${JSON.stringify(part.type)}; allowed here: text, image`;
		}
	}
	return value;
}

function assistantParts(value: unknown, where: string): unknown[] | string {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) return `${where}.content must be a string or an array of parts`;
	const out: unknown[] = [];
	for (const [index, part] of value.entries()) {
		const at = `${where}.content[${index}]`;
		if (!isObject(part)) return `${at} is not an object`;
		if (part.type === "text") {
			if (typeof part.text !== "string") return `${at} is a text part without a "text" string`;
			out.push(part);
		} else if (part.type === "thinking") {
			if (typeof part.thinking !== "string") return `${at} is a thinking part without a "thinking" string`;
			out.push(part);
		} else if (part.type === "toolCall") {
			if (typeof part.id !== "string" || typeof part.name !== "string") {
				return `${at} is a toolCall without "id" and "name" strings`;
			}
			let args = part.arguments ?? {};
			if (typeof args === "string") {
				try {
					args = JSON.parse(args);
				} catch {
					return `${at}.arguments is a string that is not JSON`;
				}
			}
			if (!isObject(args)) return `${at}.arguments must be an object`;
			out.push({ ...part, arguments: args });
		} else {
			return `${at} has type ${JSON.stringify(part.type)}; allowed here: text, thinking, toolCall`;
		}
	}
	return out;
}

function normalizeItem(raw: unknown, index: number, defaults: ItemDefaults): ContextItem | string {
	const where = `items[${index}]`;
	if (!isObject(raw)) return `${where} is not an object`;
	const timestamp = typeof raw.timestamp === "number" ? raw.timestamp : defaults.now;
	switch (raw.role) {
		case "user": {
			const content = mediaParts(raw.content, where);
			if (typeof content === "string") return content;
			return { ...raw, role: "user", content, timestamp } as ContextItem;
		}
		case "custom": {
			const content = mediaParts(raw.content, where);
			if (typeof content === "string") return content;
			return {
				...raw,
				role: "custom",
				customType: typeof raw.customType === "string" ? raw.customType : "freehand_note",
				display: typeof raw.display === "boolean" ? raw.display : false,
				content,
				timestamp,
			} as ContextItem;
		}
		case "toolResult": {
			if (typeof raw.toolCallId !== "string") return `${where} is a toolResult without a "toolCallId" string`;
			const content = mediaParts(raw.content, where);
			if (typeof content === "string") return content;
			return {
				...raw,
				role: "toolResult",
				toolName: typeof raw.toolName === "string" ? raw.toolName : "bash",
				isError: typeof raw.isError === "boolean" ? raw.isError : false,
				content,
				timestamp,
			} as ContextItem;
		}
		case "assistant": {
			const content = assistantParts(raw.content, where);
			if (typeof content === "string") return content;
			const calls = content.some((part) => isObject(part) && part.type === "toolCall");
			return {
				...raw,
				role: "assistant",
				content,
				api: typeof raw.api === "string" ? raw.api : defaults.api,
				provider: typeof raw.provider === "string" ? raw.provider : defaults.provider,
				model: typeof raw.model === "string" ? raw.model : defaults.model,
				usage: isObject(raw.usage) ? raw.usage : emptyUsage(),
				stopReason:
					raw.stopReason === "stop" || raw.stopReason === "toolUse" || raw.stopReason === "length"
						? raw.stopReason
						: calls
							? "toolUse"
							: "stop",
				timestamp,
			} as ContextItem;
		}
		default:
			return `${where} has role ${JSON.stringify(raw.role)}; allowed: user, assistant, toolResult, custom`;
	}
}

/** Parse an edited transcript: `{ "items": [...] }` or a bare array. */
export function parseTranscript(text: string, defaults: ItemDefaults): { items: ContextItem[] } | { error: string } {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return { error: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	const list = Array.isArray(data) ? data : isObject(data) ? data.items : undefined;
	if (!Array.isArray(list)) return { error: 'expected an object with an "items" array' };
	const items: ContextItem[] = [];
	for (const [index, raw] of list.entries()) {
		const item = normalizeItem(raw, index, defaults);
		if (typeof item === "string") return { error: item };
		items.push(item);
	}
	return { items };
}

export function serializeTranscript(items: readonly ContextItem[]): string {
	return `${JSON.stringify({ items }, null, 1)}\n`;
}

export const MISSING_RESULT_TEXT = "[harness] no result: the command was interrupted, or its result was removed";

/**
 * APIs require each assistant tool call to be answered by a toolResult right after that assistant
 * message. Drop results that answer no call there; add a stand-in for calls left without one.
 */
export function repairToolPairs(items: readonly ContextItem[], now: number): { items: ContextItem[]; changes: number } {
	const out: ContextItem[] = [];
	let changes = 0;
	let open: { id: string; name: string }[] = [];
	const closeOpen = () => {
		for (const call of open) {
			out.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: MISSING_RESULT_TEXT }],
				isError: true,
				timestamp: now,
			});
			changes += 1;
		}
		open = [];
	};
	for (const item of items) {
		if (item.role === "toolResult") {
			const at = open.findIndex((call) => call.id === item.toolCallId);
			if (at === -1) {
				changes += 1;
				continue;
			}
			open.splice(at, 1);
			out.push(item);
			continue;
		}
		closeOpen();
		out.push(item);
		if (item.role === "assistant") {
			for (const part of item.content) {
				if (part.type === "toolCall") open.push({ id: part.id, name: part.name });
			}
		}
	}
	closeOpen();
	return { items: out, changes };
}

export class Transcript {
	readonly path: string;
	readonly lastGoodPath: string;
	/** What the next request sends. */
	items: ContextItem[] = [];
	/** An adopted edit no request has gone through with yet. */
	editPending = false;
	private readonly fs: FileSystem;
	private readonly defaults: () => ItemDefaults;
	private lastGood: ContextItem[] = [];
	private lastGoodText: string | undefined;
	/** The file's text as we last wrote it (or last saw it, for an edit that could not be used). */
	private savedText: string | undefined;
	/** How many leading items the file held when it was last written or adopted. */
	private savedLength = 0;
	/** How many leading items came from the pending edit. */
	private editedLength = 0;

	constructor(fs: FileSystem, path: string, lastGoodPath: string, defaults: () => ItemDefaults) {
		this.fs = fs;
		this.path = path;
		this.lastGoodPath = lastGoodPath;
		this.defaults = defaults;
	}

	/** Read the file of an existing session. Returns false when there is none. Throws when it cannot be used. */
	async load(): Promise<boolean> {
		let text: string;
		try {
			text = await this.fs.readTextFile(this.path);
		} catch {
			return false;
		}
		const parsed = parseTranscript(text, this.defaults());
		if ("error" in parsed) throw new Error(`${this.path}: ${parsed.error}`);
		this.items = parsed.items;
		this.savedText = text;
		this.savedLength = parsed.items.length;
		this.lastGood = clone(parsed.items);
		try {
			const good = parseTranscript(await this.fs.readTextFile(this.lastGoodPath), this.defaults());
			if ("items" in good) this.lastGood = good.items;
		} catch {
			// No last-good copy yet: the transcript itself is the last good one.
		}
		return true;
	}

	append(message: AgentMessage): void {
		if (isContextItem(message)) this.items.push(clone(message));
	}

	snapshot(): ContextItem[] {
		return clone(this.items);
	}

	/** Add text to the last item when it is a tool result (where the meter goes). */
	attachToLastToolResult(text: string): boolean {
		const last = this.items.at(-1);
		if (last?.role !== "toolResult") return false;
		last.content.push({ type: "text", text });
		return true;
	}

	repair(): number {
		const repaired = repairToolPairs(this.items, this.defaults().now);
		this.items = repaired.items;
		return repaired.changes;
	}

	/** Write the file; without a pending edit this is also the new last-good transcript. */
	async save(): Promise<void> {
		const text = serializeTranscript(this.items);
		if (text !== this.savedText) await this.fs.writeTextFile(this.path, text);
		this.savedText = text;
		this.savedLength = this.items.length;
		if (!this.editPending) {
			this.lastGood = clone(this.items);
			if (text !== this.lastGoodText) await this.fs.writeTextFile(this.lastGoodPath, text);
			this.lastGoodText = text;
		}
	}

	/** Adopt an edited file. Returns a note for the model, or undefined when the file is as we left it. */
	async adoptIfEdited(): Promise<{ note: string; adopted: boolean } | undefined> {
		let text: string;
		try {
			text = await this.fs.readTextFile(this.path);
		} catch {
			return undefined; // Gone: the next save writes it again.
		}
		if (this.savedText === undefined || text === this.savedText) return undefined;
		const parsed = parseTranscript(text, this.defaults());
		if ("error" in parsed) {
			this.savedText = text; // Report it once; the next save rewrites the file.
			return {
				adopted: false,
				note: `[harness] ${this.path} was edited but could not be used (${parsed.error}); the previous transcript is kept and the file is rewritten.`,
			};
		}
		const before = this.savedLength;
		const newer = this.items.slice(this.savedLength);
		this.items = parsed.items.concat(newer);
		this.editedLength = parsed.items.length;
		this.savedText = text;
		this.savedLength = parsed.items.length;
		this.editPending = true;
		const kept = newer.length ? `, ${newer.length} newer kept after it` : "";
		return {
			adopted: true,
			note: `[harness] loaded your edited transcript.json (${before} -> ${parsed.items.length} items${kept}).`,
		};
	}

	/** A request built from the pending edit went through. */
	accept(): void {
		this.editPending = false;
	}

	/** Undo a pending edit the API rejected. Returns a note for the model, or undefined when there was none. */
	revert(reason: string): string | undefined {
		if (!this.editPending) return undefined;
		const newer = this.items.slice(this.editedLength);
		this.items = clone(this.lastGood).concat(newer);
		this.editPending = false;
		return `[harness] the API rejected the request built from your edited transcript (${reason.slice(0, 1000)}); the last accepted transcript was restored, with the messages since your edit after it.`;
	}
}
