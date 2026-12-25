/**
 * APLANE-107 — the description autosave loses no words and never says "Saved" after a failure.
 *
 * A save that ended marked everything as saved, also what was typed while it ran, so closing then saved nothing. And the
 * operation above the editor swallowed the error of a failed save.
 */
import { forwardRef, useImperativeHandle } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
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
import { NameDescriptionUpdateStatus } from "@/components/issues/issue-update-status";
import { InboxIssueStore } from "@/store/inbox/inbox-issue.store";

type Request = { html: string; isMigration: boolean | undefined; ok: () => Promise<void>; fail: () => Promise<void> };
let requests: Request[];
/** A new item for each test: unsaved text outlives the component */
let itemId = "";
let testNumber = 0;
const setIsSubmitting = vi.fn();
/** The last state shown */
const shown = () => setIsSubmitting.mock.lastCall?.[0];

function Description({ value, setValue }: { value: string; setValue: (value: string) => void }) {
  const id = itemId;
  return (
    <DescriptionInput
      key={itemId}
      entityId={itemId}
      fileAssetType={"ISSUE_DESCRIPTION" as never}
      initialValue={value}
      onSubmit={(data, isMigration) => {
        // As the store does it: the new text at once, the old one again if the request fails
        setValue(data.description_html);
        return new Promise<void>((resolve, reject) => {
          // Left unsaved by an earlier test
          if (id !== itemId) return;
          requests.push({
            html: data.description_html,
            isMigration,
            ok: () => act(async () => resolve()),
            fail: () =>
              act(async () => {
                setValue(value);
                reject(new Error("500"));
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
  itemId = `i${++testNumber}`;
  setIsSubmitting.mockReset();
  setEditorValue.mockReset();
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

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
    await requests[1].ok();
    expect(shown()).toBe("submitted");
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
    expect(shown()).toBe("failed");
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
    // The editor shows it too: the next key sends what the editor holds
    expect(setEditorValue).toHaveBeenCalledWith("<p>from the server</p>");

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

  it("does not send a refused text again over a newer one of somebody else, but keeps it", async () => {
    const item = open();
    type("one");
    await wait();
    await requests[0].fail();
    item.show("<p>from somebody else</p>");
    window.dispatchEvent(new Event("online"));
    item.close();
    await wait();
    expect(sent()).toEqual(["one"]);

    open("<p>from somebody else</p>");
    expect(screen.getByLabelText<HTMLTextAreaElement>("editor").value).toBe("one");
    expect(shown()).toBe("failed");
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
          update: (_ws: string, _p: string, _i: string, data: { name: string }) =>
            new Promise<boolean>((resolve) => {
              const settle = (isUpdated: boolean) => () => act(async () => resolve(isUpdated));
              requests.push({ html: data.name, isMigration: false, ok: settle(true), fail: settle(false) });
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
