/**
 * APLANE-107 — one status for title and description, kept per item, and what decides whether a save worked.
 */
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TNameDescriptionLoader } from "@plane/types";

type SetStatus = (value: TNameDescriptionLoader) => void;
const set = vi.hoisted(() => ({}) as { title: unknown; description: unknown });
const nothing = vi.hoisted(() => () => null);

vi.mock("@/components/editor/rich-text/description-input", () => ({
  DescriptionInput: (props: { setIsSubmitting: unknown }) => {
    set.description = props.setIsSubmitting;
    return null;
  },
}));
vi.mock("@/components/issues/title-input", () => ({
  IssueTitleInput: (props: { setIsSubmitting: unknown }) => {
    set.title = props.setIsSubmitting;
    return null;
  },
}));
vi.mock("@/components/core/description-versions", () => ({ DescriptionVersionsRoot: nothing }));
vi.mock("@/components/issues/issue-type-switcher", () => ({ IssueTypeSwitcher: nothing }));
vi.mock("@/components/issues/issue-detail-widgets", () => ({ IssueDetailWidgets: nothing }));
vi.mock("@/components/issues/issue-detail/issue-activity", () => ({ IssueActivity: nothing }));
vi.mock("@/components/issues/issue-detail/parent", () => ({ IssueParentDetail: nothing }));
vi.mock("@/components/issues/issue-detail/reactions", () => ({ IssueReaction: nothing }));
vi.mock("@/components/issues/peek-overview/properties", () => ({ PeekOverviewProperties: nothing }));
vi.mock("@/hooks/store/use-issue-detail", () => ({
  useIssueDetail: () => ({
    issue: { getIssueById: (id: string) => ({ id, project_id: "p", name: "Task", description_html: "<p>old</p>" }) },
  }),
}));
vi.mock("@/hooks/store/user", () => ({ useUser: () => ({ data: undefined }) }));
vi.mock("@/hooks/store/use-member", () => ({ useMember: () => ({ getUserDetails: () => undefined }) }));
vi.mock("@/hooks/use-window-size", () => ({ default: () => [1000, 800] }));

import { IssueMainContent } from "@/components/issues/issue-detail/main-content";
// First, because the stores import each other and only load from here
import "@/lib/store-context";
import { saveError } from "@/services/api.service";
import { InboxIssueService } from "@/services/inbox/inbox-issue.service";
import { IssueService } from "@/services/issue/issue.service";
import { BaseIssuesStore } from "@/store/issue/helpers/base-issues.store";
import { IssueStore } from "@/store/issue/issue-details/issue.store";

const report = (field: "title" | "description", value: TNameDescriptionLoader) =>
  act(async () => (set[field] as SetStatus)(value));

beforeEach(() => vi.useRealTimers());

it("a saved title does not cover a refused description", async () => {
  render(
    <IssueMainContent
      workspaceSlug="ws"
      projectId="p"
      issueId="a"
      issueOperations={{} as never}
      isEditable
      isArchived={false}
    />
  );
  await report("description", "submitting");
  await report("description", "failed");
  await report("title", "submitting");
  await report("title", "submitted");
  await report("title", "saved");
  expect(screen.getByText("Not saved")).toBeTruthy();

  await report("description", "submitted");
  expect(screen.getByText("Saved")).toBeTruthy();
});

it("a failed fetch of the activity does not turn a saved work item into a refused one", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const updateIssue = vi.fn().mockResolvedValue(undefined);
  const store = new IssueStore(
    {
      rootIssueStore: { projectIssues: { updateIssue } },
      activity: { fetchActivities: vi.fn().mockRejectedValue(new Error("500")) },
    } as never,
    "issues" as never
  );
  await expect(store.updateIssue("ws", "p", "a", { name: "New" })).resolves.toBeUndefined();
  updateIssue.mockRejectedValueOnce(new Error("500"));
  await expect(store.updateIssue("ws", "p", "a", { name: "New" })).rejects.toThrow("500");
});

it("a refused title does not put back a description that was saved meanwhile", async () => {
  const issue = { id: "a", name: "Old", description_html: "old" };
  const context = {
    rootIssueStore: {
      issues: { getIssueById: () => issue, updateIssue: (_id: string, data: object) => Object.assign(issue, data) },
    },
    updateIssueList: vi.fn(),
    updateParentStats: vi.fn(),
    issueService: {
      patchIssue: async () => {
        issue.description_html = "saved meanwhile";
        throw new Error("500");
      },
    },
  };
  await expect(
    BaseIssuesStore.prototype.issueUpdate.call(context as never, "ws", "p", "a", { name: "New" })
  ).rejects.toThrow("500");
  expect(issue).toEqual({ id: "a", name: "Old", description_html: "saved meanwhile" });
});

it.each([
  [
    { status: 403, data: { error: "no" } },
    { error: "no", status: 403 },
  ],
  [{ status: 502, data: "<html>" }, { status: 502 }],
])("a refused save keeps the status of its response", (response, thrown) => {
  expect(saveError({ response })).toEqual(thrown);
});

describe("a save that never gets an answer", () => {
  it.each([
    ["work item", () => new IssueService().patchIssue("ws", "p", "a", {})],
    ["intake", () => new InboxIssueService().updateIssue("ws", "p", "a", {})],
  ])("is given up: %s", async (_name, save) => {
    vi.useFakeTimers();
    // The request opens and nothing ever comes back
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
      if (this.timeout) setTimeout(() => this.ontimeout?.(new ProgressEvent("timeout")), this.timeout);
    });
    const refused = vi.fn();
    void save().catch(refused);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ isTimeout: true }));
  });
});
