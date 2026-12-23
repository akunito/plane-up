// Pieces several screens share: the header tabs, the queue's status line, the bottom bar, the order and
// arrival dialogs.

import { useEffect, useState, useSyncExternalStore } from "react";
import { newUuid, waiting, heldEntries, isHeld } from "@plane/inventory";
import type { AppState } from "../controller";
import type { Order, Row } from "../model";
import { audience, personName, projectOf } from "../model";
import { ago, listNames } from "../i18n";
import type { T } from "../i18n";
import { Ago, Dialog, Icon, NumberField, Rich, parseIntStrict, useCtx } from "../ui";
import { NavToggle } from "./Nav";

/** counts: the to-buy counter as an icon and a number (cart: missing; pinned rows count too since APLANE-77), the
 * sentence for screen readers.
 * The sentence did not fit beside the Plane menu toggle and the tabs at 360 px in any language (APLANE-73
 * mockup: 0 of 6 cases on one line; icons: 6 of 6). */
export function Tabs({ active, counts }: { active: "shopping" | "inventory"; counts?: { missing: number } }) {
  const { t } = useCtx();
  return (
    <header className="topbar">
      <NavToggle current={active === "shopping"} />
      <nav className="tabs" aria-label={t("tab_shopping") + " / " + t("tab_inventory")}>
        <a href="#/" className="tab" aria-current={active === "shopping" ? "page" : undefined}>
          {t("tab_shopping")}
        </a>
        <a href="#/inventory" className="tab" aria-current={active === "inventory" ? "page" : undefined}>
          {t("tab_inventory")}
        </a>
      </nav>
      <span className="spacer" />
      {counts ? (
        <span className="muted small counts">
          <span className="visually-hidden">{t("summary", counts)}</span>
          {/* The hover title lives on the hidden part: on the outer span Chromium may expose it as a name and
              TalkBack read the sentence twice (re-review). */}
          <span className="counts-shown" aria-hidden="true" title={t("summary", counts)}>
            <span className="count">
              {Icon.cart(14)}
              {counts.missing}
            </span>
          </span>
        </span>
      ) : null}
      {active === "inventory" ? (
        <a href="#/capture" className="icon-button" aria-label={t("new_item")}>
          {Icon.plus(20)}
        </a>
      ) : null}
    </header>
  );
}

/** How many changes wait, at all times, and why sending fails when it does (plan, phase 6 / M10). */
/** A tap that is simply on its way is not news: "Waiting to be sent" shows only once the oldest one has waited this
 * long. Shown at once it flashed for ~70 ms on every tap and pushed the whole list down and back (owner, 2026-11-26:
 * "la lista salta un momento"; measured on dev: +55 px, then back on the answer). */
export const WAITING_SHOWN_AFTER_MS = 2000;

