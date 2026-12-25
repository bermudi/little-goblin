import { useEffect, useRef, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import type { AppBrowserSigninResponse } from "../../../src/http/app-wire.ts";
import { ApiError, decideBrowserSignin, getBrowserSignin } from "../api.ts";
import { useLive } from "../useLive.tsx";

export function BrowserSigninCard({
	token,
	parentConversationId,
	childConversationId,
}: {
	token: string | null;
	parentConversationId: string | null;
	childConversationId: string | null;
}) {
	const live = useLive("browser-signins");
	const [card, setCard] = useState<AppBrowserSigninResponse | null>(null);
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [saveToPass, setSaveToPass] = useState(false);
	const [busy, setBusy] = useState(false);
	const [unconfirmedId, setUnconfirmedId] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const usernameInput = useRef<HTMLInputElement>(null);
	const passwordInput = useRef<HTMLInputElement>(null);
	const update = live.data?.updates.find((item) =>
		item.parentConversationId === parentConversationId &&
		item.childConversationId === childConversationId,
	);
	const updateVersion = update?.version;

	useEffect(() => {
		if (parentConversationId === null || childConversationId === null) return;
		const controller = new AbortController();
		void getBrowserSignin(token, parentConversationId, childConversationId, controller.signal).then(
			(result) => {
				if (controller.signal.aborted) return;
				setLoadError(null);
				setCard(result);
			},
			(err: unknown) => {
				if (controller.signal.aborted) return;
				if (err instanceof ApiError && err.status === 404) {
					setLoadError(null);
					setCard(null);
				} else setLoadError("Couldn't load the private sign-in card.");
			},
		);
		return () => controller.abort();
	}, [token, parentConversationId, childConversationId, updateVersion]);

	useEffect(() => {
		setUsername("");
		setPassword("");
		setSaveToPass(false);
		if (usernameInput.current !== null) usernameInput.current.value = "";
		if (passwordInput.current !== null) passwordInput.current.value = "";
	}, [card?.id]);

	const send = async (
		body:
			| { action: "choose"; candidateId: string }
			| { action: "manual"; username: string; password: string; saveToPass: boolean }
			| { action: "dismiss" },
	) => {
		if (busy || card === null || parentConversationId === null || childConversationId === null) return;
		setBusy(true);
		setUnconfirmedId(null);
		setUsername("");
		setPassword("");
		setSaveToPass(false);
		if (usernameInput.current !== null) usernameInput.current.value = "";
		if (passwordInput.current !== null) passwordInput.current.value = "";
		try {
			const updated = await decideBrowserSignin(token, parentConversationId, childConversationId, card.id, body);
			setCard(updated);
		} catch {
			setUnconfirmedId(card.id);
		} finally {
			setBusy(false);
		}
	};

	if (card === null) {
		if (loadError === null) return null;
		return (
			<section className="ask-card browser-signin-card" role="group" aria-label="Private browser sign-in">
				<p className="ask-error" role="alert">{loadError}</p>
			</section>
		);
	}
	return (
		<section className="ask-card browser-signin-card" role="group" aria-label="Private browser sign-in">
			<strong>Private sign-in</strong>
			<p>Site: <code>{card.pageOrigin}</code></p>
			<p>Form sends to: <code>{card.actionOrigin}</code></p>
			{card.state === "open" && !busy && (
				<>
					{card.candidates.some((candidate) => card.stage === "password" || candidate.hasTotp) && (
						<Field className="ui-field">
							<FieldLabel className="ui-field-label">{card.stage === "totp" ? "Saved one-time code" : "Saved Proton Pass login"}</FieldLabel>
							<div className="browser-signin-choices">
								{card.candidates.filter((candidate) => card.stage === "password" || candidate.hasTotp).map((candidate) => (
									<Button
										className="ui-choice"
										type="button"
										key={candidate.id}
										onClick={() => void send({ action: "choose", candidateId: candidate.id })}
									>
										{card.stage === "totp" ? `Use code for ${candidate.title}` : `${candidate.title}${candidate.username === "" ? "" : ` · ${candidate.username}`}`}
									</Button>
								))}
							</div>
						</Field>
					)}
					{card.stage === "password" && <form className="ui-form browser-signin-form" onSubmit={(event) => {
						event.preventDefault();
						void send({ action: "manual", username, password, saveToPass });
					}}>
						<Field className="ui-field" name="username">
							<FieldLabel className="ui-field-label">Username</FieldLabel>
							<Input
								className="ui-input"
								ref={usernameInput}
								autoComplete="username"
								required
								value={username}
								onValueChange={setUsername}
							/>
						</Field>
						<Field className="ui-field" name="password">
							<FieldLabel className="ui-field-label">Password</FieldLabel>
							<Input
								className="ui-input"
								ref={passwordInput}
								type="password"
								autoComplete="current-password"
								required
								value={password}
								onValueChange={setPassword}
							/>
						</Field>
						<label className="browser-signin-save">
							<Checkbox
								className="note-select"
								checked={saveToPass}
								onCheckedChange={(value) => setSaveToPass(value === true)}
							>
								<CheckboxIndicator aria-hidden="true">✓</CheckboxIndicator>
							</Checkbox>
							<span>Save to Proton Pass</span>
						</label>
						<Button className="ui-choice" type="submit">Sign in</Button>
					</form>}
					<Button className="ask-dismiss" type="button" onClick={() => void send({ action: "dismiss" })}>
						Dismiss request
					</Button>
				</>
			)}
			{(busy || card.state === "filling") && <p role="status">Signing in…</p>}
			{card.state === "submitted" && <p role="status">Submitted. Goblin checks the page to see if the sign-in worked.</p>}
			{card.saved === "saved" && <p role="status">Saved to Proton Pass.</p>}
			{card.saved === "failed" && <p className="ask-error" role="status">Saving to Proton Pass failed.</p>}
			{card.state === "handover" && <p className="ask-error" role="status">Sign-in stopped: {card.reason ?? "it needs you to take a look"}.</p>}
			{card.state === "uncertain" && <p className="ask-error" role="status">The sign-in result is uncertain. Do not retry.</p>}
			{card.state === "dismissed" && <p className="ask-closed" role="status">Sign-in request dismissed.</p>}
			{unconfirmedId === card.id && (card.state === "open" || card.state === "filling") && (
				<p className="ask-error" role="alert">Couldn't confirm the sign-in result. Do not retry if the page may have submitted.</p>
			)}
		</section>
	);
}
