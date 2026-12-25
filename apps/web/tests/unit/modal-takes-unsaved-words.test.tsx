/**
 * APLANE-107 — a dialog that opens with a copy of an item takes the words that stand on the screen, also those that the
 * autosave has not sent yet. It sends its whole description back, which would put the older text over the newer one.
 */
import { forwardRef, useImperativeHandle } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ createIssue: vi.fn(), updateIssue: vi.fn() }));
const fetchIssue = vi.hoisted(() => vi.fn());
const nothing = vi.hoisted(() => () => null);

vi.mock("@/components/editor/rich-text", () => ({
  RichTextEditor: forwardRef<
    object,
    { id: string; initialValue: string; onChange: (json: object, html: string, options: object) => void }
  >(function Editor({ id, initialValue, onChange }, ref) {
    useImperativeHandle(ref, () => ({ isEditorReadyToDiscard: () => true, clearEditor: () => {} }));
    return (
      <textarea
        aria-label={id}
        defaultValue={initialValue}
        onChange={(event) =>
          onChange({}, event.target.value, { isMigrationUpdate: event.target.value.includes("data-id") })
        }
      />
    );
  }),
}));
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@plane/propel/toast", () => ({ setToast: vi.fn(), TOAST_TYPE: {} }));
vi.mock("@plane/ui", async (original) => ({
  ...(await original<object>()),
  ModalCore: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ workspaceSlug: "ws", projectId: "p" }),
  usePathname: () => "/",
}));
vi.mock("@/components/issues/issue-modal/components", async () => ({
  IssueDefaultProperties: nothing,
  IssueParentTag: nothing,
  IssueProjectSelect: nothing,
  IssueDescriptionEditor: (await import("@/components/issues/issue-modal/components/description-editor"))
    .IssueDescriptionEditor,
  IssueTitleInput: (await import("@/components/issues/issue-modal/components/title-input")).IssueTitleInput,
}));
vi.mock("@/components/core/modals/gpt-assistant-popover", () => ({ GptAssistantPopover: nothing }));
vi.mock("@/hooks/store/use-cycle", () => ({ useCycle: () => ({}) }));
vi.mock("@/hooks/store/use-editor-asset", () => ({ useEditorAsset: () => ({}) }));
vi.mock("@/hooks/store/use-instance", () => ({ useInstance: () => ({}) }));
vi.mock("@/hooks/store/use-issue-detail", () => ({
  useIssueDetail: () => ({ fetchIssue, issue: { getIssueById: () => undefined } }),
}));
vi.mock("@/hooks/store/use-issues", () => ({ useIssues: () => ({ issues: {} }) }));
vi.mock("@/hooks/store/use-module", () => ({ useModule: () => ({}) }));
vi.mock("@/hooks/store/use-project", () => ({
  useProject: () => ({ getProjectById: () => ({}), getProjectByIdentifier: () => undefined }),
}));
vi.mock("@/hooks/store/use-project-state", () => ({ useProjectState: () => ({ getStateById: () => undefined }) }));
vi.mock("@/hooks/store/use-workspace", () => ({ useWorkspace: () => ({ getWorkspaceBySlug: () => ({ id: "w" }) }) }));
vi.mock("@/hooks/store/user/user-user", () => ({ useUser: () => ({ projectsWithCreatePermissions: { p: 20 } }) }));
vi.mock("@/hooks/store/workspace-draft", () => ({ useWorkspaceDraftIssues: () => ({}) }));
vi.mock("@/hooks/use-issue-layout-store", () => ({ useIssueStoreType: () => "PROJECT" }));
vi.mock("@/hooks/use-issues-actions", () => ({ useIssuesActions: () => actions }));
vi.mock("@/hooks/use-platform-os", () => ({ usePlatformOS: () => ({}) }));
vi.mock("@/hooks/use-project-issue-properties", () => ({
  useProjectIssueProperties: () => ({ fetchCycles: vi.fn() }),
}));
vi.mock("@/services/file.service", () => ({ FileService: class {} }));
vi.mock("@/services/workspace.service", () => ({ WorkspaceService: class {} }));
vi.mock("@/services/ai.service", () => ({ AIService: class {} }));

import { DescriptionInput } from "@/components/editor/rich-text/description-input/root";
import { CreateUpdateIssueModal } from "@/components/issues/issue-modal/modal";
import { IssueTitleInput } from "@/components/issues/title-input";
import { clearAutosave } from "@/hooks/use-autosave";

const item = { id: "i", project_id: "p", name: "old title", description_html: "<p>old</p>" };
const copy = { ...item, id: undefined, sourceIssueId: "i", name: "old title (copy)" };

/** The requests of the page behind the dialog */
let saves: { data: Record<string, string>; end: (result: { isSaved: boolean; status?: number }) => Promise<void> }[];
const save = (data: Record<string, string>) =>
  new Promise<{ isSaved: boolean; status?: number }>((resolve) => {
    saves.push({ data, end: (result) => act(async () => resolve(result)) });
  });

type TModal = Partial<React.ComponentProps<typeof CreateUpdateIssueModal>>;
const page = (modal?: TModal) => (
  <>
    <IssueTitleInput
      key="title-i"
      issueId="i"
      issueOperations={
        { update: (_ws: string, _p: string, _i: string, data: Record<string, string>) => save(data) } as never
      }
      projectId="p"
      setIsSubmitting={() => {}}
      value={item.name}
      workspaceSlug="ws"
    />
    <DescriptionInput
      key="description-i"
      entityId="i"
      fileAssetType={"ISSUE_DESCRIPTION" as never}
      initialValue={item.description_html}
      onSubmit={(data) => save(data as Record<string, string>)}
      projectId="p"
      setIsSubmitting={() => {}}
      workspaceSlug="ws"
    />
    <CreateUpdateIssueModal
      data={item}
      fetchIssueDetails={false}
      withDraftIssueWrapper={false}
      onClose={() => {}}
      {...modal}
      isOpen={!!modal}
    />
  </>
);

