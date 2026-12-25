/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import type { TNameDescriptionLoader } from "@plane/types";

const SAVE_DELAY = 1500;
/** Refusals in a row after which only a new edit or closing sends again: each one shows an error */
const MAX_ATTEMPTS = 5;

export type TAutosaveEdit = {
  text: string;
  json?: object;
  /** The editor added block ids, nobody typed */
  isMigrationUpdate?: boolean;
};

/**
 * The unsaved text of one field of one item. It lives outside the components: an item can be closed while a save runs
 * and opened again before that ends, and then goes on from here and not from the older text in the store.
 */
class AutosaveQueue {
  /** The newest edit that the server has not confirmed */
  unsaved: TAutosaveEdit | undefined;
  isRefused = false;
  attempts = 0;
  send: (edit: TAutosaveEdit) => Promise<void> = async () => {};
  report: (status: TNameDescriptionLoader) => void = () => {};
  private saving: TAutosaveEdit | undefined;
  private isRequested = false;
  /** A newer text of somebody else arrived after the unsaved one was typed */
  private isOvertaken = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(public saved: string) {}

  open(value: string) {
    if (!this.unsaved && !this.saving) this.saved = value;
    return this;
  }

  change(edit: TAutosaveEdit) {
    // With an edit pending, typing back to the saved text is an edit too: the pending one would be saved otherwise
    if (!this.unsaved && edit.text === this.saved) return;
    // A migration update leaves no history, so it may not take a person's unsaved words along
    const isMigrationUpdate = !!edit.isMigrationUpdate && (this.unsaved?.isMigrationUpdate ?? true);
    this.unsaved = { ...edit, isMigrationUpdate };
    if (!edit.isMigrationUpdate) {
      this.isRefused = this.isOvertaken = false;
      this.attempts = 0;
    }
    this.report("submitting");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), SAVE_DELAY);
  }

  drop() {
    clearTimeout(this.timer);
    this.unsaved = undefined;
    this.isRefused = this.isOvertaken = false;
    this.report("saved");
  }

  /** Take a value from the store. True when it is new and the field has to show it. */
  receive(value: string) {
    // The store takes an edit before the server does, and puts the old text back when it is refused
    if (value === this.saved || value === this.saving?.text || value === this.unsaved?.text) return false;
    if (this.unsaved && (this.saving || !this.unsaved.isMigrationUpdate)) {
      this.isOvertaken = true;
      return false;
    }
    if (this.unsaved) this.drop();
    this.saved = value;
    return true;
  }

  /** One request at a time: an older text that arrives after a newer one would replace it on the server */
  async save() {
    clearTimeout(this.timer);
    this.isRequested = true;
    if (this.saving) return;
    while (this.isRequested && this.unsaved) {
      this.isRequested = false;
      // Sent again, it would replace what somebody else wrote since. It stays here, shown as not saved.
      if (this.isRefused && this.isOvertaken) {
        this.report("failed");
        break;
      }
      const edit = this.unsaved;
      this.saving = edit;
      this.report("submitting");
      let isSaved = false;
      try {
        await this.send(edit);
        isSaved = true;
        this.saved = edit.text;
      } catch (error) {
        console.error("Autosave failed:", error);
      }
      this.saving = undefined;
      // Newer text exists: it has its own save coming, which will report
      if (this.unsaved !== edit) continue;
      this.isRefused = !isSaved;
      if (isSaved) {
        this.unsaved = undefined;
        this.isOvertaken = false;
      } else this.attempts++;
      this.report(isSaved ? "submitted" : "failed");
    }
    this.isRequested = false;
  }
}

const queues = new Map<string, AutosaveQueue>();

const openQueue = (id: string, value: string) => {
  const queue = queues.get(id)?.open(value) ?? new AutosaveQueue(value);
  queues.set(id, queue);
  return queue;
};

const retryRefused = () => {
  if (document.visibilityState === "hidden") return;
  for (const queue of queues.values()) if (queue.isRefused && queue.attempts < MAX_ATTEMPTS) void queue.save();
};
if (typeof window !== "undefined") {
  window.addEventListener("online", retryRefused);
  document.addEventListener("visibilitychange", retryRefused);
}

type TArgs = {
  /** Field and item. The component must be keyed by the item. */
  id: string;
  value: string;
  /** Must reject when the save failed */
  send: (edit: TAutosaveEdit) => Promise<void>;
  report: (status: TNameDescriptionLoader) => void;
  onOutsideValue: (value: string) => void;
};

export const useAutosave = ({ id, value, send, report, onOutsideValue }: TArgs) => {
  const [queue] = useState(() => openQueue(id, value));

  // A save outlives the render that asked for it
  useEffect(() => {
    queue.send = send;
    queue.report = report;
  });

  useEffect(() => {
    if (queue.unsaved) queue.report(queue.isRefused ? "failed" : "submitting");
    // Closed: send what is unsaved. While a save runs this asks for one more round.
    return () => void queue.save();
  }, [queue]);

  useEffect(() => {
    if (queue.receive(value)) onOutsideValue(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, value]);

  return queue;
};
