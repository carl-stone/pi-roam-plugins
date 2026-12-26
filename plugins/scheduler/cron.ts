// Zero-dependency 5-field Cron + IANA Timezone + Quiet-Hours evaluator for `rcarmo.scheduler`.

const CRON_MACROS: Readonly<Record<string, string>> = {
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
	"@monthly": "0 0 1 * *",
	"@weekly": "0 0 * * 0",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@hourly": "0 * * * *",
};

export interface ParsedCron {
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly daysOfMonth: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly daysOfWeek: ReadonlySet<number>;
	readonly domWildcard: boolean;
	readonly dowWildcard: boolean;
}

export interface QuietHoursWindow {
	readonly start: string;
	readonly end: string;
}

function parseField(raw: string, min: number, max: number, allowSundaySeven = false): Set<number> {
	const out = new Set<number>();
	const parts = raw.split(",");
	for (const part of parts) {
		const trimmed = part.trim();
		if (!trimmed) throw new Error(`Invalid empty cron segment in "${raw}"`);
		const [rangePart, stepPart] = trimmed.split("/");
		const step = stepPart === undefined ? 1 : Number(stepPart);
		if (!Number.isInteger(step) || step <= 0) {
			throw new Error(`Invalid cron step "${trimmed}"`);
		}

		let start = min;
		let end = max;
		if (rangePart !== "*") {
			if (rangePart!.includes("-")) {
				const [aRaw, bRaw] = rangePart!.split("-");
				start = Number(aRaw);
				end = Number(bRaw);
			} else {
				start = Number(rangePart);
				end = stepPart === undefined ? start : max;
			}
		}

		const upperAllowed = allowSundaySeven ? max + 1 : max;
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > upperAllowed || start > end) {
			throw new Error(`Cron value out of bounds [${min}-${max}]: "${trimmed}"`);
		}

		for (let v = start; v <= end; v += step) {
			out.add(allowSundaySeven && v === 7 ? 0 : v);
		}
	}
	if (out.size === 0) throw new Error(`Empty cron field: "${raw}"`);
	return out;
}

export function parseCronExpression(expression: string): ParsedCron {
	const normalized = expression.trim().toLowerCase();
	const expanded = CRON_MACROS[normalized] ?? normalized;
	const fields = expanded.split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`Expected a 5-field cron expression ("min hour dom month dow"), got "${expression}"`);
	}
	const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = fields as [string, string, string, string, string];
	return {
		minutes: parseField(minRaw, 0, 59),
		hours: parseField(hourRaw, 0, 23),
		daysOfMonth: parseField(domRaw, 1, 31),
		months: parseField(monRaw, 1, 12),
		daysOfWeek: parseField(dowRaw, 0, 6, true),
		domWildcard: domRaw === "*",
		dowWildcard: dowRaw === "*",
	};
}

// February counts as 29 days: leap years make Feb 29 possible, Feb 30 never is.
const DAYS_IN_MONTH: readonly number[] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Rejects expressions whose day-of-month can never occur in the selected
 * months (e.g. Apr 31, Feb 30). With both DOM and DOW restricted, POSIX OR
 * semantics let the weekday fire on its own, so those stay valid.
 */
function impossibleCronDate(cron: ParsedCron, expression: string): Error | null {
	if (cron.domWildcard || !cron.dowWildcard) return null;
	const possible = [...cron.months].some((month) =>
		[...cron.daysOfMonth].some((day) => day <= DAYS_IN_MONTH[month - 1]!),
	);
	return possible
		? null
		: new Error(
				`Cron expression "${expression}" can never fire: that day of month does not exist in the selected month(s).`,
			);
}

export function assertCronDatePossible(expression: string): void {
	const error = impossibleCronDate(parseCronExpression(expression), expression);
	if (error) throw error;
}

export function isValidIanaTimezone(tz: string): boolean {
	if (!tz || typeof tz !== "string") return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

export function defaultSystemTimezone(): string {
	try {
		const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (resolved && isValidIanaTimezone(resolved)) return resolved;
	} catch {
		// Fall back to UTC.
	}
	return "UTC";
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(tz: string): Intl.DateTimeFormat {
	let fmt = formatterCache.get(tz);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			year: "numeric",
			month: "numeric",
			day: "numeric",
			weekday: "short",
			hour: "numeric",
			minute: "numeric",
			hourCycle: "h23",
		});
		formatterCache.set(tz, fmt);
	}
	return fmt;
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

export interface ZonedDateParts {
	readonly year: number;
	readonly month: number;
	readonly day: number;
	readonly weekday: number;
	readonly hour: number;
	readonly minute: number;
}

export function getZonedParts(epochMs: number, timeZone: string): ZonedDateParts {
	const parts = getZonedFormatter(timeZone).formatToParts(new Date(epochMs));
	let year = 1970;
	let month = 1;
	let day = 1;
	let weekday = 0;
	let hour = 0;
	let minute = 0;
	for (const p of parts) {
		switch (p.type) {
			case "year":
				year = Number(p.value);
				break;
			case "month":
				month = Number(p.value);
				break;
			case "day":
				day = Number(p.value);
				break;
			case "weekday":
				weekday = WEEKDAY_INDEX[p.value] ?? 0;
				break;
			case "hour":
				hour = Number(p.value) % 24;
				break;
			case "minute":
				minute = Number(p.value);
				break;
		}
	}
	return { year, month, day, weekday, hour, minute };
}

