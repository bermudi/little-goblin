import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { UIMessage } from "ai";
import { Window } from "happy-dom";
import { z } from "zod";
import {
  claimLostEdits,
  forgetPendingEdits,
  isUiParts,
  keepPendingEdit,
  pendingEdits,
} from "./pendingEdits.ts";

const win = new Window();
const storage = win.localStorage;
const SCOPE = "app/chat-01";
const V1_KEY = `goblin.pending-edits.v1:${encodeURIComponent(SCOPE)}`;
const OWNERS_KEY = `goblin.pending-edit-owners.v1:${encodeURIComponent(SCOPE)}`;
const parts: UIMessage["parts"] = [{ type: "text", text: "edit me" }];
const orphan = { messageId: "m1", parts };
const OLD_V1_SCHEMA = z.array(
  z.object({ messageId: z.string().min(1), parts: z.custom<UIMessage["parts"]>(isUiParts) }).strict(),
);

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

describe("pending edit storage", () => {
  const expectOldV1 = () => {
    const raw = localStorage.getItem(V1_KEY);
    if (raw === null) throw new Error("missing stored pending edits");
    const parsed = OLD_V1_SCHEMA.safeParse(JSON.parse(raw));
    expect(parsed.success).toBeTrue();
    expect(raw.includes("owner")).toBeFalse();
    expect(parsed.success ? parsed.data : []).toEqual([orphan]);
  };

  test("raw v1 records stay owner-free after keep and after a claim", async () => {
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    expectOldV1();
    const before = localStorage.getItem(V1_KEY);
    const fake = installLocks({ tabs: ["tab-a"] });
    try {
      const claimed = await claimLostEdits(SCOPE, () => true, "tab-a");
      expect(claimed.map((edit) => edit.messageId)).toEqual(["m1"]);
      expect(localStorage.getItem(V1_KEY)).toBe(before);
      expect(JSON.parse(localStorage.getItem(OWNERS_KEY) ?? "{}")).toEqual({ m1: "tab-a" });
      expectOldV1();
    } finally {
      fake.restore();
    }
  });

  test("an older client appending to v1 keeps the first edit and both owners", () => {
    const secondParts: UIMessage["parts"] = [{ type: "text", text: "old client edit" }];
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    expect(localStorage.getItem(V1_KEY)).toBe(JSON.stringify([{ messageId: "m1", parts }]));
    localStorage.setItem(
      V1_KEY,
      JSON.stringify([
        { messageId: "m1", parts },
        { messageId: "m2", parts: secondParts },
      ]),
    );
    expect(pendingEdits(SCOPE)).toEqual([
      { messageId: "m1", parts, owner: "tab-a" },
      { messageId: "m2", parts: secondParts },
    ]);
  });

  test("a corrupt owners key still returns the edits without owners", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const corrupt of ["{", JSON.stringify({ m1: 4 })]) {
        storage.clear();
        keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
        localStorage.setItem(OWNERS_KEY, corrupt);
        expect(pendingEdits(SCOPE)).toEqual([orphan]);
      }
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("a failed owner write warns and keeps the edit", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const failing = {
      getItem: (key: string) => storage.getItem(key),
      setItem: (key: string, value: string) => {
        if (key === OWNERS_KEY) throw new Error("quota");
        storage.setItem(key, value);
      },
      removeItem: (key: string) => storage.removeItem(key),
    };
    Reflect.set(globalThis, "localStorage", failing);
    try {
      expect(() => keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" })).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      Reflect.set(globalThis, "localStorage", storage);
    }
    expect(pendingEdits(SCOPE)).toEqual([orphan]);
  });

  test("a failed record write throws and drops the owner it wrote", () => {
    const failing = {
      getItem: (key: string) => storage.getItem(key),
      setItem: (key: string, value: string) => {
        if (key === V1_KEY) throw new Error("quota");
        storage.setItem(key, value);
      },
      removeItem: (key: string) => storage.removeItem(key),
    };
    Reflect.set(globalThis, "localStorage", failing);
    try {
      expect(() => keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" })).toThrow("quota");
    } finally {
      Reflect.set(globalThis, "localStorage", storage);
    }
    expect(localStorage.getItem(OWNERS_KEY)).toBeNull();
    expect(pendingEdits(SCOPE)).toEqual([]);
  });

  test("keeping without an owner clears an old owner and prunes orphan owners", () => {
    const secondParts: UIMessage["parts"] = [{ type: "text", text: "second" }];
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    keepPendingEdit(SCOPE, { messageId: "m1", parts, owner: "tab-b" });
    expect(JSON.parse(localStorage.getItem(OWNERS_KEY) ?? "{}")).toEqual({ m1: "tab-b" });
    keepPendingEdit(SCOPE, orphan);
    expect(localStorage.getItem(OWNERS_KEY)).toBeNull();
    expect(pendingEdits(SCOPE)).toEqual([orphan]);
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    localStorage.setItem(OWNERS_KEY, JSON.stringify({ m1: "tab-a", ghost: "tab-c" }));
    keepPendingEdit(SCOPE, { messageId: "m2", parts: secondParts, owner: "tab-d" });
    expect(JSON.parse(localStorage.getItem(OWNERS_KEY) ?? "{}")).toEqual({
      m1: "tab-a",
      m2: "tab-d",
    });
  });

  test("forgetting drops the record and owner and leaves no orphan owners", () => {
    const secondParts: UIMessage["parts"] = [{ type: "text", text: "second" }];
    keepPendingEdit(SCOPE, { ...orphan, owner: "tab-a" });
    keepPendingEdit(SCOPE, { messageId: "m2", parts: secondParts, owner: "tab-b" });
    localStorage.setItem(OWNERS_KEY, JSON.stringify({ m1: "tab-a", m2: "tab-b", ghost: "tab-c" }));
    forgetPendingEdits(SCOPE, ["m1"]);
    expect(pendingEdits(SCOPE)).toEqual([
      { messageId: "m2", parts: secondParts, owner: "tab-b" },
    ]);
    expect(JSON.parse(localStorage.getItem(OWNERS_KEY) ?? "{}")).toEqual({ m2: "tab-b" });
    forgetPendingEdits(SCOPE, ["m2"]);
    expect(pendingEdits(SCOPE)).toEqual([]);
    expect(localStorage.getItem(V1_KEY)).toBeNull();
    expect(localStorage.getItem(OWNERS_KEY)).toBeNull();
  });
});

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
