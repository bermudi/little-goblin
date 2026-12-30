import { useRef, useState } from "react";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { ApiError, decideHandScreen } from "../api.ts";
import { isObject } from "../../../src/narrow.ts";
import { ToolRun } from "../tools/mod.tsx";
import { useLive, useLiveStore } from "../useLive.tsx";

function failureText(err: unknown): string {
	return err instanceof ApiError ? err.message : "Couldn't reach goblin.";
}

const END_MESSAGES: Record<string, (name: string) => string> = {
	ended: (name) => `Goblin finished with ${name}.`,
	denied: () => "You didn't allow it.",
	"nobody answered": (name) => `Nobody answered, so Goblin didn't use ${name}.`,
	stopped: () => "Stopped.",
	"turn stopped": () => "Stopped.",
	"connection lost": (name) => `The connection to ${name} was lost.`,
	"idle timeout": () => "Ended after 5 minutes without use.",
	"time limit": () => "Ended after 60 minutes.",
	"conversation archived": () => "The chat was archived.",
	revoked: () => "This computer was removed from Goblin.",
	"timed out": () => "The computer stopped answering.",
};

export function screenEndText(
	name: string,
	cause: string | null,
): { main: string; detail: string | null } {
	const key = cause?.trim() ?? "";
	const mapped = END_MESSAGES[key];
	if (mapped !== undefined) return { main: mapped(name), detail: null };
	return {
		main: `Screen use on ${name} ended.`,
		detail: key === "" ? null : (cause ?? key),
	};
}

function outputRecord(value: unknown): Record<string, unknown> | null {
	if (isObject(value)) return value;
	if (typeof value !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(value);
		return isObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function toolErrorText(part: ToolUIPart | DynamicToolUIPart, output: Record<string, unknown> | null): string | null {
	if (typeof output?.error === "string" && output.error.trim() !== "") return output.error;
	if (part.state === "output-error") {
		if (part.errorText.trim() !== "") return part.errorText;
		return "The screen request failed.";
	}
	return null;
}

export function HandScreenCard({
	part,
	token,
	conversationId,
}: {
	part: ToolUIPart | DynamicToolUIPart;
	token: string | null;
	conversationId: string | null;
}) {
	const live = useLive("attention");
	const store = useLiveStore();
	const busyRef = useRef(false);
	const ownSession = useRef<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const input: Record<string, unknown> | null = isObject(part.input) ? part.input : null;
	const hand = typeof input?.hand === "string" ? input.hand : "";
	const reason = typeof input?.reason === "string" ? input.reason : null;
	const output = part.state === "output-available" ? outputRecord(part.output) : null;
	const sessionId = typeof output?.session_id === "string" ? output.session_id : null;
	const screens = live.data?.screens ?? [];
	const waiting = part.state === "input-streaming" || part.state === "input-available";
	if (sessionId === null && waiting && ownSession.current === null) {
		ownSession.current =
			[...screens]
				.reverse()
				.find(
					(item) =>
						item.state !== "ended" &&
						item.handName === hand &&
						(conversationId === null || item.conversationId === conversationId),
				)?.sessionId ?? null;
	}
	const shownSession = sessionId ?? ownSession.current;
	const screen = screens.find((item) => item.sessionId === shownSession) ?? null;
	if (screen === null) {
		if (part.state === "input-streaming" || part.state === "input-available") {
			return <div className="ask-card hand-screen-card ask-skeleton" aria-hidden="true" />;
		}
		const errorText = toolErrorText(part, output);
		const storedHand = typeof output?.hand === "string" && output.hand !== "" ? output.hand : null;
		const name = storedHand ?? (hand || "this computer");
		if (errorText !== null) {
			return (
				<div className="hand-screen-note">
					<div>Goblin asked to use the screen of {name}.</div>
					<div className="hand-screen-detail">{errorText}</div>
				</div>
			);
		}
		if (part.state === "output-available" && output !== null) {
			return <div className="hand-screen-note">Goblin used the screen of {name}.</div>;
		}
		return (
			<ul className="ask-tool-error">
				<ToolRun part={part} />
			</ul>
		);
	}
	const name = screen.handName || hand || "this computer";
	const decide = async (action: "allow" | "deny" | "continue" | "stop") => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(action);
		setError(null);
		try {
			await decideHandScreen(token, screen.handId, screen.sessionId, action);
			await store.refresh("attention").catch((err: unknown) => {
				void err;
			});
		} catch (err) {
			setError(failureText(err));
		} finally {
			busyRef.current = false;
			setBusy(null);
		}
	};
	if (screen.state === "asking") {
		return (
			<div
				className="ask-card hand-screen-card"
				role="group"
				aria-label={`Screen use request for ${name}`}
			>
				<strong>Goblin wants to use the screen of {name}</strong>
				{reason !== null && reason !== "" && <div className="ask-context">{reason}</div>}
				<div className="ask-actions">
					<button
						type="button"
						className="ui-choice"
						disabled={busy !== null}
						onClick={() => void decide("allow")}
					>
						Allow
					</button>
					<button
						type="button"
						className="ui-choice"
						disabled={busy !== null}
						onClick={() => void decide("deny")}
					>
						Don't allow
					</button>
				</div>
				{error !== null && (
					<div className="ask-error" role="alert">
						{error}
					</div>
				)}
			</div>
		);
	}
	if (screen.state === "active" || screen.state === "paused") {
		return (
			<div
				className="ask-card hand-screen-card"
				role="group"
				aria-label={`Screen use on ${name}`}
			>
				{screen.state === "paused" ? (
					<div className="hand-screen-status" role="status">
						Paused. Someone is using {name}.
					</div>
				) : (
					<div className="hand-screen-status" role="status">
						Goblin is using {name}
					</div>
				)}
				<div className="ask-actions">
					{screen.state === "paused" && (
						<button
							type="button"
							className="ui-choice"
							disabled={busy !== null}
							onClick={() => void decide("continue")}
						>
							Continue
						</button>
					)}
					<button
						type="button"
						className="ask-dismiss"
						disabled={busy !== null}
						onClick={() => void decide("stop")}
					>
						Stop
					</button>
				</div>
				{error !== null && (
					<div className="ask-error" role="alert">
						{error}
					</div>
				)}
			</div>
		);
	}
	const ended = screenEndText(name, screen.cause);
	return (
		<div className="ask-card hand-screen-card closed" role="group" aria-label="Screen use ended">
			<div className="ask-closed">{ended.main}</div>
			{ended.detail !== null && <div className="hand-screen-detail">{ended.detail}</div>}
		</div>
	);
}
