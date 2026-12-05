// Where sessions live: <home>/sessions/<id>/ with the harness's files plus session.json (who, where, which model).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { toSlashes } from "@yophon/tau-freehand-core";

export interface SessionInfo {
	id: string;
	cwd: string;
	createdAt: string;
	updatedAt: string;
	model: string;
	api: string;
}

export function sessionHome(home: string | undefined, env: NodeJS.ProcessEnv): string {
	return toSlashes(home ?? env.TFH_HOME ?? join(homedir(), ".tau-freehand"));
}

export function sessionDir(home: string, id: string): string {
	return toSlashes(join(home, "sessions", id));
}

export function newSessionId(now: Date, random: () => number = Math.random): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${Math.floor(random() * 0xffff)
		.toString(16)
		.padStart(4, "0")}`;
}

export function readInfo(dir: string): SessionInfo | undefined {
	try {
		return JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as SessionInfo;
	} catch {
		return undefined;
	}
}

export function writeInfo(dir: string, info: SessionInfo): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.json"), `${JSON.stringify(info, null, 1)}\n`);
}

const sameDir = (a: string, b: string) =>
	process.platform === "win32" ? toSlashes(a).toLowerCase() === toSlashes(b).toLowerCase() : a === b;

/** The most recently used session started in `cwd`. */
export function latestSession(home: string, cwd: string): SessionInfo | undefined {
	let entries: string[];
	try {
		entries = readdirSync(join(home, "sessions"));
	} catch {
		return undefined;
	}
	let best: SessionInfo | undefined;
	for (const id of entries) {
		const info = readInfo(join(home, "sessions", id));
		if (!info || !sameDir(info.cwd, cwd)) continue;
		if (!best || info.updatedAt > best.updatedAt) best = info;
	}
	return best;
}
