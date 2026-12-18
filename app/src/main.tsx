import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { telegramDoor } from "./api.ts";
import { installTelegramFallback } from "./telegram.ts";
import { installTooltips } from "./tooltip.ts";
import { registerAppServiceWorker } from "./pwa.ts";
import { reportStartupTiming, watchResumes } from "./startupTiming.ts";
import "./styles.css";

function connectionEffectiveType(): string | null {
	const nav: unknown = navigator;
	if (typeof nav !== "object" || nav === null || !("connection" in nav)) return null;
	const connection = nav.connection;
	if (
		typeof connection !== "object" ||
		connection === null ||
		!("effectiveType" in connection)
	) {
		return null;
	}
	return typeof connection.effectiveType === "string" ? connection.effectiveType : null;
}

// Telegram's SDK is never fetched: /t/ shares the PWA's origin — the
// app token sits in this origin's sessionStorage — so no third-party
// script, fetched or pinned, runs here. Webviews that inject
// window.Telegram use their own copy; Telegram Desktop doesn't inject,
// so the telegram door installs a local stand-in reading initData from
// the URL hash — the transport every client delivers. A plain browser
// keeps initData empty and the door shows its notice — visible, not
// broken.
async function boot(now: () => number): Promise<void> {
	const bootAt = performance.now();
	const wallAt = now();
	const controlled =
		"serviceWorker" in navigator && navigator.serviceWorker.controller !== null;
	const visibility = document.visibilityState;
	const connection = connectionEffectiveType();
	// Synchronous, before first render: the door reads initData in a
	// useState initializer.
	if (telegramDoor()) installTelegramFallback();
	installTooltips(document);
	const root = document.getElementById("root");
	if (root === null) throw new Error("no #root");
	createRoot(root).render(
		<ErrorBoundary>
			<App />
		</ErrorBoundary>,
	);

	// Installability + offline shell — the worker precaches the static
	// app shell per build; data stays live-only (see public/sw.js).
	// The PWA registers it; the telegram door never does — its pages sit
	// outside the /app/ scope, so the registration could only fail.
	if (!telegramDoor() && "serviceWorker" in navigator) {
		registerAppServiceWorker(navigator.serviceWorker);
		reportStartupTiming({
			perf: performance,
			origin: window.location.origin,
			bootAt,
			wallAt,
			kind: "load",
			hiddenMs: null,
			controlled,
			visibility,
			connection,
		});
		watchResumes({
			perf: performance,
			now,
			origin: window.location.origin,
			document,
			controlled: () =>
				"serviceWorker" in navigator && navigator.serviceWorker.controller !== null,
			connection: connectionEffectiveType,
		});
	}
}

void boot(Date.now);
