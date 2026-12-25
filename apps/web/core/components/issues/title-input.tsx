/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import { observer } from "mobx-react";
import { useTranslation } from "@plane/i18n";
import type { TNameDescriptionLoader } from "@plane/types";
// components
import { TextArea } from "@plane/ui";
// types
import { cn } from "@plane/utils";
// hooks
import { useAutosave } from "@/hooks/use-autosave";
// local imports
import type { TIssueOperations } from "./issue-detail";

export type IssueTitleInputProps = {
  disabled?: boolean;
  value: string | undefined | null;
  workspaceSlug: string;
  setIsSubmitting: (value: TNameDescriptionLoader) => void;
  issueOperations: TIssueOperations;
  projectId: string;
  issueId: string;
  className?: string;
  containerClassName?: string;
};

export const IssueTitleInput = observer(function IssueTitleInput(props: IssueTitleInputProps) {
  const {
    disabled,
    value,
    workspaceSlug,
    setIsSubmitting,
    issueId,
    issueOperations,
    projectId,
    className,
    containerClassName,
  } = props;
  const { t } = useTranslation();
  // states
  const [isLengthVisible, setIsLengthVisible] = useState(false);
  const queue = useAutosave({
    id: `title:${issueId}`,
    value: value ?? "",
    send: (edit, isRetry) => issueOperations.update(workspaceSlug, projectId, issueId, { name: edit.text }, isRetry),
    report: setIsSubmitting,
  });
  const [title, setTitle] = useState(queue.unsaved?.text ?? value ?? "");

  useEffect(() => {
    if (!queue.unsaved) setTitle(value ?? "");
  }, [queue, value]);

  const handleTitleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newTitle = e.target.value;
    setTitle(newTitle);
    // The server trims a title and refuses an empty one
    if (newTitle.trim()) queue.change({ text: newTitle.trim() });
    else queue.drop();
  };

  if (disabled) return <div className="text-20 font-medium whitespace-pre-line">{title}</div>;

  return (
    <div className="flex flex-col gap-1.5">
      <div className={cn("relative", containerClassName)}>
        <TextArea
          id="title-input"
          className={cn(
            "block w-full resize-none overflow-hidden rounded-sm border-none bg-transparent px-3 py-0 text-20 font-medium ring-0 outline-none",
            {
              "mx-2.5 ring-1 ring-danger-strong": title?.length === 0,
            },
            className
          )}
          disabled={disabled}
          value={title}
          onChange={handleTitleChange}
          maxLength={255}
          placeholder={t("issue.title.label")}
          onFocus={() => setIsLengthVisible(true)}
          onBlur={() => {
            setIsLengthVisible(false);
            setTitle(title.trim() || (queue.unsaved?.text ?? queue.saved));
          }}
        />
        <div
          className={cn(
            "pointer-events-none absolute right-1 bottom-1 z-[2] rounded-sm bg-surface-1 p-0.5 text-11 text-secondary opacity-0 transition-opacity",
            {
              "opacity-100": isLengthVisible,
            }
          )}
        >
          <span className={`${title.length === 0 || title.length > 255 ? "text-danger-primary" : ""}`}>
            {title.length}
          </span>
          /255
        </div>
      </div>
      {title?.length === 0 && (
        <span className="text-13 font-medium text-danger-primary">{t("form.title.required")}</span>
      )}
    </div>
  );
});
