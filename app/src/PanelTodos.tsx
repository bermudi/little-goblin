import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Check, ChevronRight } from "lucide-react";
import type { AppNoteSummary } from "../../src/http/app-wire.ts";
import { headOf } from "../../src/text-head.ts";
import { PanelSection } from "./opsShared.tsx";
import { useTaskActions } from "./TaskDetail.tsx";

const LISTS_SHOWN = 2;

export function PanelTodos({ notes, token, expanded, onExpandedChange, onOpenDetail }: {
	notes: AppNoteSummary[];
	token: string | null;
	expanded: boolean;
	onExpandedChange: (expanded: boolean) => void;
	onOpenDetail: (noteId: string, offset: number | null) => void;
}) {
	const { pending, error, setStepDone, toastView } = useTaskActions(token);
	const lists = notes.flatMap((note) =>
		note.checklist?.open ? [{ note, checklist: note.checklist }] : [],
	);
	const count = lists.reduce((n, list) => n + list.checklist.open, 0);
	const shown = expanded ? lists : lists.slice(0, LISTS_SHOWN);
	const remaining = lists.length - LISTS_SHOWN;

	const complete = (note: AppNoteSummary, offset: number, label: string) =>
		setStepDone({ id: note.id, stateRev: note.stateRev, offset, label, done: true });

	return (
		<>
			{count > 0 && (
				<PanelSection title={`${count} to do`}>
					{shown.map(({ note, checklist }) => (
						<div className="panel-checklist" key={note.id} data-note-id={note.id}>
							{checklist.items.map(({ text, offset }) => {
								const key = `${note.id}:${offset}`;
								return (
									<div className="panel-todo-row" key={key} data-note-id={note.id} data-offset={offset}>
										<Checkbox
											aria-label={`Complete ${headOf(text, 120)}`}
											checked={pending === key}
											readOnly={pending !== null}
											onCheckedChange={() => void complete(note, offset, text)}
										>
											<CheckboxIndicator><Check size={13} aria-hidden="true" /></CheckboxIndicator>
										</Checkbox>
										<button
											type="button"
											className="panel-todo-text"
											onClick={() => onOpenDetail(note.id, offset)}
										>
											<span title={text}>{text}</span>
										</button>
									</div>
								);
							})}
							<button
								type="button"
								className="panel-checklist-open"
								onClick={() => onOpenDetail(note.id, null)}
							>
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
						<button
							type="button"
							className="goblin-panel-footer"
							aria-expanded={expanded}
							onClick={() => onExpandedChange(!expanded)}
						>
							{expanded ? "Show fewer" : `Show ${remaining} more ${remaining === 1 ? "list" : "lists"}`}
						</button>
					)}
				</PanelSection>
			)}
			{error !== null && <p className="error" role="alert">{error}</p>}
			{toastView}
		</>
	);
}
