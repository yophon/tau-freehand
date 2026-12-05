export const USAGE = `tfh — a FreeHand-style coding agent on tau

Usage:
  tfh                      interactive session in this directory
  tfh -c                   continue the last session here
  tfh -p "fix the test"    one task, headless: activity on stderr, the final reply on stdout
  tfh -p -                 the task from stdin
  tfh -p "…" --json        one task, every event as a JSON line on stdout

Options:
  -p, --print <task|->     run one task and exit
      --json               with -p: JSON lines instead of text
  -c, --continue           continue the most recent session started in this directory
      --resume <id>        continue a session by id
      --model <id>         model (default: $TFH_MODEL, then $TAU_MODEL)
      --base-url <url>     endpoint (default: $TFH_BASE_URL, then $TAU_BASE_URL)
      --api-key-env <VAR>  environment variable holding the key (default: TFH_API_KEY, then TAU_API_KEY)
      --api <chat|responses>  wire protocol: Chat Completions (default) or OpenAI Responses
      --thinking <level>   reasoning effort sent with every request (off|minimal|low|medium|high|xhigh|max)
      --context-window <n> shown in the meter
      --bash-timeout <s>   default seconds before a command is killed (default 120)
      --no-meter           no meter line after each turn
      --home <dir>         where sessions are kept (default: $TFH_HOME, then ~/.tau-freehand)
  -h, --help
  -v, --version

No sandbox and no approval step: commands run as you. Use a container or VM for code you do not trust.`;

export type WireApi = "chat" | "responses";

export interface CliArgs {
	/** -p: the task, or "-" for stdin. */
	print?: string;
	json: boolean;
	continueLast: boolean;
	resume?: string;
	model?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	api: WireApi;
	thinking?: string;
	contextWindow?: number;
	bashTimeout?: number;
	meter: boolean;
	home?: string;
	help: boolean;
	version: boolean;
}

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function parseArgs(argv: readonly string[]): CliArgs | { error: string } {
	const args: CliArgs = { json: false, continueLast: false, api: "chat", meter: true, help: false, version: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const value = (): string | undefined => {
			const next = argv[i + 1];
			if (next === undefined) return undefined;
			i += 1;
			return next;
		};
		const required = (name: string): string | { error: string } => value() ?? { error: `${name} needs a value` };
		const positive = (name: string): number | { error: string } => {
			const raw = required(name);
			if (typeof raw !== "string") return raw;
			const n = Number(raw);
			return Number.isInteger(n) && n > 0 ? n : { error: `${name} must be a positive whole number, got ${raw}` };
		};
		switch (arg) {
			case "-p":
			case "--print": {
				const next = argv[i + 1];
				args.print = next === undefined || (next.startsWith("-") && next !== "-") ? "-" : (value() ?? "-");
				break;
			}
			case "--json":
				args.json = true;
				break;
			case "-c":
			case "--continue":
				args.continueLast = true;
				break;
			case "--resume":
			case "--model":
			case "--base-url":
			case "--api-key-env":
			case "--home":
			case "--thinking":
			case "--api": {
				const v = required(arg);
				if (typeof v !== "string") return v;
				if (arg === "--resume") args.resume = v;
				else if (arg === "--model") args.model = v;
				else if (arg === "--base-url") args.baseUrl = v;
				else if (arg === "--api-key-env") args.apiKeyEnv = v;
				else if (arg === "--home") args.home = v;
				else if (arg === "--thinking") {
					if (!THINKING.includes(v)) return { error: `--thinking must be one of ${THINKING.join(", ")}` };
					args.thinking = v;
				} else {
					if (v !== "chat" && v !== "responses") return { error: "--api must be chat or responses" };
					args.api = v;
				}
				break;
			}
			case "--context-window":
			case "--bash-timeout": {
				const n = positive(arg);
				if (typeof n !== "number") return n;
				if (arg === "--context-window") args.contextWindow = n;
				else args.bashTimeout = n;
				break;
			}
			case "--no-meter":
				args.meter = false;
				break;
			case "-h":
			case "--help":
				args.help = true;
				break;
			case "-v":
			case "--version":
				args.version = true;
				break;
			default:
				return { error: `unknown argument: ${arg} (tfh --help lists the options)` };
		}
	}
	if (args.json && args.print === undefined) return { error: "--json needs -p" };
	if (args.continueLast && args.resume) return { error: "use either -c or --resume" };
	return args;
}
