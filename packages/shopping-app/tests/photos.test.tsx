// APLANE-84: photos in the rows and on the device — what is downloaded, what is kept, and for whom.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClientOptions, ImageEnv } from "@plane/inventory";
import { createQueue, makeLock, newUuid } from "@plane/inventory";
import { App } from "../src/app";
import { Controller } from "../src/controller";
import type { PhotoDb, PhotoMeta, PhotosDeps } from "../src/photos";
import { Photos, evict, memoryPhotos } from "../src/photos";
import { StoredQueueError, memorySnapshots, memoryStore, prefs } from "../src/store";
import type { AppStore, SnapshotStore } from "../src/store";
import { BABY, BO, FakeApi, GROCERIES, ME, SUPPLEMENTS, state, uid } from "./fake-api";
import { fakeObjectUrls } from "./object-urls";

const CELERY = uid();
const LEEK = uid();
const MILK = uid();
const OIL = uid();
const PHOTO_A = uid("9");
const PHOTO_B = uid("9");
const PHOTO_C = uid("9");
const THUMB = 100;

const imageEnv: ImageEnv = {
  decode: async () => ({ width: 1200, height: 1600, close: () => undefined }),
  encode: async () => new Blob([new Uint8Array(THUMB)], { type: "image/jpeg" }),
};

let api: FakeApi;
let db: ReturnType<typeof memoryPhotos>;
let snapshots: SnapshotStore;
let stores: Map<string, AppStore>;
let urls: Map<string, Blob>;
let offline: boolean;
let corrupt: boolean;
let now: number;

function make(extra: { photoDb?: PhotoDb; photoCap?: number } = {}): Controller {
  return new Controller({
    base: "",
    fetchImpl: async (input, init) => {
      if (offline) throw new TypeError("Failed to fetch");
      return api.fetch(input, init);
    },
    lock: makeLock(undefined),
    snapshots,
    openStore: async (userId, workspace) => {
      if (corrupt) throw new StoredQueueError("corrupt");
      const key = `${userId}:${workspace}`;
      if (!stores.has(key)) stores.set(key, memoryStore(createQueue(userId, newUuid())));
      return stores.get(key)!;
    },
    imageEnv,
    now: () => now,
    photoDb: db,
    ...extra,
  });
}

const tick = (ms = 20) => act(() => new Promise((r) => setTimeout(r, ms)));

async function open(c = make(), hash = "#/"): Promise<Controller> {
  window.location.hash = hash;
  await c.start();
  render(<App controller={c} locale="en" now={() => now} />);
  await tick();
  return c;
}

const meta = (id: string, item: string, size: number, used: number): PhotoMeta => ({
  id,
  item,
  list: GROCERIES,
  size,
  used,
});
const refuse = async () => {
  throw new DOMException("full", "QuotaExceededError");
};
const encode = async () => {
  throw new Error("no canvas");
};
const ref = (asset: string) => ({ item: `item-${asset}`, project: "p", asset });
const image = async () => new Response(new Uint8Array(1000), { headers: { "content-type": "image/jpeg" } });
const deps = (extra: Partial<PhotosDeps> & { fetchImpl?: ClientOptions["fetchImpl"] } = {}): PhotosDeps => ({
  db,
  client: () => ({ base: "", slug: "home", fetchImpl: extra.fetchImpl ?? image }),
  mayFetch: () => true,
  current: () => true,
  item: () => undefined,
  imageEnv,
  now: () => now,
  ...extra,
});

