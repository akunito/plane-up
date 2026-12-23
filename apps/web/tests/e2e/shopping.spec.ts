/**
 * The standalone shopping app at /shopping/ (APLANE-62, plan phase 4), against dev seeded with the
 * qa-inv workspace. Online workflows on the desktop and android projects; WebKit (iphone) is not a
 * target of this app (brief: two Android phones on Chromium browsers, plus desktop).
 *
 * Every workflow puts the seeded data back as it found it: the android project runs after the desktop
 * one against the same seed, and so do the visual baselines.
 *
 * Visual baselines (@visual-shopping) live on the runner like every other baseline. A missing one is
 * CREATED and the test passes, logging "BASELINE CREATED": Playwright's default would fail the run that
 * creates it, and a red E2E restores dev, so the first deploy of a new screen could never make its own
 * baseline. Only these screens do this; the existing visual spec keeps Playwright's default. Look at a
 * created baseline before trusting it.
 */
import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import {
  apiDelete,
  apiPatch,
  apiPost,
  authFile,
  expect,
  expectNoHorizontalOverflow,
  SCREENSHOT_STYLE,
  test,
} from "./helpers";
import {
  INV,
  addPhoto,
  contextFor,
  item,
  keptPhotos,
  photoAddress,
  plantPhotos,
  restoreSeed,
  server,
} from "./inventory-helpers";

const items = INV?.inventory.items ?? {};

/** A stored photo of an item no list has. */
const planted = (id: string, list: string, size: number, used: number) => ({
  id,
  item: `item-${id}`,
  list,
  size,
  used,
});

const natural = (img: HTMLImageElement) => `${img.naturalWidth}x${img.naturalHeight}`;

/** Open the app and wait until it is ready (the loading, error and signed-out screens carry data-phase). */
async function open(page: Page, hash = "#/") {
  await page.goto(`/shopping/${hash}`);
  await expect(page.locator('meta[name="plane-shopping-shell"]')).toHaveCount(1);
  await expect(page.locator("[data-phase]")).toHaveCount(0);
}

/** Every tap has been answered: nothing is waiting in the queue. */
async function settled(page: Page) {
  // The queue's real length (the "Waiting to be sent" line shows only after 2 s, so its absence proves nothing).
  // Screens without the status line (the item sheet) have no counter: there only the text check applies.
  const counter = page.locator("[data-waiting]");
  if ((await counter.count()) > 0)
    await expect(counter.first()).toHaveAttribute("data-waiting", "0", { timeout: 15_000 });
  await expect(page.getByText(/Waiting to be sent/)).toHaveCount(0);
}

async function recount(page: Page, name: string, from: number, to: number) {
  await open(page, "#/inventory");
  await page.getByRole("button", { name: `${name}: type the count, now ${from}` }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("At home").fill(String(to));
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: `${name}: type the count, now ${to}` })).toBeVisible();
  await settled(page);
}

const orderButton = (page: Page) => page.getByRole("button", { name: "Protein: Mark ordered" });
const openDialog = (page: Page) => page.getByRole("dialog");

