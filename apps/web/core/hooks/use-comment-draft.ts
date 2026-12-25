/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";

type TCommentDraft = {
  /** Without what is on its way to the server */
  html: string;
  /** Uploaded for this comment, and bound to it when it is sent */
  assetIds: string[];
  /** Puts a text into the box that is open now */
  show?: (html: string) => void;
};

const drafts = new Map<string, TCommentDraft>();

/** What one account typed must not stand in the box of the next one */
export const clearCommentDrafts = () => drafts.clear();

/**
 * The unsent comment on one item. It lives outside the composer, which is unmounted when another item is opened, when
 * the comments are sorted the other way round, and with the page. The composer must be keyed by the item.
 */
export const useCommentDraft = (entityId: string) =>
  useState(() => {
    const draft = drafts.get(entityId) ?? { html: "<p></p>", assetIds: [] };
    drafts.set(entityId, draft);
    return draft;
  })[0];
