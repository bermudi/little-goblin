import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";

const manifest = readFileSync(new URL("../../apk/android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");

function declaredPermissions(): string[] {
	const { document } = parseHTML(manifest);
	return [...document.querySelectorAll("uses-permission")].map((node) => node.getAttribute("android:name") ?? "");
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Android shell system bars", () => {
	test("the strips behind the status and navigation bars are the web page's own background", () => {
		const res = "../../apk/android/app/src/main/res";
		const pageColors = [...read("./styles.css").matchAll(/--app-bg:\s*(#[0-9a-f]{6})/g)].map((match) => match[1]);
		const shellColor = (folder: string) =>
			/name="app_background">(#[0-9a-fA-F]{6})</.exec(read(`${res}/${folder}/app_colors.xml`))?.[1]?.toLowerCase();
		expect([shellColor("values-night"), shellColor("values")]).toEqual(pageColors);
		expect(read(`${res}/values/styles.xml`)).toMatch(
			/name="AppTheme\.NoActionBar"[^>]*>(?:(?!<\/style>)[\s\S])*"android:windowBackground">@color\/app_background</,
		);
	});
});

describe("Android shell setup screen", () => {
	test("it follows the phone's dark mode, with no second title bar", () => {
		const { document } = parseHTML(manifest);
		const setup = [...document.querySelectorAll("activity")].find((node) => node.getAttribute("android:name") === ".SetupActivity");
		expect(setup?.getAttribute("android:theme")).toBe("@style/AppTheme.Setup");
		expect(read("../../apk/android/app/src/main/res/values/styles.xml")).toContain(
			'<style name="AppTheme.Setup" parent="Theme.AppCompat.DayNight.NoActionBar">',
		);
	});
});

describe("Android shell permissions", () => {
	test("taking a photo: the app may look for a camera app, so it opens one and not the photo picker", () => {
		const { document } = parseHTML(manifest);
		const actions = [...document.querySelectorAll("queries intent action")].map((node) => node.getAttribute("android:name"));
		expect(actions).toContain("android.media.action.IMAGE_CAPTURE");
	});

	test("taking a photo: the camera is asked for, and a phone without one can still install", () => {
		expect(declaredPermissions()).toContain("android.permission.CAMERA");
		expect(manifest).toMatch(/<uses-feature android:name="android\.hardware\.camera" android:required="false"\s*\/>/);
	});

	test("voice notes: the WebView can be granted the microphone", () => {
		expect(declaredPermissions()).toEqual(
			expect.arrayContaining(["android.permission.RECORD_AUDIO", "android.permission.MODIFY_AUDIO_SETTINGS"]),
		);
	});
});
