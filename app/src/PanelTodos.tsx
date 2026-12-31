import { useState } from "react";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Check, ChevronRight } from "lucide-react";
import type { AppNoteSummary } from "../../src/http/app-wire.ts";
import { openTaskMarker } from "../../src/task-marker.ts";
import { getNote, NoteConflictError, patchNote } from "./api.ts";
import { PanelSection } from "./opsShared.tsx";
import { useLiveStoreOrNull } from "./useLive.tsx";
import { useUndoToast } from "./undoToast.tsx";

const LISTS_SHOWN = 2;

export function PanelTodos({ notes, token, onOpen }: {
	notes: AppNoteSummary[];
	token: string | null;
	onOpen: (id: string) => void;
}) {
	const live = useLiveStoreOrNull();
	const toast = useUndoToast();
	const [pending, setPending] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState(false);
	const lists = notes.flatMap((note) =>
		note.checklist?.open ? [{ note, checklist: note.checklist }] : [],
	);
	const count = lists.reduce((n, list) => n + list.checklist.open, 0);
	const shown = expanded ? lists : lists.slice(0, LISTS_SHOWN);
	const remaining = lists.length - LISTS_SHOWN;

	async function undo(id: string, body: string, rev: number) {
		setError(null);
		try {
			await patchNote(token, id, { body }, { ifMatch: rev });
		} catch (err) {
			setError(err instanceof NoteConflictError
				? "The note changed. Open it to undo this item."
				: "Couldn't undo. Check the note.");
		} finally {
			await live?.refresh("notes");
		}
	}

	async function complete(note: AppNoteSummary, offset: number, text: string) {
		if (pending !== null) return;
		setPending(`${note.id}:${offset}`);
		setError(null);
		try {
			const { data } = await getNote(token, note.id);
			const close = openTaskMarker(data.body, offset);
			if (data.stateRev !== note.stateRev || close === null) {
				throw new NoteConflictError(data);
			}
			const body = data.body.slice(0, offset) + "x" + data.body.slice(close);
			const saved = await patchNote(token, note.id, { body }, { ifMatch: note.rev });
			toast.show({
				message: `Done · ${text}`,
				undo: () => void undo(note.id, data.body, saved.data.rev),
			});
		} catch (err) {
			setError(err instanceof NoteConflictError
				? "The note changed. Check the list and try again."
				: "Couldn't confirm this item. Check the note.");
		} finally {
			await live?.refresh("notes");
			setPending(null);
		}
	}

	return (
		<>
			{count > 0 && (
				<PanelSection title={`${count} to do`}>
					{shown.map(({ note, checklist }) => (
						<div className="panel-checklist" key={note.id}>
							{checklist.items.map(({ text, offset }) => {
								const key = `${note.id}:${offset}`;
								return (
									<label key={key}>
										<Checkbox
											checked={pending === key}
											readOnly={pending !== null}
											onCheckedChange={() => void complete(note, offset, text)}
										>
											<CheckboxIndicator><Check size={13} aria-hidden="true" /></CheckboxIndicator>
										</Checkbox>
										<span title={text}>{text}</span>
									</label>
								);
							})}
							<button type="button" onClick={() => onOpen(note.id)}>
								<span>
									{checklist.open > checklist.items.length && `${checklist.open - checklist.items.length} more in `}
									{note.title}
								</span>
								<small>{checklist.total - checklist.open} of {checklist.total} done</small>
								<ChevronRight size={14} aria-hidden="true" />
							</button>
						</div>
					))}
					{remaining > 0 && (
						<button type="button" className="goblin-panel-footer" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
							{expanded ? "Show fewer" : `Show ${remaining} more ${remaining === 1 ? "list" : "lists"}`}
						</button>
					)}
				</PanelSection>
			)}
			{error && <p className="error" role="alert">{error}</p>}
			{toast.view}
		</>
	);
}