export function QueueStatus({ s }: { s: AppState }) {
  const { t, now, locale } = useCtx();
  const n = waiting(s.queue);
  const held = heldEntries(s.queue, now()).length;
  const failure = s.queue.failure;
  const notices = s.queue.notices.length;
  const oldest = s.queue.entries[0]?.tappedAt ?? 0;
  // A tap "from the future" (the clock moved back) counts as old: shown, never hidden for the length of the skew.
  const age = now() - oldest;
  const quietFor =
    n > 0 && held === 0 && notices === 0 && !failure && !s.connection && !s.storageProblem && age >= 0
      ? WAITING_SHOWN_AFTER_MS - age
      : 0;
  // Render again when the quiet time is over, in case nothing else does.
  const [, wake] = useState(0);
  useEffect(() => {
    if (quietFor <= 0) return;
    const id = setTimeout(() => wake((x) => x + 1), quietFor + 50);
    return () => clearTimeout(id);
  }, [quietFor]);
  // data-waiting: the queue's real length for the E2E (the line itself now waits 2 s before showing).
  if (quietFor > 0 || (n === 0 && notices === 0 && !failure && !s.connection && !s.storageProblem))
    return <span hidden data-waiting={n} />;
  let text: string | null = null;
  // No network is said plainly, with the age of what is shown when the app opened from its snapshot.
  if (s.connection === "offline" || (s.offlineSince !== null && s.connection))
    text =
      s.offlineSince !== null ? t("offline_since", { when: ago(locale, s.offlineSince, now()) }) : t("offline_now");
  // A held head is why nothing goes, whatever failure the queue last recorded (decision 3 audit: an offline
  // failure stayed on screen after coverage returned, saying the changes would be sent).
  else if (s.queue.entries[0] && isHeld(s.queue.entries[0], now())) text = t("held_waiting", { n: held });
  else if (failure && n > 0)
    text = t(`failure_${failure.kind}`, { error: failure.error ?? String(failure.status ?? "") });
  else if (s.connection) text = t("refresh_failed");
  return (
    <div
      className={`status${failure || s.connection || held > 0 || s.storageProblem ? " warn" : ""}`}
      role="status"
      data-waiting={n}
    >
      <span className="grow">
        {s.storageProblem ? <span className="block">{t(`storage_${s.storageProblem}`)}</span> : null}
        {text ? <span className="block">{text}</span> : null}
        {n > 0 ? <span className="block">{t("waiting", { n })}</span> : null}
      </span>
      {n > 0 || notices > 0 || held > 0 ? (
        <a href="#/pending" className="chip">
          {t("review")}
          {notices > 0 ? ` · ${notices}` : ""}
        </a>
      ) : null}
    </div>
  );
}

export function BottomBar() {
  const { t } = useCtx();
  return (
    <footer className="bottombar">
      <a href="#/capture" className="search-link">
        {Icon.search()}
        {t("capture_or_search")}
      </a>
      <a href="#/shop" className="primary">
        {Icon.cart()}
        {t("shopping_mode")}
      </a>
    </footer>
  );
}

/** The app's own codes in the person's language; a server's own error text stays as it came (phase 9 review). */
export function errorText(t: T, error: string): string {
  if (error === "offline") return t("err_offline");
  if (error === "server") return t("err_server");
  if (error === "signed_out_app" || error === "signed_out_proxy") return t("err_signed_out");
  if (error === "gone") return t("reason_gone");
  if (error === "exists") return t("err_exists");
  return error;
}

/** "with Aga", "only you", "public project…": who can see the list (brief: Privacy). */
export function AudienceText({ s, projectId }: { s: AppState; projectId: string }) {
  const { t, locale } = useCtx();
  const project = projectOf(s.lists, projectId);
  if (!project || !s.lists) return null;
  const a = audience(project, s.lists.me.id);
  const parts = [t("list_project", { project: project.name })];
  if (a.kind === "only_you") parts.push(t("aud_only_you"));
  else if (a.names.length > 0) parts.push(t("aud_people", { names: listNames(locale, a.names) }));
  if (a.kind === "public") parts.push(t("aud_public"));
  if (a.kind === "admins") parts.push(t("aud_admins", { n: a.admins }));
  return <>{parts.join(" · ")}</>;
}

