import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv } from "./instance.ts";

const home = join(tmpdir(), "verify-mailbox-env");
const source = {
	DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
	XDG_RUNTIME_DIR: "/fixture/runtime",
};
const flags = {
	fakeMail: false,
	fakeMailbox: false,
	fakeTaskPass: false,
	delegation: false,
	desktops: false,
	realModel: false,
	realMailbox: false,
};

test("real mailbox opt-in passes the session bus variables", () => {
	const optedIn = { ...flags, realMailbox: true };
	expect(isolatedEnv(home, "mailbox-env", optedIn, source)).toMatchObject(source);
});

test("default and fixture mailbox runs do not pass the session bus variables", () => {
	for (const fakeMailbox of [false, true]) {
		const env = isolatedEnv(home, "mailbox-env", { ...flags, fakeMailbox }, source);
		expect(env).not.toHaveProperty("DBUS_SESSION_BUS_ADDRESS");
		expect(env).not.toHaveProperty("XDG_RUNTIME_DIR");
	}
});
