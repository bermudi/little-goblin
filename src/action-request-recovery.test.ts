import { describe, expect, test } from "bun:test";
import { openActionRequests } from "./action-requests.ts";
import { deliverActionRequestRecoveryNotices } from "./action-request-recovery.ts";
import { appAddress } from "./conversation-address.ts";
import { openStore } from "./conversation.ts";
import { paths } from "./home-layout.ts";
import { tmpDb, useHome } from "./testkit.ts";

describe("action request recovery notices", () => {
	test("recovery notice is delivered once, including after a crash before acknowledgement", () => {
		useHome("goblin-action-recovery-");
		const store = openStore(tmpDb("goblin-action-recovery-"));
		const conv = store.resolve(appAddress("recovery"), paths.workspace());
		const requests = openActionRequests(store.db, () => new Date());
		try {
			const request = requests.file({
				conversationId: conv.id,
				runId: "run",
				toolCallId: "call",
				epoch: conv.epoch,
				tool: "write_file",
				args: { path: "/tmp/recovery", content: "x" },
				target: null,
				origins: [],
			});
			requests.claim(request.id, "app");
			requests.start(request.id);
			requests.recover();
			expect(requests.get(request.id)?.state).toBe("uncertain");
			let appendCalls = 0;
			const crashWindowStore = {
				get: store.get.bind(store),
				history: store.history.bind(store),
				append: (...args: Parameters<typeof store.append>) => {
					appendCalls++;
					store.append(...args);
					throw new Error("crash after append");
				},
			};
			deliverActionRequestRecoveryNotices(requests, crashWindowStore);
			expect(appendCalls).toBe(1);
			expect(requests.recoveryNotices()).toHaveLength(1);
			requests.recover();
			deliverActionRequestRecoveryNotices(requests, store);
			requests.recover();
			deliverActionRequestRecoveryNotices(requests, store);
			expect(requests.recoveryNotices()).toHaveLength(0);
			const orphan = requests.file({ conversationId: "app/never", runId: "run", toolCallId: "orphan", epoch: 1, tool: "write_file", args: {}, target: null, origins: [] });
			requests.claim(orphan.id, "app");
			requests.start(orphan.id);
			requests.recover();
			deliverActionRequestRecoveryNotices(requests, store);
			expect(requests.recoveryNotices()).toHaveLength(0);
			expect(JSON.stringify(store.history(conv.id)).match(/Check before trying again/g)).toHaveLength(1);
		} finally {
			store.close();
		}
	});
});
