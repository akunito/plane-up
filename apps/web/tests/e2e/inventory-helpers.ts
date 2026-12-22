/**
 * The qa-inv seed as the inventory specs see it, and how they put it back (APLANE-62/63): shared by
 * shopping.spec.ts (the app) and inventory-main.spec.ts (the main app's surfaces), which run against the
 * same seed one after the other.
 */
import { randomUUID } from "node:crypto";
import type { Browser, Page, TestInfo } from "@playwright/test";
import { apiDelete, apiPatch, apiPost, authFile, expect, manifest } from "./helpers";

export const INV = manifest.workspaces["qa-inv"];

export type Item = {
  id: string;
  name: string;
  rev: number;
  mode: string;
  project: { id: string };
  list: { id: string };
  needed: boolean;
  level: string | null;
  quantity: number | null;
  category: string;
  photo?: string | null;
};

/** An item as the server holds it now (suggestions return the full payload). */
export async function item(page: Page, name: string): Promise<Item> {
  const res = await page.request.get(`/api/workspaces/qa-inv/inventory/suggestions/?q=${encodeURIComponent(name)}`);
  expect(res.ok()).toBeTruthy();
  const found = ((await res.json()) as { items: Item[] }).items.find((i) => i.name === name);
  expect(found, `item ${name}`).toBeTruthy();
  return found!;
}

const photoPath = (i: Item) => `/api/workspaces/qa-inv/projects/${i.project.id}/inventory/items/${i.id}/photo/`;
export const photoAddress = (i: Item) => `${photoPath(i)}${i.photo}/`;

/**
 * Gives an item a photo as another phone would: through the API and storage, so the page under test has to download
 * it. The same picture every time (1200 x 1600, a green half and a white half), for the visual baselines. Answers its
 * asset id. Only items whose photo restoreSeed removes (Salt, Detergent).
 */
export async function addPhoto(page: Page, name: "Salt" | "Detergent"): Promise<string> {
  const target = await item(page, name);
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 1600;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, 1200, 1600);
    g.fillStyle = "#3a3";
    g.fillRect(0, 0, 600, 1600);
    return canvas.toDataURL("image/jpeg", 0.8).split(",")[1]!;
  });
  const buffer = Buffer.from(base64, "base64");
  const started = await apiPost(page, photoPath(target), { type: "image/jpeg", size: buffer.length });
  expect(started.ok(), `photo start: ${started.status()}`).toBeTruthy();
  const { asset_id, upload_data } = (await started.json()) as {
    asset_id: string;
    upload_data: { url: string; fields: Record<string, string> };
  };
  const stored = await page.request.post(upload_data.url, {
    multipart: { ...upload_data.fields, file: { name: "photo.jpg", mimeType: "image/jpeg", buffer } },
  });
  expect(stored.ok(), `photo storage: ${stored.status()}`).toBeTruthy();
  const confirmed = await apiPatch(page, `${photoPath(target)}${asset_id}/`, {});
  expect(confirmed.ok(), `photo confirm: ${confirmed.status()}`).toBeTruthy();
  return asset_id;
}

/** What the device keeps of photos (APLANE-84): whose, asset ids, bytes, the ids that have both images stored, and the entries. */
export const keptPhotos = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{
        owner: string | null;
        ids: string[];
        bytes: number;
        blobs: string[];
        metas: { id: string; size: number; list: string; used: number }[];
      }>((resolve) => {
        const nothing = { owner: null, ids: [], bytes: 0, blobs: [], metas: [] };
        const open = indexedDB.open("plane-shopping-photos");
        // Opened before the app made it: never leave an empty database of version 1 behind, the app would keep it.
        open.addEventListener("upgradeneeded", () => open.transaction!.abort());
        open.addEventListener("error", () => resolve(nothing));
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["owner", "meta", "blobs"], "readonly");
          const owner = tx.objectStore("owner").get("owner");
          const all = tx.objectStore("meta").getAll();
          const keys = tx.objectStore("blobs").getAllKeys();
          tx.addEventListener("complete", () => {
            const metas = all.result as { id: string; size: number; list: string; used: number }[];
            const stored = new Set(keys.result.map(String));
            const ids = [...new Set([...stored].map((k) => k.split(":")[0]!))];
            open.result.close();
            resolve({
              owner: (owner.result as string | undefined) ?? null,
              ids: metas.map((m) => m.id),
              metas,
              bytes: metas.reduce((n, m) => n + m.size, 0),
              blobs: ids.filter((id) => stored.has(`${id}:full`) && stored.has(`${id}:thumb`)),
            });
          });
        });
      })
  );