/** Uploads kept in memory until their item is known to have them. */
const heldUploads = (c: Photos) => [...(c as unknown as { seeds: Map<string, unknown> }).seeds.keys()];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-item="${id}"]`)!;
const thumb = (name: string) => screen.getByRole("button", { name: `${name}: Show photo` });
const shown = (name: string) => thumb(name).querySelector("img") !== null;
const kept = () => [...db.metas.keys()].toSorted();

beforeEach(() => {
  localStorage.clear();
  urls = fakeObjectUrls();
  offline = false;
  corrupt = false;
  now = Date.now();
  db = memoryPhotos();
  snapshots = memorySnapshots();
  stores = new Map();
  api = new FakeApi([
    {
      state: state(CELERY, "on_demand", { needed: true }),
      data: { name: "Celery", list: GROCERIES, photo: PHOTO_A },
    },
    { state: state(LEEK, "units", { quantity: 0 }), data: { name: "Leek", list: BABY, photo: PHOTO_B } },
    { state: state(MILK, "on_demand", { needed: true }), data: { name: "Milk", list: GROCERIES } },
    {
      state: state(OIL, "on_demand", { needed: true }),
      data: { name: "Fish oil", list: SUPPLEMENTS, buy_online: true },
    },
  ]);
});
afterEach(() => {
  cleanup();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

describe("rows", () => {
  it("an item without a photo gets no extra class or element in its row", async () => {
    await open();
    expect(row(MILK).className).toBe("row");
    expect([...row(MILK).children].map((e) => e.className)).toEqual(["tick", "name grow", "badge plain"]);
    expect(row(CELERY).className).toBe("row has-photo");
    expect([...row(CELERY).children].map((e) => e.className)).toEqual(["tick", "name grow", "thumb", "badge plain"]);
    expect(row(OIL).className).toBe("row");
  });

  it("the thumbnail opens the photo large and does not tick the row; closing returns to it", async () => {
    const c = await open();
    expect(shown("Celery")).toBe(true);
    thumb("Celery").focus();
    fireEvent.click(thumb("Celery"));
    const dialog = screen.getByRole("dialog", { name: "Celery" });
    const img = (await within(dialog).findByRole("img", { name: "Photo of Celery" })) as HTMLImageElement;
    // The photo, not the thumbnail.
    expect(urls.get(img.getAttribute("src")!)!.size).toBe(api.photoBytes);
    // Not inside the row's <label>, where a tap on it would tick the row.
    expect(dialog.closest("label")).toBeNull();
    expect(c.get().queue.entries).toHaveLength(0);
    expect(api.ops()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb("Celery"));
    expect(screen.getByRole("checkbox", { name: "Celery: bought" })).toBeTruthy();
  });

  it("shopping mode has it too, for rows with and without a stepper, and the tick still works", async () => {
    const c = await open(make(), "#/shop");
    expect(shown("Celery")).toBe(true);
    expect(shown("Leek")).toBe(true);
    expect(row(MILK).className).toBe("row big");
    fireEvent.click(thumb("Leek"));
    expect(screen.getByRole("dialog", { name: "Leek" })).toBeTruthy();
    expect(c.get().queue.entries).toHaveLength(0);
    fireEvent.click(screen.getByRole("checkbox", { name: "Celery: bought" }));
    await waitFor(() => expect(api.ops().map((o) => o.op)).toEqual(["buy"]));
  });

  it("an open photo closes when the screen changes, and when the photo is removed elsewhere", async () => {
    const c = await open();
    fireEvent.click(thumb("Celery"));
    await act(async () => void window.dispatchEvent(new HashChangeEvent("hashchange")));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(thumb("Celery"));
    api.data.get(CELERY)!.photo = null;
    await act(() => c.refresh());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row(CELERY).className).toBe("row");
  });
});

describe("downloads", () => {
  it("only rows on screen download, two at a time", async () => {
    const seen = new Map<Element, (visible: boolean) => void>();
    class FakeObserver {
      constructor(private cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
      observe(el: Element) {
        seen.set(el, (isIntersecting) => this.cb([{ target: el, isIntersecting }]));
      }
      unobserve(el: Element) {
        seen.delete(el);
      }
    }
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver;
    const more = Array.from({ length: 4 }, (_, i) => ({
      state: state(uid(), "on_demand", { needed: true }),
      data: { name: `Herb ${i}`, list: GROCERIES, photo: uid("9") },
    }));
    api = new FakeApi(more);
    let release!: () => void;
    api.photoGate = new Promise<void>((r) => (release = r));
    await open();
    expect(api.photoReads).toHaveLength(0);
    const show = (i: number, visible: boolean) => act(async () => seen.get(thumb(`Herb ${i}`))!(visible));
    await show(0, true);
    await show(1, true);
    await show(2, true);
    await show(3, true);
    expect(api.photoReads).toEqual([more[0]!.data.photo, more[1]!.data.photo]);
    // Scrolled past before its turn: never asked for.
    await show(2, false);
    release();
    await tick();
    expect(api.photoReads).toEqual([more[0]!.data.photo, more[1]!.data.photo, more[3]!.data.photo]);
  });

  it("the next open downloads no photo again", async () => {
    await open();
    expect(api.photoReads.toSorted()).toEqual([PHOTO_A, PHOTO_B].toSorted());
    cleanup();
    api.photoReads = [];
    await open();
    expect(shown("Celery") && shown("Leek")).toBe(true);
    fireEvent.click(thumb("Celery"));
    await screen.findByRole("img", { name: "Photo of Celery" });
    expect(api.photoReads).toHaveLength(0);
  });

  it("a photo this device uploads is kept as it is, not downloaded back", async () => {
    const c = await open();
    api.photoReads = [];
    await act(async () => void (await c.setPhoto(MILK, new File([new Uint8Array(9)], "x.jpg"))));
    await tick();
    expect(shown("Milk")).toBe(true);
    expect(kept()).toContain(c.get().known[MILK]!.data.photo);
    expect(api.photoReads).toHaveLength(0);
  });

  it("a failed download leaves the list working, waits longer each time, and starts afresh with the network", async () => {
    api.data.get(LEEK)!.photo = null;
    api.photoFail = "drop";
    const c = await open();
    expect(c.get().phase).toBe("ready");
    expect(c.get().connection).toBeNull();
    expect(shown("Celery")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Milk: bought" }));
    await waitFor(() => expect(api.ops()).toHaveLength(1));
    await tick();
    expect(api.photoReads).toHaveLength(1);
    // Every refresh (20 s) would be a loop: 30 s, then 60 s.
    now += 20_000;
    await act(() => c.refresh());
    expect(api.photoReads).toHaveLength(1);
    now += 11_000;
    await act(() => c.refresh());
    await tick();
    expect(api.photoReads).toHaveLength(2);
    now += 31_000;
    await act(() => c.refresh());
    await tick();
    expect(api.photoReads).toHaveLength(2);
    api.photoFail = null;
    const detach = c.attach(window);
    await act(async () => void window.dispatchEvent(new Event("online")));
    await tick();
    detach();
    expect(shown("Celery")).toBe(true);
  });

  it("a photo the server refuses is not asked for again ten minutes later", async () => {
    api.data.get(LEEK)!.photo = null;
    api.photoFail = 403;
    const c = await open();
    now += 10 * 60_000;
    await act(() => c.refresh());
    await tick();
    expect(api.photoReads).toHaveLength(1);
    expect(c.get().phase).toBe("ready");
  });

  it("an open photo that cannot be had says so, and appears once the server answers again", async () => {
    api.photoFail = 503;
    const c = await open(make(), `#/item/${CELERY}`);
    expect(await screen.findByText("The photo cannot be shown now.")).toBeTruthy();
    api.photoFail = null;
    now += 31_000;
    await act(() => c.refresh());
    expect(await screen.findByRole("img", { name: "Photo of Celery" })).toBeTruthy();
  });

  it("a device that refuses to store still shows thumbnails", async () => {
    await open(make({ photoDb: { ...memoryPhotos(), put: refuse, claim: refuse } }));
    expect(shown("Celery")).toBe(true);
  });
});

