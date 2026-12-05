// Every command goes to bash. tau's NodeShell hands "Windows-style" commands to cmd.exe on Windows —
// among them any command that mentions a drive path such as C:/…, which is exactly how this harness
// names the transcript — so the one-tool contract needs its own small Shell.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { shellInvocation } from "@yophon/tau-host-node";
import { type Shell, ShellError, type ShellExecResult, type TauAbortSignal } from "@yophon/tau-kernel";

export interface BashLocation {
	path: string;
	/** Arguments before the command. */
	args: string[];
}

/**
 * Unix: /bin/bash as a login shell, as FreeHand runs it (bash -lc).
 * Windows: Git Bash, found the way tau finds it, without profile files (a login Git Bash may cd to $HOME).
 */
export function locateBash(): BashLocation | undefined {
	if (process.platform !== "win32") {
		return { path: existsSync("/bin/bash") ? "/bin/bash" : "bash", args: ["-lc"] };
	}
	const probe = shellInvocation("echo");
	if (!/bash(\.exe)?$/i.test(probe.file)) return undefined;
	return { path: probe.file, args: ["--noprofile", "--norc", "-c"] };
}

function killTree(pid: number): void {
	if (process.platform === "win32") {
		spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}

export class BashShell implements Shell {
	readonly bash: BashLocation;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;

	constructor(options: { bash: BashLocation; cwd: string; env?: NodeJS.ProcessEnv }) {
		this.bash = options.bash;
		this.cwd = options.cwd;
		this.env = options.env ?? process.env;
	}

	exec(
		command: string,
		options: {
			cwd?: string;
			timeoutSeconds?: number;
			signal?: TauAbortSignal;
			onStdout?: (chunk: string) => void;
			onStderr?: (chunk: string) => void;
		} = {},
	): Promise<ShellExecResult> {
		if (options.signal?.aborted) return Promise.reject(new ShellError("aborted", "aborted"));
		return new Promise((resolve, reject) => {
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let done = false;
			const child = spawn(this.bash.path, [...this.bash.args, command], {
				cwd: options.cwd ?? this.cwd,
				env: this.env,
				stdio: ["ignore", "pipe", "pipe"],
				// Unix: a process group, so a timeout or interrupt kills what the command started too.
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			const kill = () => {
				if (child.pid) killTree(child.pid);
			};
			const timer =
				options.timeoutSeconds === undefined
					? undefined
					: setTimeout(
							() => {
								timedOut = true;
								kill();
							},
							Math.min(options.timeoutSeconds * 1000, 2_147_483_647),
						);
			options.signal?.addEventListener("abort", kill, { once: true });
			const finish = (outcome: { value: ShellExecResult } | { error: ShellError }) => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				options.signal?.removeEventListener("abort", kill);
				if ("error" in outcome) reject(outcome.error);
				else resolve(outcome.value);
			};
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				try {
					options.onStdout?.(chunk);
				} catch {
					// A broken callback must not break the command.
				}
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
				try {
					options.onStderr?.(chunk);
				} catch {
					// A broken callback must not break the command.
				}
			});
			child.on("error", (error) => finish({ error: new ShellError("spawn_error", error.message, error) }));
			child.on("close", (code, signal) => {
				if (timedOut) return finish({ error: new ShellError("timeout", `timed out after ${options.timeoutSeconds}s`) });
				if (options.signal?.aborted) return finish({ error: new ShellError("aborted", "aborted") });
				const exitCode = code ?? (signal ? 128 + (signal === "SIGKILL" ? 9 : signal === "SIGTERM" ? 15 : 0) : 0);
				finish({ value: { stdout, stderr, exitCode } });
			});
		});
	}
}
