export const ACTIVATION_MS = 5000;
export const TAP_WINDOW_MS = ACTIVATION_MS + 20;
export const HOLD_SLACK_MS = 5;

export type TapDecision = "act" | "refuse" | { holdMs: number };

export interface TapInput {
	parentActive: boolean;
	frameActive: boolean | null;
}

export class ShapeTap {
	private lastAppInput: number;
	private lastDismissed: number | null = null;

	constructor(private readonly now: () => number = () => performance.now()) {
		this.lastAppInput = this.now();
	}

	appInput(): void {
		this.lastAppInput = this.now();
	}

	dismissed(): void {
		this.lastDismissed = this.now();
	}

	decide({ parentActive, frameActive }: TapInput): TapDecision {
		if (!parentActive) return "refuse";
		if (frameActive === false) return "refuse";
		const t = this.now();
		const appRecent = t - this.lastAppInput < TAP_WINDOW_MS;
		const dismissedRecent =
			this.lastDismissed !== null && t - this.lastDismissed < TAP_WINDOW_MS;
		if (!appRecent && !dismissedRecent) return "act";
		if (frameActive === true && !dismissedRecent) return "act";
		const later = Math.max(this.lastAppInput, this.lastDismissed ?? Number.NEGATIVE_INFINITY);
		return { holdMs: Math.max(0, later + TAP_WINDOW_MS - t) };
	}
}
