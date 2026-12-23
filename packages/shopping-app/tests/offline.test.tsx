// Phase 6: the app opens offline from its last snapshot, keeps every tap, never sends before it knows who
// is signed in, and starts again in full when the connection returns.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueue, makeLock, newUuid } from "@plane/inventory";
import { App } from "../src/app";
import { Controller } from "../src/controller";
import { StoredQueueError, memorySnapshots, memoryStore, prefs } from "../src/store";
import type { AppStore, SnapshotStore } from "../src/store";
import { FakeApi, GROCERIES, ME, state, uid } from "./fake-api";

const MILK = uid();
let api: FakeApi;
let offline = false;
let snapshots: SnapshotStore;
let stores: Map<string, AppStore>;
/** Someone else signed in on the device: settings and lists answer for them. `gate` holds the lists answer. */
let person: { id: string; display_name: string } | null = null;
let listsGate: Promise<void> | null = null;
let listsOffline = false;
let listsAsked = 0;
/** How many settings answers still arrive before the network drops. */
let settingsAnswers = Infinity;
/** How the workspace lists answer for `person`: refused (a guest) or with no lists. */
let listsAs: "403" | "empty" | null = null;
const OTHER = { id: "00000000-0000-4000-8000-0000000000ff", display_name: "Other" };

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const fetchImpl: typeof fetch = async (input, init) => {
  if (offline) throw new TypeError("Failed to fetch");
  const path = String(input);
  if (path.endsWith("/api/users/me/settings/") && settingsAnswers-- <= 0) throw new TypeError("Failed to fetch");
  if (path.endsWith("/inventory/lists/") && !path.includes("/projects/")) {
    listsAsked++;
    if (listsOffline) throw new TypeError("Failed to fetch");
    if (listsGate) await listsGate;
  }
  const res = await api.fetch(input, init);
  if (!person || !res.ok) return res;
  if (listsAs && path.endsWith("/inventory/lists/") && !path.includes("/projects/")) {
    if (listsAs === "403")
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    return json({ ...(await res.json()), me: person, lists: [] });
  }
  if (path.endsWith("/api/users/me/settings/")) return json({ ...(await res.json()), id: person.id });
  if (path.endsWith("/inventory/lists/") && !path.includes("/projects/"))
    return json({ ...(await res.json()), me: person });
  return res;
};

function make(
  fetcher: typeof fetch = fetchImpl,
  openStore?: (userId: string, workspace: string) => Promise<AppStore>
): Controller {
  return new Controller({
    base: "",
    fetchImpl: fetcher,
    lock: makeLock(undefined),
    snapshots,
    openStore:
      openStore ??
      (async (userId, workspace) => {
        const key = `${userId}:${workspace}`;
        if (!stores.has(key)) stores.set(key, memoryStore(createQueue(userId, newUuid())));
        return stores.get(key)!;
      }),
  });
}

