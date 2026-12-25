/**
 * APLANE-107 — the description autosave with the real editor: it adds block ids by itself, and reads its value once.
 */
import type { ComponentProps } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorRefApi } from "@plane/editor";

vi.mock("@/components/editor/rich-text", async () => {
  const { forwardRef } = await import("react");
  const { RichTextEditorWithRef } = await import("@plane/editor");
  const fileHandler = {
    assetsUploadStatus: {},
    cancel: () => {},
    checkIfAssetExists: async () => true,
    delete: async () => {},
    duplicate: async () => "",
    getAssetDownloadSrc: async () => "",
    getAssetSrc: async () => "",
    restore: async () => {},
    upload: async () => "",
    validation: { maxFileSize: 1 },
  };
  return {
    RichTextEditor: forwardRef<EditorRefApi, ComponentProps<typeof RichTextEditorWithRef>>((props, ref) => (
      <RichTextEditorWithRef
        {...props}
        ref={ref}
        disabledExtensions={[]}
        extendedEditorProps={{} as never}
        fileHandler={fileHandler as never}
        flaggedExtensions={[]}
        getEditorMetaData={() => ({ file_assets: [], user_mentions: [] })}
        mentionHandler={{
          getMentionedEntityDetails: () => ({ display_name: "" }),
          renderComponent: () => null,
          searchCallback: async () => [],
        }}
      />
    )),
  };
});
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/hooks/store/use-editor-asset", () => ({ useEditorAsset: () => ({}) }));
vi.mock("@/hooks/store/use-workspace", () => ({ useWorkspace: () => ({ getWorkspaceBySlug: () => ({ id: "w" }) }) }));
vi.mock("@/services/workspace.service", () => ({ WorkspaceService: class {} }));

import { DescriptionInput } from "@/components/editor/rich-text/description-input/root";

const editorRef: { current: EditorRefApi | null } = { current: null };
const onSubmit = vi.fn();
const setIsSubmitting = vi.fn();
const description = (id: string, value: string) => (
  <DescriptionInput
    key={id}
    editorRef={editorRef as never}
    entityId={id}
    fileAssetType={"ISSUE_DESCRIPTION" as never}
    initialValue={value}
    onSubmit={onSubmit}
    setIsSubmitting={setIsSubmitting}
    workspaceSlug="ws"
  />
);
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const type = (text: string) => act(async () => editorRef.current?.setEditorValueAtCursorPosition(text));
const html = () => document.querySelector(".ProseMirror")?.innerHTML ?? "";

beforeEach(() => {
  onSubmit.mockReset().mockResolvedValue({ isSaved: true });
  setIsSubmitting.mockReset();
  vi.useFakeTimers();
  document.elementFromPoint ??= () => null;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(() => vi.useRealTimers());

it("block ids that the editor adds are not saved over a newer text from outside", async () => {
  const { rerender } = render(description("r1", "<p>old</p>"));
  await wait(100);
  expect(setIsSubmitting).toHaveBeenCalledWith("submitting");
  rerender(description("r1", "<p>newer</p>"));
  await wait(3000);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(html()).toContain("old");
});

it("opened again during a held save, the editor holds the words that are not saved yet", async () => {
  let finish = () => {};
  onSubmit.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ isSaved: true }))));
  const { unmount } = render(description("r2", "<p>old</p>"));
  await wait(100);
  await type("one ");
  await wait(1500);
  expect(onSubmit).toHaveBeenCalledTimes(1);
  await type("two ");
  unmount();

  render(description("r2", onSubmit.mock.lastCall?.[0].description_html));
  await wait(100);
  expect(html()).toMatch(/one.*two/s);
  await act(async () => finish());
  await wait(1500);
  expect(onSubmit.mock.lastCall?.[0].description_html).toMatch(/one.*two/s);
});
