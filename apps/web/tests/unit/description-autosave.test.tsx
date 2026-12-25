/**
 * APLANE-107 — the description autosave loses no words and never says "Saved" after a failure.
 *
 * A save that ended marked everything as saved, also what was typed while it ran, so closing then saved nothing. And the
 * operation above the editor swallowed the error of a failed save.
 */
import { forwardRef, useImperativeHandle } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setEditorValue = vi.hoisted(() => vi.fn());
vi.mock("@/components/editor/rich-text", () => ({
  RichTextEditor: forwardRef(function Editor(
    props: {
      initialValue: string;
      onChange: (json: object, html: string, options?: { isMigrationUpdate?: boolean }) => void;
    },
    ref
  ) {
    useImperativeHandle(ref, () => ({ setEditorValue }));
    return (
      <>
        <textarea
          aria-label="editor"
          defaultValue={props.initialValue}
          onChange={(e) => props.onChange({}, e.target.value)}
        />
        <button type="button" onClick={() => props.onChange({}, "<p>with ids</p>", { isMigrationUpdate: true })}>
          migrate
        </button>
      </>
    );
  }),
}));
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/hooks/store/use-editor-asset", () => ({ useEditorAsset: () => ({}) }));
vi.mock("@/hooks/store/use-workspace", () => ({ useWorkspace: () => ({ getWorkspaceBySlug: () => ({ id: "w" }) }) }));
vi.mock("@/services/workspace.service", () => ({ WorkspaceService: class {} }));
const updateInboxIssue = vi.hoisted(() => vi.fn());
vi.mock("@/services/inbox", () => ({
  InboxIssueService: class {
    updateIssue = updateInboxIssue;
  },
}));
vi.mock("@/services/issue", () => ({ IssueService: class {} }));

import { DescriptionInput } from "@/components/editor/rich-text/description-input/root";
import { IssueTitleInput } from "@/components/issues/title-input";
import { clearAutosave } from "@/hooks/use-autosave";
import { NameDescriptionUpdateStatus } from "@/components/issues/issue-update-status";
import { useSaveStatus } from "@/hooks/use-save-status";
import { InboxIssueStore } from "@/store/inbox/inbox-issue.store";

type Request = {
  html: string;
  isMigration: boolean;
  isRetry: boolean;
  ok: () => Promise<void>;
  fail: (status?: number) => Promise<void>;
};
let requests: Request[];
let itemId = "";
const setIsSubmitting = vi.fn();
/** The last state shown */
const shown = () => setIsSubmitting.mock.lastCall?.[0];

function Description({ value, setValue }: { value: string; setValue: (value: string) => void }) {
  return (
    <DescriptionInput
      key={itemId}
      entityId={itemId}
      fileAssetType={"ISSUE_DESCRIPTION" as never}
      initialValue={value}
      onSubmit={(data, isRetry) => {
        // As the store does it: the new text at once, the old one again if the request fails
        setValue(data.description_html ?? "");
        return new Promise((resolve) => {
          requests.push({
            html: data.description_html ?? "",
            isMigration: "skip_activity" in data,
            isRetry,
            ok: () => act(async () => resolve({ isSaved: true })),
            fail: (status = 500) =>
              act(async () => {
                setValue(value);
                resolve({ isSaved: false, status });
              }),
          });
        });
      }}
      setIsSubmitting={setIsSubmitting}
      workspaceSlug="ws"
    />
  );
}

const open = (value = "<p>old</p>") => {
  let view!: ReturnType<typeof render>;
  let isOpen = true;
  const show = (value: string) => {
    const element = <Description value={value} setValue={(next) => isOpen && show(next)} />;
    if (view) view.rerender(element);
    else view = render(element);
  };
  show(value);
  return {
    show,
    close: () => {
      isOpen = false;
      view.unmount();
    },
  };
};
const type = (text: string) => fireEvent.change(screen.getByLabelText("editor"), { target: { value: text } });
const wait = (ms = 1500) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const sent = () => requests.map((request) => request.html);

beforeEach(() => {
  requests = [];
  itemId = "i";
  setIsSubmitting.mockReset();
  setEditorValue.mockReset();
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  // First, or closing would send what the test left unsaved
  clearAutosave();
  cleanup();
  vi.useRealTimers();
});

