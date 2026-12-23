import { latestFireAtOrBefore, nextFire } from "./programs.ts";

export interface Rhythm {
	everyDays: number | null;
	everyWeeks: number | null;
	anchor: string;
}

const DAY_MS = 24 * 60 * 60_000;
const MONDAY_SHIFT = 3;
const MAX_JUMPS = 1_000;

export function dayIndex(at: Date): number {
	return Math.round(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / DAY_MS);
}

function dayStart(index: number): Date {
	const day = new Date(index * DAY_MS);
	return new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
}

function period(rhythm: Rhythm): { days: number; first: number } {
	const anchorDay = dayIndex(new Date(rhythm.anchor));
	if (rhythm.everyWeeks !== null) {
		return { days: 7, first: anchorDay - ((((anchorDay + MONDAY_SHIFT) % 7) + 7) % 7) };
	}
	return { days: 1, first: anchorDay };
}

function step(rhythm: Rhythm): number {
	return rhythm.everyWeeks ?? rhythm.everyDays ?? 1;
}

export function nextInRhythm(cron: string, rhythm: Rhythm, from: Date): Date | null {
	const every = step(rhythm);
	const { days, first } = period(rhythm);
	let at = nextFire(cron, from);
	for (let jump = 0; jump < MAX_JUMPS; jump++) {
		const index = Math.floor((dayIndex(at) - first) / days);
		const off = ((index % every) + every) % every;
		if (off === 0) return at;
		at = nextFire(cron, new Date(dayStart(first + (index - off + every) * days).getTime() - 1));
	}
	return null;
}

export function latestInRhythm(cron: string, rhythm: Rhythm, firstDue: Date, through: Date): Date {
	const every = step(rhythm);
	const { days, first } = period(rhythm);
	let limit = through;
	for (let jump = 0; jump < MAX_JUMPS && limit.getTime() >= firstDue.getTime(); jump++) {
		const at = latestFireAtOrBefore(cron, firstDue, limit);
		const index = Math.floor((dayIndex(at) - first) / days);
		const off = ((index % every) + every) % every;
		if (off === 0) return at;
		limit = new Date(dayStart(first + (index - off + 1) * days).getTime() - 1);
	}
	return firstDue;
}
