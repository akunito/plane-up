/**
 * APLANE-107 — one status for title and description, kept per item, and what decides whether a save worked.
 */
import { act, render, renderHook, screen } from "@testing-library/react";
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
import { clearAutosave, useAutosave } from "@/hooks/use-autosave";
import { useCommentDraft } from "@/hooks/use-comment-draft";
import { useSaveStatus } from "@/hooks/use-save-status";
import { saveError } from "@/services/api.service";
import { InboxIssueService } from "@/services/inbox/inbox-issue.service";
import { IssueService } from "@/services/issue/issue.service";
import { BaseIssuesStore } from "@/store/issue/helpers/base-issues.store";
import { IssueStore } from "@/store/issue/issue-details/issue.store";
import { RootStore } from "@/store/root.store";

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

it("a key pressed in an unsaved text does not render the item again", () => {
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useSaveStatus();
  });
  act(() => result.current[1]("title", "submitting"));
  // React renders once more before it gives up on equal states
  act(() => result.current[1]("title", "submitting"));
  const before = renders;
  for (let i = 0; i < 10; i++) act(() => result.current[1]("title", "submitting"));
  expect(renders).toBe(before);
});

it("signing out forgets unsent comments", () => {
  const draft = renderHook(() => useCommentDraft("a")).result.current;
  draft.html = "<p>private</p>";
  expect(renderHook(() => useCommentDraft("a")).result.current.html).toBe("<p>private</p>");
  new RootStore().resetOnSignOut();
  expect(renderHook(() => useCommentDraft("a")).result.current.html).toBe("<p></p>");
});

describe("an intake item asked for again", () => {
  const row = (issue: object) => ({ id: "x", status: -2, issue: { id: "a", ...issue } }) as never;
  const setUp = () => {
    const root = new RootStore();
    const inbox = root.projectInbox;
    Object.assign(root.issue.issueDetail, {
      fetchReactions: vi.fn(),
      fetchActivities: vi.fn(),
      fetchComments: vi.fn(),
      fetchAttachments: vi.fn(),
    });
    inbox.createOrUpdateInboxIssue([row({ name: "Old", description_html: "old" })], "ws", "p");
    const item = inbox.getIssueInboxByIssueId("a");
    let answer!: (value: never) => void;
    vi.spyOn(InboxIssueService.prototype, "retrieve").mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    let saved!: () => void;
    vi.spyOn(InboxIssueService.prototype, "updateIssue").mockReturnValue(
      new Promise((resolve) => (saved = resolve as () => void))
    );
    return {
      item,
      save: () => item.updateIssue({ description_html: "mine" }),
      saved: () => saved(),
      ask: () => inbox.fetchInboxIssueById("ws", "p", "a"),
      answer: (issue: object) => answer(row(issue)),
    };
  };
  const older = { name: "Newer", description_html: "old" };

  it("keeps a text that was saved while the older answer was on its way", async () => {
    const { item, save, saved, ask, answer } = setUp();
    const asking = ask();
    const saving = save();
    saved();
    await saving;
    answer(older);
    await asking;
    expect(item.issue).toMatchObject({ name: "Newer", description_html: "mine" });

    const again = ask();
    answer({ description_html: "by another" });
    await again;
    expect(item.issue.description_html).toBe("by another");
  });

  it("keeps a text whose save began before and ends after it", async () => {
    const { item, save, saved, ask, answer } = setUp();
    const saving = save();
    const asking = ask();
    answer(older);
    await asking;
    saved();
    await saving;
    expect(item.issue).toMatchObject({ name: "Newer", description_html: "mine" });
  });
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

describe("a save on leaving the page", () => {
  const leaveWith = async (text: string) => {
    const fetch = vi.fn((_request: Request, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    const service = new IssueService();
    // Node's Request takes no relative URL
    service["axiosInstance"].defaults.baseURL = "http://localhost";
    const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
    const { result, unmount } = renderHook(() =>
      useAutosave({
        id: "title:a",
        value: "Old",
        report: () => {},
        send: async ({ text: name }) => {
          await service.patchIssue("ws", "p", "a", { name });
          return { isSaved: true };
        },
      })
    );
    result.current.change({ text });
    window.dispatchEvent(new Event("pagehide"));
    // axios takes some turns of the microtask queue only: no timer runs any more on a page that goes
    for (let i = 0; i < 50; i++) await Promise.resolve();
    window.dispatchEvent(new Event("pageshow"));
    clearAutosave();
    unmount();
    vi.unstubAllGlobals();
    return { fetch, send };
  };

  it("goes on without the page", async () => {
    const { fetch, send } = await leaveWith("New");
    expect(send).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [request, init] = fetch.mock.calls[0];
    expect(init?.keepalive ?? request.keepalive).toBe(true);
    expect([request.method, request.credentials]).toEqual(["PATCH", "include"]);
    expect(new URL(request.url).pathname).toBe("/api/workspaces/ws/projects/p/issues/a/");
    expect(await request.json()).toEqual({ name: "New" });
  });

  it("is an ordinary one when the browser would refuse its size", async () => {
    const { fetch, send } = await leaveWith("ł".repeat(40_000));
    expect(fetch).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });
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