/**
 * Puts photos in the device's store as an earlier visit would have left them, for `owner` ("user:workspace"): what
 * the app then does with them runs through its real IndexedDB code. The app must have opened the store before (it
 * makes the tables). `size` is what the entry claims, not real bytes: the cap goes by it.
 */
export const plantPhotos = (
  page: Page,
  owner: string,
  metas: { id: string; item: string; list: string; size: number; used: number }[]
) =>
  page.evaluate(
    ([who, entries]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("plane-shopping-photos");
        open.addEventListener("error", () => reject(open.error));
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["owner", "meta", "blobs"], "readwrite");
          for (const store of ["owner", "meta", "blobs"]) tx.objectStore(store).clear();
          tx.objectStore("owner").put(who, "owner");
          for (const m of entries) {
            tx.objectStore("meta").put(m, m.id);
            for (const kind of ["full", "thumb"]) tx.objectStore("blobs").put(new Blob(["x"]), `${m.id}:${kind}`);
          }
          tx.addEventListener("complete", () => {
            open.result.close();
            resolve();
          });
          tx.addEventListener("abort", () => reject(tx.error));
        });
      }),
    [owner, metas] as const
  );

/** A server value, polled: a single read can reach the server before the tap was applied. */
export const server = (page: Page, name: string, field: keyof Item) =>
  expect.poll(async () => (await item(page, name))[field], { timeout: 15_000 });

/**
 * Put back what the workflows touch, through the API, whatever the test did or where it stopped: the
 * android project runs after desktop against the same seed (phase 4 audit: a test failing halfway
 * failed every later one).
 */
