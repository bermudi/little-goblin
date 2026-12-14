import { useEffect } from "react";
import { Globe } from "lucide-react";
import { z } from "zod";
import { LiveScreen, useDesktopPane } from "../DesktopPane.tsx";
import { desktopActive, desktopStatus, useDesktopStatus } from '../desktopLive.ts';
import type { DesktopTarget } from '../desktopLive.ts';
import { BrowserSigninCard } from "./BrowserSigninCard.tsx";
import { useLive } from "../useLive.tsx";

const spawnInputSchema = z.object({
	action: z.literal("spawn"),
	type: z.literal("computer"),
	desktop: z.string().min(1),
});
const spawnOutputSchema = z.object({ id: z.string().min(1), error: z.undefined().optional() });

export function computerSpawnOf(input: unknown, output: unknown): DesktopTarget | null {
	const spawn = spawnInputSchema.safeParse(input);
	if (!spawn.success) return null;
	if (output === undefined) return { desktop: spawn.data.desktop, child: null };
	const result = spawnOutputSchema.safeParse(output);
	return result.success ? { desktop: spawn.data.desktop, child: result.data.id } : null;
}

export function DesktopCard({
	token,
	origin,
	parentConversationId,
	desktop,
	child,
}: { token: string | null; origin: string; parentConversationId: string | null } & DesktopTarget) {
	const pane = useDesktopPane();
	const attention = useLive("attention");
	const signinChild = child ?? attention.data?.items.find((item) =>
		item.kind === "browser-signin" &&
		item.conversationId === parentConversationId &&
		item.desktop === desktop,
	)?.childConversationId ?? null;
	const { view } = useDesktopStatus(token, { desktop, child }, pane?.revision ?? 0);
	const status = desktopStatus(view);
	const inPane = pane?.current?.desktop === desktop;
	const shown = pane?.current?.origin === origin ? pane.current : null;
	useEffect(() => {
		if (shown !== null && shown.child !== child) pane?.open({ origin, desktop, child });
	}, [pane, shown, origin, desktop, child]);
	const live = view !== null && desktopActive(view) && !inPane;
	return (
		<section className="desktop-card" aria-label={`Browser on desktop ${desktop}`} data-tone={status.tone}>
			<div className="desktop-card-head">
				<span className="desktop-card-glyph" aria-hidden>
					<Globe size={18} />
				</span>
				<span className="desktop-card-text">
					<strong>Browser</strong>
					<span>{status.short}</span>
				</span>
			</div>
			{live && (
				<LiveScreen
					token={token}
					desktop={desktop}
					mode="view"
					className="desktop-card-screen"
					label={`Desktop ${desktop}, live picture`}
				/>
			)}
			{inPane && <p className="desktop-card-note">Showing in the side view.</p>}
			<button
				type="button"
				className="desktop-card-open"
				disabled={pane === null}
				onClick={() => pane?.open({ origin, desktop, child })}
			>
				Open preview
			</button>
			{signinChild !== null && parentConversationId !== null && (
				<BrowserSigninCard
					token={token}
					parentConversationId={parentConversationId}
					childConversationId={signinChild}
				/>
			)}
		</section>
	);
}