test.describe("shopping app @shopping", () => {
  test.skip(!INV, "the image under test has no shopping app (seed-qa.sh decides from the image tag)");
  test.use({ storageState: authFile("qa-inv-ana") });
  test.skip(
    ({ browserName }) => browserName === "webkit",
    "Chromium only: the app's devices are Android phones and desktop"
  );
  test.afterEach(async ({ page }) => restoreSeed(page));

  test("the to-buy list: rows, counter with the needed pinned row, On the way with the overdue order", async ({
    page,
  }) => {
    await open(page);
    // The sentence is for screen readers; the bar shows the number beside a cart (APLANE-73). Since APLANE-77 a
    // pinned item is on the list only when needed, and then it counts: Bread yes, Eggs (not needed) no.
    await expect(page.getByText("7 missing", { exact: true })).toHaveClass(/\bvisually-hidden\b/);
    await expect(page.locator(".topbar .count")).toHaveText(["7"]);
    await Promise.all(
      ["Milk", "Detergent", "Wipes", "Nappies", "Mulch", "Bread"].map((name) =>
        expect(page.getByRole("checkbox", { name: `${name}: bought` })).toBeVisible()
      )
    );
    await expect(page.getByRole("checkbox", { name: "Salt: bought" })).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: "Eggs: bought" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Protein: Mark ordered" })).toBeVisible();
    const onTheWay = page.getByRole("region", { name: "On the way · 2" });
    await expect(onTheWay.getByText("Overdue")).toHaveCount(1);
    await expect(onTheWay.getByText("Magnesium")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test("APLANE-77: pinned items are gathered at the top, stay in their list, and are marked needed like any other", async ({
    page,
  }) => {
    await open(page, `#/inventory/${INV!.inventory.lists["Groceries"]}`);
    const pinnedSection = page.getByRole("region", { name: "Pinned" });
    const groceries = page.getByRole("region", { name: "Groceries" });
    const names = groceries.locator(".row .name");
    // Bread and Eggs are pinned: at the top, and again in Groceries, which is alphabetical (owner, 2026-11-26).
    await expect(pinnedSection.locator(".row .name")).toHaveText(["Bread", "Eggs"]);
    const before = await names.allTextContents();
    // es2022 lib (L0-02 typecheck): no toSorted.
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a copy
    expect(before).toEqual([...before].sort((a, b) => a.localeCompare(b)));
    await expect(groceries.getByRole("button", { name: "Eggs: unpin" })).toHaveAttribute("aria-pressed", "true");
    const needed = groceries.getByRole("button", { name: "Eggs: needed" });
    await expect(needed).toHaveAttribute("aria-pressed", "false");
    await needed.click();
    await server(page, "Eggs", "needed").toBe(true);
    await open(page);
    await expect(page.getByRole("checkbox", { name: "Eggs: bought" })).toBeVisible();
    await expect(page.locator(".topbar .count")).toHaveText(["8"]);
    // Unpinning keeps it needed, takes it out of the Pinned section, and leaves its Groceries row where it was.
    await open(page, `#/inventory/${INV!.inventory.lists["Groceries"]}`);
    await groceries.getByRole("button", { name: "Eggs: unpin" }).click();
    await server(page, "Eggs", "needed").toBe(true);
    await expect(pinnedSection.locator(".row .name")).toHaveText(["Bread"]);
    await expect(names).toHaveText(before);
    await expect(groceries.getByRole("button", { name: "Eggs: pin" })).toHaveAttribute("aria-pressed", "false");
    await groceries.getByRole("button", { name: "Eggs: pin" }).click();
    await expect(pinnedSection.locator(".row .name")).toHaveText(["Bread", "Eggs"]);
    await expect(names).toHaveText(before);
    // On the screen too: a short phone, scrolled so Groceries sits under the Pinned section; pinning Salt adds a row
    // above it, and the tapped row stays where it was (the app moves the scroll by the new row's height).
    await page.setViewportSize({ width: 360, height: 520 });
    // Every list, so Salt is not the last row: at the very end of the scroll a box growing back (the status line
    // leaving) clamps scrollTop and shifts the rows, which is the browser's doing (5 px on android, 2026-11-26).
    await open(page, "#/inventory");
    // Every list loads on its own when shown: one landing after the measurement below changes what sits above Salt
    // (rows came and went in the 2026-11-26 debug log), which is not the pin's doing.
    await page.waitForLoadState("networkidle");
    await settled(page);
    const salt = groceries.locator(".row", { has: page.getByRole("button", { name: "Salt: pin" }) });
    const scrolled = await page.locator("main.scroll").evaluate((m) => {
      m.scrollTop = 120;
      return m.scrollTop;
    });
    expect(scrolled, "main must scroll at this size, or the check below proves nothing").toBeGreaterThan(40);
    // Fully in view first: Playwright scrolls a partly hidden target into view before clicking, and that scroll is
    // not the app's to undo.
    // Centred in the list: near an edge Playwright's click scrolls the target again, after `top` is read (the 2026-11-26
    // failures: +130 px of Playwright's own scroll on top of the anchor's correct +56). A real tap on the Realme kept
    // the row to the pixel (st 440 → 496, row 402 → 402).
    await salt.evaluate((el) => el.scrollIntoView({ block: "center" }));
    expect(await page.locator("main.scroll").evaluate((m) => m.scrollTop)).toBeGreaterThan(40);
    const top = (await salt.boundingBox())!.y;
    // What the page looked like, kept in the failure message (the 2026-11-26 failures needed a debug run each).
    const layout = () =>
      page.locator("main.scroll").evaluate((m) => ({
        scrollTop: Math.round(m.scrollTop),
        mainTop: Math.round(m.getBoundingClientRect().top),
        sections: Array.from(m.children).map(
          (c) => `${c.getAttribute("aria-label")}:${Math.round(c.getBoundingClientRect().height)}`
        ),
      }));
    const layoutBefore = JSON.stringify(await layout());
    await salt.getByRole("button", { name: "Salt: pin" }).click();
    await expect(pinnedSection.locator(".row .name")).toHaveText(["Bread", "Eggs", "Salt"]);
    const pinnedSalt = groceries.locator(".row", { has: page.getByRole("button", { name: "Salt: unpin" }) });
    // Answered first: while the tap waits, the queue's status line sits above the list and shifts it ~16 px (flaked
    // once on desktop, 2026-11-26), which is not the pin's doing.
    await settled(page);
    const layoutAfter = JSON.stringify(await layout());
    expect(
      Math.abs((await pinnedSalt.boundingBox())!.y - top),
      `before ${layoutBefore} after ${layoutAfter}`
    ).toBeLessThanOrEqual(1);
    await pinnedSalt.getByRole("button", { name: "Salt: unpin" }).click();
    await expect(pinnedSection.locator(".row .name")).toHaveText(["Bread", "Eggs"]);
  });

  test("a tick buys at once, sits under Done, and Undo reverts it on the server", async ({ page }) => {
    await open(page);
    await page.getByRole("checkbox", { name: "Milk: bought" }).click();
    await expect(page.getByRole("region", { name: "Done · 1" })).toBeVisible();
    await settled(page);
    await server(page, "Milk", "needed").toBe(false);
    await page.getByRole("button", { name: "Undo" }).click();
    // The undo is queued once the row is back on the list; only then is "nothing waiting" meaningful.
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    await settled(page);
    await server(page, "Milk", "needed").toBe(true);
  });

  test("shopping mode: no online items, a stepper on units rows, untick from Done, finish", async ({ page }) => {
    await open(page, "#/shop");
    await expect(page.getByText(/Ordered online, not shown here: Protein/)).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Protein: bought" })).toHaveCount(0);
    // Wipes: 1 at home, restock to 4 → buys 3; one more → 4.
    await page.getByRole("button", { name: "Wipes: one more" }).click();
    await page.getByRole("checkbox", { name: "Wipes: bought" }).click();
    await expect(page.getByRole("checkbox", { name: "Wipes: not bought after all" })).toBeVisible();
    await settled(page);
    await server(page, "Wipes", "quantity").toBe(5);
    await page.getByRole("checkbox", { name: "Wipes: not bought after all" }).click();
    await expect(page.getByRole("checkbox", { name: "Wipes: bought" })).toBeVisible();
    await settled(page);
    await server(page, "Wipes", "quantity").toBe(1);
    await page.getByRole("link", { name: "Finish shopping" }).click();
    await expect(page).toHaveURL(/\/shopping\/#\/$/);
  });

  test("quick capture: one tap by mode, and create into a list", async ({ page }) => {
    await open(page, "#/capture");
    await page.getByRole("searchbox", { name: "Search or add an item" }).fill("sal");
    const needed = page.getByRole("button", { name: "Salt: needed" });
    await expect(needed).toHaveAttribute("aria-pressed", "false");
    await needed.click();
    await expect(needed).toHaveAttribute("aria-pressed", "true");
    await settled(page);
    await server(page, "Salt", "needed").toBe(true);
    await needed.click();
    await expect(needed).toHaveAttribute("aria-pressed", "false");
    await settled(page);
    await server(page, "Salt", "needed").toBe(false);

    const name = `QA e2e ${Date.now()}`;
    await page.getByRole("searchbox").fill(name);
    await page.getByRole("group", { name: "in list" }).getByRole("button", { name: "Groceries" }).click();
    await page.getByRole("button", { name: `Create “${name}” and add it to the shopping list` }).click();
    await expect(page.getByText(`${name}: added to the shopping list.`)).toBeVisible();
    const created = await item(page, name);
    expect(created.needed).toBe(true);
    await apiDelete(page, `/api/workspaces/qa-inv/projects/${INV!.projects.HOME.id}/inventory/items/${created.id}/`);
  });

  test("APLANE-81: an item is deleted from its sheet after a confirmation", async ({ page }) => {
    const name = `QA e2e delete ${Date.now()}`;
    const res = await apiPost(
      page,
      `/api/workspaces/qa-inv/projects/${INV!.projects.HOME.id}/inventory/lists/${INV!.inventory.lists["Groceries"]}/items/`,
      { name }
    );
    const { id } = (await res.json()) as { id: string };
    await open(page, `#/item/${id}`);
    await page.getByRole("button", { name: "Delete item" }).click();
    await page
      .getByRole("dialog", { name: `Delete “${name}”?` })
      .getByRole("button", { name: "Delete" })
      .click();
    await expect(page.getByText(`${name}: deleted.`)).toBeVisible();
    await expect(page).toHaveURL(/#\/inventory$/);
    // APLANE-90: the inventory took the dialog's entry, so one Back is the item's own screen, not a dead copy of it.
    expect(await page.evaluate(() => history.state?.planeNav ?? false)).toBe(false);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`#/item/${id}$`));
    expect(await page.evaluate(() => history.state?.planeNav ?? false)).toBe(false);
    const left = await (
      await page.request.get(`/api/workspaces/qa-inv/inventory/suggestions/?q=${encodeURIComponent(name)}`)
    ).json();
    expect((left.items as { name: string }[]).some((i) => i.name === name)).toBe(false);
  });

  test("inventory: who can see each list, and a typed recount", async ({ page }) => {
    await open(page, "#/inventory");
    await expect(page.getByRole("region", { name: "Supplements" }).getByText(/project Mine · only you/)).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Groceries" }).getByText(/project Home · with qa-inv-bo/)
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "Garden" }).getByText(/public project/)).toBeVisible();
    await recount(page, "Wipes", 1, 5);
    await server(page, "Wipes", "quantity").toBe(5);
    await recount(page, "Wipes", 5, 1);
  });

  test("orders: mark ordered, cancel, order again, a partial arrival", async ({ page }) => {
    await open(page);
    const order = async () => {
      await page.getByRole("button", { name: "Protein: Mark ordered" }).click();
      const dialog = page.getByRole("dialog", { name: "Mark Protein as ordered" });
      await expect(dialog.getByLabel("Quantity")).toHaveValue("3");
      await dialog.getByRole("button", { name: "Mark ordered" }).click();
      await expect(page.getByRole("region", { name: "On the way · 3" })).toBeVisible();
      await settled(page);
    };
    await order();
    // An order action has no undo (brief): the toast offers none.
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await page.getByRole("button", { name: "Protein: the order arrived" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Protein: Cancel order" }).click();
    await expect(page.getByRole("region", { name: "On the way · 2" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Protein: Mark ordered" })).toBeVisible();
    await settled(page);

    await order();
    await page.getByRole("button", { name: "Protein: the order arrived" }).click();
    const arrival = page.getByRole("dialog");
    await arrival.getByLabel("Quantity received").fill("1");
    await arrival.getByRole("button", { name: "Arrived" }).click();
    await expect(page.getByRole("region", { name: "On the way · 2" })).toBeVisible();
    await settled(page);
    await server(page, "Protein", "quantity").toBe(1);
    await expect(page.getByRole("region", { name: "On the way · 2" })).toBeVisible();
    await recount(page, "Protein", 1, 0);
  });

  test("item sheet: data saves online when the field is left; history shows applied steps", async ({ page }) => {
    await open(page, `#/item/${items.Salt}`);
    await expect(page.getByRole("heading", { level: 1, name: "Salt" })).toBeVisible();
    // Earlier workflows toggle Salt too, so the history holds several such steps.
    await expect(page.getByText(/took it off the list/).first()).toBeVisible();
    const category = page.getByLabel("Category / aisle");
    await expect(category).toHaveValue("Pantry");
    await category.fill("Spices");
    await category.press("Enter");
    await server(page, "Salt", "category").toBe("Spices");
    await category.fill("Pantry");
    await category.press("Enter");
    await server(page, "Salt", "category").toBe("Pantry");
  });

  test("item photo: a phone-sized photo is shrunk, stored, shown, and removed (APLANE-66)", async ({
    page,
    browser,
  }, info) => {
    await open(page, `#/item/${items.Salt}`);
    // A touch screen gets the camera as its own button (Android's photo picker has none): the phone project
    // uploads through it, the desktop through the single file button.
    const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
    // Pinned to the project: if touch emulation stopped matching, the phone would quietly test the desktop path.
    expect(touch).toBe(info.project.name === "android");
    const input = page.getByLabel(touch ? "Salt: Take photo" : "Salt: Add photo");
    await expect(input).toHaveCount(1);
    if (touch) {
      await expect(input).toHaveAttribute("capture", "environment");
      await expect(page.getByLabel("Salt: Gallery")).toHaveCount(1);
    }
    // A real JPEG larger than the 1600 px the app shrinks to, made by the browser itself, with an EXIF block
    // spliced in the way a phone writes one: orientation 6 (stored landscape, shown portrait). The stored
    // photo must come out upright (1200 × 1600) and without the EXIF block (phase 8 audit: both were assumed).
    await input.evaluate(async (el: HTMLInputElement) => {
      const canvas = document.createElement("canvas");
      canvas.width = 2400;
      canvas.height = 1800;
      const g = canvas.getContext("2d")!;
      const grad = g.createLinearGradient(0, 0, 2400, 1800);
      grad.addColorStop(0, "#c33");
      grad.addColorStop(1, "#33c");
      g.fillStyle = grad;
      g.fillRect(0, 0, 2400, 1800);
      const blob: Blob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b!), "image/jpeg", 0.95));
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      // APP1 "Exif\0\0" + little-endian TIFF, IFD0 with one entry: 0x0112 Orientation, SHORT, 1, value 6.
      const tiff = [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];
      const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
      const app1 = [0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload];
      const withExif = new Uint8Array(jpeg.length + app1.length);
      withExif.set(jpeg.subarray(0, 2));
      withExif.set(app1, 2);
      withExif.set(jpeg.subarray(2), 2 + app1.length);
      const files = new DataTransfer();
      files.items.add(new File([withExif], "IMG_20261121_090000.jpg", { type: "image/jpeg" }));
      el.files = files.files;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const photo = page.getByRole("img", { name: "Photo of Salt" });
    await expect(photo).toBeVisible({ timeout: 20_000 });
    // Shrunk and upright: the copy this device kept of what it uploaded (APLANE-84); the stored one is read below.
    await expect
      .poll(
        () =>
          photo.evaluate((img: HTMLImageElement) => (img.complete ? `${img.naturalWidth}x${img.naturalHeight}` : "")),
        { timeout: 15_000 }
      )
      .toBe("1200x1600");
    await expect(page.getByText("Saved.")).toBeVisible();
    await server(page, "Salt", "photo").toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    // A workspace guest cannot read it, not even with its address.
    const src = photoAddress(await item(page, "Salt"));
    // The stored bytes, through the same redirect: no EXIF block left.
    const stored = await (await page.request.get(src)).body();
    expect(stored.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(stored.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
    const gus = await contextFor(browser, info, "qa-inv-gus");
    try {
      expect((await gus.page.request.get(src, { maxRedirects: 0 })).status()).toBe(403);
    } finally {
      await gus.context.close();
    }
    await page.getByRole("button", { name: "Salt: Remove photo" }).click();
    await expect(photo).toHaveCount(0);
    await server(page, "Salt", "photo").toBeNull();
  });

  test("APLANE-84: a photo shows in the row, opens large without ticking it, and is downloaded once", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const asset = await addPhoto(page, "Detergent");
    let reads = 0;
    page.on("request", (q) => {
      if (/\/photo\/[0-9a-f-]{36}\/$/.test(new URL(q.url()).pathname)) reads++;
    });
    await open(page);
    const thumb = page.getByRole("button", { name: "Detergent: Show photo" });
    // The thumbnail made on the device, not the photo itself.
    await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => thumb.locator("img").evaluate(natural)).toBe("144x192");
    const box = (await thumb.boundingBox())!;
    expect(Math.min(box.width, box.height), "tap target").toBeGreaterThanOrEqual(44);
    await expect.poll(async () => (await keptPhotos(page)).ids).toEqual([asset]);
    expect(reads).toBe(1);

    await thumb.click();
    const dialog = page.getByRole("dialog", { name: "Detergent" });
    const large = dialog.getByRole("img", { name: "Photo of Detergent" });
    await expect(large).toBeVisible();
    await expect.poll(() => large.evaluate(natural)).toBe("1200x1600");
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
    await settled(page);
    await expect(page.getByRole("checkbox", { name: "Detergent: bought" })).toBeVisible();
    expect((await item(page, "Detergent")).level).toBe("out");

    await open(page, "#/shop");
    await expect(thumb.locator("img")).toBeVisible();
    await page.reload();
    await expect(thumb.locator("img")).toBeVisible();
    expect(reads, "a kept photo was downloaded again").toBe(1);

    // Removed on another phone: gone from the row and from the device at the next refresh.
    const now = await item(page, "Detergent");
    await apiDelete(page, photoAddress(now).replace(`${asset}/`, ""));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(thumb).toHaveCount(0);
    await expect.poll(async () => (await keptPhotos(page)).ids).toEqual([]);
  });

  test("APLANE-84: the device's photo store: someone else's go, the cap evicts the oldest, a deleted item's go, uses and moves are written", async ({
    page,
  }) => {
    const asset = await addPhoto(page, "Detergent");
    const detergent = await item(page, "Detergent");
    await open(page);
    const thumb = page.getByRole("button", { name: "Detergent: Show photo" });
    await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await keptPhotos(page)).blobs).toEqual([asset]);
    const mine = (await keptPhotos(page)).owner!;
    const [old, newer, theirs] = ["old", "newer", "theirs"].map((n) => `00000000-qa-${n}`) as [string, string, string];
    const list = INV!.inventory.lists["Groceries"]!;
    const MB = 1024 * 1024;

    // Someone else's: cleared when this person's app opens the store.
    await plantPhotos(page, "someone-else:qa-inv", [planted(theirs, list, 1000, Date.now())]);
    await page.reload();
    await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await keptPhotos(page)).ids).toEqual([asset]);
    expect(await keptPhotos(page)).toMatchObject({ owner: mine, blobs: [asset] });

    // Full to the last byte: the photo now downloaded evicts the one used longest ago, and only that one.
    await plantPhotos(page, mine, [planted(newer, list, 25 * MB, 2), planted(old, list, 25 * MB, 1)]);
    await page.reload();
    await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => new Set((await keptPhotos(page)).ids)).toEqual(new Set([asset, newer]));
    const full = await keptPhotos(page);
    expect(new Set(full.blobs)).toEqual(new Set([asset, newer]));
    expect(full.bytes).toBeLessThanOrEqual(50 * MB);

    // An item its list no longer has (deleted while the app was closed): dropped once the list is loaded.
    await open(page, `#/inventory/${list}`);
    await expect.poll(async () => (await keptPhotos(page)).ids).toEqual([asset]);
    expect((await keptPhotos(page)).blobs).toEqual([asset]);

    // Looked at long after its last use: the use is written.
    const entryNow = async () => (await keptPhotos(page)).metas.find((m) => m.id === asset);
    const stored = { ...planted(asset, list, 1000, 2), item: detergent.id };
    await plantPhotos(page, mine, [stored]);
    await open(page);
    await page.reload();
    await expect.poll(async () => (await entryNow())?.used ?? 0).toBeGreaterThan(Date.now() - 60_000);
    expect(await entryNow()).toMatchObject({ list, size: 1000 });

    // Its item moved to another list of the same project, on another phone: the new list is written.
    const lists = (await (await page.request.get("/api/workspaces/qa-inv/inventory/lists/")).json()) as {
      lists: { id: string; project: string }[];
    };
    const other = lists.lists.find((l) => l.project === detergent.project.id && l.id !== list)!.id;
    const move = (to: string) =>
      apiPatch(page, `/api/workspaces/qa-inv/projects/${detergent.project.id}/inventory/items/${detergent.id}/`, {
        inventory_list: to,
      });
    const refreshed = async () => {
      const answer = page.waitForResponse((r) => r.url().endsWith("/inventory/shopping-list/"));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await answer;
    };
    try {
      await move(other);
      await refreshed();
      await expect.poll(async () => (await entryNow())?.list).toBe(other);
      expect((await entryNow())!.used).toBeGreaterThan(2);

      // The same update while the store is someone else's changes nothing in it.
      await plantPhotos(page, "someone-else:qa-inv", [{ ...stored, list: other }]);
      await move(list);
      await refreshed();
      // Nothing to wait for when nothing must happen: the update above took far less than this.
      await page.waitForTimeout(1000);
      const untouched = await keptPhotos(page);
      expect(untouched.owner).toBe("someone-else:qa-inv");
      expect(untouched.metas).toEqual([{ ...stored, list: other }]);
    } finally {
      await move(list);
    }
  });

  test("APLANE-84: at 100, 130 and 200 % text a row with a photo leaves its name room", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await addPhoto(page, "Detergent");
    await open(page);
    await expect(page.getByRole("button", { name: "Detergent: Show photo" }).locator("img")).toBeVisible({
      timeout: 20_000,
    });
    const measured = await page.evaluate(async () => {
      const root = document.documentElement;
      const scale = parseFloat(getComputedStyle(root).getPropertyValue("--font-scale")) || 1;
      const row = document.querySelector('input[aria-label="Detergent: bought"]')!.closest<HTMLElement>("label.row")!;
      const name = row.querySelector<HTMLElement>(":scope > .name")!;
      name.firstChild!.textContent = "Detergente para lavadora / Płyn do prania";
      // Inside the page function: evaluate() cannot reach this file's scope.
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const lines = (el: Element) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size;
      };
      const out: Record<string, { lines: number; name: number; thumb: number; sideways: number }> = {};
      for (const k of [1, 1.3, 2]) {
        root.style.setProperty("--font-scale", String(scale * k));
        // oxlint-disable-next-line no-await-in-loop -- each scale is measured after the previous one is replaced
        await new Promise((r) => setTimeout(r, 200));
        out[String(k)] = {
          lines: lines(name),
          name: name.getBoundingClientRect().width,
          thumb: row.querySelector(".thumb img")!.getBoundingClientRect().height,
          sideways: row.scrollWidth - row.clientWidth,
        };
      }
      return { out, scale };
    });
    for (const [k, m] of Object.entries(measured.out)) {
      const seen = `at ${k}: ${JSON.stringify(m)}`;
      // Measured 2 to 3 at every scale, with every badge; a name squeezed as before APLANE-85 takes 5 or more.
      expect(m.lines, seen).toBeLessThanOrEqual(4);
      // S34's floor is 60 px for 15 px letters, whatever the text size; here 100 px, growing with the text.
      expect(m.name, seen).toBeGreaterThan(100 * measured.scale * Number(k));
      expect(m.thumb, seen).toBe(38);
      expect(m.sideways, seen).toBeLessThanOrEqual(1);
    }
  });

  test("two people: one flags it needed, the other sees it on the next refresh; lists stay private", async ({
    browser,
  }, info) => {
    const ana = await contextFor(browser, info, "qa-inv-ana");
    const bo = await contextFor(browser, info, "qa-inv-bo");
    await open(ana.page);
    await expect(ana.page.getByRole("checkbox", { name: "Salt: bought" })).toHaveCount(0);
    await open(bo.page, "#/capture");
    await bo.page.getByRole("searchbox").fill("salt");
    await bo.page.getByRole("button", { name: "Salt: needed" }).click();
    await expect(bo.page.getByRole("button", { name: "Salt: needed" })).toHaveAttribute("aria-pressed", "true");
    await server(bo.page, "Salt", "needed").toBe(true);
    // Polling on focus (brief): the other phone coming back to the app.
    await ana.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(ana.page.getByRole("checkbox", { name: "Salt: bought" })).toBeVisible();
    // Bo is in Home only: he never sees ana's secret or public single-member projects.
    await open(bo.page, "#/inventory");
    const chips = bo.page.getByRole("navigation", { name: "List" });
    await expect(chips.getByRole("link", { name: "Groceries" })).toBeVisible();
    await expect(chips.getByRole("link", { name: "Supplements" })).toHaveCount(0);
    await expect(chips.getByRole("link", { name: "Garden" })).toHaveCount(0);
    await open(bo.page, "#/capture");
    await bo.page.getByRole("searchbox").fill("salt");
    await bo.page.getByRole("button", { name: "Salt: needed" }).click();
    await expect(bo.page.getByRole("button", { name: "Salt: needed" })).toHaveAttribute("aria-pressed", "false");
    await server(bo.page, "Salt", "needed").toBe(false);
    await ana.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(ana.page.getByRole("checkbox", { name: "Salt: bought" })).toHaveCount(0);
    await ana.context.close();
    await bo.context.close();
  });

  test("S34: with text at 130 % and 200 % on a 360 px phone, no row squeezes, covers or pushes out", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto("/shopping/");
    await expect(page.getByRole("checkbox", { name: "Nappies: bought" })).toBeVisible();
    const { out: result, scale: fontScale } = await page.evaluate(async () => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      // Android's font scale multiplies every font size. Since APLANE-78 the app's sizes are calc(px × --font-scale)
      // except the 16px inputs: the variable and the px rules are scaled (scaling elements instead compounds through
      // nesting). Original values read once.
      const root = document.documentElement;
      const scale = parseFloat(getComputedStyle(root).getPropertyValue("--font-scale")) || 1;
      const base: [CSSStyleRule, number][] = [];
      // Inside evaluate: it runs in the page, so it cannot move out.
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const walk = (rules: CSSRuleList) => {
        for (const r of Array.from(rules)) {
          if ("cssRules" in r) walk((r as CSSGroupingRule).cssRules);
          const style = (r as CSSStyleRule).style;
          if (style?.fontSize?.endsWith("px")) base.push([r as CSSStyleRule, parseFloat(style.fontSize)]);
        }
      };
      for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
      // The worst rows the seed lacks, each with a long name (measured on the Realme before APLANE-85: the list name
      // covered the item name by 40 px at 130 % and the badge left the row at 200 %). APLANE-85: a row carries no
      // list name unless its item name repeats in another list (ToBuy.tsx listLabelled, unit-tested), so three
      // shapes are measured: a plain row (Nappies: badge), a pinned row (Bread: pin icon + badge), and the same
      // pinned row in its repeated-name shape (list name + icon + badge, the DOM listLabelled renders, built here
      // because the seed has no repeated name in the shopping view).
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const rowFor = (item: string) =>
        Array.from(document.querySelectorAll("input[type=checkbox]"))
          .find((b) => new RegExp(`^${item}:`).test(b.getAttribute("aria-label") ?? ""))!
          .closest("label.row")!;
      const plain = rowFor("Nappies");
      const pinned = rowFor("Bread");
      for (const r of [plain, pinned])
        r.querySelector(":scope > .name")!.firstChild!.textContent = "Washing-up liquid concentrate lemon";
      if (plain.querySelector(":scope > .sub")) throw new Error("APLANE-85: a unique-name row still has a list label");
      const icon = pinned.querySelector(":scope > .sub.inline.icon-only");
      if (!icon?.querySelector('[role="img"][aria-label="Pinned"]') || /Pinned/.test(icon.textContent ?? ""))
        throw new Error("APLANE-85: a pinned row should show the named pin icon and no 'Pinned' word");
      const badge = plain.querySelector(":scope > .badge")!;
      type Shape = { name: number; overlap: number };
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const shape = (row: Element): Shape => {
        const nr = row.querySelector(":scope > .name")!.getBoundingClientRect();
        let overlap = 0;
        for (const part of Array.from(row.querySelectorAll(":scope > .sub, :scope > .badge"))) {
          const range = document.createRange();
          range.selectNodeContents(part);
          for (const rect of Array.from(range.getClientRects()))
            if (
              rect.width &&
              rect.left < nr.right - 1 &&
              rect.right > nr.left &&
              rect.top < nr.bottom &&
              rect.bottom > nr.top
            )
              overlap = Math.max(overlap, nr.right - rect.left);
        }
        return { name: Math.round(nr.width), overlap: Math.round(overlap) };
      };
      const out: Record<
        string,
        { shapes: Record<string, Shape>; out: number; sideways: number; edge: number; badgeShort: number }
      > = {};
      const measure = async (withList: boolean) => {
        for (const k of [1, 1.3, 2]) {
          for (const [r, px] of base) r.style.fontSize = `${px * k}px`;
          root.style.setProperty("--font-scale", String(scale * k));
          // Sequential on purpose: each scale is measured after the previous one is replaced.
          // oxlint-disable-next-line no-await-in-loop
          await wait(200);
          const labelled = Array.from(document.querySelectorAll("label.row"));
          const rows = Array.from(document.querySelectorAll(".row"));
          out[`${withList ? "list" : "bare"}@${k}`] = {
            shapes: withList
              ? { "repeated-name pinned": shape(pinned) }
              : { plain: shape(plain), pinned: shape(pinned) },
            out: labelled.filter(
              (x) => x.lastElementChild!.getBoundingClientRect().right > x.getBoundingClientRect().right + 1
            ).length,
            sideways:
              rows.filter((x) => x.scrollWidth > x.clientWidth + 1).length +
              (document.scrollingElement!.scrollWidth > innerWidth ? 1 : 0),
            // At normal size the badge stays on one line: compared by height with a one-line copy, not by rounded
            // widths (a fraction of a pixel less already wraps it, and Math.round hid that).
            badgeShort: (() => {
              const clone = badge.cloneNode(true) as HTMLElement;
              clone.style.cssText = "position:absolute;visibility:hidden;width:max-content;white-space:nowrap";
              plain.append(clone);
              const oneLine = clone.getBoundingClientRect().height;
              clone.remove();
              return badge.getBoundingClientRect().height > oneLine + 1 ? 1 : 0;
            })(),
            // The top bar's counter and the workspace picker stay inside the screen (both widened the page at 200 %).
            edge: Array.from(document.querySelectorAll(".topbar > *, .select.workspace")).filter(
              (e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1
            ).length,
          };
        }
      };
      await measure(false);
      // The repeated-name shape: the longest real list name, before the icon, the floor rules back in force.
      icon.classList.remove("icon-only");
      icon.prepend(document.createTextNode("Botiquín y suplementos / Apteczka i suplementy"));
      await measure(true);
      return { out, scale };
    });
    // The floor was 60 px for 15 px text; it scales with the text (APLANE-78: × 0.9 → 54 px, the same letters).
    const floor = 60 * fontScale;
    expect(result["bare@1"]!.badgeShort, "badge wrapped at 100 %").toBe(0);
    for (const [k, r] of Object.entries(result)) {
      for (const [row, sh] of Object.entries(r.shapes)) {
        expect(sh.name, `${row} row: name width at ${k}`).toBeGreaterThan(floor);
        expect(sh.overlap, `${row} row: icon, list name or badge over the item name at ${k}`).toBe(0);
      }
      expect(r.out, `badges off the row at ${k}`).toBe(0);
      expect(r.sideways, `rows scrolling sideways at ${k}`).toBe(0);
      expect(r.edge, `top bar or workspace picker past the edge at ${k}`).toBe(0);
    }
  });

  test("APLANE-75: every manifest link sends cookies, or Cloudflare Access answers it with the sign-in page", async ({
    page,
  }) => {
    // Dev is not behind Access, so it cannot fail the real way here: this pins the attribute that fixed prod
    // (measured on the Realme 2026-11-27 with Page.getAppManifest).
    await open(page);
    const shopping = await page
      .locator('link[rel="manifest"]')
      .evaluateAll((ls) => ls.map((l) => l.getAttribute("crossorigin")));
    await page.goto("/");
    await expect(page.locator('link[rel="manifest"]').first()).toBeAttached();
    const main = await page
      .locator('link[rel="manifest"]')
      .evaluateAll((ls) => ls.map((l) => l.getAttribute("crossorigin")));
    expect(shopping).toEqual(["use-credentials"]);
    expect(main.length).toBeGreaterThan(0);
    expect(
      main.every((c) => c === "use-credentials"),
      JSON.stringify(main)
    ).toBe(true);
  });

  test("APLANE-76: dev says so — a DEV badge on both apps, and they install as Shopping-dev / Plane-dev", async ({
    page,
  }) => {
    // The suite runs on dev only; prod's side (names unchanged, no badge) is L7's check.
    const names = await Promise.all(
      (
        [
          ["/shopping/manifest.json", "Shopping-dev"],
          ["/manifest.json", "Plane-dev"],
          ["/site.webmanifest.json", "Plane-dev"],
        ] as const
      ).map(async ([url, want]) => {
        const res = await page.request.get(url);
        return { url, status: res.status(), name: ((await res.json()) as { name?: string }).name, want };
      })
    );
    for (const n of names) {
      expect(n.status, n.url).toBe(200);
      expect(n.name, n.url).toBe(n.want);
    }
    await open(page);
    const badge = page.getByTestId("dev-badge");
    await expect(badge).toHaveText("DEV");
    // It never takes a tap: the corner under it still works.
    expect(await badge.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");
    await page.goto("/");
    await expect(page.getByTestId("dev-badge")).toHaveText("DEV");
  });

  test("APLANE-83: a missing file of the app is a 404, not the main app's page", async ({ page }) => {
    const res = await page.request.get("/shopping/assets/index-APLANE83-does-not-exist.js");
    expect(res.status()).toBe(404);
    expect(res.headers()["content-type"] ?? "").not.toContain("text/html");
    // Never cached for a year (Cloudflare would keep the 404 after a rollback); a real file is.
    expect(res.headers()["cache-control"] ?? "").not.toContain("immutable");
    const shell = await (await page.request.get("/shopping/")).text();
    const entry = /\/shopping\/assets\/index-[^"]+\.js/.exec(shell)?.[0];
    expect(entry, "the shell names its script").toBeTruthy();
    const real = await page.request.get(entry!);
    expect(real.status()).toBe(200);
    expect(real.headers()["cache-control"] ?? "").toContain("immutable");
  });

  test("APLANE-83: if the app's script cannot load once, the page reloads itself instead of staying blank", async ({
    browser,
  }, info) => {
    // No worker: the first load goes to the network, where the route below can break it.
    const context = await browser.newContext({
      ...info.project.use,
      storageState: authFile("qa-inv-ana"),
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    let broken = 0;
    await page.route(/\/shopping\/assets\/index-[^/]+\.js$/, async (route) => {
      if (broken++ > 0) return route.continue();
      // What the server answered for a script that no longer exists: the main app's HTML.
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html></html>" });
    });
    await page.goto("/shopping/#/");
    await expect(page.locator("[data-phase]")).toHaveCount(0);
    await expect(page.locator(".toolbar select").first()).toBeVisible();
    expect(broken).toBe(2);
    expect(await page.evaluate(() => sessionStorage.getItem("plane-shopping-reloaded-at"))).not.toBeNull();
    await context.close();
  });

  test("the grouping and the list filter share one line at every width and text size, with the longest names (prod 2026-11-26)", async ({
    page,
  }) => {
    // Prod wrapped them onto two lines with the ES/PL list names; the longest real one is about this long.
    // Sequential on purpose: one viewport at a time.
    for (const width of [320, 360, 412]) {
      // oxlint-disable-next-line no-await-in-loop
      await page.setViewportSize({ width, height: 740 });
      // oxlint-disable-next-line no-await-in-loop
      await open(page);
      // oxlint-disable-next-line no-await-in-loop
      const result = await page.evaluate(async () => {
        // oxlint-disable-next-line unicorn/consistent-function-scoping
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const root = document.documentElement;
        const scale = parseFloat(getComputedStyle(root).getPropertyValue("--font-scale")) || 1;
        const [group, list] = Array.from(document.querySelectorAll<HTMLSelectElement>(".toolbar select"));
        group!.options[group!.selectedIndex]!.text = "Grupuj: Kategoria sklepowa";
        const long = document.createElement("option");
        long.value = "long";
        long.text = "Botiquín y suplementos / Apteczka i suplementy domowe";
        list!.append(long);
        list!.value = "long";
        const out: Record<string, { sameLine: number; overflow: number; outside: number }> = {};
        for (const k of [1, 1.3, 2]) {
          root.style.setProperty("--font-scale", String(scale * k));
          // Sequential on purpose: each size is measured after the previous one is replaced.
          // oxlint-disable-next-line no-await-in-loop
          await wait(150);
          const labels = Array.from(document.querySelectorAll(".toolbar > .select")).map((l) =>
            l.getBoundingClientRect()
          );
          const bar = document.querySelector(".toolbar")!;
          out[String(k)] = {
            sameLine: Math.abs(labels[0]!.top - labels[1]!.top),
            overflow:
              bar.scrollWidth - bar.clientWidth + Math.max(0, document.scrollingElement!.scrollWidth - innerWidth),
            outside:
              labels.filter((r) => r.right > bar.getBoundingClientRect().right + 1).length +
              [group!, list!].filter((sel) => sel.clientWidth < 40).length,
          };
        }
        root.style.removeProperty("--font-scale");
        return out;
      });
      for (const [k, r] of Object.entries(result)) {
        expect(r.sameLine, `${width} px, text ×${k}: the two selects on one line`).toBeLessThanOrEqual(1);
        expect(r.overflow, `${width} px, text ×${k}: nothing scrolls sideways`).toBeLessThanOrEqual(0);
        expect(r.outside, `${width} px, text ×${k}: both inside the bar, neither squeezed to nothing`).toBe(0);
      }
    }
  });

  test("inventory list chips keep their names whole and apart when they do not fit (prod 2026-11-23)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto("/shopping/#/inventory");
    const chips = page.getByRole("navigation", { name: "List" }).locator(".chip");
    await expect(chips.first()).toBeVisible();
    const result = await chips.evaluateAll((els) => {
      // The real HOME lists: longer than the seed's, more than fit on the row.
      const names = ["Supermercado", "Suplementos", "Botiquín y suplementos", "Casa", "Bebé"];
      els.slice(1).forEach((e, i) => (e.textContent = names[i % names.length]!));
      const rects = els.map((e) => e.getBoundingClientRect());
      return {
        cut: els.filter((e) => e.scrollWidth > e.clientWidth + 1).length,
        overlapping: rects.slice(1).filter((r, i) => r.left < rects[i]!.right - 1).length,
      };
    });
    expect(result).toEqual({ cut: 0, overlapping: 0 });
  });

  test("S51: /shopping without the slash lands on the app", async ({ page }) => {
    await page.goto("/shopping");
    await expect(page).toHaveURL(/\/shopping\/(#.*)?$/);
    await expect(page.locator('meta[name="plane-shopping-shell"]')).toHaveCount(1);
  });

  test("S62: the same person on two devices: the tick shows on both, Done only where it was ticked", async ({
    browser,
  }, info) => {
    const phone = await contextFor(browser, info, "qa-inv-ana");
    const desk = await contextFor(browser, info, "qa-inv-ana");
    try {
      await open(phone.page);
      await open(desk.page);
      await phone.page.getByRole("checkbox", { name: "Milk: bought" }).click();
      await settled(phone.page);
      await server(phone.page, "Milk", "needed").toBe(false);
      await expect(phone.page.getByRole("checkbox", { name: "Milk: not bought after all" })).toBeVisible();
      await desk.page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(desk.page.getByRole("checkbox", { name: "Milk: bought" })).toHaveCount(0);
      await expect(desk.page.getByRole("checkbox", { name: "Milk: not bought after all" })).toHaveCount(0);
    } finally {
      await phone.context.close();
      await desk.context.close();
    }
  });

  test("APLANE-73: Plane's menu: back shuts it; a project's work items open in Plane and back returns here", async ({
    page,
  }) => {
    await open(page);
    const toggle = page.getByRole("button", { name: "Open the Plane menu" });
    const nav = page.getByRole("dialog", { name: "Plane" });
    // Back with the menu open shuts the menu and stays on the list (it does not leave the screen).
    await toggle.click();
    await expect(nav).toBeVisible();
    await page.goBack();
    await expect(nav).toHaveCount(0);
    await expect(page).toHaveURL(/\/shopping\/(#\/?)?$/);
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    await toggle.click();
    await expect(nav.getByRole("link", { name: "Inbox" })).toHaveAttribute("href", "/qa-inv/notifications/");
    await nav.getByRole("button", { name: /Home$/ }).click();
    await nav.getByRole("link", { name: "Work items" }).click();
    await expect(page).toHaveURL(new RegExp(`/qa-inv/projects/${INV!.projects.HOME.id}/issues`));
    await page.goBack();
    await expect(page).toHaveURL(/\/shopping\/(#\/?)?$/);
    await expect(page.locator("[data-phase]")).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    await expect(nav).toHaveCount(0);
  });

  test("APLANE-73: at 360 px the menu toggle, the tabs and the counter share one row, with two-digit counts", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open(page);
    // Rendered first, so the widening below really has two numbers to widen.
    await expect(page.locator(".topbar .count")).toHaveText(["7"]);
    const row = await page.evaluate(() => {
      // Two digits: the widest a household list reaches in practice.
      for (const c of Array.from(document.querySelectorAll(".topbar .count"))) c.lastChild!.textContent = "12";
      const [toggle, tabs, counts] = [".nav-toggle", ".tabs", ".topbar .counts"].map((sel) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return Math.round(r.top + r.height / 2);
      });
      return { toggle, tabs, counts };
    });
    expect(Math.abs(row.counts - row.tabs), JSON.stringify(row)).toBeLessThanOrEqual(2);
    expect(Math.abs(row.toggle - row.tabs), JSON.stringify(row)).toBeLessThanOrEqual(2);
  });

  test("the top bar and the bottom bar are both in view and the page itself never scrolls, even when 100dvh is too tall", async ({
    page,
  }) => {
    // Diego's Pixel (installed app, nav bar shown, 2026-11-24): the document scrolled ~53 px, so one of the two
    // bars was always cut. A browser cannot be made to serve a wrong 100dvh, so the shell is forced 53 px taller
    // than 100dvh: the cap must still hold it to the viewport.
    await page.setViewportSize({ width: 360, height: 740 });
    const fits = async (hash: string) => {
      await open(page, hash);
      await expect(page.locator(".bottombar")).toBeVisible();
      const m = await page.evaluate(() =>
        ["", "calc(100dvh + 53px)"].map((height) => {
          document.getElementById("app")!.style.height = height;
          const se = document.scrollingElement!;
          const top = document.querySelector(".topbar")!.getBoundingClientRect().top;
          const bottom = document.querySelector(".bottombar")!.getBoundingClientRect().bottom;
          return { height, scroll: se.scrollHeight - se.clientHeight, top, bottom, view: se.clientHeight };
        })
      );
      for (const r of m) {
        const what = `${hash} ${JSON.stringify(r)}`;
        expect(r.scroll, what).toBe(0);
        expect(r.top, what).toBeGreaterThanOrEqual(0);
        expect(r.bottom, what).toBeLessThanOrEqual(r.view + 1);
      }
    };
    await fits("#/");
    await fits("#/inventory");
  });

  test("APLANE-73: a double tap on the menu's scrim goes back once and never leaves the screen", async ({ page }) => {
    // jsdom coalesces two history.back() calls; only a real browser shows the second one leaving the list.
    await open(page, "#/inventory");
    await page.getByRole("link", { name: "Shopping", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    await page.getByRole("button", { name: "Open the Plane menu" }).click();
    await expect(page.getByRole("dialog", { name: "Plane" })).toBeVisible();
    // Both taps in one task, before the first back()'s popstate: separate CDP clicks let it land in between,
    // and the unguarded code then passed (re-review).
    await page.locator(".nav-scrim").evaluate((el: HTMLElement) => {
      el.click();
      el.click();
    });
    await expect(page.getByRole("dialog", { name: "Plane" })).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/shopping\/#\/$/);
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
  });

  test.describe("APLANE-90: Back and an open dialog", () => {
    /** The list, reached from the inventory: with nothing open and nothing dead, one Back goes there. */
    async function list(page: Page) {
      await open(page, "#/inventory");
      await page.getByRole("link", { name: "Shopping", exact: true }).click();
      await expect(orderButton(page)).toBeVisible();
    }
    async function oneBackLeaves(page: Page) {
      await expect(page).toHaveURL(/#\/$/);
      await page.goBack();
      await expect(page).toHaveURL(/#\/inventory$/);
      await expect(page.getByRole("region", { name: "Groceries" })).toBeVisible();
    }

    test("Back closes it on the same screen, again and again; the next Back leaves", async ({ page }) => {
      await list(page);
      for (let i = 0; i < 2; i++) {
        /* oxlint-disable no-await-in-loop -- one dialog at a time */
        await orderButton(page).click();
        await expect(openDialog(page)).toBeVisible();
        await page.goBack();
        await expect(openDialog(page)).toHaveCount(0);
        await expect(orderButton(page)).toBeFocused();
        /* oxlint-enable no-await-in-loop */
      }
      await oneBackLeaves(page);
    });

    test("closed by hand it goes back once: Escape plus two taps in one task", async ({ page }) => {
      await list(page);
      await orderButton(page).click();
      // All in one task: however many of them reach the dialog, one traversal is started, after the task. jsdom
      // coalesces two back() calls, Chromium does not.
      await openDialog(page).evaluate((el: HTMLElement) => {
        const backdrop = el.parentElement!;
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        backdrop.click();
        backdrop.click();
      });
      await expect(openDialog(page)).toHaveCount(0);
      await page.waitForTimeout(300);
      await oneBackLeaves(page);
    });

    test("opened again while the last one's entry is being gone back over, it stays open", async ({ page }) => {
      await list(page);
      await orderButton(page).click();
      await page.evaluate(async () => {
        const opener = document.querySelector<HTMLElement>('button[aria-label="Protein: Mark ordered"]')!;
        const went = new Promise<void>((resolve) => {
          const go = history.go.bind(history);
          history.go = (n) => {
            go(n);
            resolve();
          };
        });
        document.querySelector<HTMLElement>(".backdrop")!.click();
        await went;
        opener.click();
      });
      await page.waitForTimeout(300);
      await expect(openDialog(page)).toBeVisible();
      await page.goBack();
      await expect(openDialog(page)).toHaveCount(0);
      await oneBackLeaves(page);
    });

    test("a reload with it open leaves no dead entry", async ({ page }) => {
      await list(page);
      await orderButton(page).click();
      await expect(openDialog(page)).toBeVisible();
      await page.reload();
      // Not expect.poll: going back over the entry may load the page again, which destroys the context it runs in.
      await page.waitForFunction(() => !history.state?.planeNav);
      await expect(orderButton(page)).toBeVisible();
      await expect(openDialog(page)).toHaveCount(0);
      await oneBackLeaves(page);
    });

    test("Back while a delete is being sent: it ends in the inventory without an entry more", async ({ page }) => {
      const name = `QA e2e delete back ${Date.now()}`;
      const api = `/api/workspaces/qa-inv/projects/${INV!.projects.HOME.id}/inventory`;
      const res = await apiPost(page, `${api}/lists/${INV!.inventory.lists["Groceries"]}/items/`, { name });
      const { id } = (await res.json()) as { id: string };
      let answer!: () => void;
      const held = new Promise<void>((r) => (answer = r));
      await page.route(`**/inventory/items/${id}/`, async (route) => {
        if (route.request().method() === "DELETE") await held;
        await route.continue();
      });
      await list(page);
      await page.evaluate((hash) => void (location.hash = hash), `#/item/${id}`);
      await page.getByRole("button", { name: "Delete item" }).click();
      const sent = page.waitForRequest((q) => q.method() === "DELETE");
      await openDialog(page).getByRole("button", { name: "Delete" }).click();
      await sent;
      await page.goBack();
      await expect(openDialog(page)).toBeVisible();
      answer();
      await expect(page).toHaveURL(/#\/inventory$/);
      await expect(openDialog(page)).toHaveCount(0);
      // It took the item's place. Not history.length: a pushed entry would take the place of the dialog's, still ahead.
      await page.goBack();
      await expect(orderButton(page)).toBeVisible();
      await oneBackLeaves(page);
    });

    test("an address typed with it open closes it, and Back steps over its entry", async ({ page }) => {
      await list(page);
      await orderButton(page).click();
      await expect(openDialog(page)).toBeVisible();
      await page.evaluate(() => void (location.hash = "#/capture"));
      await expect(page.getByRole("searchbox")).toBeVisible();
      await expect(openDialog(page)).toHaveCount(0);
      await page.goBack();
      await expect(orderButton(page)).toBeVisible();
      await expect.poll(() => page.evaluate(() => history.state?.planeNav ?? false)).toBe(false);
      await oneBackLeaves(page);
    });
  });

  test("a workspace guest has no access", async ({ browser }, info) => {
    const gus = await contextFor(browser, info, "qa-inv-gus");
    await gus.page.goto("/shopping/");
    await expect(gus.page.locator('[data-phase="no_access"]')).toBeVisible();
    await gus.context.close();
  });
});

// ---------------------------------------------------------------- visual baselines

/** `target`: capture only that element (a dialog), so the masks of what lies behind it are not drawn over it. */
const shot = async (page: Page, name: string, target?: Locator) => {
  await page.waitForLoadState("networkidle");
  const options = {
    animations: "disabled" as const,
    caret: "hide" as const,
    scale: "css" as const,
    stylePath: SCREENSHOT_STYLE,
    // Relative times change from run to run; every one of them is a <time> element in this app.
    // Only those inside the target: a mask behind a dialog would be drawn over the dialog.
    mask: [(target ?? page).locator("time")],
  };
  const file = test.info().snapshotPath(`${name}.png`, { kind: "screenshot" });
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Two identical captures in a row, as toHaveScreenshot waits for, so a frame mid-render is never
    // taken as the reference (phase 4 audit).
    let previous = await (target ?? page).screenshot(options);
    let stable = false;
    for (let i = 0; i < 10 && !stable; i++) {
      // oxlint-disable-next-line no-await-in-loop -- each capture is compared with the one before it
      const next = await (target ?? page).screenshot(options);
      stable = next.equals(previous);
      previous = next;
    }
    expect(stable, `${name}: the screen never held still for two captures; no baseline written`).toBe(true);
    fs.writeFileSync(file, previous);
    console.log(`BASELINE CREATED ${path.basename(file)} — look at it before trusting it`);
    test.info().annotations.push({ type: "baseline-created", description: file });
    return;
  }
  await expect(target ?? page).toHaveScreenshot(`${name}.png`, { ...options, maxDiffPixelRatio: 0.01 });
};

// Every baseline renamed "-a77" at once (APLANE-77/78/81, 2026-11-25): text 20 % smaller, the pin counter gone,
// pinned rows first in the inventory, the sheet's Delete item. The new names create their baselines.
// Renamed again "-a78": the fields follow the smaller text too (16px kept on iOS only).
// Renamed "-b26" (2026-11-26): text back to × 0.9, controls × 0.85, the Pinned section in the inventory.
// vs-01 and vs-09 renamed "-a85" (2026-11-30): to-buy rows without the list name and without the "Pinned" word.
test.describe("@visual-shopping", () => {
  test.skip(!INV, "the image under test has no shopping app");
  test.use({ storageState: authFile("qa-inv-ana") });
  test.skip(({ browserName }) => browserName === "webkit", "Chromium only");
  test.beforeEach(async ({ page }) => {
    // An hour after the seed: "ordered 1 hr. ago" and "bought 4 days ago" read the same on every run.
    await page.clock.install({ time: new Date(Date.parse(INV!.inventory.generated_at) + 3_600_000) });
  });

  test("VS-01 to-buy list", async ({ page }) => {
    await open(page);
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    // Renamed when pinned rows gained "bought … (by …)" (APLANE-67, S17): the new name creates its baseline.
    // Renamed again with the Plane menu toggle and the counter as icons in the top bar (APLANE-73; again when
    // the pin became the filled one: an earlier dev run had made a baseline with the outline pin).
    await shot(page, "vs-01-list-a85");
  });

  test("VS-02 shopping mode", async ({ page }) => {
    await open(page, "#/shop");
    await expect(page.getByRole("checkbox", { name: "Milk: bought" })).toBeVisible();
    await shot(page, "vs-02-shop-b26");
  });

  test("VS-03 quick capture", async ({ page }) => {
    await open(page, "#/capture");
    await page.getByRole("searchbox").fill("nap");
    await expect(page.getByRole("button", { name: "Nappies: Running low" })).toBeVisible();
    await shot(page, "vs-03-capture-b26");
  });

  test("VS-04 inventory", async ({ page }) => {
    await open(page, "#/inventory");
    await expect(page.getByRole("link", { name: "Open Mulch" })).toBeVisible();
    // Renamed with the Plane menu toggle in the top bar (APLANE-73; renamed again for its final margins).
    await shot(page, "vs-04-inventory-b26");
  });

  test("VS-05 item sheet", async ({ page }) => {
    // Nappy cream: no workflow above touches it, so its history is the same on every project.
    await open(page, `#/item/${items["Nappy cream"]}`);
    await expect(page.getByText(/set it to: In stock/)).toBeVisible();
    // Renamed with each change to this screen (APLANE-66 photo field, then the camera button on touch screens):
    // the new name creates its baseline.
    await shot(page, "vs-05-item-b26");
  });

  test("VS-06 order dialog", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Protein: Mark ordered" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await shot(page, "vs-06-order-b26", page.getByRole("dialog"));
  });

  test("VS-07 arrival dialog", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Magnesium: the order arrived" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await shot(page, "vs-07-arrival-b26", page.getByRole("dialog"));
  });

  test("VS-09 Plane's menu (APLANE-73)", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Open the Plane menu" }).click();
    const nav = page.getByRole("dialog", { name: "Plane" });
    await expect(nav.getByRole("button", { name: /Home$/ })).toBeVisible();
    // Renamed when the entries gained Plane's icons, and for the filled pin in the counter behind the scrim.
    await shot(page, "vs-09-menu-a85");
  });

  // APLANE-84. The baselines above stay as they are on purpose: no seeded item has a photo, and a row without one
  // must not change by a pixel.
  test.describe("photos", () => {
    test.afterEach(async ({ page }) => restoreSeed(page));

    test("VS-10 to-buy list, shopping mode and the photo large, with one photo", async ({ page }) => {
      await addPhoto(page, "Detergent");
      await open(page);
      const thumb = page.getByRole("button", { name: "Detergent: Show photo" });
      await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
      await shot(page, "vs-10-list-photo-a84");
      await thumb.click();
      const dialog = page.getByRole("dialog", { name: "Detergent" });
      await expect(dialog.getByRole("img", { name: "Photo of Detergent" })).toBeVisible();
      await shot(page, "vs-11-photo-a84", dialog);
      await dialog.getByRole("button", { name: "Close" }).click();
      await open(page, "#/shop");
      await expect(thumb.locator("img")).toBeVisible();
      await shot(page, "vs-12-shop-photo-a84");
    });
  });

  test("VS-08 waiting and unapplied", async ({ page }) => {
    await open(page, "#/pending");
    await expect(page.getByText("Nothing waiting.")).toBeVisible();
    await shot(page, "vs-08-pending-b26");
  });
});