describe("offline", () => {
  it("a photo seen before shows in the list and large, without a request", async () => {
    await open();
    await tick(350); // the snapshot's debounce
    cleanup();
    offline = true;
    api.photoReads = [];
    const c = await open();
    expect(c.get().offlineSince).not.toBeNull();
    expect(shown("Celery")).toBe(true);
    fireEvent.click(thumb("Celery"));
    expect(await screen.findByRole("img", { name: "Photo of Celery" })).toBeTruthy();
    expect(api.photoReads).toHaveLength(0);
  });
});

describe("what stays on the device", () => {
  it("evicts the least recently used until the new one fits, an item's older photo first, or refuses", () => {
    const held = [meta("a", "1", 40, 3), meta("b", "2", 40, 1), meta("c", "3", 20, 2)];
    expect(evict(held, meta("d", "4", 10, 9), 110)).toEqual([]);
    expect(evict(held, meta("d", "4", 20, 9), 110)).toEqual(["b"]);
    expect(evict(held, meta("d", "4", 60, 9), 100)).toEqual(["b", "c"]);
    expect(evict(held, meta("d", "1", 40, 9), 100)).toEqual(["a"]);
    expect(evict(held, meta("a", "1", 40, 9), 100)).toEqual([]);
    expect(evict(held, meta("d", "4", 101, 9), 100)).toBeNull();
  });

  it("never passes the cap, and keeps the photo used last", async () => {
    api.photoBytes = 1000;
    // Room for two photos with their thumbnails.
    const cap = 2 * (1000 + THUMB);
    await open(make({ photoCap: cap }));
    expect(kept()).toEqual([PHOTO_A, PHOTO_B].toSorted());
    cleanup();
    // The one stored first is used again a day later; the other is not on screen (its list is filtered out).
    const [first, second] = [...db.metas.keys()];
    const list = first === PHOTO_A ? GROCERIES : BABY;
    now += 24 * 3_600_000;
    prefs.set("listFilter", list);
    const c = await open(make({ photoCap: cap }));
    await tick(1100); // uses are written once a second at most
    now += 1000;
    api.data.get(MILK)!.list = list;
    api.data.get(MILK)!.photo = PHOTO_C;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toEqual([first, PHOTO_C].toSorted());
    expect(kept()).not.toContain(second);
    expect([...db.metas.values()].reduce((n, m) => n + m.size, 0)).toBeLessThanOrEqual(cap);
  });

  it("a changed photo replaces the old one, a removed one leaves", async () => {
    const c = await open();
    const live = urls.size;
    api.data.get(CELERY)!.photo = PHOTO_C;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toEqual([PHOTO_B, PHOTO_C].toSorted());
    expect(shown("Celery")).toBe(true);
    expect(urls.size).toBe(live);
    api.data.get(CELERY)!.photo = null;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toEqual([PHOTO_B]);
  });

  it("an item deleted here or elsewhere takes its photo along; one merely off the list does not", async () => {
    const c = await open();
    api.server.items.get(LEEK)!.quantity = 5;
    now += 1000;
    await act(() => c.refresh());
    await tick();
    expect(screen.queryByText("Leek")).toBeNull();
    expect(kept()).toContain(PHOTO_B);
    await act(async () => void (await c.deleteItem(CELERY)));
    expect(kept()).toEqual([PHOTO_B]);
    api.data.delete(LEEK);
    now += 1000;
    await act(() => c.loadList(BABY));
    expect(kept()).toEqual([]);
  });

  it("a sign-out seen by the app empties it, a download still running included", async () => {
    const c = await open();
    api.data.get(MILK)!.photo = PHOTO_C;
    let release!: () => void;
    api.photoGate = new Promise<void>((r) => (release = r));
    await act(() => c.refresh());
    expect(api.photoReads).toContain(PHOTO_C);
    api.fail = { status: 401, json: { detail: "no" } };
    await act(() => c.refresh());
    api.fail = null;
    release();
    await tick();
    expect(kept()).toEqual([]);
    expect(urls.size).toBe(0);
  });

  it("a sign-out in the main app empties it: at once with the app open, at the next start with it closed", async () => {
    const c = await open();
    const detach = c.attach(window);
    await act(async () => {
      localStorage.removeItem("plane-shopping:user");
      window.dispatchEvent(
        new StorageEvent("storage", { key: "plane-shopping:user", oldValue: ME.id, newValue: null })
      );
    });
    detach();
    expect(kept()).toEqual([]);
    cleanup();

    await open();
    expect(kept()).toHaveLength(2);
    cleanup();
    localStorage.removeItem("plane-shopping:user");
    offline = true;
    const closed = await open();
    expect(closed.get().phase).toBe("error");
    expect(kept()).toEqual([]);
  });

  it("another workspace, or a 403 for the workspace, empties it", async () => {
    api.workspaces = [
      { slug: "home", name: "Home" },
      { slug: "other", name: "Other" },
    ];
    const c = await open();
    expect(kept()).toHaveLength(2);
    api.data.get(CELERY)!.photo = null;
    api.data.get(LEEK)!.photo = null;
    await act(() => c.switchWorkspace("other"));
    expect(kept()).toEqual([]);
    api.data.get(CELERY)!.photo = PHOTO_A;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toEqual([PHOTO_A]);
    api.fail = { status: 403, json: { error: "forbidden" } };
    await act(() => c.switchWorkspace("home"));
    expect(c.get().phase).toBe("no_access");
    expect(kept()).toEqual([]);
  });

  it("the test store itself refuses another person, as the real one does (E2E)", async () => {
    const photo = new Blob([new Uint8Array(10)]);
    await db.claim("ana:home");
    await db.put("ana:home", meta("a", "1", 20, 1), photo, photo, 1000);
    expect(await db.put("bo:home", meta("b", "2", 20, 1), photo, photo, 1000)).toBe("lost");
    expect(await db.get("bo:home", "a", "full")).toBe("lost");
    expect(await db.get("ana:home", "a", "full")).toBe(photo);
    expect(await db.claim("bo:home")).toEqual([]);
    expect(await db.get("bo:home", "a", "full")).toBeNull();
  });
});

