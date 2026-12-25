/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRef } from "react";
import { observer } from "mobx-react";
// plane imports
import type { EditorRefApi, TExtensions } from "@plane/editor";
import { useTranslation } from "@plane/i18n";
import type { EFileAssetType, TNameDescriptionLoader } from "@plane/types";
import { getDescriptionPlaceholderI18n } from "@plane/utils";
// components
import { RichTextEditor } from "@/components/editor/rich-text";
// hooks
import { useAutosave } from "@/hooks/use-autosave";
import { useEditorAsset } from "@/hooks/store/use-editor-asset";
import { useWorkspace } from "@/hooks/store/use-workspace";
// plane web services
import { WorkspaceService } from "@/services/workspace.service";
// services init
const workspaceService = new WorkspaceService();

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
  // refs
  const localEditorRef = useRef<EditorRefApi>(null);
  const hasTyped = useRef(false);
  const queue = useAutosave({
    id: `description:${entityId}`,
    // The empty document, so that a value from outside compares equal to what the editor makes of it
    value: initialValue?.trim() ? initialValue : "<p></p>",
    send: (edit) =>
      onSubmit({ description_html: edit.text, description_json: edit.json }, edit.isMigrationUpdate ?? false),
    report: setIsSubmitting,
    onOutsideValue: (value) => {
      // The editor reads its value only once. Left with the older text, the next key would save that over the newer one.
      if (!hasTyped.current) (editorRef ?? localEditorRef).current?.setEditorValue(value);
    },
  });
  // store hooks
  const { getWorkspaceBySlug } = useWorkspace();
  const { uploadEditorAsset, duplicateEditorAsset } = useEditorAsset();
  // derived values
  const workspaceDetails = getWorkspaceBySlug(workspaceSlug);
  // translation
  const { t } = useTranslation();

  if (!workspaceDetails) return null;

  return (
    <RichTextEditor
      key={entityId}
      editable={!disabled}
      ref={editorRef ?? localEditorRef}
      id={entityId}
      issueSequenceId={issueSequenceId}
      disabledExtensions={disabledExtensions}
      initialValue={queue.unsaved?.text ?? queue.saved}
      value={swrDescription ?? null}
      workspaceSlug={workspaceSlug}
      workspaceId={workspaceDetails.id}
      projectId={projectId}
      dragDropEnabled
      onChange={(description_json, description_html, options) => {
        if (!options?.isMigrationUpdate) hasTyped.current = true;
        queue.change({ text: description_html, json: description_json, isMigrationUpdate: options?.isMigrationUpdate });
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
