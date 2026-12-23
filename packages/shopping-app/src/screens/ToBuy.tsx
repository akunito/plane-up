// The to-buy list: grouped rows with ticks, "On the way", and "Done" kept on this device (mockup Main).

import { useMemo, useState } from "react";
import type { AppState } from "../controller";
import type { Grouping, Order, Row } from "../model";
import { board, group, personName } from "../model";
import { shortDate } from "../i18n";
import type { Key } from "../i18n";
import { prefs } from "../store";
import { Ago, Icon, Rich, StateBadge, useCtx, useTick } from "../ui";
import { Thumb } from "../photo-view";
import { ArrivalDialog, BottomBar, OrderDialog, QueueStatus, Tabs, WorkspacePicker, errorText } from "./common";

const GROUPINGS: readonly Grouping[] = ["category", "store", "list", "urgency"];

export function groupLabel(t: (k: Key) => string, grouping: Grouping, label: string): string {
  if (grouping === "urgency") return t(`urgency_${label}` as Key);
  if (!label) return t(grouping === "store" ? "no_store" : "no_category");
  return label;
}

/** Approximates the server's normalise_item_name (NFKC, runs of spaces folded, casefold()): toUpperCase().toLowerCase()
 * is locale-independent and maps ß→ss as casefold does; it is not casefold for every script. */
export const nameKey = (name: string) =>
  name.normalize("NFKC").split(/\s+/).filter(Boolean).join(" ").toUpperCase().toLowerCase();

type Labelled = { toBuy: Set<string>; onTheWay: Set<string> };

/** Ids of rows whose name repeats in another list among the given rows. */
function repeated(rows: (Row | null | undefined)[]): Set<string> {
  const keyed: [Row, string][] = [];
  const lists = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r) continue;
    const k = nameKey(r.data.name);
    keyed.push([r, k]);
    const set = lists.get(k);
    if (set) set.add(r.data.list.id);
    else lists.set(k, new Set([r.data.list.id]));
  }
  const out = new Set<string>();
  for (const [r, k] of keyed) if (lists.get(k)!.size > 1) out.add(r.id);
  return out;
}

/** APLANE-85: rows carry no list name, except where it is the only way to tell rows apart — a name that appears in
 * more than one list among the rows shown (the three Suplements lists hold identical names). Never with a list
 * filter (it names the list). Grouped by list, the to-buy rows sit under their list's header, but "On the way" is
 * one flat section whatever the grouping, so its rows are still labelled among themselves. */
export function listLabelled(
  toBuy: Row[],
  onTheWay: (Row | null | undefined)[],
  filtered: boolean,
  grouping: Grouping
): Labelled {
  if (filtered) return { toBuy: new Set(), onTheWay: new Set() };
  if (grouping === "list") return { toBuy: new Set(), onTheWay: repeated(onTheWay) };
  const both = repeated([...toBuy, ...onTheWay]);
  return { toBuy: both, onTheWay: both };
}

/** The quantity a tick buys: what the list asks for; a pinned, needed or level item buys one. */
export function tickArgs(row: Row): Record<string, unknown> {
  return row.state.mode === "units" ? { quantity: row.quantity } : {};
}

