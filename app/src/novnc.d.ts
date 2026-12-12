declare module "@novnc/novnc" {
	export interface RfbOptions {
		shared?: boolean;
		wsProtocols?: string[];
	}

	export default class RFB extends EventTarget {
		constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RfbOptions);
		viewOnly: boolean;
		scaleViewport: boolean;
		clipViewport: boolean;
		resizeSession: boolean;
		focusOnClick: boolean;
		showDotCursor: boolean;
		background: string;
		qualityLevel: number;
		compressionLevel: number;
		disconnect(): void;
		focus(options?: FocusOptions): void;
		blur(): void;
		clipboardPasteFrom(text: string): void;
	}
}
