/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useState, useRef } from "react";
import { debounce } from "lodash-es";
import { observer } from "mobx-react";
// plane imports
import type { EditorRefApi, TExtensions } from "@plane/editor";
import { useTranslation } from "@plane/i18n";
import type { EFileAssetType, TNameDescriptionLoader } from "@plane/types";
import { getDescriptionPlaceholderI18n } from "@plane/utils";
// components
import { RichTextEditor } from "@/components/editor/rich-text";
// hooks
import { useEditorAsset } from "@/hooks/store/use-editor-asset";
import { useWorkspace } from "@/hooks/store/use-workspace";
// plane web services
import { WorkspaceService } from "@/services/workspace.service";
// local imports
import { DescriptionInputLoader } from "./loader";
// services init
const workspaceService = new WorkspaceService();

type TDescriptionEdit = {
  description_html: string;
  description_json: object | undefined;
  isMigrationUpdate: boolean;
};

type Props = {
  /**
   * @description Container class name, this will be used to add custom styles to the editor container
   */
  containerClassName?: string;
  /**
   * @description Disabled, this will be used to disable the editor
   */
  disabled?: boolean;
  /**
   * @description Disabled extensions, this will be used to disable the extensions in the editor
   */
  disabledExtensions?: TExtensions[];
  /**
   * @description Editor ref, this will be used to imperatively attach editor related helper functions
   */
  editorRef?: React.RefObject<EditorRefApi>;
  /**
   * @description Entity ID, this will be used for file uploads and as the unique identifier for the entity
   */
  entityId: string;
  /**
   * @description File asset type, this will be used to upload the file to the editor
   */
  fileAssetType: EFileAssetType;
  /**
   * @description Initial value, pass the actual description to initialize the editor
   */
  initialValue: string | undefined;
  /**
   * @description Key, to ensure the editor is re-rendered when the key changes
   */
  key: string;
  /**
   * @description Submit handler, saves the description. It must reject when the save failed: resolving means "saved"
   */
  onSubmit: (
    value: {
      description_html: string;
      description_json: object | undefined;
    },
    isMigrationUpdate?: boolean
  ) => Promise<void>;
  /**
   * @description Placeholder, if not provided, the placeholder will be the default placeholder
   */
  placeholder?: string | ((isFocused: boolean, value: string) => string);
  /**
   * @description projectId, if not provided, the entity will be considered as a workspace entity
   */
  projectId?: string;
  /**
   * @description Set is submitting, use it to set the loading state of the form
   */
  setIsSubmitting: (initialValue: TNameDescriptionLoader) => void;
  /**
   * @description SWR description, use it only if you want to sync changes in realtime(pseudo realtime)
   */
  swrDescription?: string | null | undefined;
  /**
   * @description Workspace slug, this will be used to get the workspace details
   */
  workspaceSlug: string;
  /**
   * @description Issue sequence id, this will be used to get the issue sequence id
   */
  issueSequenceId?: number;
};

/**
 * @description DescriptionInput component for rich text editor with autosave functionality using debounce
 * The component also makes an API call to save the description on unmount
 */
