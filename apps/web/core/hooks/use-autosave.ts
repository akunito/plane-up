/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import type { TNameDescriptionLoader } from "@plane/types";

const SAVE_DELAY = 1500;

export type TSaveResult = { isSaved: boolean; status?: number };

export type TAutosaveEdit = {
  text: string;
  /** The editor added block ids, nobody typed */
  isMigrationUpdate?: boolean;
};

type TReport = (status: TNameDescriptionLoader) => void;

/** The server will refuse the same request again. Not so without a session, after a timeout or after too many requests. */
const isFinal = (status = 0) => status >= 400 && status < 500 && ![401, 408, 429].includes(status);

/**
 * The unsaved text of one field of one item. It lives outside the components: an item can be closed while a save runs
 * and opened again before that ends, and then goes on from here and not from the older text in the store.
 */
class AutosaveQueue {
  /** The newest edit that the server has not confirmed */
  unsaved: TAutosaveEdit | undefined;
  refusal: "temporary" | "final" | undefined;
  send: (edit: TAutosaveEdit, isRetry: boolean) => Promise<TSaveResult> = async () => ({ isSaved: false });
  /** One for each open view of the field */
  reports = new Set<TReport>();
  private saving: TAutosaveEdit | undefined;
  private running = Promise.resolve();
  private isRequested = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private id: string,
    public saved: string
  ) {}

  private report(status: TNameDescriptionLoader) {
    for (const report of this.reports) report(status);
  }

  open(report: TReport) {
    queues.set(this.id, this);
    this.reports.add(report);
    report(this.unsaved ? (this.refusal ? "failed" : "submitting") : "saved");
  }

  close(report: TReport) {
    // The view goes on to another item
    report("saved");
    this.reports.delete(report);
    void this.save();
  }

  change(edit: TAutosaveEdit) {
    // With an edit pending, typing back to the saved text is an edit too: the pending one would be saved otherwise
    if (!this.unsaved && edit.text === this.saved) return;
    // A migration update leaves no history, so it may not take a person's unsaved words along
    const isMigrationUpdate = !!edit.isMigrationUpdate && (this.unsaved?.isMigrationUpdate ?? true);
    this.unsaved = { ...edit, isMigrationUpdate };
    this.refusal = undefined;
    this.report("submitting");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), SAVE_DELAY);
  }

  /** Forget what is not on its way yet */
  drop() {
    clearTimeout(this.timer);
    this.unsaved = this.saving;
    this.refusal = undefined;
    this.report(this.saving ? "submitting" : "saved");
  }

  /** A value from the store. It ends an edit that nobody typed, and no other. */
  receive(value: string) {
    if (this.unsaved) {
      if (this.saving || !this.unsaved.isMigrationUpdate || value === this.saved) return;
      this.drop();
    }
    this.saved = value;
  }

  /** Ends when nothing is on its way any more */
  save() {
    clearTimeout(this.timer);
    this.isRequested = true;
    if (!this.saving) this.running = this.run();
    return this.running;
  }

  /** Sends what a person typed. Block ids alone wait for their delay: a newer text from outside may still cancel them. */
  flush() {
    return this.unsaved && !this.unsaved.isMigrationUpdate ? this.save() : this.running;
  }

  /** One request at a time: an older text that arrives after a newer one would replace it on the server */
  private async run() {
    while (this.isRequested && this.unsaved && this.refusal !== "final") {
      this.isRequested = false;
      const edit = this.unsaved;
      this.saving = edit;
      this.report("submitting");
      const { isSaved, status } = await this.send(edit, !!this.refusal).catch((): TSaveResult => ({ isSaved: false }));
      this.saving = undefined;
      if (isSaved) this.saved = edit.text;
      // Newer text exists: it has its own save coming, which will report
      if (this.unsaved !== edit) continue;
      // 404: there is no item any more to save it to
      if (isSaved || status === 404) this.unsaved = undefined;
      this.refusal = this.unsaved && (isFinal(status) ? "final" : "temporary");
      this.report(isSaved ? "submitted" : "failed");
    }
    this.isRequested = false;
    if (!this.unsaved && !this.reports.size) queues.delete(this.id);
  }
}

const queues = new Map<string, AutosaveQueue>();

/** What one account typed must not go out as the next one */
export const clearAutosave = () => {
  for (const queue of queues.values()) queue.unsaved = undefined;
  queues.clear();
};

const FIELDS = { name: "title", description_html: "description" } as const;
type TItemTexts = { name?: string; description_html?: string };

const getTyped = (id: string) => {
  const edit = queues.get(id)?.unsaved;
  // Block ids alone are no words, and the text around them may be older than the server's
  return edit?.isMigrationUpdate ? undefined : edit?.text;
};

/** The words that stand on the screen and are not in the store or on the server yet, for a dialog with a copy of the item */
export const getUnsavedTexts = (itemId: string | undefined): TItemTexts => ({
  name: getTyped(`${FIELDS.name}:${itemId}`),
  description_html: getTyped(`${FIELDS.description_html}:${itemId}`),
});

/** Sends what was typed and waits for the answers. A failed text stays in its queue. */
export const flushAutosave = (itemId: string | undefined) =>
  Promise.all(Object.values(FIELDS).map((field) => queues.get(`${field}:${itemId}`)?.flush()));

/** These fields were saved past the queue: an older text that was refused must not go out again over them */
export const dropUnsaved = (itemId: string, savedFields: object) => {
  for (const [key, field] of Object.entries(FIELDS)) if (key in savedFields) queues.get(`${field}:${itemId}`)?.drop();
};

const retryRefused = () => {
  if (document.visibilityState === "hidden") return;
  for (const queue of queues.values()) if (queue.refusal) void queue.save();
};

/** Saves sent now have to outlive the page. Until it comes back from the page cache: the stores send some turns later. */
export let isLeaving = false;

const sendAndLeave = () => {
  isLeaving = true;
  // Past the queue, which waits for a running save: that one ends with the page. If the page comes back, it goes on.
  for (const queue of queues.values())
    if (queue.unsaved && queue.refusal !== "final") void queue.send(queue.unsaved, true).catch(() => {});
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", sendAndLeave);
  window.addEventListener("pageshow", () => {
    isLeaving = false;
  });
  window.addEventListener("online", retryRefused);
  document.addEventListener("visibilitychange", retryRefused);
  // Also for an item that is closed by now
  window.addEventListener("beforeunload", (event) => {
    for (const queue of queues.values()) if (queue.unsaved) event.preventDefault();
  });
}

type TArgs = {
  /** Field and item. The component must be keyed by the item. */
  id: string;
  value: string;
  /** Tells the user about a failure, unless it is a retry */
  send: AutosaveQueue["send"];
  report: TReport;
};

export const useAutosave = ({ id, value, send, report }: TArgs) => {
  const [queue] = useState(() => {
    const existing = queues.get(id);
    existing?.receive(value);
    return existing ?? new AutosaveQueue(id, value);
  });

  // A save outlives the render that asked for it
  useEffect(() => {
    queue.send = send;
  });

  useEffect(() => {
    queue.open(report);
    return () => queue.close(report);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue]);

  useEffect(() => queue.receive(value), [queue, value]);

  return queue;
};
