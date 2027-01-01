import { useRef } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { useCamera } from "./useCamera.tsx";

declare global {
	interface Window {
		showOpenFilePicker?: (options?: { multiple?: boolean }) => Promise<{ getFile(): Promise<File> }[]>;
	}
}

export interface AttachSource {
	id: string;
	label: string;
	short: string;
	ariaLabel: string;
	pick: () => void;
}

const errorText = (error: unknown): string =>
	typeof error === "object" &&
	error !== null &&
	"message" in error &&
	typeof error.message === "string"
		? error.message
		: String(error);

const isAbort = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"name" in error &&
	error.name === "AbortError";

export function useAttachSources(
	pickFile: (file: File) => void,
	onError: (message: string) => void,
): { inputs: ReactNode; refusal: ReactNode; sources: AttachSource[] } {
	const photosInput = useRef<HTMLInputElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const split =
		typeof window !== "undefined" &&
		typeof navigator !== "undefined" &&
		window.Capacitor === undefined &&
		navigator.userAgent.includes("Android") &&
		!navigator.userAgent.includes("; wv)") &&
		typeof window.showOpenFilePicker === "function";
	const camera = useCamera(pickFile, split);

	const pickFromInput = (event: ChangeEvent<HTMLInputElement>) => {
		for (const file of Array.from(event.target.files ?? [])) pickFile(file);
		event.target.value = "";
	};

	const pickByPicker = () => {
		const picker = window.showOpenFilePicker;
		if (picker === undefined) return;
		const failPicker = (error: unknown) => {
			if (isAbort(error)) return;
			onError(`Could not open the file picker: ${errorText(error)}`);
		};
		let pending: Promise<{ getFile(): Promise<File> }[]>;
		try {
			pending = picker({ multiple: true });
		} catch (error) {
			failPicker(error);
			return;
		}
		void pending.then(async (handles) => {
			const failures: string[] = [];
			for (const handle of handles) {
				try {
					pickFile(await handle.getFile());
				} catch (error) {
					failures.push(`Could not read a picked file: ${errorText(error)}`);
				}
			}
			for (const failure of failures) onError(failure);
		}, failPicker);
	};

	const sources: AttachSource[] = split
		? [
				{
					id: "photos",
					label: "Photos",
					short: "Photos",
					ariaLabel: "Attach photos",
					pick: () => photosInput.current?.click(),
				},
				{
					id: "camera",
					label: "Take a photo",
					short: "Camera",
					ariaLabel: "Take a photo",
					pick: camera.take,
				},
				{
					id: "files",
					label: "Files",
					short: "Files",
					ariaLabel: "Attach files",
					pick: pickByPicker,
				},
			]
		: [
				{
					id: "file",
					label: "Attach a file",
					short: "File",
					ariaLabel: "Attach a file",
					pick: () => fileInput.current?.click(),
				},
				...(camera.available
					? [
							{
								id: "camera",
								label: "Take a photo",
								short: "Photo",
								ariaLabel: "Take a photo",
								pick: camera.take,
							},
						]
					: []),
			];

	const photos = (
		<input
			ref={photosInput}
			type="file"
			hidden
			multiple
			accept="image/*,video/*"
			onChange={pickFromInput}
		/>
	);
	const anyFile = <input ref={fileInput} type="file" hidden multiple onChange={pickFromInput} />;

	return {
		inputs: (
			<>
				{split ? photos : anyFile}
				{camera.input}
			</>
		),
		refusal: camera.refusal,
		sources,
	};
}
