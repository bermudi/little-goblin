import { useEffect, useRef, useState } from "react";
import { z } from "zod";

declare global {
	interface GoblinCapacitorPlugins {
		GoblinCamera?: { checkPermissions(): Promise<unknown> };
	}
}

const permissionSchema = z.object({ camera: z.string() });

export function useCamera(onPhoto: (photo: File) => void, inBrowser = false) {
	const input = useRef<HTMLInputElement>(null);
	const [denied, setDenied] = useState(false);
	const plugin = typeof window !== "undefined" ? window.Capacitor?.Plugins?.GoblinCamera : undefined;
	const available = plugin !== undefined || inBrowser;

	useEffect(() => {
		const node = input.current;
		if (node === null) return;
		const cameraPlugin = window.Capacitor?.Plugins?.GoblinCamera;
		if (cameraPlugin === undefined) return;
		const closed = () => {
			void cameraPlugin.checkPermissions().then((value) => {
				if (permissionSchema.parse(value).camera !== "granted") setDenied(true);
			});
		};
		node.addEventListener("cancel", closed);
		return () => node.removeEventListener("cancel", closed);
	}, [available]);

	return {
		available,
		take: () => {
			setDenied(false);
			input.current?.click();
		},
		input: available ? (
			<input
				ref={input}
				type="file"
				hidden
				accept="image/*"
				capture="environment"
				onChange={(event) => {
					for (const photo of Array.from(event.target.files ?? [])) onPhoto(photo);
					event.target.value = "";
				}}
			/>
		) : null,
		refusal: denied ? (
			<div className="error" role="alert">
				Camera denied — allow it in Android Settings, under Apps, Goblin, Permissions.
			</div>
		) : null,
	};
}
