/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useRef } from "react";
import { observer } from "mobx-react";
import { useForm, Controller } from "react-hook-form";
// plane imports
import { EIssueCommentAccessSpecifier } from "@plane/constants";
import type { EditorRefApi } from "@plane/editor";
import type { TIssueComment, TCommentsOperations } from "@plane/types";
import { cn, isCommentEmpty } from "@plane/utils";
// components
import { LiteTextEditor } from "@/components/editor/lite-text";
// hooks
import { useCommentDraft } from "@/hooks/use-comment-draft";
import { useWorkspace } from "@/hooks/store/use-workspace";
// services
import { FileService } from "@/services/file.service";

type TCommentCreate = {
  entityId: string;
  workspaceSlug: string;
  activityOperations: TCommentsOperations;
  showToolbarInitially?: boolean;
  projectId?: string;
  onSubmitCallback?: (elementId: string) => void;
};

// services
const fileService = new FileService();

/**
 * What was typed while the comment was on its way. When the sent part was itself changed, all of it stays: a part sent
 * twice can be deleted, a lost one cannot be brought back.
 */
const getUnsentHTML = (sent: string, current: string) => {
  if (current === sent) return "<p></p>";
  if (current.startsWith(sent)) return current.slice(sent.length);
  // Typed on in the last paragraph. Only after a space: "milk" and "milkshake" is another word, not a longer text.
  const openSent = sent.endsWith("</p>") ? sent.slice(0, -4) : undefined;
  const rest = openSent && current.startsWith(openSent) ? current.slice(openSent.length) : "";
  return /^\s/.test(rest) ? `<p>${rest.trimStart()}` : current;
};

export const CommentCreate = observer(function CommentCreate(props: TCommentCreate) {
  const {
    workspaceSlug,
    entityId,
    activityOperations,
    showToolbarInitially = false,
    projectId,
    onSubmitCallback,
  } = props;
  // states
  const draft = useCommentDraft(entityId);
  // refs
  const editorRef = useRef<EditorRefApi>(null);
  /** On its way to the server */
  const sentHTML = useRef<string>();
  // store hooks
  const workspaceStore = useWorkspace();
  // derived values
  const workspaceId = workspaceStore.getWorkspaceBySlug(workspaceSlug)?.id as string;
  // form info
  const {
    handleSubmit,
    control,
    watch,
    formState: { isSubmitting },
    reset,
    getValues,
  } = useForm<Partial<TIssueComment>>({
    defaultValues: {
      comment_html: draft.html,
    },
  });

  const show = useCallback(
    (unsent: string) => {
      // Called by a closed box whose text was refused, while this one is sending its own
      const html = (sentHTML.current ?? "") + unsent;
      reset({ comment_html: html });
      if (isCommentEmpty(html)) editorRef.current?.clearEditor();
      else editorRef.current?.setEditorValue(html);
    },
    [reset]
  );
  useEffect(() => {
    draft.show = show;
    return () => {
      if (draft.show === show) draft.show = undefined;
    };
  }, [draft, show]);

  const onSubmit = async (formData: Partial<TIssueComment>) => {
    // createComment reports its own failure and then resolves to nothing: the text stays in the editor for another try
    if (sentHTML.current !== undefined) return;
    const sent = formData.comment_html ?? "";
    sentHTML.current = sent;
    // The item may be closed and opened again meanwhile: its new box must not offer the same text once more
    draft.html = "<p></p>";
    const assetIds = [...draft.assetIds];
    const comment = await activityOperations.createComment(formData).catch(() => undefined);
    if (!comment?.id) {
      sentHTML.current = undefined;
      const current = getValues("comment_html") ?? "";
      const isTypedElsewhere = draft.html !== getUnsentHTML(sent, current);
      draft.html = isTypedElsewhere ? sent + (isCommentEmpty(draft.html) ? "" : draft.html) : current;
      if (draft.show !== show) draft.show?.(draft.html);
      return;
    }

    try {
      onSubmitCallback?.(comment.id);
      if (assetIds.length > 0) {
        if (projectId) {
          await fileService.updateBulkProjectAssetsUploadStatus(workspaceSlug, projectId.toString(), entityId, {
            asset_ids: assetIds,
          });
        } else {
          await fileService.updateBulkWorkspaceAssetsUploadStatus(workspaceSlug, entityId, {
            asset_ids: assetIds,
          });
        }
        draft.assetIds = draft.assetIds.filter((id) => !assetIds.includes(id));
      }
    } catch (error) {
      console.error(error);
    } finally {
      sentHTML.current = undefined;
      show(getUnsentHTML(sent, getValues("comment_html") ?? ""));
    }
  };

  const commentHTML = watch("comment_html");
  const isEmpty = isCommentEmpty(commentHTML ?? undefined);

  return (
    <div
      className={cn("sticky bottom-0 z-[4] bg-surface-1 sm:static")}
      onKeyDown={(e) => {
        if (
          e.key === "Enter" &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !isEmpty &&
          !isSubmitting &&
          editorRef.current?.isEditorReadyToDiscard()
        )
          handleSubmit(onSubmit)(e);
      }}
    >
      <Controller
        name="access"
        control={control}
        render={({ field: { onChange: onAccessChange, value: accessValue } }) => (
          <Controller
            name="comment_html"
            control={control}
            render={({ field: { value, onChange } }) => (
              <LiteTextEditor
                editable
                workspaceId={workspaceId}
                id={"add_comment_" + entityId}
                // A value would replace the draft on mounting
                value={null}
                workspaceSlug={workspaceSlug}
                projectId={projectId}
                onEnterKeyPress={(e) => {
                  if (!isEmpty && !isSubmitting) {
                    handleSubmit(onSubmit)(e);
                  }
                }}
                ref={editorRef}
                initialValue={value ?? "<p></p>"}
                containerClassName="min-h-min"
                onChange={(_comment_json, comment_html) => {
                  draft.html =
                    sentHTML.current === undefined ? comment_html : getUnsentHTML(sentHTML.current, comment_html);
                  onChange(comment_html);
                }}
                accessSpecifier={accessValue ?? EIssueCommentAccessSpecifier.INTERNAL}
                handleAccessChange={onAccessChange}
                isSubmitting={isSubmitting}
                uploadFile={async (blockId, file) => {
                  const { asset_id } = await activityOperations.uploadCommentAsset(blockId, file);
                  draft.assetIds.push(asset_id);
                  return asset_id;
                }}
                duplicateFile={async (assetId: string) => {
                  const { asset_id } = await activityOperations.duplicateCommentAsset(assetId);
                  draft.assetIds.push(asset_id);
                  return asset_id;
                }}
                showToolbarInitially={showToolbarInitially}
                parentClassName="p-2"
                displayConfig={{
                  fontSize: "small-font",
                }}
              />
            )}
          />
        )}
      />
    </div>
  );
});