describe("someone else signs in (M1)", () => {
  // The start ends early on each of these, before the photo store is opened for Bo.
  const exits: [string, string, () => void][] = [
    [
      "no workspace",
      "no_workspace",
      () => {
        api.workspaces = [];
        localStorage.removeItem("plane-shopping:slug");
      },
    ],
    ["no lists", "no_inventory", () => (api.visible = [])],
    ["an unreadable queue", "corrupt", () => (corrupt = true)],
    ["a server error", "error", () => (api.listsStatus = 500)],
  ];
  it.each(exits)("the last person's photos go even when the start ends on %s", async (_name, phase, arrange) => {
    await open();
    expect(kept()).toHaveLength(2);
    cleanup();
    api.me = BO;
    stores.clear();
    arrange();
    const c = await open();
    expect(c.get().phase).toBe(phase);
    expect(kept()).toEqual([]);
  });

  it("the same person's stay through a server error", async () => {
    await open();
    cleanup();
    snapshots = memorySnapshots();
    api.listsStatus = 500;
    const c = await open();
    expect(c.get().phase).toBe("error");
    expect(kept()).toHaveLength(2);
  });
});

describe("a photo that is not the item's any more (M2, M3)", () => {
  /** Celery's download is still running: the fake answers late even when aborted, as one that had already arrived. */
  async function running(): Promise<{ c: Controller; release: () => Promise<void> }> {
    api.data.get(LEEK)!.photo = null;
    let done!: () => void;
    api.photoGate = new Promise<void>((r) => (done = r));
    const c = await open();
    expect(api.photoReads).toEqual([PHOTO_A]);
    api.photoGate = null;
    return {
      c,
      release: async () => {
        done();
        await tick();
      },
    };
  }

  it("an item deleted during the download: nothing is stored or shown", async () => {
    const { c, release } = await running();
    // The bytes were already on their way when the item went.
    const fetched = api.data.get(CELERY)!;
    await act(async () => void (await c.deleteItem(CELERY)));
    api.data.set(CELERY, fetched);
    await release();
    expect(kept()).toEqual([]);
    expect(urls.size).toBe(0);
  });

  it("an old download that ends after the newer photo was stored does not evict it", async () => {
    const { c, release } = await running();
    api.data.get(CELERY)!.photo = PHOTO_C;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toEqual([PHOTO_C]);
    api.data.get(CELERY)!.photo = PHOTO_A; // the fake answers the old address with its bytes
    await release();
    expect(kept()).toEqual([PHOTO_C]);
    expect(shown("Celery")).toBe(true);
  });

  it("deleted elsewhere while the app was closed: goes when its list is loaded, the others stay", async () => {
    await open();
    cleanup();
    api.data.delete(LEEK);
    const c = await open();
    expect(kept()).toEqual([PHOTO_A, PHOTO_B].toSorted());
    now += 1000;
    await act(() => c.loadList(GROCERIES));
    expect(kept()).toEqual([PHOTO_A, PHOTO_B].toSorted());
    await act(() => c.loadList(BABY));
    await tick();
    expect(kept()).toEqual([PHOTO_A]);
  });

  it("an item moved to another list keeps its photo when the old list is loaded", async () => {
    const c = await open();
    api.data.get(CELERY)!.list = BABY;
    now += 1000;
    await act(() => c.refresh());
    now += 1000;
    await act(() => c.loadList(GROCERIES));
    await tick();
    expect(kept()).toContain(PHOTO_A);
  });

  it("a list this person cannot see any more: its photos go at the next start", async () => {
    await open();
    cleanup();
    api.visible = [GROCERIES, SUPPLEMENTS];
    await open();
    expect(kept()).toEqual([PHOTO_A]);
  });
});