/** Lets the controller's debounced snapshot write happen. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 350)));
const opsSent = () => api.calls.filter((c) => c.path.endsWith("/inventory/ops/")).length;

beforeEach(() => {
  window.location.hash = "#/";
  localStorage.clear();
  offline = false;
  person = null;
  listsGate = null;
  listsOffline = false;
  listsAsked = 0;
  settingsAnswers = Infinity;
  listsAs = null;
  snapshots = memorySnapshots();
  stores = new Map();
  api = new FakeApi([{ state: state(MILK, "on_demand", { needed: true }), data: { name: "Milk", list: GROCERIES } }]);
});
afterEach(() => cleanup());

describe("offline start", () => {
  it("opens from the last snapshot, says so, keeps a tap, and sends it once back online", async () => {
    const first = make();
    await first.start();
    await settle();
    expect(prefs.get("user")).toBe(ME.id);

    offline = true;
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("ready");
    expect(c.get().offlineSince).not.toBeNull();
    render(<App controller={c} locale="en" />);
    expect(screen.getByText(/No connection: this is the list from/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Milk: bought" }));
    await waitFor(() => expect(c.get().queue.entries).toHaveLength(1));
    expect(opsSent()).toBe(0);

    offline = false;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    c.attach(window);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await new Promise((r) => setTimeout(r, 50));
    });
    await waitFor(() => expect(c.get().queue.entries).toHaveLength(0));
    expect(opsSent()).toBe(1);
    expect(c.get().offlineSince).toBeNull();
  });

  it("without a snapshot for the last user and workspace, offline ends on the error screen", async () => {
    offline = true;
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("error");
  });

  it("a sign-out is not an offline start: the person must sign in again", async () => {
    const first = make();
    await first.start();
    await settle();
    api.fail = { status: 401, json: { detail: "no" } };
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("signed_out");
  });

  /** Started once online as Ana (snapshot saved), then opened offline with one tap of hers waiting. */
  async function offlineWithTap(): Promise<Controller> {
    const first = make();
    await first.start();
    await settle();
    offline = true;
    const c = make();
    await c.start();
    await act(async () => {
      await c.act("buy", MILK, {}, { tick: true });
    });
    expect(c.get().queue.entries).toHaveLength(1);
    return c;
  }

  it("another person signed in when the connection returns: a tap, poll or flush during the restart sends nothing as them", async () => {
    const c = await offlineWithTap();
    const before = await snapshots.load(ME.id, "home");
    offline = false;
    person = OTHER;
    let release!: () => void;
    listsGate = new Promise((r) => (release = r));
    const asked = listsAsked;
    void c.refresh(); // the reconnect starts, and waits on the lists answer
    await waitFor(() => expect(listsAsked).toBeGreaterThan(asked));
    // Inside the window the audit found: the store is still Ana's, the screen still "ready".
    void c.flush();
    void c.refresh();
    await act(async () => {
      await c.act("buy", MILK, {}, { tick: true }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(opsSent()).toBe(0);
    release();
    await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
    await settle();
    expect(opsSent()).toBe(0);
    expect((await stores.get(`${ME.id}:home`)!.read()).entries.length).toBeGreaterThanOrEqual(1);
    // Ana's snapshot is still hers, and the other person's was saved under their own key.
    expect((await snapshots.load(ME.id, "home"))?.savedAt).toBe(before?.savedAt);
    expect((await snapshots.load(OTHER.id, "home"))?.userId).toBe(OTHER.id);
    expect(c.get().offlineSince).toBeNull();
  });

  it("a person who just signed in and then lost the network is not shown the previous person's snapshot", async () => {
    const first = make();
    await first.start();
    await settle();
    person = OTHER; // settings answers for them
    listsOffline = true; // then the network drops
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("error");
    expect(c.get().lists).toBeNull();
  });

  it("the network is back but the session is gone: sign in, and the device forgets who used it", async () => {
    const c = await offlineWithTap();
    offline = false;
    api.fail = { status: 401, json: { detail: "no" } };
    await act(async () => {
      await c.refresh();
      await new Promise((r) => setTimeout(r, 50));
    });
    await waitFor(() => expect(c.get().phase).toBe("signed_out"));
    expect(prefs.get("user")).toBeNull();
    // Her tap stays stored for when she signs in again.
    expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
  });

  for (const as of ["403", "empty"] as const) {
    it(`another person whose start ends on ${as === "403" ? "no access" : "no inventory"}: a focus afterwards sends nothing`, async () => {
      const c = await offlineWithTap();
      offline = false;
      person = OTHER;
      listsAs = as;
      await act(async () => {
        await c.refresh();
        await new Promise((r) => setTimeout(r, 100));
      });
      await waitFor(() => expect(c.get().phase).toBe(as === "403" ? "no_access" : "no_inventory"));
      await act(async () => {
        await c.flush();
        await c.refresh();
      });
      expect(opsSent()).toBe(0);
      expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
    });
  }

  it("a signed-out answer to a refresh, not only at the start, makes the device forget who used it", async () => {
    const c = make();
    await c.start();
    await settle();
    expect(prefs.get("user")).toBe(ME.id);
    api.fail = { status: 401, json: { detail: "no" } };
    await act(async () => {
      await c.refresh();
    });
    expect(prefs.get("user")).toBeNull();
  });

  it("a queue still carrying an old 'signed out' failure does not make the device forget a person signed in again", async () => {
    const q = createQueue(ME.id, newUuid());
    stores.set(`${ME.id}:home`, memoryStore({ ...q, failure: { kind: "signed_out_app", attempts: 1, nextTryAt: 0 } }));
    const c = make();
    await c.start();
    await settle();
    expect(c.get().phase).toBe("ready");
    expect(prefs.get("user")).toBe(ME.id);
  });

  it("a page kept open across a sign-out and another person's sign-in never sends the first one's queue", async () => {
    const c = make();
    await c.start();
    await settle();
    api.fail = { status: 401, json: { detail: "no" } };
    await act(async () => {
      await c.act("buy", MILK, {}, { tick: true });
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(c.get().queue.entries).toHaveLength(1);
    expect(prefs.get("user")).toBeNull();
    const refusedAttempts = opsSent(); // the attempt that got the 401
    api.fail = null;
    person = OTHER;
    await act(async () => {
      await c.flush();
      await new Promise((r) => setTimeout(r, 100));
    });
    await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
    expect(opsSent()).toBe(refusedAttempts);
    expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
  });

  it("the main app's sign-out in another tab: the page re-checks who is signed in before sending", async () => {
    const c = make();
    await c.start();
    await settle();
    const stop = c.attach(window);
    try {
      offline = true; // the tap waits
      await act(async () => {
        await c.act("buy", MILK, {}, { tick: true });
      });
      // Another tab confirmed someone else (a sign-out clears it: newValue null; same path).
      prefs.set("user", OTHER.id);
      window.dispatchEvent(new StorageEvent("storage", { key: "plane-shopping:user", newValue: OTHER.id }));
      offline = false;
      person = OTHER;
      await act(async () => {
        await c.flush();
        await new Promise((r) => setTimeout(r, 100));
      });
      await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
      expect(opsSent()).toBe(0);
    } finally {
      stop();
    }
  });

  it("the sign-in screen after a sign-out shows and keeps nothing of the person who was open", async () => {
    const c = make();
    await c.start();
    await settle();
    expect(Object.keys(c.get().known).length).toBeGreaterThan(0);
    api.fail = { status: 401, json: { detail: "no" } };
    await act(async () => {
      await c.refresh(); // a signed-out answer: the page is unconfirmed
      await c.refresh(); // the probe: the sign-in screen
      await new Promise((r) => setTimeout(r, 50));
    });
    await waitFor(() => expect(c.get().phase).toBe("signed_out"));
    expect(c.get().known).toEqual({});
    expect(c.get().lists).toBeNull();
    // Someone else signs in; a focus starts again by itself, as them.
    api.fail = null;
    person = OTHER;
    await act(async () => {
      await c.refresh();
      await new Promise((r) => setTimeout(r, 100));
    });
    await waitFor(() => expect(c.get().phase).toBe("ready"));
    expect(c.get().lists?.me.id).toBe(OTHER.id);
  });

  it("the server refusing the queue as someone else's (wrong_user): the page starts again as who is signed in", async () => {
    const c = make();
    await c.start();
    await settle();
    // The device changed hands without any sign-out the page saw: the ops answer says so.
    api.fail = { status: 409, json: { error: "wrong_user" } };
    await act(async () => {
      await c.act("buy", MILK, {}, { tick: true });
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(c.get().queue.entries).toHaveLength(1);
    expect(prefs.get("user")).toBeNull();
    api.fail = null;
    person = OTHER;
    await act(async () => {
      await c.flush();
      await new Promise((r) => setTimeout(r, 100));
    });
    await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
    expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
  });

  it("the owner signing in again sends a queue the server had refused as someone else's at once", async () => {
    const first = make();
    await first.start();
    await settle();
    api.fail = { status: 409, json: { error: "wrong_user" } };
    await act(async () => {
      await first.act("buy", MILK, {}, { tick: true });
      await new Promise((r) => setTimeout(r, 50));
    });
    const stored = await stores.get(`${ME.id}:home`)!.read();
    expect(stored.failure?.error).toBe("wrong_user");
    expect(stored.failure!.nextTryAt).toBeGreaterThan(Date.now());
    api.fail = null;
    const c = make();
    await c.start();
    await waitFor(() => expect(c.get().queue.entries).toHaveLength(0));
  });
});

/** What the browser sends this tab when another one changes the stored user. */
const told = (...values: (string | null)[]) => {
  for (const newValue of values)
    window.dispatchEvent(new StorageEvent("storage", { key: "plane-shopping:user", newValue }));
};
/** Lets one wait of the page under test begin, and end only when released. */
function hold() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  let used = false;
  const wait = async () => {
    if (used) return;
    used = true;
    reach();
    await gate;
  };
  return { release, reached, wait };
}
// APLANE-89: the device changed hands without a sign-out (a session that expired, then another sign-in).
describe("offline start after another person was confirmed", () => {
  /** Ana used the app here; one tap of hers never reached the server. */
  async function anaLeavesATap(): Promise<void> {
    let closed = false;
    // Her page is closed at the end: its own retry timer would still send, a second later.
    const c = make((input, init) => (closed ? new Promise<Response>(() => {}) : fetchImpl(input, init)));
    await c.start();
    await settle();
    offline = true;
    await act(async () => {
      await c.act("buy", MILK, {}, { tick: true });
    });
    closed = true;
    offline = false;
    expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
    expect((await snapshots.load(ME.id, "home"))?.userId).toBe(ME.id);
    api.calls.length = 0;
  }

  /** A later start with no network shows nothing of Ana's, and leaves her queue where it is. */
  async function offlineShowsNobody(): Promise<void> {
    offline = true;
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("error");
    expect(c.get().lists).toBeNull();
    expect(c.get().known).toEqual({});
    expect(c.get().queue.entries).toHaveLength(0);
    await c.flush();
    offline = false;
    expect(opsSent()).toBe(0);
    expect((await stores.get(`${ME.id}:home`)!.read()).entries).toHaveLength(1);
  }

  const ends: Record<string, () => void> = {
    "no access": () => (listsAs = "403"),
    "a server error": () => (api.listsStatus = 500),
    "the network dropping": () => (listsOffline = true),
    "a lists request that never answered": () => (listsGate = new Promise(() => {})),
  };
  for (const [end, arrange] of Object.entries(ends)) {
    it(`their start ended on ${end}: not the previous person's list, and her queue waits for her`, async () => {
      await anaLeavesATap();
      person = OTHER;
      arrange();
      const asked = listsAsked;
      void make().start();
      await waitFor(() => expect(listsAsked).toBe(asked + 1));
      await act(() => new Promise((r) => setTimeout(r, 20)));
      await offlineShowsNobody();

      person = null;
      listsAs = null;
      api.listsStatus = null;
      listsOffline = false;
      listsGate = null;
      const ana = make();
      await ana.start();
      await ana.retry(); // past the backoff her offline attempt left, as the "online" event does
      await waitFor(() => expect(ana.get().queue.entries).toHaveLength(0));
      expect(ana.get().lists?.me.id).toBe(ME.id);
      expect(opsSent()).toBe(1);
    });
  }

  it("after a full start of theirs, offline opens their own list", async () => {
    await anaLeavesATap();
    person = OTHER;
    await make().start();
    await settle();
    offline = true;
    const c = make();
    await c.start();
    expect(c.get().phase).toBe("ready");
    expect(c.get().lists?.me.id).toBe(OTHER.id);
    expect(c.get().queue.userId).toBe(OTHER.id);
    expect(c.get().queue.entries).toHaveLength(0);
  });

  it("the previous person's offline page learns it from the reconnect's first answer, then the network drops", async () => {
    await anaLeavesATap();
    offline = true;
    const c = make();
    await c.start();
    expect(c.get().lists?.me.id).toBe(ME.id);
    offline = false;
    person = OTHER;
    settingsAnswers = 1;
    await act(async () => {
      await c.refresh();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(c.get().phase).toBe("error");
    expect(c.get().lists).toBeNull();
    settingsAnswers = Infinity;
    await offlineShowsNobody();
  });

  it("no stored person (never confirmed here, or signed out): no list is guessed from what is stored", async () => {
    await anaLeavesATap();
    prefs.set("user", null);
    await offlineShowsNobody();
  });

  it("the write of the new person fails: nobody, not the previous person", async () => {
    await anaLeavesATap();
    person = OTHER;
    const setItem = Storage.prototype.setItem;
    let refused = 0;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "plane-shopping:user") {
        refused++;
        throw new DOMException("full", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    });
    try {
      await make().start();
      await settle();
    } finally {
      spy.mockRestore();
    }
    expect(refused).toBeGreaterThan(0);
    expect(prefs.get("user")).toBeNull();
    await offlineShowsNobody();
  });

  it("another tab still open as the previous person does not erase the new one", async () => {
    const ana = make();
    await ana.start();
    await settle();
    const stop = ana.attach(window);
    try {
      person = OTHER;
      await make().start();
      await settle();
      // What the browser sends the other tab for the two writes.
      for (const newValue of [null, OTHER.id])
        window.dispatchEvent(new StorageEvent("storage", { key: "plane-shopping:user", newValue }));
      expect(prefs.get("user")).toBe(OTHER.id);
    } finally {
      stop();
    }
  });

  const changes = {
    "another tab stores someone else": () => {
      person = OTHER;
      prefs.set("user", null);
      prefs.set("user", OTHER.id);
      told(null, OTHER.id);
    },
    "the main app signs out": () => {
      api.fail = { status: 401, json: { detail: "no" } };
      prefs.set("user", null);
      told(null);
    },
  };

  /** Holds the first answer to `path`, already decided by the server for who was signed in when it was asked. */
  const holding =
    (path: string, h: ReturnType<typeof hold>): typeof fetch =>
    async (input, init) => {
      const res = await fetchImpl(input, init);
      if (String(input).split("?")[0]!.endsWith(path)) await h.wait();
      return res;
    };

  const waits: Record<string, (h: ReturnType<typeof hold>) => Controller> = {
    "the settings answer": (h) => make(holding("/api/users/me/settings/", h)),
    "the lists answer (S1)": (h) => make(holding("/api/workspaces/home/inventory/lists/", h)),
    "the store opening (S2)": (h) =>
      make(fetchImpl, async (userId) => {
        const store = memoryStore(createQueue(userId, newUuid()));
        if (userId === ME.id) await h.wait();
        return store;
      }),
    "an unreadable store": (h) =>
      make(fetchImpl, async (userId) => {
        if (userId !== ME.id) return memoryStore(createQueue(userId, newUuid()));
        await h.wait();
        throw new StoredQueueError("corrupt");
      }),
  };
  for (const [wait, arrange] of Object.entries(waits))
    for (const [change, apply] of Object.entries(changes))
      it(`${change} during ${wait}: the start asks again who it is`, async () => {
        prefs.set("user", ME.id);
        const h = hold();
        const c = arrange(h);
        const stop = c.attach(window);
        try {
          const started = c.start();
          await h.reached;
          apply();
          h.release();
          await started;
          const other = change.startsWith("another");
          expect(c.get().phase).toBe(other ? "ready" : "signed_out");
          expect(c.get().lists?.me.id).toBe(other ? OTHER.id : undefined);
          expect(prefs.get("user")).toBe(other ? OTHER.id : null);
        } finally {
          stop();
        }
      });

  for (const wait of ["the settings answer", "the lists answer (S1)"])
    for (const [change, apply] of Object.entries(changes))
      it(`${change} during ${wait}, then the network drops: the late answer does not bring the previous person back`, async () => {
        prefs.set("user", ME.id);
        const h = hold();
        const c = waits[wait]!(h);
        const stop = c.attach(window);
        try {
          const started = c.start();
          await h.reached;
          apply();
          offline = true; // no later answer corrects it
          h.release();
          await started;
          expect(prefs.get("user")).toBe(change.startsWith("another") ? OTHER.id : null);
          expect(c.get().phase).toBe("error");
          expect(c.get().lists).toBeNull();
        } finally {
          stop();
        }
      });

  it("another tab stores someone else during the reconnect's probe: the late answer does not replace them", async () => {
    await anaLeavesATap();
    offline = true;
    const h = hold();
    const c = make(holding("/api/users/me/settings/", h));
    const stop = c.attach(window);
    try {
      await c.start();
      offline = false;
      void c.refresh();
      await h.reached;
      changes["another tab stores someone else"]();
      settingsAnswers = 0; // the network drops: nothing after the late answer corrects it
      h.release();
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(prefs.get("user")).toBe(OTHER.id);
      expect(c.get().lists).toBeNull();
    } finally {
      stop();
    }
  });

  for (const at of ["load", "open", "unreadable"] as const)
    it(`another tab stores someone else while an offline start waits (${at}): the previous list is not shown`, async () => {
      await anaLeavesATap();
      offline = true;
      const h = hold();
      if (at === "load") {
        const inner = snapshots;
        snapshots = {
          ...inner,
          load: async (userId, slug) => {
            const snap = await inner.load(userId, slug);
            await h.wait();
            return snap;
          },
        };
      }
      const c = make(fetchImpl, async () => {
        if (at !== "load") await h.wait();
        if (at === "unreadable") throw new StoredQueueError("corrupt");
        return stores.get(`${ME.id}:home`)!;
      });
      const photosOpened = vi.spyOn(c.photos, "open");
      const stop = c.attach(window);
      try {
        const started = c.start();
        await h.reached;
        changes["another tab stores someone else"]();
        h.release();
        await started;
        expect(c.get().phase).toBe("error");
        expect(c.get().lists).toBeNull();
        expect(photosOpened).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

  const overtakes: Record<string, () => void> = {
    "no access": () => (listsAs = "403"),
    "the network dropping": () => (listsOffline = true),
    "their own snapshot": () => (listsOffline = true),
  };
  for (const [end, arrange] of Object.entries(overtakes))
    it(`a start overtaken by the next person's, which ended on ${end}, leaves that screen alone`, async () => {
      const own = end === "their own snapshot";
      if (own) {
        person = OTHER;
        await make().start();
        await settle();
        person = null;
      }
      const h = hold();
      const c = make(holding(late.preferences, h));
      const stop = c.attach(window);
      try {
        const started = c.start();
        await h.reached;
        changes["another tab stores someone else"]();
        arrange();
        void c.refresh(); // a focus: the reconnect
        const phase = own ? "ready" : end === "no access" ? "no_access" : "error";
        await waitFor(() => expect(c.get().phase).toBe(phase));
        if (own) expect(c.get().lists?.me.id).toBe(OTHER.id);
        offline = true; // nothing after it corrects the screen
        h.release();
        await started;
        await act(() => new Promise((r) => setTimeout(r, 20)));
        expect(c.get().phase).toBe(phase);
        expect(c.get().offlineSince === null).toBe(!own);
      } finally {
        stop();
      }
    });

  const late = {
    preferences: "/inventory/preferences/",
    "the to-buy list": "/inventory/shopping-list/",
    "a list's items": "/items/",
    "a search": "/inventory/suggestions/",
  };
  for (const [what, path] of Object.entries(late))
    it(`${what} answered after another tab stored someone else is not kept as the previous person's`, async () => {
      const h = hold();
      const c = make(holding(path, h));
      const stop = c.attach(window);
      try {
        const started = c.start();
        if (what === "a list's items" || what === "a search") {
          await started;
          void (what === "a search" ? c.search("mi") : c.loadList(GROCERIES));
        }
        await h.reached;
        const store = stores.get(`${ME.id}:home`)!;
        const update = vi.spyOn(store, "update");
        const { preferences } = c.get();
        changes["another tab stores someone else"]();
        offline = true; // nothing after it corrects the page
        h.release();
        await act(() => new Promise((r) => setTimeout(r, 50)));
        expect(update).not.toHaveBeenCalled();
        expect(c.get().preferences).toBe(preferences);
      } finally {
        stop();
      }
    });

  it("another tab removes and writes this same person: the page stays confirmed", async () => {
    const c = make();
    await c.start();
    const stop = c.attach(window);
    try {
      const asked = () => api.calls.filter((x) => x.path.endsWith("/users/me/settings/")).length;
      const before = asked();
      prefs.set("user", null);
      prefs.set("user", ME.id);
      told(null, ME.id);
      await c.refresh();
      await c.flush();
      expect(asked()).toBe(before);
    } finally {
      stop();
    }
  });

  it("APLANE-92: a reconnect overtaken by a workspace switch leaves the page probing for the person stored meanwhile", async () => {
    api.workspaces = [
      { slug: "home", name: "Home" },
      { slug: "cabin", name: "Cabin" },
    ];
    await make().start();
    await settle();
    offline = true;
    const home = hold();
    const cabin = hold();
    const c = make(async (input, init) => {
      const res = await fetchImpl(input, init);
      const path = String(input);
      if (path.endsWith("/home/inventory/preferences/")) await home.wait();
      if (path.endsWith("/cabin/inventory/preferences/")) await cabin.wait();
      return res;
    });
    await c.start();
    const stop = c.attach(window);
    try {
      offline = false;
      void c.refresh(); // the reconnect
      await home.reached;
      const switched = c.switchWorkspace("cabin");
      await cabin.reached;
      changes["another tab stores someone else"]();
      home.release();
      await act(() => new Promise((r) => setTimeout(r, 30)));
      expect(c.get().phase).toBe("loading");
      cabin.release();
      await switched;
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
      await waitFor(() => expect(c.get().phase).toBe("ready"));
      expect(prefs.get("user")).toBe(OTHER.id);
    } finally {
      stop();
    }
  });

  describe("APLANE-91: the grouping, an online edit", () => {
    const puts = () => api.calls.filter((x) => x.method === "PUT" && x.path.endsWith("/inventory/preferences/"));
    const select = () => screen.getByRole<HTMLSelectElement>("combobox", { name: /^Group/ });
    const choose = (value: string) => act(async () => void fireEvent.change(select(), { target: { value } }));

    it("on a page still showing the previous person the page regroups, nothing is sent, and it says so", async () => {
      const c = make();
      await c.start();
      const stop = c.attach(window);
      render(<App controller={c} locale="en" />);
      try {
        changes["another tab stores someone else"]();
        listsGate = new Promise(() => {}); // the restart it asks for does not get past the lists
        await choose("urgency");
        await waitFor(() => expect(screen.getByText("Not saved: no connection")).toBeTruthy());
        expect(select().value).toBe("urgency");
        expect(puts()).toEqual([]);
        await waitFor(() => expect(prefs.get("user")).toBe(OTHER.id));
        expect(listsAsked).toBe(2); // it probed at once, not at the next focus
      } finally {
        stop();
      }
    });

    it("opened offline: the same; back online the saved one returns, and the next choice is saved", async () => {
      await make().start();
      await settle();
      offline = true;
      const c = make();
      await c.start();
      render(<App controller={c} locale="en" />);
      await choose("urgency");
      expect(screen.getByText("Not saved: no connection")).toBeTruthy();
      expect(select().value).toBe("urgency");
      expect(screen.getByRole("heading", { name: "Needed" })).toBeTruthy(); // the list, not only the control
      offline = false;
      await act(() => c.refresh());
      await waitFor(() => expect(c.get().offlineSince).toBeNull());
      expect(select().value).toBe("category");
      expect(puts()).toEqual([]);
      await choose("urgency");
      expect(select().value).toBe("urgency");
      expect(puts().map((x) => x.body)).toEqual([{ category_order: [], default_grouping: "urgency" }]);
    });

    it("a request that fails is said; the grouping stays on this page", async () => {
      const c = make();
      await c.start();
      render(<App controller={c} locale="en" />);
      offline = true;
      await choose("urgency");
      expect(screen.getByText("Not saved: no connection")).toBeTruthy();
      expect(c.get().connection).toBe("offline");
      expect(select().value).toBe("urgency");
    });

    it.each([
      ["a workspace switch", (c: Controller) => c.switchWorkspace("cabin")],
      ["another tab stored someone else", async () => changes["another tab stores someone else"]()],
    ])("an answer that arrives after %s is not kept", async (_name, meanwhile) => {
      const h = hold();
      const c = make(async (input, init) => {
        const res = await fetchImpl(input, init);
        if (init?.method === "PUT") await h.wait();
        return res;
      });
      await c.start();
      const stop = c.attach(window);
      try {
        const saved = c.setGrouping("urgency");
        await h.reached;
        await meanwhile(c);
        const { preferences } = c.get();
        h.release();
        expect(await saved).toEqual({ ok: true });
        expect(c.get().preferences).toBe(preferences);
      } finally {
        stop();
      }
    });

    const aisles = { category_order: ["Dairy", "Bakery"], default_grouping: "category" };

    it("a grouping chosen on an unconfirmed page enters nobody's snapshot, and the next person's page not at all", async () => {
      const c = make();
      await c.start();
      const stop = c.attach(window);
      try {
        // The start's snapshot is still waiting to be written.
        changes["another tab stores someone else"]();
        listsGate = new Promise<void>((r) => setTimeout(r, 400));
        expect((await c.setGrouping("urgency")).ok).toBe(false);
        await settle();
        expect(await snapshots.load(ME.id, "home")).toBeNull();
        await waitFor(() => expect(c.get().lists?.me.id).toBe(OTHER.id));
        await settle();
        expect(c.get().preferences.default_grouping).toBe("category");
        expect((await snapshots.load(OTHER.id, "home"))?.preferences).toEqual(c.get().preferences);
        expect(puts()).toEqual([]);
      } finally {
        stop();
      }
    });

    it("the start could not read the preferences: a grouping change keeps the server's aisle order", async () => {
      api.preferences = aisles;
      let drop = true;
      const c = make(async (input, init) => {
        if (drop && String(input).endsWith("/inventory/preferences/")) throw new TypeError("Failed to fetch");
        return fetchImpl(input, init);
      });
      await c.start();
      expect(c.get().preferences.category_order).toEqual([]);
      drop = false;
      expect(await c.setGrouping("store")).toEqual({ ok: true });
      expect(api.preferences).toEqual({ ...aisles, default_grouping: "store" });
      expect(c.get().preferences).toEqual(api.preferences);
    });

    it.each([
      ["fails", "offline", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["is a server error", "server", async () => new Response("<html></html>", { status: 502 })],
      ["holds no aisle order", "server", async () => json({})],
    ])("the read before saving %s: nothing is sent, the page regroups", async (_name, error, answer) => {
      api.preferences = aisles;
      let started = false;
      const c = make((input, init) =>
        started && !init?.body && String(input).endsWith("/inventory/preferences/") ? answer() : fetchImpl(input, init)
      );
      await c.start();
      started = true;
      expect(await c.setGrouping("store")).toEqual({ ok: false, error });
      expect(puts()).toEqual([]);
      expect(c.get().preferences).toEqual({ ...aisles, default_grouping: "store" });
    });

    /** Started; the next read of the preferences is held. */
    async function readHeld() {
      const h = hold();
      let started = false;
      const c = make(async (input, init) => {
        const res = await fetchImpl(input, init);
        if (started && !init?.body && String(input).endsWith("/home/inventory/preferences/")) await h.wait();
        return res;
      });
      await c.start();
      started = true;
      return { c, h };
    }

    it.each([
      ["the workspace", (c: Controller) => c.switchWorkspace("cabin")],
      ["the person", async () => changes["another tab stores someone else"]()],
    ])("%s changes between the read and the save: nothing is sent", async (_name, meanwhile) => {
      const { c, h } = await readHeld();
      const stop = c.attach(window);
      try {
        const saved = c.setGrouping("store");
        await h.reached;
        await meanwhile(c);
        h.release();
        expect((await saved).ok).toBe(false);
        expect(puts()).toEqual([]);
      } finally {
        stop();
      }
    });

    it("two choices in a row: the last one is saved and shown, whichever read or save answers first", async () => {
      const { c, h } = await readHeld();
      const first = c.setGrouping("store");
      await h.reached;
      expect(await c.setGrouping("urgency")).toEqual({ ok: true });
      h.release();
      expect(await first).toEqual({ ok: true });
      expect(puts().map((x) => (x.body as { default_grouping: string }).default_grouping)).toEqual(["urgency"]);
      expect(c.get().preferences.default_grouping).toBe("urgency");
    });

    it("an earlier choice's late answer does not replace a later one on screen", async () => {
      const h = hold();
      const c = make(async (input, init) => {
        const res = await fetchImpl(input, init);
        if (init?.method === "PUT") await h.wait();
        return res;
      });
      await c.start();
      const first = c.setGrouping("store");
      await h.reached;
      await c.setGrouping("urgency");
      h.release();
      await first;
      expect(c.get().preferences.default_grouping).toBe("urgency");
    });
  });
});
