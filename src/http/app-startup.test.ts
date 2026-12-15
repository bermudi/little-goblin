import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setLogFile } from "../log.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";

const validBody = {
	bootAt: 12.4,
	reportedAt: 2500.6,
	controlled: true,
	visibility: "hidden",
	connection: "4g",
	navigation: {
		type: "navigate",
		deliveryType: "",
		workerStart: 1,
		fetchStart: 2,
		requestStart: 3,
		responseStart: 120000,
		responseEnd: 130000,
		domInteractive: 140000,
		domContentLoadedEventEnd: 150000,
		loadEventEnd: 160000,
		transferSize: 5000,
	},
	resources: [
		{
			name: "/app/assets/index-x.js",
			startTime: 3,
			workerStart: 0,
			responseEnd: 50,
			transferSize: 2000,
		},
	],
};

test("startup timing posts its body and logs the record", async () => {
	const { http, call, home } = setup({ token: APP_TOKEN_NAME });
	const logFile = join(home, "goblin.log");
	setLogFile(logFile);
	try {
		const res = await call("/api/app/startup", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(validBody),
		});
		expect(res.status).toBe(204);
		expect(res.headers.get("cache-control")).toContain("no-store");
	} finally {
		http.stop();
		setLogFile(null);
	}
	const lines = readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as {
			msg: string;
			navigation?: { responseStart?: number };
		});
	const records = lines.filter((line) => line.msg === "app startup timing");
	expect(records).toHaveLength(1);
	expect(records[0]?.navigation?.responseStart).toBe(120000);
});

test("startup timing refuses non-POST, invalid bodies and unexpected keys", async () => {
	const { http, call } = setup({ token: APP_TOKEN_NAME });
	try {
		const get = await call("/api/app/startup");
		expect(get.status).toBe(405);
		const negative = await call("/api/app/startup", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...validBody, bootAt: -1 }),
		});
		expect(negative.status).toBe(400);
		const extra = await call("/api/app/startup", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...validBody, extra: true }),
		});
		expect(extra.status).toBe(400);
		const nonJson = await call("/api/app/startup", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "not json",
		});
		expect(nonJson.status).toBe(400);
	} finally {
		http.stop();
	}
});