describe("a photo that was only stale for a moment (N1, N2)", () => {
  it("an upload that a refresh missed: its thumbnail comes with the next refresh, without a download", async () => {
    api.data.get(CELERY)!.photo = null;
    const c = await open();
    api.photoReads = [];
    // The 20 s refresh starts after the confirmation was sent and reads the server before that commits: the newer
    // of the two by its start, so its "no photo" is what the device believes.
    const real = api.fetch;
    api.fetch = async (input, init) => {
      if (init?.method === "PATCH") {
        now += 1;
        await c.refresh();
      }
      return real(input, init);
    };
    await act(async () => void (await c.setPhoto(CELERY, new File([new Uint8Array(9)], "x.jpg"))));
    await tick();
    const asset = api.data.get(CELERY)!.photo!;
    expect(c.get().known[CELERY]!.data.photo).toBeNull();
    expect(kept()).not.toContain(asset);
    now += 1000;
    await act(() => c.refresh());
    await tick();
    expect(kept()).toContain(asset);
    expect(shown("Celery")).toBe(true);
    expect(api.photoReads).toEqual([]);
  });

  const upload = (c: Controller) => c.setPhoto(CELERY, new File([new Uint8Array(9)], "x.jpg"));
  /** Runs once, before the server handles the upload's confirmation (or, with `after`, before its answer arrives). */
  function onConfirm(run: () => unknown, after = false): void {
    const real = api.fetch;
    api.fetch = async (input, init) => {
      if (init?.method !== "PATCH") return real(input, init);
      api.fetch = real;
      if (!after) await run();
      const res = await real(input, init);
      if (after) await run();
      return res;
    };
  }

  it("another phone confirmed at the same moment: our bytes are not stored as its photo, which is downloaded (F1)", async () => {
    const c = await open();
    api.photoReads = [];
    const real = api.fetch;
    api.fetch = async (input, init) => {
      const res = await real(input, init);
      if (init?.method !== "PATCH") return res;
      api.data.get(CELERY)!.photo = PHOTO_C;
      return new Response(JSON.stringify({ ...(await res.json()), photo: PHOTO_C }), {
        headers: { "content-type": "application/json" },
      });
    };
    await act(async () => void (await upload(c)));
    await tick();
    expect(heldUploads(c.photos)).toEqual([]);
    expect(api.photoReads).toEqual([PHOTO_C]);
    expect((await db.get(`${ME.id}:home`, PHOTO_C, "full")) as Blob).toHaveProperty("size", api.photoBytes);
    expect(shown("Celery")).toBe(true);
  });

  it("an upload whose item is then deleted is not held (F2)", async () => {
    const c = await open();
    // Read before the commit: the upload is held, its item seems to have the old photo.
    onConfirm(async () => {
      now += 1;
      await c.refresh();
    });
    await act(async () => void (await upload(c)));
    await tick();
    expect(heldUploads(c.photos)).toHaveLength(1);
    await act(async () => void (await c.deleteItem(CELERY)));
    await tick();
    expect(heldUploads(c.photos)).toEqual([]);
    expect(kept()).toEqual([PHOTO_B]);
  });

  it("a sign-out during the upload: nothing is held (F2)", async () => {
    const c = await open();
    const detach = c.attach(window);
    onConfirm(() => {
      localStorage.removeItem("plane-shopping:user");
      window.dispatchEvent(
        new StorageEvent("storage", { key: "plane-shopping:user", oldValue: ME.id, newValue: null })
      );
    }, true);
    await act(async () => void (await upload(c)));
    await tick();
    detach();
    expect(heldUploads(c.photos)).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it("a held upload goes when an answer asked for after its confirmation names another photo, not before (F2)", async () => {
    const c = await open();
    onConfirm(async () => {
      now += 1;
      await c.refresh();
    });
    await act(async () => void (await upload(c)));
    await tick();
    const ours = api.data.get(CELERY)!.photo!;
    expect(heldUploads(c.photos)).toEqual([ours]);
    // Asked for in the same millisecond: cannot be told from one read before the commit.
    api.data.get(CELERY)!.photo = PHOTO_C;
    await act(() => c.refresh());
    expect(heldUploads(c.photos)).toEqual([ours]);
    now += 1;
    await act(() => c.refresh());
    await tick();
    expect(heldUploads(c.photos)).toEqual([]);
    expect(kept()).toEqual([PHOTO_B, PHOTO_C].toSorted());
  });

  /** One item whose photo and list the test sets, as the server's answers would. */
  function tracked(first: { photo: string | null; list: string } | undefined, extra: Partial<PhotosDeps> = {}) {
    let known = first;
    let requests = 0;
    let gate: Promise<void> | null = null;
    const c = new Photos(
      deps({
        item: (id) => (id === "item-a" ? known : undefined),
        fetchImpl: async () => {
          requests++;
          // A turn of the event loop, as a network has: a request loop then shows as a count, not as a hang.
          await (gate ?? new Promise((r) => setTimeout(r, 0)));
          return image();
        },
        ...extra,
      })
    );
    c.open("ana:home");
    const as = (k: typeof known) =>
      (k ? { "item-a": { data: { photo: k.photo, list: { id: k.list } } } } : {}) as unknown as Parameters<
        Photos["reconcile"]
      >[0];
    return {
      c,
      requests: () => requests,
      hold: (p: Promise<void> | null) => (gate = p),
      answer: (next: typeof known) => {
        c.reconcile(as(known), as(next));
        known = next;
      },
    };
  }

  it("an upload seen as stale when it is to be stored is kept for when its item has it", async () => {
    const t = tracked({ photo: null, list: GROCERIES });
    t.c.seed(ref("a"), new Blob([new Uint8Array(500)]));
    t.answer({ photo: null, list: GROCERIES });
    await tick();
    expect(kept()).toEqual([]);
    t.c.want(ref("a"));
    t.answer({ photo: "a", list: GROCERIES });
    await tick();
    expect(kept()).toEqual(["a"]);
    expect(t.c.thumb("a")).not.toBeNull();
    expect(t.requests()).toBe(0);
  });

  it("an item moved to another list during its download: the thumbnail comes as soon as it is known again", async () => {
    const t = tracked({ photo: "a", list: GROCERIES });
    let done!: () => void;
    t.hold(new Promise((r) => (done = r)));
    t.c.want(ref("a"));
    await tick();
    // Its old list no longer has it, and the to-buy list with the new place has not come yet.
    t.answer(undefined);
    done();
    t.hold(null);
    await tick();
    expect(kept()).toEqual([]);
    t.answer({ photo: "a", list: BABY });
    await tick();
    expect(t.c.thumb("a")).not.toBeNull();
    expect(db.metas.get("a")?.list).toBe(BABY);
    expect(t.requests()).toBe(2);
  });

  it("stopped, and its photo again before the stop is felt: asked for once more at once, not after a wait", async () => {
    const t = tracked({ photo: "a", list: GROCERIES });
    let fail!: (e: Error) => void;
    t.hold(new Promise((_ok, no) => (fail = no)));
    t.c.want(ref("a"));
    await tick();
    t.answer(undefined);
    t.answer({ photo: "a", list: BABY });
    t.hold(null);
    fail(new DOMException("aborted", "AbortError"));
    await tick();
    expect(t.c.thumb("a")).not.toBeNull();
    expect(t.requests()).toBe(2);
  });

  it.each([
    ["gets another photo", { photo: "b", list: GROCERIES }],
    ["is deleted", undefined],
  ])("an item that %s while its thumbnail is made: nothing is stored or shown", async (_name, next) => {
    let made!: () => void;
    const making = new Promise<void>((r) => (made = r));
    const slow: ImageEnv = {
      ...imageEnv,
      encode: async (...args) => {
        await making;
        return imageEnv.encode(...args);
      },
    };
    const t = tracked({ photo: "a", list: GROCERIES }, { imageEnv: slow });
    t.c.want(ref("a"));
    await tick();
    t.answer(next);
    made();
    await tick();
    expect(kept()).toEqual([]);
    expect(t.c.thumb("a")).toBeNull();
    expect(t.requests()).toBe(1);
  });

  it.each([
    ["has another photo", { photo: "b", list: GROCERIES }],
    ["is gone", undefined],
  ])("a thumbnail still on screen whose item %s is not asked for", async (_name, next) => {
    const t = tracked({ photo: "a", list: GROCERIES });
    let done!: () => void;
    t.hold(new Promise((r) => (done = r)));
    t.c.want(ref("a"));
    await tick();
    expect(t.requests()).toBe(1);
    t.answer(next);
    done();
    t.hold(null);
    for (let i = 0; i < 5; i++) {
      now += 2 * 3_600_000;
      t.c.online();
      // oxlint-disable-next-line no-await-in-loop -- one refresh after another
      await tick();
    }
    expect(t.requests()).toBe(1);
    expect(kept()).toEqual([]);
  });

  it("an item moved to a list of another project: the old address's 404 does not hold up the new one", async () => {
    let asked: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      asked.push(String(url).match(/projects\/([^/]+)/)![1]!);
      return asked.at(-1) === "p" ? new Response("{}", { status: 404 }) : image();
    };
    const c = new Photos(deps({ fetchImpl, item: () => ({ photo: "a", list: GROCERIES }) }));
    c.open("ana:home");
    c.want(ref("a"));
    await tick();
    expect(asked).toEqual(["p"]);
    c.unwant("a");
    c.want({ ...ref("a"), project: "p2" });
    await tick();
    expect(asked).toEqual(["p", "p2"]);
    expect(c.thumb("a")).not.toBeNull();
    // Without a move, a photo the server does not have keeps its hour.
    const other = new Photos(deps({ fetchImpl }));
    other.open("ana:home");
    other.want(ref("b"));
    await tick();
    asked = [];
    now += 59 * 60_000;
    other.retry();
    await tick();
    expect(asked).toEqual([]);
    now += 2 * 60_000;
    other.retry();
    await tick();
    expect(asked).toEqual(["p"]);
  });

  it("a list answered without its items deletes nothing", async () => {
    await open();
    cleanup();
    api.data.delete(LEEK);
    const c = await open();
    api.listWithoutItems = true;
    now += 1000;
    await act(() => c.loadList(BABY));
    await tick();
    expect(kept()).toEqual([PHOTO_A, PHOTO_B].toSorted());
  });

  it("an item seen in another list keeps its photo in the next session, when the old list is loaded first", async () => {
    const c = await open();
    api.data.get(CELERY)!.list = BABY;
    now += 1000;
    await act(() => c.refresh());
    await tick();
    expect(db.metas.get(PHOTO_A)?.list).toBe(BABY);
    cleanup();
    // Off the to-buy list, so the next session does not know the item.
    api.server.items.get(CELERY)!.needed = false;
    const next = await open();
    expect(next.get().known[CELERY]).toBeUndefined();
    now += 1000;
    await act(() => next.loadList(GROCERIES));
    await tick();
    expect(kept()).toContain(PHOTO_A);
  });
});

describe("audit L1-L7", () => {
  it("opening and closing a photo does not render the list again", async () => {
    const c = await open();
    let reads = 0;
    // An online-buy row is drawn by the screen itself, not by a memoised row: every render of the list reads it.
    const oil = c.get().known[OIL]!.data;
    const { name } = oil;
    Object.defineProperty(oil, "name", {
      get: () => {
        reads++;
        return name;
      },
    });
    fireEvent.click(thumb("Celery"));
    await tick();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await tick();
    expect(reads).toBe(0);
    // The counter does count: any change of the app's state renders the list.
    act(() => c.showToast("x"));
    expect(reads).toBeGreaterThan(0);
  });

  it("a replaced photo's object URL is let go even when the device stored neither", async () => {
    const c = await open(make({ photoDb: { ...memoryPhotos(), put: async () => null } }));
    expect(urls.size).toBe(2);
    api.data.get(CELERY)!.photo = PHOTO_C;
    await act(() => c.refresh());
    await tick();
    expect(shown("Celery")).toBe(true);
    expect(urls.size).toBe(2);
  });

  it("an upload ends although the photo store never answers", async () => {
    const c = await open(make({ photoDb: { ...memoryPhotos(), claim: () => new Promise(() => {}) } }));
    const saved = c.setPhoto(MILK, new File([new Uint8Array(9)], "x.jpg"));
    let out: unknown = "still busy";
    await act(async () => void (out = await Promise.race([saved, new Promise((r) => setTimeout(r, 200, "busy"))])));
    expect(out).toEqual({ ok: true });
  });

  it("an image no thumbnail can be made from still opens large", async () => {
    const c = new Photos(deps({ imageEnv: { ...imageEnv, encode } }));
    c.open("ana:home");
    const blob = await c.full(ref("a"));
    expect(blob?.size).toBe(1000);
    expect(c.thumb("a")).toBeNull();
    expect(kept()).toEqual([]);
  });

  it("an item this page has not loaded is not taken for deleted", async () => {
    const c = new Photos(deps());
    c.open("ana:home");
    await c.full(ref("a"));
    expect(kept()).toEqual(["a"]);
  });

  it("an item known by now is not taken for deleted by an older answer of its list", async () => {
    const c = new Photos(deps({ item: (id) => (id === "item-a" ? { photo: "a", list: GROCERIES } : undefined) }));
    c.open("ana:home");
    await c.full(ref("a"));
    c.listed(GROCERIES, new Set());
    await tick();
    expect(kept()).toEqual(["a"]);
  });

  it("a store another tab emptied is claimed again, and the photo stored", async () => {
    const c = new Photos(deps());
    c.open("ana:home");
    await c.full(ref("a"));
    await db.clear();
    await c.full(ref("a"));
    expect(kept()).toEqual(["a"]);
  });

  it("it is not claimed again once that person has signed out", async () => {
    let signedIn = true;
    const c = new Photos(deps({ current: () => signedIn }));
    c.open("ana:home");
    await c.full(ref("a"));
    signedIn = false;
    await db.clear();
    expect((await c.full(ref("a")))?.size).toBe(1000);
    expect(kept()).toEqual([]);
  });

  it("two tabs on different workspaces take it from each other once each, then one goes on without", async () => {
    let claims = 0;
    const shared: PhotoDb = {
      ...db,
      claim: (owner) => {
        claims++;
        return db.claim(owner);
      },
    };
    const home = new Photos(deps({ db: shared }));
    const other = new Photos(deps({ db: shared }));
    home.open("ana:home");
    await home.full(ref("h"));
    other.open("ana:other");
    await other.full(ref("o"));
    for (let i = 0; i < 5; i++) {
      // Sequential: the tabs take turns.
      // oxlint-disable no-await-in-loop
      expect((await home.full(ref("h")))?.size).toBe(1000);
      expect((await other.full(ref("o")))?.size).toBe(1000);
      // oxlint-enable no-await-in-loop
    }
    expect(claims).toBe(4);
    expect(kept()).toEqual(["o"]);
  });

  it("a change of owner aborts the running downloads and frees their places", async () => {
    const signals: AbortSignal[] = [];
    let hang = true;
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (!hang) return image();
      signals.push(init!.signal!);
      return new Promise(() => {}); // not even an abort ends it: the place must not depend on that
    };
    const c = new Photos(deps({ fetchImpl }));
    c.open("ana:home");
    for (const a of ["a", "b", "c"]) c.want(ref(a));
    await tick();
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    hang = false;
    c.forget();
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    c.open("ana:home");
    await tick();
    expect(kept()).toEqual(["a", "b", "c"]);
  });
});