describe("description autosave", () => {
  it("sends what was typed during a save when the item is closed right after that save", async () => {
    const item = open();
    type("one");
    await wait();
    type("one two");
    await requests[0].ok();
    expect(shown()).toBe("submitting");

    item.close();
    expect(sent()).toEqual(["one", "one two"]);
  });

  it("closed during a save, sends the newer text only after it, so that it cannot be overtaken", async () => {
    const item = open();
    type("one");
    await wait();
    type("one two");
    item.close();
    await wait(0);
    expect(sent()).toEqual(["one"]);

    await requests[0].ok();
    expect(sent()).toEqual(["one", "one two"]);
  });

  it("closed during a save of the newest text, sends it again only if that save fails", async () => {
    const saved = open();
    type("one");
    await wait();
    saved.close();
    await wait(0);
    expect(sent()).toEqual(["one"]);
    await requests[0].ok();
    expect(sent()).toEqual(["one"]);

    requests = [];
    itemId += "b";
    const refused = open();
    type("one");
    await wait();
    refused.close();
    await requests[0].fail();
    expect(sent()).toEqual(["one", "one"]);
    await requests[1].fail();
    expect(sent()).toHaveLength(2);
  });

  it("holds a second autosave until the first has ended", async () => {
    open();
    type("one");
    await wait();
    type("one two");
    await wait();
    expect(sent()).toEqual(["one"]);

    await requests[0].ok();
    expect(sent()).toEqual(["one", "one two"]);
    await requests[1].ok();
    expect(shown()).toBe("submitted");
  });

  it("a failed save is not shown as saved, and its text goes out on closing", async () => {
    const item = open();
    type("one");
    await wait();
    await requests[0].fail();
    expect(shown()).toBe("failed");
    expect(setIsSubmitting).not.toHaveBeenCalledWith("submitted");

    item.close();
    expect(sent()).toEqual(["one", "one"]);
  });

  it("a value from outside does not replace an unsaved edit", async () => {
    const item = open();
    type("one");
    item.show("<p>from the server</p>");
    await wait();
    expect(sent()).toEqual(["one"]);
  });

  it("typing back to the saved text cancels the pending edit instead of saving it", async () => {
    open();
    type("<p>oldx</p>");
    type("<p>old</p>");
    await wait();
    expect(sent()).toEqual(["<p>old</p>"]);
  });

  it("a migration update does not take unsaved words out of the history", async () => {
    open();
    type("one");
    fireEvent.click(screen.getByText("migrate"));
    await wait();
    expect(requests[0].isMigration).toBe(false);
    await requests[0].ok();

    fireEvent.click(screen.getByText("migrate"));
    type("<p>with ids</p> more");
    await wait();
    expect(requests[1].isMigration).toBe(false);
  });

  it("opened again before a held save ends, goes on from the unsaved words", async () => {
    const item = open();
    type("one");
    await wait();
    type("one two");
    item.close();

    // The store holds the text of the running save
    open("one");
    expect(screen.getByLabelText<HTMLTextAreaElement>("editor").value).toBe("one two");
    expect(shown()).toBe("submitting");
    type("one two three");
    await requests[0].ok();
    expect(sent()).toEqual(["one", "one two three"]);
    await requests[1].ok();
    expect(shown()).toBe("submitted");
  });

  it("a text refused also on closing is there again on opening, as not saved", async () => {
    const item = open();
    type("one");
    await wait();
    await requests[0].fail();
    item.close();
    await requests[1].fail();

    open();
    expect(screen.getByLabelText<HTMLTextAreaElement>("editor").value).toBe("one");
    expect(shown()).toBe("failed");
  });

  it("block ids alone do not hold back a newer text from outside", async () => {
    const item = open();
    fireEvent.click(screen.getByText("migrate"));
    item.show("<p>from the server</p>");
    expect(shown()).toBe("saved");

    await wait();
    item.close();
    expect(sent()).toEqual([]);
  });

  it.each(["online", "visibilitychange"])("sends a refused text again on %s", async (event) => {
    open();
    type("one");
    await wait();
    await requests[0].fail();
    await act(async () => void (event === "online" ? window : document).dispatchEvent(new Event(event)));
    expect(sent()).toEqual(["one", "one"]);
    await requests[1].ok();
    expect(shown()).toBe("submitted");

    window.dispatchEvent(new Event("online"));
    expect(sent()).toHaveLength(2);
  });

  it("an open editor takes no value from outside: it may be older than what the editor holds", async () => {
    const item = open("<p>new</p>");
    item.show("<p>old, from a request that took long</p>");
    expect(setEditorValue).not.toHaveBeenCalled();
    expect(shown()).toBe("saved");
  });

  it("sends a refused text again whatever the store holds: our own text comes back changed by the cleaner", async () => {
    const item = open();
    type("<a>one</a>");
    await wait();
    await requests[0].fail();
    item.show('<a rel="noopener">one</a>');
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(sent()).toEqual(["<a>one</a>", "<a>one</a>"]);
    await requests[1].fail();
    item.show('<a rel="noopener">one</a>');
    item.close();
    expect(sent()).toHaveLength(3);
  });

  it("warns on leaving while a text is not saved, also of an item that is closed", async () => {
    const isWarned = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const item = open();
    expect(isWarned()).toBe(false);
    type("one");
    expect(isWarned()).toBe(true);
    await wait();
    await requests[0].fail();
    item.close();
    await requests[1].fail();
    expect(isWarned()).toBe(true);

    await act(async () => void window.dispatchEvent(new Event("online")));
    await requests[2].ok();
    expect(isWarned()).toBe(false);
  });

  it.each([
    [400, 1],
    [401, 2],
    [403, 1],
    [404, 1],
    [408, 2],
    [429, 2],
    [502, 2],
  ])("refused with %i, is sent %i times in all", async (status, times) => {
    const item = open();
    type("one");
    await wait();
    await requests[0].fail(status);
    expect(shown()).toBe("failed");
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(requests.map((request) => request.isRetry)).toEqual(times === 1 ? [false] : [false, true]);
    if (times === 2) return;

    item.close();
    expect(sent()).toHaveLength(1);
    // 404: the item is gone, and with it the text
    open();
    expect(shown()).toBe(status === 404 ? "saved" : "failed");
    // A new edit is a new request
    type("one two");
    await wait();
    expect(sent()).toEqual(["one", "one two"]);
    expect(requests[1].isRetry).toBe(false);
  });

  it("leaving the page sends what is unsaved at once, also during a save, and no refused or saved text", async () => {
    const leave = () => act(async () => void window.dispatchEvent(new Event("pagehide")));
    open();
    await leave();
    expect(sent()).toEqual([]);
    type("one");
    await wait();
    type("one two");
    await leave();
    expect(sent()).toEqual(["one", "one two"]);

    // Back from the browser's page cache, the queue goes on as before
    window.dispatchEvent(new Event("pageshow"));
    await requests[0].ok();
    await wait();
    await requests[2].fail(403);
    await leave();
    expect(sent()).toEqual(["one", "one two", "one two"]);
  });

  it("signing out forgets what was not saved", async () => {
    const item = open();
    type("one");
    clearAutosave();
    item.close();
    await wait();
    expect(sent()).toEqual([]);
    open();
    expect(screen.getByLabelText<HTMLTextAreaElement>("editor").value).toBe("<p>old</p>");
  });

  it("a late failure of one item is not shown on the next one in the same view", async () => {
    let fail = () => {};
    const View = ({ id }: { id: string }) => {
      const [status, setStatus] = useSaveStatus();
      return (
        <>
          <NameDescriptionUpdateStatus isSubmitting={status} />
          <DescriptionInput
            key={id}
            entityId={id}
            fileAssetType={"ISSUE_DESCRIPTION" as never}
            initialValue="<p>old</p>"
            onSubmit={() => new Promise((resolve) => (fail = () => resolve({ isSaved: false, status: 403 })))}
            setIsSubmitting={(value) => setStatus("description", value)}
            workspaceSlug="ws"
          />
        </>
      );
    };
    const { rerender } = render(<View id="a" />);
    type("one");
    await wait();
    rerender(<View id="b" />);
    await act(async () => fail());
    expect(screen.queryByText("Not saved")).toBeNull();
    expect(screen.queryByText("Saving...")).toBeNull();

    rerender(<View id="a" />);
    expect(screen.getByText("Not saved")).toBeTruthy();
  });

  it("two views of one item show the same status", async () => {
    const other = vi.fn();
    render(
      <DescriptionInput
        key="i"
        entityId="i"
        fileAssetType={"ISSUE_DESCRIPTION" as never}
        initialValue="<p>old</p>"
        onSubmit={vi.fn()}
        setIsSubmitting={other}
        workspaceSlug="ws"
      />
    );
    const { getByLabelText } = within(render(<Description value="<p>old</p>" setValue={() => {}} />).container);
    fireEvent.change(getByLabelText("editor"), { target: { value: "one" } });
    await wait();
    await requests[0].ok();
    expect(other).toHaveBeenLastCalledWith("submitted");
    expect(shown()).toBe("submitted");
  });

  it("closed with nothing unsaved, sends nothing", async () => {
    const item = open();
    type("one");
    await wait();
    await requests[0].ok();
    item.close();
    await wait();
    expect(sent()).toEqual(["one"]);
  });
});

