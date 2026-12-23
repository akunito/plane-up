// APLANE-90: Android's Back closes the open dialog and nothing else, and no way of closing one leaves its history entry
// behind. jsdom's history is not Chromium's (popstate timing, two back() calls coalesced): the E2E covers those.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueue, makeLock, newUuid } from "@plane/inventory";
import { App } from "../src/app";
import { goTo, replaceScreen } from "../src/back";
import { Controller } from "../src/controller";
import { memoryPhotos } from "../src/photos";
import { memoryStore } from "../src/store";
import { Dialog } from "../src/ui";
import { FakeApi, GROCERIES, ME, state, uid } from "./fake-api";
import { fakeObjectUrls } from "./object-urls";

const MILK = uid();
const WIPES = uid();
const PROTEIN = uid();
const PHOTO = uid("9");

let api: FakeApi;
let controller: Controller;

/** Turns, not one wait: a traversal is a chain of timers, and one of 20 ms ran before its end on a stalled machine. */
const tick = () =>
  act(async () => {
    // oxlint-disable-next-line no-await-in-loop -- one turn after another is the point
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 3));
  });
const back = async () => {
  window.history.back();
  await tick();
};
const forward = async () => {
  window.history.forward();
  await tick();
};
const to = async (hash: string) => {
  window.location.hash = hash;
  await tick();
};
const dialogs = () => screen.queryAllByRole("dialog").map((d) => d.getAttribute("aria-label"));
/** On an entry of a dialog or the drawer. */
const onEntry = () => !!window.history.state?.planeNav;
const depth = () => window.history.state?.depth ?? 0;

/** The app on `hash`, reached from quick capture: one Back with nothing open goes there. */
async function boot(hash: string) {
  await to("#/capture");
  await to(hash);
  api = new FakeApi([
    {
      state: state(MILK, "on_demand", { needed: true }),
      data: { name: "Milk", list: GROCERIES, photo: PHOTO },
    },
    { state: state(WIPES, "units", { quantity: 1, min_quantity: 3 }), data: { name: "Wipes", list: GROCERIES } },
    {
      state: state(PROTEIN, "units", { quantity: 0, min_quantity: 2 }),
      data: { name: "Protein", list: GROCERIES, buy_online: true },
    },
  ]);
  const order = { client_op_id: newUuid(), op: "mark_ordered", target: WIPES, base_rev: 0, v: 1 };
  api.server.apply([{ ...order, args: { order_id: newUuid(), quantity: 1 } }] as never, ME.id);
  const mine = api;
  controller = new Controller({
    base: "",
    fetchImpl: (input, init) => mine.fetch(input, init),
    lock: makeLock(undefined),
    openStore: async (userId) => memoryStore(createQueue(userId, newUuid())),
    photoDb: memoryPhotos(),
  });
  await controller.start();
  render(<App controller={controller} locale="en" />);
  await tick();
}

const press = (name: string) => fireEvent.click(screen.getAllByRole("button", { name })[0]!);

const USERS: [string, string, string][] = [
  ["the photo", "#/", "Milk: Show photo"],
  ["order, from the list", "#/", "Protein: Mark ordered"],
  ["arrival, from the list", "#/", "Wipes: the order arrived"],
  ["arrival, from the inventory", "#/inventory", "Wipes: the order arrived"],
  ["recount, from the inventory", "#/inventory", "Protein: type the count, now 0"],
  ["recount, from the item", `#/item/${PROTEIN}`, "Protein: type the count, now 0"],
  ["mode", `#/item/${MILK}`, "Track Milk as: Units"],
  ["order, from the item", `#/item/${MILK}`, "Milk: Mark ordered"],
  ["delete", `#/item/${MILK}`, "Delete item"],
];

beforeEach(() => {
  localStorage.clear();
  fakeObjectUrls();
});
afterEach(async () => {
  cleanup();
  // jsdom keeps one history for the whole file.
  await waitFor(() => expect(onEntry()).toBe(false));
  vi.restoreAllMocks();
});

