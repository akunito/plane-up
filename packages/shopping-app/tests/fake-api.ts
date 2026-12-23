// A fake of the endpoints the app calls, over the phase 3 model of the engine (ModelServer), so the
// screens are tested against the same two behaviours the device queue was. Plain data in, Responses out.

import type { ItemState, Operation } from "@plane/inventory";
import { toBuy } from "@plane/inventory";
import { fold } from "../src/fold";
import { ModelServer } from "../../inventory/tests/model-server";

export const ME = { id: "00000000-0000-4000-8000-000000000001", display_name: "Ana" };
export const BO = { id: "00000000-0000-4000-8000-000000000002", display_name: "Bo" };
export const PROJECT = "10000000-0000-4000-8000-000000000001";
export const SECRET = "10000000-0000-4000-8000-000000000002";
export const GROCERIES = "20000000-0000-4000-8000-000000000001";
export const BABY = "20000000-0000-4000-8000-000000000002";
export const SUPPLEMENTS = "20000000-0000-4000-8000-000000000003";

let seq = 0;
export const uid = (prefix = "3") => `${prefix}0000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

// The app's own fold (as the server's fold_for_search), so the fake cannot drift from it.
const foldAccents = fold;

export interface Data {
  name: string;
  keywords?: string;
  list: string;
  category?: string;
  store?: string;
  buy_online?: boolean;
  purchase_url?: string;
  photo?: string | null;
}

/** Where the fake's presigned POST points; the fake answers it like storage (APLANE-66). */
export const STORAGE = "https://storage.test/upload";

const LISTS: Record<string, { name: string; project: string }> = {
  [GROCERIES]: { name: "Groceries", project: PROJECT },
  [BABY]: { name: "Baby", project: PROJECT },
  [SUPPLEMENTS]: { name: "Supplements", project: SECRET },
};

export function state(id: string, mode: ItemState["mode"], extra: Partial<ItemState> = {}): ItemState {
  return {
    id,
    rev: 0,
    mode,
    needed: false,
    level: mode === "level" ? "ok" : null,
    quantity: mode === "units" ? 0 : null,
    min_quantity: mode === "units" ? 1 : null,
    restock_to: null,
    last_bought_at: null,
    last_bought_by: null,
    ...extra,
  };
}

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

export class FakeApi {
  server: ModelServer;
  data = new Map<string, Data>();
  calls: Call[] = [];
  workspaces: { slug: string; name: string; role?: number }[] = [{ slug: "home", name: "Home" }];
  /** Whose session it is. */
  me = ME;
  /** The lists that person can see; null = all of them. */
  visible: string[] | null = null;
  /** The person's stored preferences: a PUT replaces them whole, as the server does. */
  preferences: unknown = { category_order: [], default_grouping: "category" };
  /** Workspace admins outside the project Home. */
  adminsOutside = 0;
  /** GET lists/ answers this status instead. */
  listsStatus: number | null = null;
  /** GET lists/<id>/items/ answers 200 with an empty object. */
  listWithoutItems = false;
  /** Answer every request with this instead (a status and an optional JSON body). */
  fail: { status: number; json?: unknown } | null = null;
  ordersAt = new Map<string, string>();
  /** As the engine: a purchase applied while an order is open stamps the order once (S64). */
  boughtSince = new Map<string, { at: string; by: string }>();
  pendingPhotos = new Set<string>();
  /** Runs while storage "receives" a photo, before it answers: a refresh racing the upload. */
  onStorage: (() => Promise<unknown>) | null = null;
  /** GET of a photo's bytes (APLANE-84): the asset ids asked for, and how they fail instead: a status, or "drop" (no network). */
  photoReads: string[] = [];
  photoFail: number | "drop" | null = null;
  /** Held until it resolves: a download still running while something else happens. */
  photoGate: Promise<unknown> | null = null;
  photoBytes = 1000;
  /** Answers 500 to any ops/ request carrying an operation this matches (one that always breaks the server). */
  poisonOp: ((op: Operation) => boolean) | null = null;
  /** Every operation is refused for its format version, as a newer server would (S25). */
  outdatedOps = false;
  /** History requests fail as a dropped network does (offline). */
  dropHistory = false;
  /** The main app's lite project list, as GET workspaces/{slug}/projects/ answers it (APLANE-73 drawer). */
  projects: Record<string, unknown>[] = [
    {
      id: PROJECT,
      name: "Home",
      identifier: "H",
      member_role: 20,
      sort_order: 2,
      archived_at: null,
      inventory_view: true,
      cycle_view: true,
      module_view: false,
      issue_views_view: true,
      page_view: true,
      inbox_view: false,
      logo_props: { in_use: "emoji", emoji: { value: "127968" } },
    },
    {
      id: SECRET,
      name: "Me",
      identifier: "M",
      member_role: 5,
      sort_order: 1,
      archived_at: null,
      inventory_view: true,
      cycle_view: true,
      page_view: true,
    },
    {
      id: "10000000-0000-4000-8000-000000000003",
      name: "Not mine",
      identifier: "N",
      member_role: null,
      sort_order: 0,
      archived_at: null,
    },
    {
      id: "10000000-0000-4000-8000-000000000004",
      name: "Old",
      identifier: "O",
      member_role: 20,
      sort_order: 3,
      archived_at: "2026-01-01T00:00:00Z",
    },
  ];
  /** The project list fails as a dropped network does (offline). */
  dropProjects = false;
  /** The project list answers this status instead (a refusal). */
  projectsStatus: number | null = null;
  constructor(items: { state: ItemState; data: Data }[]) {
    this.server = new ModelServer(items.map((i) => i.state));
    for (const i of items) this.data.set(i.state.id, i.data);
  }

  ops(): Operation[] {
    return this.calls
      .filter((c) => c.path.endsWith("/inventory/ops/"))
      .flatMap((c) => (c.body as { ops: Operation[] }).ops);
  }

  private sees(list: string): boolean {
    return !this.visible || this.visible.includes(list);
  }

  private payload(id: string) {
    const s = this.server.items.get(id)!;
    const d = this.data.get(id)!;
    const open = [...this.server.orders.values()].filter((o) => o.item === id && o.status === "open");
    const onOrder = open.reduce((n, o) => n + o.quantity, 0);
    const list = LISTS[d.list]!;
    return {
      ...s,
      name: d.name,
      list: { id: d.list, name: list.name },
      project: { id: list.project, name: list.project === PROJECT ? "Home" : "Me", identifier: "H" },
      needed_by: null,
      needed_at: null,
      category: d.category ?? "",
      store: d.store ?? "",
      buy_online: d.buy_online ?? false,
      purchase_url: d.purchase_url ?? "",
      variant: "",
      last_price: null,
      currency: "",
      expires_on: null,
      barcode: "",
      keywords: d.keywords ?? "",
      photo: d.photo ?? null,
      sort_order: 0,
      on_order: onOrder,
      to_buy: toBuy({ ...s, on_order: onOrder, has_open_order: open.length > 0 }),
    };
  }

  private openOrders() {
    return [...this.server.orders.entries()]
      .filter(([, o]) => o.status === "open")
      .map(([id, o]) => ({
        id,
        item: o.item,
        item_name: this.data.get(o.item)?.name ?? "",
        quantity: o.quantity,
        status: o.status,
        reference: "",
        expected_on: null,
        ordered_at: this.ordersAt.get(id) ?? new Date().toISOString(),
        ordered_by: ME.id,
        overdue: false,
        bought_since_at: this.boughtSince.get(id)?.at ?? null,
        bought_since_by: this.boughtSince.get(id)?.by ?? null,
      }));
  }

  private route(method: string, path: string, body: unknown): [number, unknown] {
    const url = new URL(path, "http://x");
    const p = url.pathname;
    if (p === "/api/users/me/settings/")
      return [
        200,
        {
          id: this.me.id,
          workspace: this.workspaces.length ? { last_workspace_slug: "home", fallback_workspace_slug: "home" } : {},
        },
      ];
    if (p === "/api/users/me/workspaces/") return [200, this.workspaces];
    if (/^\/api\/workspaces\/[^/]+\/projects\/$/.test(p))
      return this.projectsStatus ? [this.projectsStatus, { error: "no" }] : [200, this.projects];
    if (p.endsWith("/inventory/lists/") && !p.includes("/projects/")) {
      if (this.listsStatus) return [this.listsStatus, { error: "no" }];
      return [
        200,
        {
          me: this.me,
          projects: [
            {
              id: PROJECT,
              name: "Home",
              identifier: "H",
              network: 0,
              members: [ME, BO],
              admins_outside: this.adminsOutside,
            },
            { id: SECRET, name: "Me", identifier: "M", network: 0, members: [ME], admins_outside: 0 },
          ],
          lists: Object.entries(LISTS)
            .filter(([id]) => this.sees(id))
            .map(([id, l]) => ({
              id,
              name: l.name,
              project: l.project,
              default_mode: "on_demand",
              sort_order: 0,
              item_count: 0,
            })),
        },
      ];
    }
    if (p.endsWith("/inventory/preferences/"))
      return [200, method === "PUT" ? (this.preferences = body) : this.preferences];
    if (p.endsWith("/inventory/shopping-list/")) {
      const items = [...this.data].filter(([, d]) => this.sees(d.list)).map(([id]) => this.payload(id));
      const rows = items.filter((i) => i.to_buy > 0);
      const orders = this.openOrders();
      const waiting = new Set(orders.map((o) => o.item));
      return [
        200,
        {
          items: rows,
          count: rows.length,
          on_the_way: orders,
          on_the_way_items: items.filter((i) => i.to_buy === 0 && waiting.has(i.id)),
          generated_at: new Date().toISOString(),
        },
      ];
    }
    if (p.endsWith("/inventory/ops/")) {
      const ops = (body as { ops: Operation[] }).ops;
      if (this.poisonOp && ops.some(this.poisonOp)) return [500, { error: "boom" }];
      if (this.outdatedOps)
        return [
          200,
          {
            results: ops.map((o) => ({
              client_op_id: o.client_op_id,
              result: "rejected",
              reason: "unsupported_version",
            })),
          },
        ];
      for (const op of ops)
        if (op.op === "mark_ordered") this.ordersAt.set(op.args.order_id as string, new Date().toISOString());
      const results = this.server.apply(ops, ME.id);
      ops.forEach((op, i) => {
        if (op.op !== "buy" || results[i]?.result !== "applied") return;
        for (const [id, o] of this.server.orders)
          if (o.item === op.target && o.status === "open" && !this.boughtSince.has(id))
            this.boughtSince.set(id, { at: new Date().toISOString(), by: ME.id });
      });
      // The engine answers with the item's full payload; the model answers with its state only.
      for (const r of results) if (r.item) r.item = this.payload(r.item.id);
      return [200, { results }];
    }
    if (p.endsWith("/inventory/suggestions/")) {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const items = [...this.data.entries()]
        // Name or keywords, as the server searches (2026-11-23).
        .filter(([, d]) => {
          // Each part folded on its own, as search_text: a query never spans the name and the keywords.
          return q && `${foldAccents(d.name)}\n${foldAccents(d.keywords ?? "")}`.includes(foldAccents(q));
        })
        .map(([id]) => this.payload(id));
      return [200, { items, categories: [], stores: [] }];
    }
    const listItems = p.match(/\/inventory\/lists\/([^/]+)\/items\/$/);
    if (listItems) {
      const listId = listItems[1]!;
      if (method === "POST") {
        const b = body as { name: string; mode?: string };
        const existing = [...this.data.entries()].find(
          ([, d]) => d.list === listId && d.name.toLowerCase() === b.name.toLowerCase()
        );
        if (existing) return [409, { error: "exists", item: this.payload(existing[0]) }];
        const id = uid("4");
        const mode = (b.mode ?? "on_demand") as ItemState["mode"];
        this.server.items.set(id, state(id, mode, mode === "on_demand" || mode === "pinned" ? { needed: true } : {}));
        this.data.set(id, { name: b.name, list: listId });
        return [201, this.payload(id)];
      }
      if (this.listWithoutItems) return [200, {}];
      const ids = [...this.data.entries()].filter(([, d]) => d.list === listId).map(([id]) => id);
      return [
        200,
        {
          items: ids.map((id) => this.payload(id)),
          open_orders: this.openOrders().filter((o) => ids.includes(o.item)),
        },
      ];
    }
    const history = p.match(/\/inventory\/items\/([^/]+)\/history\/$/);
    if (history) return [200, []];
    if (path === STORAGE) return [201, {}];
    const photo = p.match(/\/inventory\/items\/([^/]+)\/photo\/(?:([^/]+)\/)?$/);
    if (photo) {
      const d = this.data.get(photo[1]!)!;
      if (method === "POST" && !photo[2]) {
        const assetId = uid("9");
        this.pendingPhotos.add(assetId);
        return [200, { asset_id: assetId, upload_data: { url: STORAGE, fields: { key: `k-${assetId}` } } }];
      }
      if (method === "PATCH" && photo[2] && this.pendingPhotos.has(photo[2])) {
        d.photo = photo[2];
        return [200, this.payload(photo[1]!)];
      }
      if (method === "DELETE" && !photo[2]) {
        d.photo = null;
        return [200, this.payload(photo[1]!)];
      }
    }
    const item = p.match(/\/inventory\/items\/([^/]+)\/$/);
    if (item && method === "DELETE") {
      // As the server: soft-deleted, gone from every read (APLANE-81).
      if (!this.data.delete(item[1]!)) return [404, { error: "not found" }];
      this.server.items.delete(item[1]!);
      return [204, null];
    }
    if (item && method === "PATCH") {
      const d = this.data.get(item[1]!)!;
      const b = body as Record<string, unknown>;
      if (typeof b.name === "string") d.name = b.name;
      if (typeof b.category === "string") d.category = b.category;
      if (typeof b.inventory_list === "string") d.list = b.inventory_list;
      if ("min_quantity" in b) this.server.items.get(item[1]!)!.min_quantity = b.min_quantity as number | null;
      return [200, this.payload(item[1]!)];
    }
    return [404, { error: "not found" }];
  }

  fetch: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path, body });
    const bytes = method === "GET" && path.match(/\/inventory\/items\/([^/]+)\/photo\/([^/]+)\/$/);
    if (bytes) {
      this.photoReads.push(bytes[2]!);
      if (this.photoGate) await this.photoGate;
      if (this.photoFail === "drop") throw new TypeError("Failed to fetch");
      const found = this.data.get(bytes[1]!)?.photo === bytes[2];
      if (this.photoFail || !found)
        return new Response("{}", { status: this.photoFail ?? 404, headers: { "content-type": "application/json" } });
      return new Response(new Uint8Array(this.photoBytes), { headers: { "content-type": "image/jpeg" } });
    }
    if (path === STORAGE && this.onStorage) await this.onStorage();
    if (this.dropHistory && path.endsWith("/history/")) throw new TypeError("Failed to fetch");
    if (this.dropProjects && /\/api\/workspaces\/[^/]+\/projects\/$/.test(path)) throw new TypeError("Failed to fetch");
    if (this.fail) {
      const json = this.fail.json;
      return new Response(json === undefined ? "<html></html>" : JSON.stringify(json), {
        status: this.fail.status,
        headers: { "content-type": json === undefined ? "text/html" : "application/json" },
      });
    }
    const [status, out] = this.route(method, path, body);
    // A 204 has no body (the Response constructor refuses one), as the server's DELETE answers.
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(out), { status, headers: { "content-type": "application/json" } });
  };
}