describe("title autosave", () => {
  const show = (value: string) => (
    <IssueTitleInput
      key={itemId}
      issueId={itemId}
      issueOperations={
        {
          update: (_ws: string, _p: string, _i: string, data: { name: string }, isRetry: boolean) =>
            new Promise((resolve) => {
              requests.push({
                html: data.name,
                isMigration: false,
                isRetry,
                ok: () => act(async () => resolve({ isSaved: true })),
                fail: (status = 500) => act(async () => resolve({ isSaved: false, status })),
              });
            }),
        } as never
      }
      projectId="p"
      setIsSubmitting={setIsSubmitting}
      value={value}
      workspaceSlug="ws"
    />
  );
  const input = () => screen.getByRole<HTMLTextAreaElement>("textbox");
  const typeTitle = (text: string) => fireEvent.change(input(), { target: { value: text } });

  it("a refused title stays in the field and goes out again", async () => {
    const { rerender, unmount } = render(show("Old"));
    typeTitle("New");
    await wait();
    // As the store does it
    rerender(show("New"));
    await requests[0].fail();
    rerender(show("Old"));
    expect(input().value).toBe("New");
    expect(shown()).toBe("failed");

    unmount();
    expect(sent()).toEqual(["New", "New"]);
  });

  it("what was typed during a save is not taken for saved", async () => {
    const { rerender, unmount } = render(show("Old"));
    typeTitle("New");
    await wait();
    typeTitle("New title ");
    rerender(show("New"));
    await requests[0].ok();
    expect(input().value).toBe("New title ");

    unmount();
    expect(sent()).toEqual(["New", "New title"]);
  });

  it("an empty title is not sent and gives way to the saved one", async () => {
    render(show("Old"));
    typeTitle("Ol");
    typeTitle("");
    await wait();
    fireEvent.blur(input());
    expect(sent()).toEqual([]);
    expect(input().value).toBe("Old");
    expect(shown()).toBe("saved");
  });
});

