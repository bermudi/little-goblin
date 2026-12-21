import { formatArrival } from "./message-context.ts";

export function localTime(at: string): string {
	const date = new Date(at);
	return `${date.toLocaleDateString("en-US", { weekday: "short" })} ${formatArrival(date)}`;
}
