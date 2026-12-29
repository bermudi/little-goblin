import type { MouseEvent, ReactNode } from "react";
import { Shapes } from "lucide-react";
import type { ShapeRef } from "../../src/agent/tools/shape-schema.ts";
import { pathOfRoute } from "./routing.ts";

export function ShapeLink({ id, className, current = false, children }: {
	id: string;
	className: string;
	current?: boolean;
	children: ReactNode;
}) {
	const href = pathOfRoute({ kind: "shape", id });
	const open = (event: MouseEvent) => {
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
		if (window.goblinOpen?.(new URL(href, window.location.href).href) === true) event.preventDefault();
	};
	return (
		<a className={className} href={href} aria-current={current ? "page" : undefined} onClick={open}>
			{children}
		</a>
	);
}

export function ShapeCard({ shape }: { shape: ShapeRef }) {
	return (
		<ShapeLink id={shape.id} className="doccard shape-card">
			<span className="doccard-glyph"><Shapes size={16} strokeWidth={1.75} aria-hidden="true" /></span>
			<span className="doccard-body">
				<span className="doccard-title">{shape.name}</span>
				<span className="doccard-meta">Open full screen</span>
			</span>
		</ShapeLink>
	);
}
