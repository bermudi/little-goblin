import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";

const manifest = readFileSync(new URL("../../apk/android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");

function declaredPermissions(): string[] {
	const { document } = parseHTML(manifest);
	return [...document.querySelectorAll("uses-permission")].map((node) => node.getAttribute("android:name") ?? "");
}

describe("Android shell permissions", () => {
	test("voice notes: the WebView can be granted the microphone", () => {
		expect(declaredPermissions()).toEqual(
			expect.arrayContaining(["android.permission.RECORD_AUDIO", "android.permission.MODIFY_AUDIO_SETTINGS"]),
		);
	});
});
