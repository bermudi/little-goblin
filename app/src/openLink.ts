import { z } from "zod";
import { routeFromPath } from "./routing.ts";
import type { Route } from "./routing.ts";

declare global {
	interface Window {
		goblinOpen?: (link: string) => boolean;
	}
}

const messageSchema = z.object({ type: z.literal("open"), url: z.string() });

function routeOfLink(link: string): Route | null {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return null;
	}
	if (url.origin !== window.location.origin || !url.pathname.startsWith("/app/")) return null;
	if (url.search !== "" || url.hash !== "") return null;
	return url.pathname === "/app/" ? { kind: "page", page: "rolling" } : routeFromPath(url.pathname);
}

export function startOpenLinks(open: (route: Route) => void): () => void {
	const openLink = (link: string): boolean => {
		const route = routeOfLink(link);
		if (route === null) return false;
		open(route);
		return true;
	};
	window.goblinOpen = openLink;
	const worker = "serviceWorker" in navigator ? navigator.serviceWorker : null;
	const onMessage = (event: MessageEvent) => {
		const message = messageSchema.safeParse(event.data);
		if (message.success && openLink(message.data.url)) event.ports[0]?.postMessage(true);
	};
	worker?.addEventListener("message", onMessage);
	worker?.startMessages();
	return () => {
		delete window.goblinOpen;
		worker?.removeEventListener("message", onMessage);
	};
}
