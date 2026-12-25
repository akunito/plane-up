/**
 * APLANE-107 — in each of the three places that show a description, a failed save must reach the editor's autosave.
 *
 * The update operation of each shows a toast and does not throw, so its caller has to look at what it returns.
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Submit = (data: { description_html: string }, isRetry: boolean) => Promise<unknown>;
const captured = vi.hoisted(() => ({ onSubmit: undefined as unknown }));
const update = vi.hoisted(() => vi.fn());
const setToast = vi.hoisted(() => vi.fn());
const intake = vi.hoisted(() => ({ loader: undefined as string | undefined }));
const nothing = vi.hoisted(() => () => null);

vi.mock("@/components/editor/rich-text/description-input", () => ({
  DescriptionInput: (props: { onSubmit: unknown }) => {
    captured.onSubmit = props.onSubmit;
    return <div data-testid="description" />;
  },
}));
vi.mock("@/components/editor/rich-text/description-input/loader", () => ({ DescriptionInputLoader: nothing }));
vi.mock("@/components/core/description-versions", () => ({ DescriptionVersionsRoot: nothing }));
vi.mock("@/components/common/empty-state", () => ({ EmptyState: nothing }));
vi.mock("@/components/issues/attachment", () => ({ IssueAttachmentRoot: nothing }));
vi.mock("@/components/issues/issue-type-switcher", () => ({ IssueTypeSwitcher: nothing }));
vi.mock("@/components/issues/issue-detail-widgets", () => ({ IssueDetailWidgets: nothing }));
vi.mock("@/components/issues/title-input", () => ({ IssueTitleInput: () => <div data-testid="title" /> }));
vi.mock("@/components/issues/issue-detail/issue-activity", () => ({ IssueActivity: nothing }));
vi.mock("@/components/issues/issue-detail/parent", () => ({ IssueParentDetail: nothing }));
vi.mock("@/components/issues/issue-detail/reactions", () => ({ IssueReaction: nothing }));
vi.mock("@/components/issues/issue-detail/sidebar", () => ({ IssueDetailsSidebar: nothing }));
vi.mock("@/components/issues/peek-overview/properties", () => ({ PeekOverviewProperties: nothing }));
vi.mock("@/components/inbox/content/issue-properties", () => ({ InboxIssueContentProperties: nothing }));
vi.mock("@/components/issues/peek-overview/view", async () => {
  const { PeekOverviewIssueDetails } = await import("@/components/issues/peek-overview/issue-detail");
  return {
    IssueView: (props: object) => (
      <PeekOverviewIssueDetails
        {...(props as React.ComponentProps<typeof PeekOverviewIssueDetails>)}
        isArchived={false}
        setStatus={vi.fn()}
      />
    ),
  };
});
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("swr", () => ({ default: () => ({ isLoading: false }) }));
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@plane/propel/toast", () => ({
  setToast,
  setPromiseToast: vi.fn(),
  TOAST_TYPE: { SUCCESS: "success", ERROR: "error" },
}));
const peek = vi.hoisted(() => ({ issue: undefined as object | undefined }));
vi.mock("@/hooks/store/use-issue-detail", () => ({
  useIssueDetail: () => ({
    issue: { getIssueById: () => ({ id: "i", project_id: "p", name: "Task", description_html: "<p>old</p>" }) },
    updateIssue: update,
    fetchActivities: vi.fn(),
    peekIssue: peek.issue,
  }),
}));
vi.mock("@/hooks/store/use-issues", () => ({ useIssues: () => ({ issues: { updateIssue: update } }) }));
vi.mock("@/hooks/store/user", () => ({
  useUser: () => ({ data: undefined }),
  useUserPermissions: () => ({ allowPermissions: () => false }),
}));
vi.mock("@/hooks/store/use-member", () => ({ useMember: () => ({ getUserDetails: () => undefined }) }));
vi.mock("@/hooks/store/use-project-inbox", () => ({ useProjectInbox: () => ({ loader: intake.loader }) }));
vi.mock("@/hooks/store/use-app-theme", () => ({ useAppTheme: () => ({}) }));
vi.mock("@/hooks/use-app-router", () => ({ useAppRouter: () => ({}) }));
vi.mock("@/hooks/use-issue-layout-store", () => ({ useIssueStoreType: () => "PROJECT" }));
vi.mock("@/hooks/use-issue-properties", () => ({ useWorkItemProperties: vi.fn() }));
vi.mock("@/hooks/use-window-size", () => ({ default: () => [1000, 800] }));
vi.mock("@/services/issue", () => ({ WorkItemVersionService: class {} }));
vi.mock("@/services/inbox", () => ({ IntakeWorkItemVersionService: class {} }));

import { InboxIssueMainContent } from "@/components/inbox/content/issue-root";
import { IssueMainContent } from "@/components/issues/issue-detail/main-content";
import { IssueDetailRoot } from "@/components/issues/issue-detail/root";
import { PeekOverviewIssueDetails } from "@/components/issues/peek-overview/issue-detail";
import { IssuePeekOverview } from "@/components/issues/peek-overview/root";

const places = {
  "the work item page": () => render(<IssueDetailRoot workspaceSlug="ws" projectId="p" issueId="i" />),
  "the peek overview": () => {
    peek.issue = { workspaceSlug: "ws", projectId: "p", issueId: "i" };
    return render(<IssuePeekOverview />);
  },
  intake: () =>
    render(
      <InboxIssueMainContent
        workspaceSlug="ws"
        projectId="p"
        inboxIssue={
          {
            issue: { id: "i", project_id: "p", name: "Asked", description_html: "<p>old</p>" },
            updateIssue: update,
          } as never
        }
        isEditable
        setStatus={vi.fn()}
      />
    ),
};

describe.each(Object.entries(places))("%s", (_name, show) => {
  beforeEach(() => {
    captured.onSubmit = undefined;
    peek.issue = undefined;
    update.mockReset();
    setToast.mockReset();
  });
  const save = (isRetry = false) => (captured.onSubmit as Submit)({ description_html: "<p>new</p>" }, isRetry);

  it("passes on that the request failed and why, and tells the user once", async () => {
    update.mockRejectedValue({ status: 403 });
    show();
    expect(await save()).toEqual({ isSaved: false, status: 403 });
    expect(await save(true)).toEqual({ isSaved: false, status: 403 });
    expect(setToast).toHaveBeenCalledTimes(1);
    expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("says when the server has the text", async () => {
    update.mockResolvedValueOnce(undefined);
    show();
    expect(await save()).toEqual({ isSaved: true });
    expect(update.mock.lastCall?.at(-1)).toEqual({ description_html: "<p>new</p>" });
  });
});

/** New props on each call, so that every rerender goes through */
const parents = {
  "the work item page": () => (
    <IssueMainContent
      workspaceSlug="ws"
      projectId="p"
      issueId="i"
      issueOperations={{} as never}
      isEditable
      isArchived={false}
    />
  ),
  "the peek overview": () => (
    <PeekOverviewIssueDetails
      workspaceSlug="ws"
      projectId="p"
      issueId="i"
      issueOperations={{} as never}
      disabled={false}
      isArchived={false}
      editorRef={{ current: null }}
      setStatus={vi.fn()}
    />
  ),
  intake: () => (
    <InboxIssueMainContent
      workspaceSlug="ws"
      projectId="p"
      inboxIssue={{ issue: { id: "i", project_id: "p", name: "Asked", description_html: "<p>old</p>" } } as never}
      isEditable
      setStatus={vi.fn()}
    />
  ),
};

it.each(Object.entries(parents))("%s keeps one title and one description when it renders again", (_name, parent) => {
  const { rerender } = render(parent());
  screen.getByTestId("description").dataset.first = "";
  // A description that is shown stays while intake is asked again
  for (const loader of [undefined, "issue-loading", undefined, undefined]) {
    intake.loader = loader;
    rerender(parent());
  }
  expect([screen.getAllByTestId("title").length, screen.getAllByTestId("description").length]).toEqual([1, 1]);
  expect(screen.getByTestId("description").dataset.first).toBe("");
});
