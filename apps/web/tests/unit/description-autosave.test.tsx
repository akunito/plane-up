/**
 * APLANE-107 — the description autosave loses no words and never says "Saved" after a failure.
 *
 * A save that ended marked everything as saved, also what was typed while it ran, so closing then saved nothing. And the
 * operation above the editor swallowed the error of a failed save.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/editor/rich-text", () => ({
  RichTextEditor: (props: {
    initialValue: string;
    onChange: (json: object, html: string, options?: { isMigrationUpdate?: boolean }) => void;
  }) => (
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
  ),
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
import { NameDescriptionUpdateStatus } from "@/components/issues/issue-update-status";
import { InboxIssueStore } from "@/store/inbox/inbox-issue.store";

type Request = { html: string; isMigration: boolean | undefined; ok: () => Promise<void>; fail: () => Promise<void> };
let requests: Request[];
const setIsSubmitting = vi.fn();
/** The last state shown */
const shown = () => setIsSubmitting.mock.lastCall?.[0];

function Description({ value, setValue }: { value: string; setValue: (value: string) => void }) {
  return (
    <DescriptionInput
      key="i"
      entityId="i"
      fileAssetType={"ISSUE_DESCRIPTION" as never}
      initialValue={value}
      onSubmit={(data, isMigration) => {
        // As the store does it: the new text at once, the old one again if the request fails
        setValue(data.description_html);
        return new Promise<void>((resolve, reject) => {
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

const open = () => {
  let view!: ReturnType<typeof render>;
  let isOpen = true;
  const show = (value: string) => {
    const element = <Description value={value} setValue={(next) => isOpen && show(next)} />;
    if (view) view.rerender(element);
    else view = render(element);
  };
  show("<p>old</p>");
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
  setIsSubmitting.mockReset();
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
