import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { UIMessage } from "ai";
import { Window } from "happy-dom";
import { claimLostEdits, keepPendingEdit, pendingEdits } from "./pendingEdits.ts";

const win = new Window();
const storage = win.localStorage;
const SCOPE = "app/chat-01";
const parts: UIMessage["parts"] = [{ type: "text", text: "edit me" }];
const orphan = { messageId: "m1", parts };

beforeEach(() => {
  Reflect.set(globalThis, "localStorage", storage);
});
afterEach(() => {
  storage.clear();
  Reflect.deleteProperty(globalThis, "localStorage");
});

type FakeLockInfo = { name: string; mode: "exclusive"; clientId: string };

const installLocks = (options: { tabs?: string[]; reject?: boolean; missing?: boolean } = {}) => {
  const held = new Map<string, FakeLockInfo>();
  const requests: string[] = [];
  const tails = new Map<string, Promise<void>>();
  let clients = 0;
  let active = 0;
  let maxActive = 0;
  const addTab = (tab: string) => {
    const name = `goblin.tab:${tab}`;
    held.set(name, { name, mode: "exclusive", clientId: `tab:${tab}` });
  };
  const dropTab = (tab: string) => {
    held.delete(`goblin.tab:${tab}`);
  };
  for (const tab of options.tabs ?? []) addTab(tab);
  const request = (
    name: string,
    optionsOrCallback: ((lock: FakeLockInfo) => unknown) | Record<string, unknown>,
    maybeCallback?: (lock: FakeLockInfo) => unknown,
  ): Promise<unknown> => {
    const callback =
      typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    requests.push(name);
    if (options.reject) return Promise.reject(new Error("denied"));
    if (callback === undefined) return Promise.reject(new Error("missing lock callback"));
    const previous = tails.get(name) ?? Promise.resolve();
    const run = previous.then(async () => {
      const clientId = `client:${++clients}`;
      const lock: FakeLockInfo = { name, mode: "exclusive", clientId };
      held.set(name, lock);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await callback(lock);
      } finally {
        active--;
        held.delete(name);
      }
    });
    tails.set(
      name,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };
  const nav = globalThis.navigator;
  const previous = Object.getOwnPropertyDescriptor(nav, "locks");
  Object.defineProperty(nav, "locks", {
    value: options.missing
      ? undefined
      : {
          request,
          query: async () => ({ held: [...held.values()], pending: [] }),
        },
    configurable: true,
    writable: true,
  });
  const restore = () => {
    if (previous === undefined) Reflect.deleteProperty(nav, "locks");
    else Object.defineProperty(nav, "locks", previous);
  };
  return {
    held,
    requests,
    get maxActive() {
      return maxActive;
    },
    addTab,
    dropTab,
    restore,
  };
};

describe("claimLostEdits", () => {
  test("concurrent claims on one orphaned edit give it to one tab", async () => {
    keepPendingEdit(SCOPE, orphan);
    const fake = installLocks({ tabs: ["tab-a", "tab-b"] });
    try {
      const [first, second] = await Promise.all([
        claimLostEdits(SCOPE, () => true, "tab-a"),
        claimLostEdits(SCOPE, () => true, "tab-b"),
      ]);
      const claimed = [...first, ...second];
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(first.length + second.length).toBe(1);
      const winner = first.length === 1 ? "tab-a" : "tab-b";
      expect(claimed[0]?.owner).toBe(winner);
      expect(fake.requests).toEqual([
        "goblin.pending-edits:app%2Fchat-01",
        "goblin.pending-edits:app%2Fchat-01",
      ]);
      expect(fake.maxActive).toBe(1);
      expect(pendingEdits(SCOPE)).toEqual([{ messageId: "m1", parts, owner: winner }]);
    } finally {
      fake.restore();
    }
  });

  test("a live tab's claimed edit is not returned to another until its lock is gone", async () => {
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    const fake = installLocks({ tabs: ["tab-a", "tab-b"] });
    try {
      expect(await claimLostEdits(SCOPE, () => true, "tab-b")).toEqual([]);
      expect(pendingEdits(SCOPE)[0]?.owner).toBe("tab-a");
      fake.dropTab("tab-a");
      const claimed = await claimLostEdits(SCOPE, () => true, "tab-b");
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(claimed[0]?.owner).toBe("tab-b");
      expect(pendingEdits(SCOPE)[0]?.owner).toBe("tab-b");
    } finally {
      fake.restore();
    }
  });

  test("the same tab can claim its own edit again", async () => {
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    const fake = installLocks({ tabs: ["tab-a"] });
    try {
      const first = await claimLostEdits(SCOPE, () => true, "tab-a");
      const second = await claimLostEdits(SCOPE, () => true, "tab-a");
      expect(first.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(second.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(second[0]?.owner).toBe("tab-a");
      expect(pendingEdits(SCOPE)[0]?.owner).toBe("tab-a");
    } finally {
      fake.restore();
    }
  });

  test("a null tab id picks a lost edit without claiming it", async () => {
    keepPendingEdit(SCOPE, orphan);
    const fake = installLocks({ tabs: ["tab-b"] });
    try {
      const claimed = await claimLostEdits(SCOPE, () => true, null);
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(fake.requests).toEqual([]);
      expect(pendingEdits(SCOPE)[0]?.owner).toBeUndefined();
    } finally {
      fake.restore();
    }
  });

  test("missing locks pick a lost edit without claiming it", async () => {
    keepPendingEdit(SCOPE, orphan);
    const fake = installLocks({ missing: true });
    try {
      const claimed = await claimLostEdits(SCOPE, () => true, "tab-a");
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(fake.requests).toEqual([]);
      expect(pendingEdits(SCOPE)[0]?.owner).toBeUndefined();
    } finally {
      fake.restore();
    }
  });

  test("a rejected claim lock still returns the lost edit", async () => {
    keepPendingEdit(SCOPE, orphan);
    const fake = installLocks({ tabs: ["tab-b"], reject: true });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const claimed = await claimLostEdits(SCOPE, () => true, "tab-a");
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(fake.requests).toEqual(["goblin.pending-edits:app%2Fchat-01"]);
      expect(pendingEdits(SCOPE)[0]?.owner).toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      fake.restore();
    }
  });

  test("a failed claim write still returns the lost edit", async () => {
    keepPendingEdit(SCOPE, orphan);
    const fake = installLocks({ tabs: ["tab-a"] });
    const failing = {
      getItem: (key: string) => storage.getItem(key),
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: (key: string) => storage.removeItem(key),
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    Reflect.set(globalThis, "localStorage", failing);
    try {
      const claimed = await claimLostEdits(SCOPE, () => true, "tab-a");
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(claimed[0]?.owner).toBe("tab-a");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      fake.restore();
      Reflect.set(globalThis, "localStorage", storage);
    }
    expect(pendingEdits(SCOPE)[0]?.owner).toBeUndefined();
  });
});