describe("Back with a dialog of the app open", () => {
  it.each(USERS)("%s: Back closes it on the same screen; the next one leaves", async (_name, hash, opener) => {
    await boot(hash);
    const main = document.querySelector("main");
    press(opener);
    await tick();
    expect(dialogs()).toHaveLength(1);
    expect(window.location.hash).toBe(hash);
    await back();
    expect(dialogs()).toEqual([]);
    expect([window.location.hash, onEntry()]).toEqual([hash, false]);
    expect(document.querySelector("main")).toBe(main);
    await back();
    expect(window.location.hash).toBe("#/capture");
  });

  const WAYS: Record<string, () => unknown> = {
    "its button": () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" })),
    Escape: () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }),
    "the backdrop": () => fireEvent.click(screen.getByRole("dialog").parentElement!),
    "Escape and a double tap": () => {
      const dialog = screen.getByRole("dialog");
      const button = within(dialog).getByRole("button", { name: "Close" });
      fireEvent.keyDown(dialog, { key: "Escape" });
      fireEvent.click(button);
      fireEvent.click(button);
    },
    "the screen changing under it": () => {
      api.data.get(MILK)!.photo = null;
      return act(() => controller.refresh());
    },
    "a sign-out": async () => {
      api.fail = { status: 401, json: { detail: "no" } };
      await act(() => controller.refresh());
      await act(() => controller.refresh()); // the probe: the sign-in screen
    },
  };
  it.each(Object.entries(WAYS))("closed by %s: gone back over once, no entry left", async (_name, close) => {
    await boot("#/");
    press("Milk: Show photo");
    await tick();
    expect(onEntry()).toBe(true);
    const go = vi.spyOn(window.history, "go");
    await close();
    await tick();
    expect(dialogs()).toEqual([]);
    // Counted: jsdom coalesces two of them, Chromium leaves the screen.
    expect(go.mock.calls).toEqual([[-1]]);
    expect([window.location.hash, onEntry()]).toEqual(["#/", false]);
    await back();
    expect(window.location.hash).toBe("#/capture");
  });

  it("a delete replaces the dialog's entry with the inventory: no traversal, nothing dead behind", async () => {
    await boot(`#/item/${MILK}`);
    press("Delete item");
    await tick();
    const go = vi.spyOn(window.history, "go");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(window.location.hash).toBe("#/inventory"));
    await tick();
    expect(go).not.toHaveBeenCalled();
    expect(onEntry()).toBe(false);
    await back();
    expect([window.location.hash, onEntry()]).toEqual([`#/item/${MILK}`, false]);
    expect(go).not.toHaveBeenCalled(); // no buried entry to step over
    await back();
    expect(window.location.hash).toBe("#/capture");
  });

  it("a link of the drawer takes its entry's place: nothing buried to step over", async () => {
    await boot("#/inventory");
    press("Open the Plane menu");
    await tick();
    const go = vi.spyOn(window.history, "go");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("link", { name: /Shopping list/ }));
    await tick();
    expect([window.location.hash, onEntry(), dialogs()]).toEqual(["#/", false, []]);
    await back();
    expect([window.location.hash, onEntry()]).toEqual(["#/inventory", false]);
    expect(go).not.toHaveBeenCalled();
  });

  describe("while a delete is being sent", () => {
    let answer: () => void;
    /** On Milk's sheet, its delete asked for and not answered. */
    async function deleting() {
      await boot(`#/item/${MILK}`);
      const send = controller.deleteItem.bind(controller);
      controller.deleteItem = async (id) => {
        await new Promise<void>((r) => (answer = r));
        return send(id);
      };
      press("Delete item");
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
      await tick();
    }
    const answered = async () => {
      await act(async () => answer());
      await tick();
    };

    it("Back does not close the dialog, and the delete ends in the inventory without an entry more", async () => {
      await deleting();
      await back();
      expect(dialogs()).toHaveLength(1);
      expect([window.location.hash, onEntry()]).toEqual([`#/item/${MILK}`, false]);
      const push = vi.spyOn(window.history, "pushState");
      const entries = window.history.length;
      await answered();
      expect([window.location.hash, onEntry(), dialogs()]).toEqual(["#/inventory", false, []]);
      // The length alone does not tell: an entry pushed here would take the place of the dialog's, still ahead.
      await forward();
      expect(onEntry()).toBe(false);
      expect([window.history.length, push.mock.calls.length]).toEqual([entries, 0]);
      await back();
      expect(window.location.hash).toBe("#/capture");
    });

    it("two Backs: the screen the person is on stays, with its open dialog and what was typed", async () => {
      await deleting();
      await back();
      await back();
      await to("#/inventory");
      await to("#/");
      press("Protein: Mark ordered");
      const reference = within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(/Reference/);
      fireEvent.change(reference, { target: { value: "A-1" } });
      await answered();
      expect(window.location.hash).toBe("#/");
      expect(screen.getByRole("dialog").contains(reference)).toBe(true);
      expect(reference.value).toBe("A-1");
      expect(controller.get().known[MILK]).toBeUndefined();
      expect(screen.getByText("Milk: deleted.")).toBeTruthy();
    });

    it("two Backs and it fails: said on the screen the person is on", async () => {
      await deleting();
      await back();
      await back();
      await to("#/");
      controller.client = () => ({
        base: "",
        slug: "home",
        fetchImpl: async () => new Response("<html></html>", { status: 502 }),
      });
      await answered();
      expect(screen.getByText(/^Milk: Not deleted: /)).toBeTruthy();
      expect(window.location.hash).toBe("#/");
    });
  });

  it("a hash change closes it, and its buried entry is stepped over by Back and by Forward", async () => {
    await boot("#/inventory");
    press("Protein: type the count, now 0");
    await tick();
    await to(`#/inventory/${GROCERIES}`); // the same component, another list: only the history says it changed
    expect(dialogs()).toEqual([]);
    await back();
    expect([window.location.hash, onEntry()]).toEqual(["#/inventory", false]);
    await forward();
    expect([window.location.hash, onEntry()]).toEqual(["#/inventory", false]);
    await back();
    expect(window.location.hash).toBe("#/capture");
  });

  it("the drawer after a dialog: each Back closes its own", async () => {
    await boot("#/");
    press("Milk: Show photo");
    await tick();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    press("Open the Plane menu"); // before the dialog's entry is gone
    await tick();
    expect(dialogs()).toEqual(["Plane"]);
    await back();
    expect([dialogs(), window.location.hash, onEntry()]).toEqual([[], "#/", false]);
  });
});

