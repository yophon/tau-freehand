// The one tool: bash(command, timeout_s?). FreeHand's contract (src/freehand/runtime/agent.py tool_bash):
// the model sets each command's timeout, the full output goes to a file, the context gets the output cut in
// the middle when it is long, and a last line with the exit code and duration (or the timeout kill).
import { type FileSystem, type Shell, ShellError, type Tool } from "@yophon/tau-kernel";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const MAX_BASH_TIMEOUT_SECONDS = 86_400;
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 40_000;

export interface BashToolOptions {
	shell: Shell;
	fs: FileSystem;
	/** Where commands run. */
	workdir: string;
	/** The file the next command's full output goes to. */
	nextOutputPath: () => string;
	defaultTimeoutSeconds?: number;
	toolOutputMaxChars?: number;
	/** Clock for durations (ms); default Date.now. */
	now?: () => number;
}

export interface BashResultDetails {
	exitCode: number | null;
	killed: boolean;
	durationMs: number;
	outputPath: string;
	chars: number;
}

/** Keep the head and tail of a long text, with a marker saying how much was cut and where the rest is. */
export function truncateMiddle(text: string, limit: number, fullPath?: string): string {
	if (limit <= 0 || text.length <= limit) return text;
	const head = Math.floor(limit / 2);
	const tail = limit - head;
	const removed = text.length - head - tail;
	const where = fullPath ? `; full output: ${fullPath}` : "";
	return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(text.length - tail)}`;
}

function invalidTimeout(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	const seconds = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(seconds)) {
		return `bash: timeout_s must be a number of seconds, got ${JSON.stringify(value).slice(0, 200)}; the command was not run`;
	}
	const whole = Math.trunc(seconds);
	if (whole < 1 || whole > MAX_BASH_TIMEOUT_SECONDS) {
		return `bash: timeout_s must be between 1 and ${MAX_BASH_TIMEOUT_SECONDS} seconds, got ${whole}; the command was not run`;
	}
	return undefined;
}

export function createBashTool(options: BashToolOptions): Tool {
	const now = options.now ?? Date.now;
	const defaultTimeout = options.defaultTimeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SECONDS;
	const maxChars = options.toolOutputMaxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
	return {
		name: "bash",
		description:
			"Run a bash command (bash -lc) in the working directory. Returns combined stdout+stderr and the exit code; " +
			"the command and its child processes are killed after timeout_s seconds " +
			`(default ${defaultTimeout}). For a job that should keep running, start it detached and log to a file: ` +
			"nohup CMD > LOG 2>&1 &  then read LOG later.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string" },
				timeout_s: { type: "integer", description: "seconds before the command is killed" },
			},
			required: ["command"],
			additionalProperties: false,
		},
		// One command at a time, in the order the model wrote them (FreeHand runs them in sequence).
		executionMode: "sequential",
		async execute(args, signal) {
			const command = typeof args.command === "string" ? args.command : "";
			const bad = invalidTimeout(args.timeout_s);
			if (bad) return { content: [{ type: "text", text: bad }], isError: true };
			if (!command.trim()) {
				return { content: [{ type: "text", text: "bash: command is empty; nothing was run" }], isError: true };
			}
			const timeout = args.timeout_s === undefined ? defaultTimeout : Math.trunc(Number(args.timeout_s));
			const outputPath = options.nextOutputPath();
			// The file is written as the output arrives, in arrival order; writes are chained so they never overlap.
			let pending: Promise<void> = options.fs.writeTextFile(outputPath, `$ ${command}\n`);
			let combined = "";
			const onChunk = (chunk: string): void => {
				combined += chunk;
				pending = pending.then(() => options.fs.appendFile(outputPath, chunk));
			};
			const started = now();
			let exitCode: number | null = null;
			let killed = false;
			try {
				const result = await options.shell.exec(command, {
					cwd: options.workdir,
					timeoutSeconds: timeout,
					...(signal ? { signal } : {}),
					onStdout: onChunk,
					onStderr: onChunk,
				});
				exitCode = result.exitCode;
			} catch (error) {
				if (error instanceof ShellError && error.code === "timeout") {
					killed = true;
				} else {
					await pending.catch(() => undefined);
					// An interrupt ends the turn: the kernel turns this into an aborted tool result.
					if (error instanceof ShellError && error.code === "aborted") throw error;
					const message = error instanceof Error ? error.message : String(error);
					return {
						content: [{ type: "text", text: `bash: the command could not be run (${message})` }],
						isError: true,
					};
				}
			}
			await pending.catch(() => undefined);
			const durationMs = now() - started;
			const shown = truncateMiddle(combined, maxChars, outputPath);
			const last = killed
				? `[killed after ${timeout}s timeout]`
				: `[exit ${exitCode}, ${(durationMs / 1000).toFixed(1)}s]`;
			const body = shown.trim() ? `${shown.replace(/\n+$/, "")}\n` : "";
			const details: BashResultDetails = { exitCode, killed, durationMs, outputPath, chars: combined.length };
			return { content: [{ type: "text", text: body + last }], isError: false, details: { ...details } };
		},
	};
}
