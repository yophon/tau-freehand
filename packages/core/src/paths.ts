// Paths as plain strings with "/" separators. tau's FileSystem implementations accept
// forward slashes on Windows, and so do Git Bash and node, the tools the model edits with.

/** `C:\a\b` → `C:/a/b`. */
export function toSlashes(path: string): string {
	return path.replace(/\\/g, "/");
}

/** Join path segments with single "/" separators; the first segment keeps its leading slash or drive. */
export function joinPath(first: string, ...rest: string[]): string {
	let out = toSlashes(first).replace(/\/+$/, "");
	for (const part of rest) {
		const trimmed = toSlashes(part).replace(/^\/+|\/+$/g, "");
		if (trimmed) out = out ? `${out}/${trimmed}` : trimmed;
	}
	return out;
}
