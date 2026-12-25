import { formatArrival } from "./message-context.ts";

export function localTime(at: string): string {
	const date = new Date(at);
	return `${date.toLocaleDateString("en-US", { weekday: "short" })} ${formatArrival(date)}`;
}

export function localIso(at: Date): string {
	const [day = "", clock = "", offset = ""] = formatArrival(at).split(" ");
	const seconds = String(at.getSeconds()).padStart(2, "0");
	const millis = String(at.getMilliseconds()).padStart(3, "0");
	return `${day}T${clock}:${seconds}.${millis}${offset}`;
}
