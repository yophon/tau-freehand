#!/usr/bin/env node
import { runCli } from "./run.ts";

const code = await runCli(process.argv.slice(2), {
	stdout: process.stdout,
	stderr: process.stderr,
	stdin: process.stdin,
	env: process.env,
	cwd: process.cwd(),
});
process.exitCode = code;