export const DescriptionInput = observer(function DescriptionInput(props: Props) {
  const {
    containerClassName,
    disabled,
    disabledExtensions,
    editorRef,
    entityId,
    fileAssetType,
    initialValue,
    issueSequenceId,
    onSubmit,
    placeholder,
    projectId,
    setIsSubmitting,
    swrDescription,
    workspaceSlug,
  } = props;
  // states
  const [localDescription, setLocalDescription] = useState(initialValue?.trim() ?? "");
  // The newest edit that the server has not confirmed, null when there is none. Each edit is a new object, so a save
  // that ends knows whether it carried the newest one.
  const unsavedEdit = useRef<TDescriptionEdit | null>(null);
  const isSaving = useRef(false);
  const isSaveRequested = useRef(false);
  // ref to track last saved content (to skip onChange when content hasn't actually changed)
  const lastSavedContent = useRef(initialValue?.trim() === "" ? "<p></p>" : (initialValue ?? "<p></p>"));
  const lastEntityId = useRef(entityId);
  // The debounced save and the one on unmount outlive the render that made them
  const handlers = useRef({ onSubmit, setIsSubmitting });
  useEffect(() => {
    handlers.current = { onSubmit, setIsSubmitting };
  });
  // store hooks
  const { getWorkspaceBySlug } = useWorkspace();
  const { uploadEditorAsset, duplicateEditorAsset } = useEditorAsset();
  // derived values
  const workspaceDetails = getWorkspaceBySlug(workspaceSlug);
  // translation
  const { t } = useTranslation();

  // One request at a time: an older text that arrives after a newer one would replace it on the server
  const saveDescription = useCallback(async () => {
    isSaveRequested.current = true;
    if (isSaving.current) return;
    isSaving.current = true;

    while (isSaveRequested.current) {
      isSaveRequested.current = false;
      const edit = unsavedEdit.current;
      if (!edit) break;

      let isSaved = false;
      try {
        await handlers.current.onSubmit(
          { description_html: edit.description_html, description_json: edit.description_json },
          edit.isMigrationUpdate
        );
        isSaved = true;
        lastSavedContent.current = edit.description_html;
        setLocalDescription(edit.description_html);
      } catch (error) {
        console.error("Failed to save description:", error);
      }

      // Newer text exists: it has its own save coming, which will report
      if (unsavedEdit.current !== edit) continue;
      if (isSaved) unsavedEdit.current = null;
      handlers.current.setIsSubmitting(isSaved ? "submitted" : "failed");
    }

    isSaving.current = false;
  }, []);

  // take over a new value from outside
  useEffect(() => {
    if (!entityId) return;
    // The store changes the value while a save runs, and puts the old one back when it fails: neither may drop an edit
    if (unsavedEdit.current && lastEntityId.current === entityId) return;
    lastEntityId.current = entityId;
    unsavedEdit.current = null;
    const normalizedValue = initialValue?.trim() === "" ? "<p></p>" : (initialValue ?? "<p></p>");
    lastSavedContent.current = normalizedValue;
    setLocalDescription(normalizedValue);
  }, [entityId, initialValue]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const debouncedSave = useCallback(debounce(saveDescription, 1500), [saveDescription]);

  // On unmount save what is unsaved. During a running save this asks for one more round, which sends the newer text, or
  // the same one again if it was refused.
  useEffect(
    () => () => {
      debouncedSave.cancel();
      if (unsavedEdit.current) void saveDescription();
    },
    [debouncedSave, saveDescription]
  );

  if (!workspaceDetails) return null;

  if (!localDescription) return <DescriptionInputLoader />;

  return (
    <RichTextEditor
      key={entityId}
      editable={!disabled}
      ref={editorRef}
      id={entityId}
      issueSequenceId={issueSequenceId}
      disabledExtensions={disabledExtensions}
      initialValue={localDescription}
      value={swrDescription ?? null}
      workspaceSlug={workspaceSlug}
      workspaceId={workspaceDetails.id}
      projectId={projectId}
      dragDropEnabled
      onChange={(description_json, description_html, options) => {
        const previousEdit = unsavedEdit.current;
        // With an edit pending, typing back to the saved text is an edit too: the pending one would be saved otherwise
        if (!previousEdit && description_html === lastSavedContent.current) return;
        setIsSubmitting("submitting");
        unsavedEdit.current = {
          description_html,
          description_json,
          // A migration update leaves no history, so it may not take a person's unsaved words along
          isMigrationUpdate: !!options?.isMigrationUpdate && (previousEdit?.isMigrationUpdate ?? true),
        };
        void debouncedSave();
      }}
      placeholder={placeholder ?? ((isFocused, value) => t(getDescriptionPlaceholderI18n(isFocused, value)))}
      searchMentionCallback={async (payload) =>
        await workspaceService.searchEntity(workspaceSlug?.toString() ?? "", {
          ...payload,
          project_id: projectId,
        })
      }
      containerClassName={containerClassName}
      uploadFile={async (blockId, file) => {
        try {
          const { asset_id } = await uploadEditorAsset({
            blockId,
            data: {
              entity_identifier: entityId,
              entity_type: fileAssetType,
            },
            file,
            projectId,
            workspaceSlug,
          });
          return asset_id;
        } catch (error) {
          console.log("Error in uploading asset:", error);
          throw new Error("Asset upload failed. Please try again later.");
        }
      }}
      duplicateFile={async (assetId: string) => {
        try {
          const { asset_id } = await duplicateEditorAsset({
            assetId,
            entityType: fileAssetType,
            projectId,
            workspaceSlug,
          });
          return asset_id;
        } catch {
          throw new Error("Asset duplication failed. Please try again later.");
        }
      }}
    />
  );
});
