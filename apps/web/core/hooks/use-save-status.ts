/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useState } from "react";
import type { TNameDescriptionLoader } from "@plane/types";
import useReloadConfirmations from "@/hooks/use-reload-confirmation";

type TField = "title" | "description";
type TStatuses = Record<string, Partial<Record<TField, TNameDescriptionLoader>>>;

const BY_WEIGHT: TNameDescriptionLoader[] = ["failed", "submitting", "submitted"];

const heaviest = (fields: TStatuses[string] | undefined): TNameDescriptionLoader =>
  BY_WEIGHT.find((status) => fields?.title === status || fields?.description === status) ?? "saved";

/**
 * Whether title and description of an item are saved, the worse of the two. Kept per item, because a view goes on to
 * the next item while a save of the last one still runs. Warns on leaving while any of them is not saved.
 */
export const useSaveStatus = (itemId: string) => {
  const [statuses, setStatuses] = useState<TStatuses>({});
  const status = heaviest(statuses[itemId]);

  const setStatus = useCallback(
    (field: TField, value: TNameDescriptionLoader) =>
      setStatuses((prev) => ({ ...prev, [itemId]: { ...prev[itemId], [field]: value } })),
    [itemId]
  );

  useReloadConfirmations(
    Object.values(statuses).some((fields) => ["failed", "submitting"].includes(heaviest(fields))),
    undefined,
    true
  );

  useEffect(() => {
    if (status !== "submitted") return;
    const timer = setTimeout(() => setStatuses((prev) => ({ ...prev, [itemId]: {} })), 2000);
    return () => clearTimeout(timer);
  }, [status, itemId]);

  return [status, setStatus] as const;
};

export type TSetSaveStatus = ReturnType<typeof useSaveStatus>[1];