export function parseClockHhMm(hhmm: string): number {
	const m = hhmm.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
	if (!m) throw new Error(`Expected HH:MM 24-hour time, got "${hhmm}"`);
	return Number(m[1]) * 60 + Number(m[2]);
}

export function isInQuietHours(epochMs: number, timeZone: string, quiet?: QuietHoursWindow | null): boolean {
	if (!quiet?.start || !quiet.end) return false;
	const startMin = parseClockHhMm(quiet.start);
	const endMin = parseClockHhMm(quiet.end);
	if (startMin === endMin) return false;
	const parts = getZonedParts(epochMs, timeZone);
	return isQuietMinute(parts.hour * 60 + parts.minute, startMin, endMin);
}

function isQuietMinute(minute: number, start: number, end: number): boolean {
	// Equal endpoints mean no quiet hours; an overnight window wraps at midnight.
	return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

function matchesCronDay(cron: ParsedCron, day: number, weekday: number): boolean {
	const domMatch = cron.daysOfMonth.has(day);
	const dowMatch = cron.daysOfWeek.has(weekday);
	if (cron.domWildcard && cron.dowWildcard) return true;
	if (cron.domWildcard) return dowMatch;
	if (cron.dowWildcard) return domMatch;
	// POSIX cron OR semantics when both DOM and DOW are restricted.
	return domMatch || dowMatch;
}

const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;
const MAX_EPOCH_MS = 8.64e15;
// 8 * 366 days covers any eight calendar years, including the 2096–2104 leap day gap.
const SEARCH_HORIZON_MS = 8 * 366 * MINUTES_PER_DAY * MINUTE_MS;

export function assertCronSearchTime(ms: number): void {
	if (!Number.isFinite(ms) || Math.abs(ms) > MAX_EPOCH_MS) {
		throw new RangeError("Cron search time must be a finite, representable epoch timestamp.");
	}
}

// The runtime provides Temporal; the project's Node/TypeScript types do not.
const { Temporal } = globalThis as typeof globalThis & {
	Temporal: {
		Instant: {
			fromEpochMilliseconds(ms: number): {
				toZonedDateTimeISO(zone: string): {
					getTimeZoneTransition(direction: "next"): { epochMilliseconds: number } | null;
				};
			};
		};
	};
};

function nextTransitionMinute(ms: number, timeZone: string): number {
	const transition = Temporal.Instant.fromEpochMilliseconds(ms)
		.toZonedDateTimeISO(timeZone)
		.getTimeZoneTransition("next");
	return transition === null ? Infinity : Math.ceil(transition.epochMilliseconds / MINUTE_MS) * MINUTE_MS;
}

export function cronHorizonError(expression: string): Error {
	return new Error(`No firing found for cron expression "${expression}" within the eight-year search window.`);
}

/** Preflight without walking the calendar. Only these two checks prove impossibility. */
export function prepareCronSchedule(
	expression: string,
	timeZone: string,
	quiet?: QuietHoursWindow | null,
): { impossible: Error } | { nextAfter(afterMs: number): number | null } {
	if (!isValidIanaTimezone(timeZone)) throw new Error(`Invalid IANA timezone "${timeZone}"`);
	const cron = parseCronExpression(expression);
	const quietStart = quiet ? parseClockHhMm(quiet.start) : 0;
	const quietEnd = quiet ? parseClockHhMm(quiet.end) : 0;
	const dateError = impossibleCronDate(cron, expression);
	if (dateError) return { impossible: dateError };

	const allowed: number[] = [];
	const minutes = [...cron.minutes].sort((a, b) => a - b);
	for (const hour of [...cron.hours].sort((a, b) => a - b)) {
		for (const minute of minutes) {
			const time = hour * 60 + minute;
			if (!isQuietMinute(time, quietStart, quietEnd)) allowed.push(time);
		}
	}
	if (allowed.length === 0) {
		return {
			impossible: new Error(
				`Cron expression "${expression}" can never fire: quiet hours cover every matching time.`,
			),
		};
	}

	return {
		nextAfter(afterMs) {
			assertCronSearchTime(afterMs);
			let candidateMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
			const maxMs = Math.min(candidateMs + SEARCH_HORIZON_MS, MAX_EPOCH_MS);
			let transitionMs = -Infinity;

			while (candidateMs <= maxMs) {
				const p = getZonedParts(candidateMs, timeZone);
				const time = p.hour * 60 + p.minute;
				const nextTime =
					cron.months.has(p.month) && matchesCronDay(cron, p.day, p.weekday)
						? allowed.find((minute) => minute >= time)
						: undefined;
				if (nextTime === time) return candidateMs;

				// Wall minutes advance one-for-one with epoch minutes while the offset
				// is constant. Recheck at the first epoch minute on the new offset,
				// even when the proposed destination appears to have the right time.
				if (candidateMs >= transitionMs) transitionMs = nextTransitionMinute(candidateMs, timeZone);
				const jumpMs = candidateMs + ((nextTime ?? MINUTES_PER_DAY) - time) * MINUTE_MS;
				candidateMs = Math.min(jumpMs, transitionMs);
			}
			return null;
		},
	};
}

/** Search epoch-minute boundaries strictly after `afterMs`, up to eight years ahead. */
export function nextCronFireMs(
	expression: string,
	timeZone: string,
	afterMs: number,
	quiet?: QuietHoursWindow | null,
): number | null {
	assertCronSearchTime(afterMs);
	const schedule = prepareCronSchedule(expression, timeZone, quiet);
	return "impossible" in schedule ? null : schedule.nextAfter(afterMs);
}