export async function restoreSeed(page: Page) {
  // Leave the app first: a tap still waiting in it could otherwise land between the reads below and
  // their operations and make them stale (phase 4 re-review).
  await page.goto("about:blank");
  const ops: Record<string, unknown>[] = [];
  const want: [string, { needed?: boolean; quantity?: number; level?: string; pinned?: boolean }][] = [
    ["Milk", { needed: true }],
    ["Salt", { needed: false, pinned: false }],
    // Pinned (APLANE-77): Bread needed, Eggs not.
    ["Bread", { needed: true, pinned: true }],
    ["Eggs", { needed: false, pinned: true }],
    ["Wipes", { quantity: 1 }],
    ["Protein", { quantity: 0 }],
    // Ticked by the offline spec (a buy sets a level item to "ok"); seeded "out".
    ["Detergent", { level: "out" }],
    ["Nappies", { level: "low" }],
  ];
  for (const [name, state] of want) {
    // Sequential: each read gives the revision its own operation names.
    // oxlint-disable-next-line no-await-in-loop
    const now = await item(page, name);
    // The pin goes in a batch of its own and the item is read again: the set_needed below needs the revision the
    // pin produced (both are compare-and-set).
    if (state.pinned !== undefined && (now.mode === "pinned") !== state.pinned) {
      // oxlint-disable-next-line no-await-in-loop -- rare: only after a test stopped half-way
      const pinRes = await apiPost(page, "/api/workspaces/qa-inv/inventory/ops/", {
        ops: [
          {
            v: 1,
            client_op_id: randomUUID(),
            queue_id: null,
            target: now.id,
            op: "pin",
            args: { pinned: state.pinned },
            base_rev: now.rev,
          },
        ],
      });
      // oxlint-disable-next-line no-await-in-loop
      const pinned = ((await pinRes.json()) as { results: { result: string }[] }).results[0];
      expect(pinned?.result, `restoreSeed pin ${name}: ${JSON.stringify(pinned)}`).toBe("applied");
      // oxlint-disable-next-line no-await-in-loop
      Object.assign(now, await item(page, name));
    }
    // Moved by the photo store test (APLANE-84); a test killed by its timeout skips its own `finally`.
    if (name === "Detergent" && now.list.id !== INV!.inventory.lists["Groceries"]) {
      // oxlint-disable-next-line no-await-in-loop -- rare: only after a test stopped half-way
      const moved = await apiPatch(
        page,
        `/api/workspaces/qa-inv/projects/${now.project.id}/inventory/items/${now.id}/`,
        { inventory_list: INV!.inventory.lists["Groceries"] }
      );
      expect(moved.ok(), `restoreSeed move ${name}: ${moved.status()}`).toBeTruthy();
      // oxlint-disable-next-line no-await-in-loop
      Object.assign(now, await item(page, name));
    }
    if (state.needed !== undefined && now.needed !== state.needed)
      ops.push({ target: now.id, op: "set_needed", args: { needed: state.needed }, base_rev: now.rev });
    if (state.quantity !== undefined && now.quantity !== state.quantity)
      ops.push({ target: now.id, op: "recount", args: { quantity: state.quantity }, base_rev: now.rev });
    if (state.level !== undefined && now.level !== state.level)
      ops.push({ target: now.id, op: "set_level", args: { level: state.level }, base_rev: now.rev });
  }
  const list = await (await page.request.get("/api/workspaces/qa-inv/inventory/shopping-list/")).json();
  const seeded = new Set([INV!.inventory.orders.open, INV!.inventory.orders.overdue]);
  for (const o of list.on_the_way as { id: string; item: string }[])
    if (!seeded.has(o.id)) ops.push({ target: o.item, op: "cancel", args: { order_id: o.id } });
  if (ops.length) {
    const res = await apiPost(page, "/api/workspaces/qa-inv/inventory/ops/", {
      ops: ops.map((o) => Object.assign(o, { v: 1, client_op_id: randomUUID(), queue_id: null })),
    });
    // A 200 is not a restore: every operation must have applied (a cancel of an order closed meanwhile
    // is already done, which is fine).
    const results = ((await res.json()) as { results: { result: string; reason?: string }[] }).results;
    for (const r of results)
      expect(r.result === "applied" || r.reason === "already_done", `restoreSeed: ${JSON.stringify(r)}`).toBeTruthy();
  }
  // An item a failed create test left behind is needed, so it would change every later count.
  const leftovers = await (await page.request.get("/api/workspaces/qa-inv/inventory/suggestions/?q=QA%20e2e")).json();
  for (const left of leftovers.items as Item[])
    if (left.name.startsWith("QA e2e "))
      // oxlint-disable-next-line no-await-in-loop -- rarely more than one
      await apiDelete(page, `/api/workspaces/qa-inv/projects/${left.project.id}/inventory/items/${left.id}/`);
  const salt = await item(page, "Salt");
  // The photo tests add one to Salt (shopping app) and Detergent (main app), seeded without. Always, not only
  // when a photo shows: a test stopped by its timeout skips its own cleanup, and the DELETE also clears uploads
  // a failed run left pending, which would otherwise count against the cap.
  await apiDelete(page, `/api/workspaces/qa-inv/projects/${salt.project.id}/inventory/items/${salt.id}/photo/`);
  const detergent = await item(page, "Detergent");
  await apiDelete(
    page,
    `/api/workspaces/qa-inv/projects/${detergent.project.id}/inventory/items/${detergent.id}/photo/`
  );
  if (salt.category !== "Pantry")
    await apiPatch(page, `/api/workspaces/qa-inv/projects/${salt.project.id}/inventory/items/${salt.id}/`, {
      category: "Pantry",
    });
}

export async function contextFor(browser: Browser, info: TestInfo, user: "qa-inv-ana" | "qa-inv-bo" | "qa-inv-gus") {
  const context = await browser.newContext({ ...info.project.use, storageState: authFile(user) });
  return { context, page: await context.newPage() };
}