describe("several dialogs", () => {
  let show: (names: string[]) => void;
  function Stack() {
    const [names, set] = useState<string[]>([]);
    show = set;
    return names.map((n) => (
      <Dialog key={n} title={n} onClose={() => set((was) => was.filter((x) => x !== n))}>
        <button type="button">ok</button>
      </Dialog>
    ));
  }
  const set = (...names: string[]) => act(async () => show(names));

  beforeEach(async () => {
    await to("#/capture");
    await to("#/");
  });

  it("one over another: each Back closes the topmost", async () => {
    render(<Stack />);
    await set("a");
    await set("a", "b");
    expect(depth()).toBe(2);
    await back();
    expect([dialogs(), depth()]).toEqual([["a"], 1]);
    await back();
    expect([dialogs(), depth(), window.location.hash]).toEqual([[], 0, "#/"]);
  });

  it("both closed at once: both entries go, in one step", async () => {
    render(<Stack />);
    await set("a", "b");
    const go = vi.spyOn(window.history, "go");
    await set();
    await tick();
    expect(go.mock.calls).toEqual([[-2]]);
    expect([depth(), window.location.hash]).toEqual([0, "#/"]);
  });

  it("one opened as another closes takes its entry over", async () => {
    render(<Stack />);
    await set("a");
    const go = vi.spyOn(window.history, "go");
    const push = vi.spyOn(window.history, "pushState");
    await set("b");
    await tick();
    expect([go.mock.calls.length, push.mock.calls.length, depth()]).toEqual([0, 0, 1]);
    await back();
    expect([dialogs(), depth(), window.location.hash]).toEqual([[], 0, "#/"]);
  });

  it("one opened while the last one's entry is being gone back over stays, with an entry of its own", async () => {
    render(<Stack />);
    await set("a");
    const go = vi.spyOn(window.history, "go");
    await set();
    await vi.waitFor(() => expect(go).toHaveBeenCalled(), { interval: 1 });
    expect(depth()).toBe(1); // not landed
    await set("b");
    await tick();
    expect([dialogs(), depth()]).toEqual([["b"], 1]);
    await back();
    expect([dialogs(), depth(), window.location.hash]).toEqual([[], 0, "#/"]);
  });

  it("another screen asked for while an entry is being gone back over waits for it", async () => {
    render(<Stack />);
    await set("a");
    const go = vi.spyOn(window.history, "go");
    await set();
    await vi.waitFor(() => expect(go).toHaveBeenCalled(), { interval: 1 });
    goTo("#/inventory");
    expect(window.location.hash).toBe("#/"); // jsdom drops the traversal on a hash change, so only this tells
    await tick();
    expect([window.location.hash, depth()]).toEqual(["#/inventory", 0]);
    await back();
    expect([window.location.hash, depth()]).toEqual(["#/", 0]);
  });

  it("a screen replaced while an entry is being gone back over waits for it, and adds none", async () => {
    render(<Stack />);
    await set("a");
    const go = vi.spyOn(window.history, "go");
    await set();
    await vi.waitFor(() => expect(go).toHaveBeenCalled(), { interval: 1 });
    replaceScreen("#/", "#/inventory");
    expect(window.location.hash).toBe("#/");
    await tick();
    expect([window.location.hash, depth()]).toEqual(["#/inventory", 0]);
    await back();
    expect(window.location.hash).toBe("#/capture");
  });

  it("StrictMode's double effects push one entry and go back over none", async () => {
    render(
      <StrictMode>
        <Stack />
      </StrictMode>
    );
    const go = vi.spyOn(window.history, "go");
    const push = vi.spyOn(window.history, "pushState");
    await set("a");
    await tick();
    expect([go.mock.calls.length, push.mock.calls.length, depth(), dialogs()]).toEqual([0, 1, 1, ["a"]]);
    await back();
    expect([dialogs(), depth(), window.location.hash]).toEqual([[], 0, "#/"]);
  });

  const restored = () =>
    act(async () => void window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));

  it("a page restored from the back-forward cache closes what was open", async () => {
    render(<Stack />);
    await set("a");
    await restored();
    await tick();
    expect([dialogs(), depth(), window.location.hash]).toEqual([[], 0, "#/"]);
  });

  it("a page frozen before its traversal landed starts afresh when restored", async () => {
    render(<Stack />);
    await set("a");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    await set();
    await vi.waitFor(() => expect(go).toHaveBeenCalled(), { interval: 1 });
    go.mockRestore();
    await restored();
    await tick();
    expect([depth(), window.location.hash]).toEqual([0, "#/"]);
  });
});

describe("a reload with something open", () => {
  it.each([
    ["one dialog or the drawer", 1],
    ["two dialogs", 2],
    ["an entry of the version before", undefined],
  ])("%s: the start goes back over what was left", async (_name, left) => {
    await to("#/capture");
    await to("#/");
    for (let d = 1; d <= (left ?? 1); d++)
      window.history.pushState(left ? { planeNav: true, depth: d } : { planeNav: true }, "");
    // main.tsx itself, on a page whose modules know nothing of the entry, as after a reload.
    document.body.innerHTML = '<div id="app"></div>';
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.resetModules();
    try {
      await act(async () => void (await import("../src/main")));
      await tick();
      expect([window.location.hash, onEntry()]).toEqual(["#/", false]);
      await back();
      expect(window.location.hash).toBe("#/capture");
    } finally {
      vi.unstubAllGlobals();
      document.body.innerHTML = "";
    }
  });
});
