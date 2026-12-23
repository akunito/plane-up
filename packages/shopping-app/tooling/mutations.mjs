// Mutation check for the app's rules: each entry breaks one rule in the source, runs the suite, and
// expects at least one test to fail; the source is restored after each. Not part of the gate (a few
// minutes); run it after changing a rule: `pnpm mutations`. Every entry is a rule a review found or the
// plan names; add one when a rule is added.
/* oxlint-disable no-await-in-loop -- one mutation at a time, on purpose */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const M = [
  [
    "a workspace switch reuses the other workspace's queue",
    "src/controller.ts",
    "if (!this.store || this.storeKey !== key) {",
    "if (!this.store) {",
  ],
  ["retry timer after the backoff has passed", "src/controller.ts", "ahead <= 0 || ", ""],
  [
    "a left-out item stays on the list at a newer revision",
    "src/model.ts",
    "row.state.rev > Math.max(k.data.rev, k.offRev ?? -1)",
    "row.state.rev > k.data.rev",
  ],
  [
    "old answered orders overlaid after a reload",
    "src/model.ts",
    "if (covered) for (const e of queue.recent) if (!covered.has(e.op.client_op_id)) local.push(e);",
    "for (const e of queue.recent) if (!covered?.has(e.op.client_op_id)) local.push(e);",
  ],
  [
    "answered orders a snapshot covers still overlaid",
    "src/model.ts",
    "if (covered) for (const e of queue.recent) if (!covered.has(e.op.client_op_id)) local.push(e);",
    "if (covered) for (const e of queue.recent) local.push(e);",
  ],
  [
    "the server's verdict ignored",
    "src/model.ts",
    "if (row.quantity <= 0 || (!trustLocal && !k.onList)) continue;",
    "if (row.quantity <= 0) continue;",
  ],
  [
    "a tick buys one instead of what the list asks",
    "src/screens/ToBuy.tsx",
    'return row.state.mode === "units" ? { quantity: row.quantity } : {};',
    "return {};",
  ],
  [
    "a raw key on screen",
    "src/screens/ToBuy.tsx",
    'aria-label={t("badge_pinned")}',
    'aria-label={t("badge_pined" as Key)}',
  ],
  ["queued order actions not overlaid", "src/model.ts", "for (const e of queue.entries) local.push(e);", ""],
  [
    "a snapshot never takes an item off",
    "src/model.ts",
    "if (listed.has(id) || k.fetchedAt >= startedAt) continue;",
    "continue;",
  ],
  [
    "order actions offer undo",
    "src/controller.ts",
    "this.showToast(options.toast, order ? undefined : (id ?? undefined));",
    "this.showToast(options.toast);",
  ],
  ["a slow older search replaces a newer one", "src/screens/Capture.tsx", "if (mine !== seq.current) return;", ""],
  [
    "a workspace without lists looks ready",
    "src/controller.ts",
    "if (lists.body.lists.length === 0) {",
    "if (false) {",
  ],
  ["admins who can join are not mentioned", "src/screens/common.tsx", 'if (a.kind === "admins")', "if (false)"],
  // APLANE-73: Plane's menu.
  [
    "back does not close Plane's menu, nor a dialog",
    "src/back.ts",
    "while (layers.length > at) layers.pop()!.onBack();",
    "",
  ],
  [
    "a guest of a project sees its inventory entry",
    "src/screens/Nav.tsx",
    "!!p.inventory_view && (p.member_role ?? 0) >= 15",
    "!!p.inventory_view",
  ],
  [
    "an in-app entry in the menu pushes a history entry instead of replacing the menu's",
    "src/back.ts",
    "globalThis.location.replace(hash);",
    "globalThis.location.hash = hash;",
  ],
  // APLANE-90: a dialog's history entry.
  ["APLANE-90 a dialog holds no entry: Back leaves the screen", "src/ui.tsx", "  useBackLayer(onClose);\n", ""],
  [
    "APLANE-90 a closed dialog leaves its entry",
    "src/back.ts",
    "if (remove(layer.self)) setTimeout(settle, 0);",
    "remove(layer.self);",
  ],
  [
    "APLANE-90 the entry goes at once, before what opens in its place takes it",
    "src/back.ts",
    "setTimeout(settle, 0)",
    "settle()",
  ],
  [
    "APLANE-90 history is touched while a traversal has not landed",
    "src/back.ts",
    "  if (going) return;\n  const at",
    "  const at",
  ],
  [
    "APLANE-90 another screen is shown while a traversal has not landed",
    "src/back.ts",
    "if (going) landed.push(() => goTo(hash));\n  else if",
    "if",
  ],
  [
    "APLANE-90 the last dialog's traversal closes the next one",
    "src/back.ts",
    "if (going) going = false;\n  else {",
    "going = false;\n  {",
  ],
  ["APLANE-90 a reload with two open goes back over one", "src/back.ts", "(state.depth ?? 1)", "1"],
  ["APLANE-90 a reload leaves the entry of what was open", "src/main.tsx", "settle();\nconst deps", "const deps"],
  [
    "APLANE-90 a page restored from the back-forward cache keeps the dialog",
    "src/back.ts",
    "while (layers.length > 0) layers.pop()!.onBack();",
    "",
  ],
  [
    "APLANE-90 a restored page waits for a traversal that never lands",
    "src/back.ts",
    "  going = false;\n  while",
    "  while",
  ],
  [
    "APLANE-90 the delete buries its dialog's entry",
    "src/screens/ItemSheet.tsx",
    'replaceScreen(here, "#/inventory");',
    'window.location.hash = "#/inventory";',
  ],
  [
    "APLANE-90 a delete that ends late drags the person off another screen",
    "src/back.ts",
    "else if (globalThis.location.hash === from) globalThis.location.replace(to);",
    "else globalThis.location.replace(to);",
  ],
  [
    "APLANE-90 a delete's screen is replaced while a traversal has not landed",
    "src/back.ts",
    "if (going) landed.push(() => replaceScreen(from, to));\n  else if",
    "if",
  ],
  [
    "APLANE-90 a delete that fails after its sheet is gone is not said",
    "src/screens/ItemSheet.tsx",
    "if (mounted.current) setMessage(failed);",
    "if (true) setMessage(failed);",
  ],
  // APLANE-91, APLANE-92.
  [
    "APLANE-91 the grouping is sent by a page that is not sure whose it is",
    "src/controller.ts",
    'if (this.openedOffline || !this.ownsStore()) {\n      void this.reconnect();\n      return { ok: false, error: "offline" };\n    }\n    const target = this.store;\n    const client',
    "const target = this.store;\n    const client",
  ],
  [
    "APLANE-91 the page does not regroup while nothing can be saved",
    "src/controller.ts",
    "    this.set({ preferences: { ...this.state.preferences, default_grouping: grouping } });\n",
    "",
  ],
  [
    "APLANE-91 a grouping chosen on an unconfirmed page enters the previous person's snapshot",
    "src/controller.ts",
    "      if (this.openedOffline) return;\n      const s = this.state;",
    "      const s = this.state;",
  ],
  [
    "APLANE-91 the grouping is saved with the aisle order on screen, not the server's",
    "src/controller.ts",
    "{ ...read.body, default_grouping: grouping }",
    "{ ...this.state.preferences, default_grouping: grouping }",
  ],
  [
    "APLANE-91 the grouping is saved after a failed read",
    "src/controller.ts",
    'read.kind === "ok" ? await savePreferences(client, { ...read.body, default_grouping: grouping }) : read;',
    'await savePreferences(client, { ...(read.kind === "ok" ? read.body : this.state.preferences), default_grouping: grouping });',
  ],
  [
    "APLANE-91 the grouping is saved over an answer without the aisle order",
    "src/controller.ts",
    'if (read.kind === "ok" && !Array.isArray(read.body?.category_order)) return { ok: false, error: "server" };',
    "",
  ],
  [
    "APLANE-91 the grouping is sent after the person or the workspace changed during the read",
    "src/controller.ts",
    'if (this.store !== target || !this.ownsStore()) return { ok: false, error: "offline" };',
    "",
  ],
  [
    "APLANE-91 an earlier grouping overtakes the last one chosen",
    "src/controller.ts",
    "if (seq !== this.groupingSeq) return { ok: true };",
    "",
  ],
  [
    "APLANE-91 a grouping that was not saved is not said",
    "src/screens/ToBuy.tsx",
    "if (!out.ok) c.showToast(",
    "if (false) c.showToast(",
  ],
  [
    "APLANE-91 the grouping's late answer replaces another workspace's preferences",
    "src/controller.ts",
    "if (seq === this.groupingSeq && this.store === target && this.ownsStore()) this.set({ preferences: out.body });",
    "if (seq === this.groupingSeq && this.ownsStore()) this.set({ preferences: out.body });",
  ],
  [
    "APLANE-91 the grouping's late answer is kept for the next person",
    "src/controller.ts",
    "if (seq === this.groupingSeq && this.store === target && this.ownsStore()) this.set({ preferences: out.body });",
    "if (seq === this.groupingSeq && this.store === target) this.set({ preferences: out.body });",
  ],
  [
    "APLANE-91 an earlier grouping's answer replaces a later choice on screen",
    "src/controller.ts",
    "if (seq === this.groupingSeq && this.store === target && this.ownsStore()) this.set({ preferences: out.body });",
    "if (this.store === target && this.ownsStore()) this.set({ preferences: out.body });",
  ],
  [
    "APLANE-92 a reconnect overtaken by a switch stops the page from probing",
    "src/controller.ts",
    ' && phase !== "loading"',
    "",
  ],
  [
    "shopping mode ignores the stepper",
    "src/screens/Shop.tsx",
    'row.state.mode === "units" ? { quantity: qty } : tickArgs(row)',
    "tickArgs(row)",
  ],
  [
    "tapping the shown level sends it again",
    "src/ui.tsx",
    "onClick={() => level !== l && onLevel(l)}",
    "onClick={() => onLevel(l)}",
  ],
  // APLANE-84: photos on the device.
  ["kept photos pass the cap", "src/photos.ts", "if (total <= cap) return out;", "return out;"],
  ["the photo used last is evicted first", "src/photos.ts", "(a, b) => a.used - b.used", "(a, b) => b.used - a.used"],
  ["looking at a photo does not count as use", "src/photos.ts", "this.touched.add(asset);", ""],
  [
    "a replaced or removed photo stays on the device",
    "src/photos.ts",
    "now ? now.data.photo !== asset : item in before",
    "!now && item in before",
  ],
  [
    "a deleted item's photo stays on the device",
    "src/photos.ts",
    "now ? now.data.photo !== asset : item in before",
    "now && now.data.photo !== asset",
  ],
  [
    "photos stay after a sign-out the app sees",
    "src/controller.ts",
    "this.openedOffline = true;\n    this.photos.forget();",
    "this.openedOffline = true;",
  ],
  [
    "photos stay after a sign-out while the app was closed",
    "src/controller.ts",
    'if (!prefs.get("user")) this.photos.forget();',
    "",
  ],
  [
    "a failed photo is asked for on every refresh",
    "src/photos.ts",
    "return !f || f.project !== project || this.deps.now() >= f.retryAt;",
    // Not "return true": that asks again at once, for ever, and the run hangs instead of failing.
    "return !f || f.project !== project || this.deps.now() >= f.retryAt - RETRY_MS + 1;",
  ],
  [
    "a refused photo is asked for like a failed one",
    "src/photos.ts",
    'out.kind === "gone" ? RETRY_MAX_MS',
    "false ? RETRY_MAX_MS",
  ],
  ["every photo on screen downloads at once", "src/photos.ts", "if (this.active >= PARALLEL) return;", ""],
  [
    "a kept thumbnail is downloaded again",
    "src/photos.ts",
    "if (this.index.has(ref.asset)) void this.showStored(ref);",
    "if (false) void this.showStored(ref);",
  ],
  [
    "an uploaded photo is downloaded back",
    "src/controller.ts",
    'if (out.kind === "ok" && out.body.photo === out.asset && this.store === target)',
    "if (false)",
  ],
  // The audit of APLANE-84.
  [
    "M1, APLANE-89 a start that ends early leaves the previous person stored, and their photos",
    "src/controller.ts",
    "if (this.confirmedUser) this.rememberUser(this.confirmedUser);",
    "",
  ],
  [
    "M2 M3 a photo its item loses while the thumbnail is made is stored",
    "src/photos.ts",
    "const over = () => gen !== this.gen || this.isStale(ref);",
    "const over = () => gen !== this.gen;",
  ],
  [
    "M2 a photo of an item deleted while the app was closed stays after its list is loaded",
    "src/controller.ts",
    "if (out.complete) this.photos.listed(listId, new Set(payloads.map((p) => p.id)));",
    "",
  ],
  [
    "M2 a photo of an item newer than its list's answer goes",
    "src/photos.ts",
    "!items.has(e.item) && !this.deps.item(e.item)",
    "!items.has(e.item)",
  ],
  [
    "M2 photos of a list lost stay",
    "src/controller.ts",
    "this.photos.lists(new Set(lists.body.lists.map((l) => l.id)));",
    "",
  ],
  ["L1 opening a photo renders the list", "src/app.tsx", "memo(function Root() {", "((f) => f)(function Root() {"],
  [
    "L2 a replaced photo's object URL is kept",
    "src/photos.ts",
    "for (const [asset, { item }] of this.urls) if (stale(asset, item)) out.add(asset);",
    "",
  ],
  [
    "L3 an upload waits for the photo store",
    "src/controller.ts",
    "        this.photos.seed({ item: itemId, project: projectId, asset: out.asset }, shrunk);",
    "        await this.photos.full({ item: itemId, project: projectId, asset: out.asset });",
  ],
  [
    "F1 photos: an upload is stored as another phone's photo",
    "src/controller.ts",
    'if (out.kind === "ok" && out.body.photo === out.asset && this.store === target)\n        this.photos.seed({ item: itemId, project: projectId, asset: out.asset }, shrunk);',
    'if (out.kind === "ok" && this.store === target)\n        this.photos.seed({ item: itemId, project: projectId, asset: out.body.photo! }, shrunk);',
  ],
  [
    "F2 photos: an upload of a deleted item stays held",
    "src/photos.ts",
    "for (const [asset, { ref }] of this.seeds) if (this.gone.has(ref.item)) this.seeds.delete(asset);",
    "",
  ],
  [
    "F2 photos: an upload is held after a sign-out",
    "src/photos.ts",
    "if (!this.owner || this.gone.has(ref.item)) return;",
    "if (this.gone.has(ref.item)) return;",
  ],
  ["F2 photos: a replaced upload stays held", "src/photos.ts", "if (startedAt > at && ", "if (false && "],
  ["F2 photos: an answer from before the commit drops the upload", "src/photos.ts", "if (startedAt > at && ", "if ("],
  [
    "N1 photos: a stale download blocks its photo for an hour",
    "src/photos.ts",
    "    if (this.isStale(ref)) return null;\n    if (out.kind",
    "    if (this.isStale(ref)) {\n      this.fail(ref, RETRY_MAX_MS);\n      return null;\n    }\n    if (out.kind",
  ],
  [
    "N1 photos: a download stopped as stale counts as a failure",
    "src/photos.ts",
    "if (!d.stopped) this.fail(",
    "this.fail(",
  ],
  [
    "N1 photos: a stale thumbnail is asked for in a loop",
    "src/photos.ts",
    "      if (this.isStale(ref)) continue;\n",
    "",
  ],
  [
    "N1 photos: an item that is gone counts as never loaded",
    "src/photos.ts",
    "now.photo !== ref.asset : this.gone.has(ref.item)",
    "now.photo !== ref.asset : false",
  ],
  [
    "N1 photos: an upload is not kept while it looks stale",
    "src/photos.ts",
    "for (const { ref } of this.seeds.values()) if (!this.isStale(ref)) void this.download(ref);",
    "for (const { ref } of this.seeds.values())\n        if (this.isStale(ref)) this.seeds.delete(ref.asset);\n        else void this.download(ref);",
  ],
  [
    "N1 photos: a 404 at an item's old project holds up its new address",
    "src/photos.ts",
    "f.project !== project || ",
    "",
  ],
  ["N2 photos: a list answered without its items deletes them", "src/controller.ts", "if (out.complete) this", "this"],
  [
    "N2 photos: the new list of an item is not written",
    "src/photos.ts",
    "void this.deps.db.update(this.owner, [asset], { list }).catch(() => undefined);",
    "",
  ],
  [
    "L4 photos: a store emptied by another tab is not claimed again",
    "src/photos.ts",
    "await (this.reclaimed ??= this.reclaim())",
    "false",
  ],
  [
    "L4 photos: two tabs take the store from each other for ever",
    "src/photos.ts",
    "await (this.reclaimed ??= this.reclaim())",
    "await this.reclaim()",
  ],
  [
    "L4 photos: the store is claimed again for someone who signed out",
    "src/photos.ts",
    "if (!owner || !this.deps.current(owner)) return false;",
    "if (!owner) return false;",
  ],
  [
    "L5 photos: downloads go on after a sign-out",
    "src/photos.ts",
    "d.stop.abort();\n    // The aborted",
    "d;\n    // The aborted",
  ],
  ["L5 photos: aborted downloads keep their places", "src/photos.ts", "    this.active = 0;\n", ""],
  [
    "L7 a photo without a thumbnail does not open",
    "src/photos.ts",
    "else this.fail(ref);\n",
    "else {\n      this.fail(ref);\n      return null;\n    }\n",
  ],
  [
    "a row without a photo changes",
    "src/screens/ToBuy.tsx",
    'row.data.photo ? "row has-photo" : "row"} data',
    '"row has-photo"} data',
  ],
  [
    "APLANE-89 the new person is stored without removing the previous one first",
    "src/controller.ts",
    'prefs.set("user", null);\n    prefs.set("user", userId);',
    'prefs.set("user", userId);',
  ],
  [
    "APLANE-89 the reconnect's first answer does not store who is signed in",
    "src/controller.ts",
    "if (probe.body.id) this.rememberUser(probe.body.id);",
    "",
  ],
  [
    "APLANE-89 a tab still open as the previous person erases the new one",
    "src/controller.ts",
    'else if (prefs.get("user") !== this.confirmedUser) this.unconfirm();',
    'else if (prefs.get("user") !== this.confirmedUser) this.forgetPerson();',
  ],
  [
    "APLANE-89 the stored person is not replaced",
    "src/controller.ts",
    'if (prefs.get("user") === userId) return;',
    'if (prefs.get("user")) return;',
  ],
  [
    "APLANE-89 epoch: the settings answer",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.startOnce(); // while asking who it is",
    "",
  ],
  [
    "APLANE-89 S1 epoch: the lists answer",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.startOnce();\n    // 403",
    "// 403",
  ],
  [
    "APLANE-89 epoch: an unreadable store",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.startOnce();\n        if (error",
    "if (error",
  ],
  [
    "APLANE-89 S2 epoch: the store opening",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.startOnce();\n    this.set({ lists",
    "this.set({ lists",
  ],
  [
    "APLANE-89 epoch: the reconnect's probe",
    "src/controller.ts",
    "if (this.epoch !== epoch) return await this.startOnce();",
    "",
  ],
  [
    "APLANE-89 epoch: the offline start's unreadable store",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.openOffline(failure);\n      if (error",
    "if (error",
  ],
  [
    "APLANE-89 epoch: the offline start's store",
    "src/controller.ts",
    "if (this.epoch !== epoch) return this.openOffline(failure);\n    this.photos.open",
    "this.photos.open",
  ],
  [
    "APLANE-89 a change while nobody is confirmed is not counted",
    "src/controller.ts",
    "if (!this.confirmedUser) this.epoch++;\n",
    "if (!this.confirmedUser) return;\n",
  ],
  [
    "APLANE-89 another tab's remove and write of the same person unconfirms this one",
    "src/controller.ts",
    'else if (prefs.get("user") !== this.confirmedUser)',
    "else if (e.newValue !== this.confirmedUser)",
  ],
  [
    "APLANE-89 late preferences are kept",
    "src/controller.ts",
    'prefsOut.kind === "ok" && this.ownsStore()',
    'prefsOut.kind === "ok"',
  ],
  [
    "APLANE-89 a late to-buy list is kept",
    "src/controller.ts",
    'if (this.store !== target || !this.ownsStore()) return;\n    if (out.kind !== "ok") return this.set({ connection: out.kind === "failed" ? out.failure : "refused" });\n    const payloads = [',
    'if (this.store !== target) return;\n    if (out.kind !== "ok") return this.set({ connection: out.kind === "failed" ? out.failure : "refused" });\n    const payloads = [',
  ],
  [
    "APLANE-89 a list's late items are kept",
    "src/controller.ts",
    'if (this.store !== target || !this.ownsStore()) return;\n    if (out.kind !== "ok") return this.set({ connection: out.kind === "failed" ? out.failure : "refused" });\n    const payloads = out',
    'if (this.store !== target) return;\n    if (out.kind !== "ok") return this.set({ connection: out.kind === "failed" ? out.failure : "refused" });\n    const payloads = out',
  ],
  [
    "APLANE-89 a late search answer is kept",
    "src/controller.ts",
    "if (!target || this.store !== target || !this.ownsStore()) return null;",
    "if (!target || this.store !== target) return null;",
  ],
  [
    "APLANE-89 F1 an overtaken start sets ready over the other's screen",
    "src/controller.ts",
    "    if (this.store !== opened) return;\n",
    "",
  ],
  [
    "APLANE-89 F1 an overtaken start goes on when the other opened its own store",
    "src/controller.ts",
    "if (this.store !== opened) return;",
    "if (!this.store) return;",
  ],
  [
    "APLANE-89 an overtaken offline start opens the previous person's photos",
    "src/controller.ts",
    "    const queue = await this.store.read();\n    if (this.epoch",
    "    this.photos.open(key);\n    const queue = await this.store.read();\n    if (this.epoch",
  ],
];

// ONLY=photo runs the entries whose name or file contains it.
const run = M.filter(([name, path]) => !process.env.ONLY || `${name} ${path}`.includes(process.env.ONLY));
let failed = 0;
for (const [name, path, from, to] of run) {
  const source = readFileSync(path, "utf8");
  if (source.split(from).length !== 2) {
    console.log(`NOT APPLIED  ${name}`);
    failed++;
    continue;
  }
  writeFileSync(path, source.replace(from, to));
  let caught = "";
  try {
    execFileSync(process.execPath, [process.env.VITEST_BIN ?? "node_modules/vitest/vitest.mjs", "run"], {
      stdio: "pipe",
      // A mutation can make a loop that never yields.
      timeout: 180_000,
    });
  } catch (e) {
    // oxlint-disable-next-line no-control-regex -- the colours
    const out = `${e.stdout}${e.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    caught =
      [...new Set([...out.matchAll(/^ *FAIL +(.*)$/gm)].map((m) => m[1]))].join("\n            red: ") ||
      "(the run failed without naming a test)";
  } finally {
    writeFileSync(path, source);
  }
  console.log(caught ? `caught      ${name}\n            red: ${caught}` : `NOT CAUGHT  ${name}`);
  if (!caught) failed++;
}
console.log(`${run.length - failed}/${run.length} caught`);
process.exit(failed ? 1 : 0);
