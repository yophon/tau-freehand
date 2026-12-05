// The meter: one line after each turn with tool calls (FreeHand's status line).
import type { Usage } from "@yophon/tau-kernel";

export interface MeterState {
	/** Model calls that returned a usable reply. */
	turn: number;
	/** Input tokens of the last call, cached ones included: the current context size. */
	lastContextTokens: number;
	/** Input tokens of all calls, cached ones included. */
	inputTokens: number;
	cachedTokens: number;
	outputTokens: number;
	/** USD; stays 0 when no pricing is known (tau never guesses prices). */
	costUsd: number;
	/** When the session started (ms since the epoch); elapsed time counts from here, across resumes. */
	startedAt: number;
}

export function newMeter(now: number): MeterState {
	return {
		turn: 0,
		lastContextTokens: 0,
		inputTokens: 0,
		cachedTokens: 0,
		outputTokens: 0,
		costUsd: 0,
		startedAt: now,
	};
}

/** Count one model call. */
export function recordUsage(meter: MeterState, usage: Usage): void {
	const context = usage.input + usage.cacheRead + usage.cacheWrite;
	meter.turn += 1;
	meter.lastContextTokens = context;
	meter.inputTokens += context;
	meter.cachedTokens += usage.cacheRead;
	meter.outputTokens += usage.output;
	meter.costUsd += usage.cost.total;
}

/** 1234567 → "1,234,567" without Intl (bare engines may not have it). */
export function groupDigits(value: number): string {
	const digits = String(Math.round(value));
	const negative = digits.startsWith("-");
	const body = negative ? digits.slice(1) : digits;
	const grouped = body.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	return negative ? `-${grouped}` : grouped;
}

export function formatMeter(meter: MeterState, now: number, contextWindow?: number): string {
	const window = contextWindow ? ` / ${groupDigits(contextWindow)}` : "";
	const cost = meter.costUsd > 0 ? ` | $${meter.costUsd.toFixed(2)}` : "";
	const minutes = Math.max(0, now - meter.startedAt) / 60_000;
	return (
		`[harness] turn ${meter.turn} | context ${groupDigits(meter.lastContextTokens)}${window} tokens | ` +
		`total in ${groupDigits(meter.inputTokens)} (cached ${groupDigits(meter.cachedTokens)}) ` +
		`out ${groupDigits(meter.outputTokens)}${cost} | ${minutes.toFixed(1)} min elapsed`
	);
}
