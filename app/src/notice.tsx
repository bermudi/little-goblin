import { Toast, ToastClose, ToastRegion, ToastTitle, createToaster } from "@ui-sdk/react/toast";

const toaster = createToaster();
let sequence = 0;

export const NOTICE_MS = 6000;

export function newNoticeId(): string {
	sequence += 1;
	return `notice-${sequence}`;
}

export function showNotice(id: string, message: string, duration: number): void {
	toaster(message, { id, duration });
}

export function NoticeRegion() {
	return (
		<ToastRegion toaster={toaster} maxVisible={3} className="undo-region" aria-label="Files">
			{() => (
				<Toast className="undo-toast">
					<ToastTitle className="notice-message" />
					<ToastClose className="undo-close" aria-label="Dismiss">
						×
					</ToastClose>
				</Toast>
			)}
		</ToastRegion>
	);
}