const turn = () => act(async () => {});
const dialogTitle = () => document.querySelector<HTMLInputElement>("input#name")!;
const dialogText = () => screen.getByLabelText<HTMLTextAreaElement>("issue-modal-editor");
globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
  unobserve() {}
};
const submit = () => act(async () => void fireEvent.submit(document.querySelector("form")!));

/** Typed, and the dialog opened before the autosave's delay is over */
const typeAndOpen = async (modal: TModal = {}) => {
  const { rerender } = render(page());
  fireEvent.change(document.querySelector("#title-input")!, { target: { value: "new title" } });
  fireEvent.change(screen.getByLabelText("i"), { target: { value: "<p>new</p>" } });
  expect(saves).toEqual([]);
  rerender(page(modal));
  await turn();
};

beforeEach(() => {
  saves = [];
  actions.createIssue.mockReset().mockResolvedValue({ id: "n", project_id: "p" });
  actions.updateIssue.mockReset().mockResolvedValue(undefined);
  fetchIssue.mockReset().mockResolvedValue(item);
});
afterEach(() => {
  cleanup();
  clearAutosave();
});

it.each([
  ["intake's accept, with the store's text", {}, "new title"],
  ["edit, with the server's text", { fetchIssueDetails: true }, "new title"],
  ["a copy", { data: copy }, "new title (copy)"],
  ["a copy, with the server's text", { data: copy, fetchIssueDetails: true }, "new title (copy)"],
])("%s: what is unsaved goes out and stands in the dialog", async (_name, modal, title) => {
  await typeAndOpen(modal);
  expect(saves.map(({ data }) => data)).toEqual([{ name: "new title" }, { description_html: "<p>new</p>" }]);
  expect(dialogTitle().value).toBe(title);
  expect(dialogText().value).toBe("<p>new</p>");
  // Also after the save has failed
  for (const { end } of saves) await end({ isSaved: false, status: 500 });
  expect(dialogTitle().value).toBe(title);
  expect(dialogText().value).toBe("<p>new</p>");
});

it("the dialog sends the new words, after the save that is on its way", async () => {
  await typeAndOpen();
  await submit();
  expect(actions.updateIssue).not.toHaveBeenCalled();
  for (const { end } of saves) await end({ isSaved: true });
  await turn();
  expect(actions.updateIssue).toHaveBeenCalledTimes(1);
  expect(actions.updateIssue.mock.calls[0][2]).toMatchObject({ description_html: "<p>new</p>" });
});

it("a refused older text does not go out again over the one that the dialog saved", async () => {
  await typeAndOpen();
  for (const { end } of saves.splice(0)) await end({ isSaved: false, status: 500 });
  fireEvent.change(dialogText(), { target: { value: "<p>newest</p>" } });
  await submit();
  for (const { end } of saves.splice(0)) await end({ isSaved: false, status: 500 });
  await turn();
  expect(actions.updateIssue.mock.calls[0][2]).toMatchObject({ description_html: "<p>newest</p>" });
  await act(async () => void window.dispatchEvent(new Event("online")));
  // The title was not in the dialog's request: its own save still holds it
  expect(saves.map(({ data }) => data)).toEqual([{ name: "new title" }]);
});

it("a dialog that the server refuses keeps its words", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  actions.updateIssue.mockRejectedValue(new Error("offline"));
  render(page({}));
  await turn();
  fireEvent.change(dialogTitle(), { target: { value: "typed in the dialog" } });
  await submit();
  await turn();
  expect(actions.updateIssue).toHaveBeenCalledTimes(1);
  expect(dialogTitle().value).toBe("typed in the dialog");
});

it("with nothing unsaved the dialog opens as before and sends nothing", async () => {
  render(page({}));
  await turn();
  expect(dialogTitle().value).toBe("old title");
  expect(dialogText().value).toBe("<p>old</p>");
  expect(saves).toEqual([]);
});

const blockIds = "<p data-id='1'>old</p>";

it("block ids that the editor added are not words: the dialog fetches and does not send them", async () => {
  fetchIssue.mockResolvedValue({ ...item, description_html: "<p>newer, from somebody else</p>" });
  const { rerender } = render(page());
  fireEvent.change(screen.getByLabelText("i"), { target: { value: blockIds } });
  rerender(page({ fetchIssueDetails: true }));
  await turn();
  expect(saves).toEqual([]);
  expect(dialogText().value).toBe("<p>newer, from somebody else</p>");
  await submit();
  await turn();
  expect(saves).toEqual([]);
  expect(actions.updateIssue.mock.calls[0][2]).toMatchObject({
    description_html: "<p>newer, from somebody else</p>",
  });
});

it("the dialog's request still waits for block ids that are on their way", async () => {
  vi.useFakeTimers();
  try {
    render(page({}));
    await turn();
    fireEvent.change(screen.getByLabelText("i"), { target: { value: blockIds } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(1500)));
    expect(saves.length).toBe(1);
    await submit();
    expect(actions.updateIssue).not.toHaveBeenCalled();
    await saves[0].end({ isSaved: true });
    await turn();
    expect(actions.updateIssue).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