export function ToBuy({ s }: { s: AppState }) {
  const { c, t, locale } = useCtx();
  useTick(60_000);
  const [listFilter, setListFilter] = useState(prefs.get("listFilter") ?? "");
  const [ordering, setOrdering] = useState<Row | null>(null);
  const [arriving, setArriving] = useState<{ itemId: string; name: string; orders: Order[] } | null>(null);
  const b = useMemo(() => board(s.known, s.queue, s.orders, s.covered), [s.known, s.queue, s.orders, s.covered]);
  const lists = s.lists?.lists ?? [];
  const filter = lists.some((l) => l.id === listFilter) ? listFilter : "";
  const rows = filter ? b.toBuy.filter((r) => r.data.list.id === filter) : b.toBuy;
  const grouping = s.preferences.default_grouping;
  const groups = group(rows, grouping, s.preferences.category_order);
  const done = filter ? b.done.filter((r) => r.data.list.id === filter) : b.done;
  const onTheWay = filter ? b.onTheWay.filter((o) => o.row?.data.list.id === filter) : b.onTheWay;
  const labelled = useMemo(
    () =>
      listLabelled(
        rows,
        onTheWay.map((o) => o.row),
        !!filter,
        grouping
      ),
    [rows, onTheWay, filter, grouping]
  );

  return (
    <div className="screen">
      <Tabs active="shopping" counts={{ missing: b.count }} />
      <div className="toolbar">
        <label className="select">
          <span className="visually-hidden">{t("group_by", { grouping: "" })}</span>
          <select
            value={grouping}
            onChange={async (e) => {
              const out = await c.setGrouping(e.target.value as Grouping);
              if (!out.ok) c.showToast(t("save_failed", { error: errorText(t, out.error) }));
            }}
          >
            {GROUPINGS.map((g) => (
              <option key={g} value={g}>
                {t("group_by", { grouping: t(`grouping_${g}`) })}
              </option>
            ))}
          </select>
          {Icon.down()}
        </label>
        <label className="select">
          <span className="visually-hidden">{t("list")}</span>
          <select
            value={filter}
            onChange={(e) => {
              setListFilter(e.target.value);
              prefs.set("listFilter", e.target.value || null);
            }}
          >
            <option value="">{t("all_lists")}</option>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          {Icon.down()}
        </label>
      </div>
      <QueueStatus s={s} />
      <main className="scroll">
        {groups.length === 0 && done.length === 0 ? <p className="empty">{t("empty_list")}</p> : null}
        {groups.map((g) => (
          <section key={g.key} aria-label={groupLabel(t, grouping, g.label)}>
            <h2 className="group">{groupLabel(t, grouping, g.label)}</h2>
            {g.rows.map((row) =>
              row.data.buy_online ? (
                <div className={row.data.photo ? "row has-photo" : "row"} key={row.id} data-item={row.id}>
                  <span className="lead muted">{Icon.external()}</span>
                  <div className="grow">
                    <a href={`#/item/${row.id}`} className="name block">
                      {row.data.name}
                      {row.quantity > 1 ? <span className="muted"> ×{row.quantity}</span> : null}
                    </a>
                    {row.state.mode === "units" || labelled.toBuy.has(row.id) ? (
                      <span className="sub block">
                        {[
                          labelled.toBuy.has(row.id) ? row.data.list.name : null,
                          row.state.mode === "units"
                            ? t("badge_below", {
                                have: Math.max(row.state.quantity ?? 0, 0),
                                min: row.state.min_quantity ?? 0,
                              })
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : null}
                  </div>
                  <RowPhoto row={row} />
                  <button
                    type="button"
                    className="secondary"
                    aria-label={t("item_action", { item: row.data.name, action: t("mark_ordered") })}
                    onClick={() => setOrdering(row)}
                  >
                    {t("mark_ordered")}
                  </button>
                </div>
              ) : (
                <ToBuyRow key={row.id} row={row} listName={labelled.toBuy.has(row.id)} />
              )
            )}
          </section>
        ))}
        {onTheWay.length > 0 ? (
          <section aria-label={t("on_the_way", { n: onTheWay.length })}>
            <h2 className="group divided">{t("on_the_way", { n: onTheWay.length })}</h2>
            {onTheWay.map(({ order, row }) => {
              const name = row?.data.name ?? order.item_name ?? t("unknown_item");
              const by = personName(s.lists, order.bought_since_by) ?? t("someone");
              return (
                <div className={`row${order.overdue ? " overdue" : ""}`} key={order.id} data-order={order.id}>
                  <span className="lead accent">{Icon.truck()}</span>
                  <div className="grow">
                    <span className="name block">
                      {name}
                      <span className="muted"> ×{order.quantity}</span>
                    </span>
                    <span className="sub block">
                      {[row && labelled.onTheWay.has(row.id) ? row.data.list.name : null, order.reference]
                        .filter(Boolean)
                        .map((part) => `${part} · `)}
                      <Rich k="ordered_ago" vars={{ when: <Ago at={order.ordered_at} /> }} />
                      {order.expected_on ? ` · ${t("expected", { date: shortDate(locale, order.expected_on) })}` : ""}
                    </span>
                    {order.overdue ? <span className="badge danger">{t("overdue")}</span> : null}
                    {order.bought_since_at ? (
                      <span className="sub warn-text">
                        <Rich k="bought_since" vars={{ name: by, when: <Ago at={order.bought_since_at} /> }} />{" "}
                        <button
                          type="button"
                          className="link"
                          aria-label={t("item_action", { item: name, action: t("cancel_order") })}
                          onClick={() =>
                            void c.act(
                              "cancel",
                              order.item,
                              { order_id: order.id },
                              { toast: t("toast_cancelled", { item: name }) }
                            )
                          }
                        >
                          {t("cancel_order")}
                        </button>
                      </span>
                    ) : null}
                  </div>
                  {row ? (
                    <button
                      type="button"
                      className="secondary"
                      aria-label={t("arrived_label", { item: name })}
                      onClick={() => setArriving({ itemId: order.item, name, orders: row.orders })}
                    >
                      {t("arrived")}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </section>
        ) : null}
        <DoneSection rows={done} />
        <WorkspacePicker />
      </main>
      <BottomBar />
      {ordering ? <OrderDialog row={ordering} onClose={() => setOrdering(null)} /> : null}
      {arriving ? <ArrivalDialog {...arriving} onClose={() => setArriving(null)} /> : null}
    </div>
  );
}

/** Nothing at all for an item without a photo: its row stays exactly as it was. */
export function RowPhoto({ row }: { row: Row }) {
  const { id, data } = row;
  return data.photo ? <Thumb item={id} project={data.project.id} asset={data.photo} name={data.name} /> : null;
}

function ToBuyRow({ row, listName }: { row: Row; listName: boolean }) {
  const { c, t } = useCtx();
  const item = row.data.name;
  // APLANE-85 (Diego 2026-11-30): no "Pinned" word, and the list name only where the name repeats across lists
  // (listLabelled) — they squeezed the item name to 4–5 lines on the phone. A pinned row keeps the icon alone,
  // named for screen readers and tests.
  const pinned = row.state.mode === "pinned";
  const pin = pinned ? (
    <span role="img" aria-label={t("badge_pinned")} title={t("badge_pinned")}>
      {Icon.pin(true, 13)}
    </span>
  ) : null;
  return (
    <label className={row.data.photo ? "row has-photo" : "row"} data-item={row.id}>
      <input
        type="checkbox"
        className="tick"
        checked={false}
        aria-label={t("tick_label", { item })}
        onChange={() => void c.act("buy", row.id, tickArgs(row), { tick: true, toast: t("toast_bought", { item }) })}
      />
      <span className="name grow">
        {item}
        {row.quantity > 1 ? <span className="muted"> ×{row.quantity}</span> : null}
      </span>
      <RowPhoto row={row} />
      {listName ? (
        <span className="sub inline">
          {row.data.list.name}
          {pin}
        </span>
      ) : pinned ? (
        <span className="sub icon-only inline">{pin}</span>
      ) : null}
      <StateBadge state={row.state} />
    </label>
  );
}

export function DoneSection({ rows, big }: { rows: Row[]; big?: boolean }) {
  const { c, t } = useCtx();
  if (rows.length === 0) return null;
  return (
    <section aria-label={t("done_header", { n: rows.length })}>
      <h2 className="group divided">{t("done_header", { n: rows.length })}</h2>
      {rows.map((row) => (
        <label className={`row done${big ? " big" : ""}`} key={row.id} data-done={row.id}>
          <input
            type="checkbox"
            className="tick"
            checked
            aria-label={t("untick_label", { item: row.data.name })}
            onChange={async () => {
              const id = c.get().queue.done[row.id];
              const ok = id ? await c.undo(id) : false;
              c.showToast(t(ok ? "toast_undone" : "toast_cannot_undo"));
            }}
          />
          <span className="name grow">{row.data.name}</span>
        </label>
      ))}
    </section>
  );
}