describe("a title emptied while it is being saved", () => {
  const Title = ({ value }: { value: string }) => {
    const [status, setStatus] = useSaveStatus();
    return (
      <>
        <NameDescriptionUpdateStatus isSubmitting={status} />
        <IssueTitleInput
          key="i"
          issueId="i"
          issueOperations={
            {
              update: (_ws: string, _p: string, _i: string, data: { name: string }) =>
                new Promise((resolve) => {
                  const settle = (isSaved: boolean) => () => act(async () => resolve({ isSaved }));
                  requests.push({
                    html: data.name,
                    isMigration: false,
                    isRetry: false,
                    ok: settle(true),
                    fail: settle(false),
                  });
                }),
            } as never
          }
          projectId="p"
          setIsSubmitting={(value) => setStatus("title", value)}
          value={value}
          workspaceSlug="ws"
        />
      </>
    );
  };
  const emptyDuringSave = async () => {
    const { rerender } = render(<Title value="Old" />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(input, { target: { value: "New" } });
    await wait();
    rerender(<Title value="New" />);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    return input;
  };

  it("shows the title that the server took", async () => {
    const input = await emptyDuringSave();
    expect(screen.getByText("Saving...")).toBeTruthy();
    await requests[0].ok();
    expect(input.value).toBe("New");
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("shows the refused one as not saved", async () => {
    const input = await emptyDuringSave();
    await requests[0].fail();
    expect(input.value).toBe("New");
    expect(screen.getByText("Not saved")).toBeTruthy();
  });
});

it("the status says so when a save failed", () => {
  const { rerender } = render(<NameDescriptionUpdateStatus isSubmitting="failed" />);
  expect(screen.queryByText("Saved")).toBeNull();
  expect(screen.getByText("Not saved")).toBeTruthy();
  rerender(<NameDescriptionUpdateStatus isSubmitting="submitted" />);
  expect(screen.getByText("Saved")).toBeTruthy();
});

it("the intake store passes the failure of a save on", async () => {
  updateInboxIssue.mockRejectedValueOnce(new Error("500"));
  const inboxIssue = new InboxIssueStore(
    "ws",
    "p",
    { id: "n", issue: { id: "i", description_html: "<p>old</p>" } } as never,
    {} as never
  );
  await expect(inboxIssue.updateIssue({ description_html: "<p>new</p>" })).rejects.toThrow("500");
  expect(inboxIssue.issue.description_html).toBe("<p>old</p>");
});
