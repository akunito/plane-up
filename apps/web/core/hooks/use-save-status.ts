/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useState } from "react";
import type { TNameDescriptionLoader } from "@plane/types";

type TField = "title" | "description";

const BY_WEIGHT: TNameDescriptionLoader[] = ["failed", "submitting", "submitted"];

/** Whether title and description of the open item are saved: the worse of the two */
export const useSaveStatus = () => {
  const [fields, setFields] = useState<Partial<Record<TField, TNameDescriptionLoader>>>({});
  const status = BY_WEIGHT.find((value) => fields.title === value || fields.description === value) ?? "saved";

  const setStatus = useCallback(
    (field: TField, value: TNameDescriptionLoader) =>
      setFields((prev) => (prev[field] === value ? prev : { ...prev, [field]: value })),
    []
  );

  useEffect(() => {
    if (status !== "submitted") return;
    const timer = setTimeout(() => setFields({}), 2000);
    return () => clearTimeout(timer);
  }, [status]);

  return [status, setStatus] as const;
};

export type TSetSaveStatus = ReturnType<typeof useSaveStatus>[1];