export function OrderDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const { c, t } = useCtx();
  const item = row.data.name;
  const [quantity, setQuantity] = useState(String(Math.max(row.quantity, 1)));
  const [reference, setReference] = useState("");
  const [expected, setExpected] = useState("");
  const qty = parseIntStrict(quantity);
  const valid = qty !== null && qty >= 1;
  return (
    <Dialog title={t("order_title", { item })} onClose={onClose}>
      {row.orders.length > 0 ? (
        <p className="notice warn" role="alert">
          {t("open_order_warning", { item })}
        </p>
      ) : null}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          const args: Record<string, unknown> = { order_id: newUuid(), quantity: qty };
          if (reference.trim()) args.reference = reference.trim();
          if (expected) args.expected_on = expected;
          void c.act("mark_ordered", row.id, args, { toast: t("toast_ordered", { item }) });
          onClose();
        }}
      >
        <NumberField label={t("quantity")} value={quantity} onChange={setQuantity} min={1} />
        <label className="field">
          <span>{t("reference")}</span>
          <input type="text" maxLength={255} value={reference} onChange={(e) => setReference(e.target.value)} />
        </label>
        <label className="field">
          <span>{t("expected_on")}</span>
          <input type="date" value={expected} onChange={(e) => setExpected(e.target.value)} />
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            {t("cancel")}
          </button>
          <button type="submit" className="primary" disabled={!valid}>
            {t("mark_ordered")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Which order arrived (asked only when there are several) and how much of it. */
export function ArrivalDialog({
  itemId,
  name,
  orders,
  onClose,
}: {
  itemId: string;
  name: string;
  orders: Order[];
  onClose: () => void;
}) {
  const { c, t } = useCtx();
  const [orderId, setOrderId] = useState(orders[0]?.id ?? "");
  const order = orders.find((o) => o.id === orderId) ?? orders[0];
  const [quantity, setQuantity] = useState(String(order?.quantity ?? 1));
  if (!order) return null;
  const qty = parseIntStrict(quantity);
  const valid = qty !== null && qty >= 1;
  return (
    <Dialog title={t("arrival_title", { item: name })} onClose={onClose}>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          void c.act(
            "arrived",
            itemId,
            { order_id: order.id, quantity: qty },
            { orderQuantity: order.quantity, toast: t("toast_arrived", { item: name }) }
          );
          onClose();
        }}
      >
        {orders.length > 1 ? (
          <fieldset className="field">
            <legend>{t("which_order")}</legend>
            {orders.map((o) => (
              <label key={o.id} className="radio">
                <input
                  type="radio"
                  name="order"
                  checked={o.id === order.id}
                  onChange={() => {
                    setOrderId(o.id);
                    setQuantity(String(o.quantity));
                  }}
                />
                <Rich k="order_option" vars={{ n: o.quantity, when: <Ago at={o.ordered_at} /> }} />
                {o.reference ? ` · ${o.reference}` : ""}
              </label>
            ))}
          </fieldset>
        ) : null}
        <NumberField label={t("received_quantity")} value={quantity} onChange={setQuantity} min={1} />
        <p className="muted small">{t("partial_hint")}</p>
        <div className="dialog-actions">
          <button
            type="button"
            className="secondary"
            aria-label={t("item_action", { item: name, action: t("cancel_order") })}
            onClick={() => {
              void c.act("cancel", itemId, { order_id: order.id }, { toast: t("toast_cancelled", { item: name }) });
              onClose();
            }}
          >
            {t("cancel_order")}
          </button>
          <button type="submit" className="primary" disabled={!valid}>
            {t("arrived")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** "bought 3 days ago", and by whom when that was someone else (S17: the other person sees who bought it). */
export function BoughtAgo({ at, by }: { at: string; by: string | null }) {
  const { c, t } = useCtx();
  const lists = c.get().lists;
  const who = by && lists && by !== lists.me.id ? (personName(lists, by) ?? t("someone")) : null;
  return who ? (
    <Rich k="bought_ago_by" vars={{ when: <Ago at={at} />, who }} />
  ) : (
    <Rich k="bought_ago" vars={{ when: <Ago at={at} /> }} />
  );
}

/**
 * Shown only to someone in more than one workspace. Inside the list's scroll area: drawn after the 100 %-high screen
 * it sat below the fold for every such person (phase 9, measured on the Realme).
 */
export function WorkspacePicker() {
  const { c, t } = useCtx();
  const s = useSyncExternalStore(c.subscribe, c.get);
  if (s.workspaces.length < 2) return null;
  return (
    <label className="select workspace">
      <span className="muted small">{t("workspace")}</span>
      <select value={s.slug} onChange={(e) => void c.switchWorkspace(e.target.value)}>
        {s.workspaces.map((w) => (
          <option key={w.slug} value={w.slug}>
            {w.name}
          </option>
        ))}
      </select>
    </label>
  );
}
