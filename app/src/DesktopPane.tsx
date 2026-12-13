import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { Hand, Square, X } from "lucide-react";
import { controlDesktop, stopConversation } from "./api.ts";
import {
	desktopStatus,
	useDesktopStatus,
	useLiveView,
	type DesktopTarget,
	type LiveViewMode,
} from "./desktopLive.ts";

export interface PaneTarget extends DesktopTarget {
	origin: string;
}

export interface DesktopPaneControl {
	current: PaneTarget | null;
	revision: number;
	open(target: PaneTarget): void;
	changed(): void;
}

const DesktopPaneContext = createContext<DesktopPaneControl | null>(null);

export const DesktopPaneProvider = DesktopPaneContext.Provider;

export function useDesktopPane(): DesktopPaneControl | null {
	return useContext(DesktopPaneContext);
}

export function useDesktopPaneState(token: string | null): {
	control: DesktopPaneControl;
	show(next: PaneTarget | null): void;
} {
	const [current, setCurrent] = useState<PaneTarget | null>(null);
	const [revision, setRevision] = useState(0);
	const shown = useRef<PaneTarget | null>(null);
	const changed = useCallback(() => setRevision((n) => n + 1), []);
	const show = useCallback(
		(next: PaneTarget | null) => {
			const prev = shown.current;
			shown.current = next;
			setCurrent(next);
			if (prev === null || prev.desktop === next?.desktop) return;
			void controlDesktop(token, prev.desktop, {
				action: "return",
				...(prev.child === null ? {} : { child: prev.child }),
			}).then(changed, changed);
		},
		[token, changed],
	);
	const control = useMemo<DesktopPaneControl>(
		() => ({ current, revision, open: show, changed }),
		[current, revision, show, changed],
	);
	return { control, show };
}

export function LiveScreen({
	token,
	desktop,
	mode,
	className,
	label,
}: {
	token: string | null;
	desktop: string;
	mode: LiveViewMode;
	className: string;
	label: string;
}) {
	const { ref, state, reconnect } = useLiveView(token, desktop, mode);
	return (
		<div className={className} data-state={state.kind} data-mode={mode}>
			<div ref={ref} className="desktop-screen" role="region" aria-label={label} />
			{state.kind === "connecting" && <p className="desktop-screen-note">Connecting…</p>}
			{state.kind === "ended" && (
				<div className="desktop-screen-note">
					<p>{state.reason}</p>
					<button type="button" className="ui-choice" onClick={reconnect}>
						Reconnect
					</button>
				</div>
			)}
		</div>
	);
}

export function DesktopPane({
	target,
	token,
	variant,
	onClose,
}: {
	target: DesktopTarget;
	token: string | null;
	variant: "column" | "sheet";
	onClose(): void;
}) {
	const pane = useDesktopPane();
	const { view, error, refresh } = useDesktopStatus(token, target);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const status = desktopStatus(view);
	const mode: LiveViewMode = view?.controller === "operator" ? "control" : "view";
	const childStatus = view?.child?.status;
	const canStop = target.child !== null && childStatus === "running";
	const child = target.child;

	const run = async (action: () => Promise<unknown>) => {
		setBusy(true);
		setActionError(null);
		try {
			await action();
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
			refresh();
			pane?.changed();
		}
	};

	return (
		<section className={`desktop-pane desktop-pane-${variant}`} aria-label={`Desktop ${target.desktop}`} data-tone={status.tone}>
			<div className="desktop-pane-head">
				<div className="desktop-pane-title">
					<h2>{status.title}</h2>
					<p>
						{status.line} · {target.desktop}
					</p>
				</div>
				<div className="desktop-pane-actions">
					{canStop && (
						<button
							type="button"
							className="desktop-stop"
							disabled={busy}
							onClick={() => { if (child !== null) void run(() => stopConversation(token, child)); }}
						>
							<Square size={12} aria-hidden /> Stop
						</button>
					)}
					{view?.controller === "operator" ? (
						<button
							type="button"
							className="desktop-primary"
							disabled={busy}
							onClick={() =>
								void run(() =>
									controlDesktop(token, target.desktop, {
										action: "return",
										...(target.child === null ? {} : { child: target.child }),
									}),
								)
							}
						>
							Done, hand back
						</button>
					) : (
						<button
							type="button"
							className="desktop-primary"
							disabled={busy || view === null}
							onClick={() => void run(() => controlDesktop(token, target.desktop, { action: "take" }))}
						>
							<Hand size={14} aria-hidden /> Take control of the browser
						</button>
					)}
					<button type="button" className="desktop-close" aria-label="Close desktop view" onClick={onClose}>
						<X size={18} aria-hidden />
					</button>
				</div>
			</div>
			{(actionError ?? error) !== null && (
				<p className="error desktop-pane-error" role="alert">
					{actionError ?? error}
				</p>
			)}
			{mode === "control" && (
				<p className="desktop-pane-hint">
					Your clicks and keys go to the desktop. Goblin waits until you hand it back.
				</p>
			)}
			<LiveScreen
				key={mode}
				token={token}
				desktop={target.desktop}
				mode={mode}
				className="desktop-pane-screen"
				label={mode === "control" ? `Desktop ${target.desktop}, you have control` : `Desktop ${target.desktop}, live view`}
			/>
		</section>
	);
}
