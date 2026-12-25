/**
 * APLANE-106 — a comment whose request fails keeps its text.
 *
 * The composer was cleared in a `finally`, and the edit form closed before its request was sent. The comment operations
 * report a failure with a toast and do not throw, so neither component could tell a failure from a success.
 */
import { forwardRef, useImperativeHandle, useState } from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TIssueComment } from "@plane/types";

const store = vi.hoisted(() => ({ createComment: vi.fn(), updateComment: vi.fn() }));
const patchIssueComment = vi.hoisted(() => vi.fn());

vi.mock("@/components/editor/lite-text", () => ({
  LiteTextEditor: forwardRef(function Editor(
    props: {
      initialValue: string;
      onChange: (json: object, html: string) => void;
      onEnterKeyPress: (e: unknown) => void;
    },
    ref
  ) {
    const [value, setValue] = useState(props.initialValue);
    useImperativeHandle(ref, () => ({
      clearEditor: () => setValue("<p></p>"),
      setEditorValue: setValue,
      isEditorReadyToDiscard: () => true,
    }));
    return (
      <>
        <textarea
          aria-label="editor"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            props.onChange({}, e.target.value);
          }}
        />
        <button type="button" onClick={props.onEnterKeyPress}>
          send
        </button>
      </>
    );
  }),
}));
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@plane/propel/toast", () => ({ setToast: vi.fn(), TOAST_TYPE: { SUCCESS: "success", ERROR: "error" } }));
vi.mock("@/hooks/store/use-issue-detail", () => ({
  useIssueDetail: () => ({ ...store, commentReaction: {}, issue: { getIssueById: () => undefined } }),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ workspaceSlug: "ws" }) }));
vi.mock("@/hooks/store/use-project", () => ({ useProject: () => ({ getProjectById: () => undefined }) }));
vi.mock("@/hooks/store/use-member", () => ({ useMember: () => ({}) }));
vi.mock("@/hooks/store/use-editor-asset", () => ({ useEditorAsset: () => ({}) }));
vi.mock("@/hooks/store/use-workspace", () => ({ useWorkspace: () => ({ getWorkspaceBySlug: () => ({ id: "w" }) }) }));
vi.mock("@/hooks/store/user", () => ({ useUser: () => ({ data: undefined }) }));
vi.mock("@/services/file.service", () => ({ FileService: class {} }));
vi.mock("@/services/issue", () => ({
  IssueCommentService: class {
    patchIssueComment = patchIssueComment;
  },
}));

import { CommentCardEditForm } from "@/components/comments/card/edit-form";
import { CommentCreate } from "@/components/comments/comment-create";
import { CommentsWrapper } from "@/components/comments/comments";
import { useWorkItemCommentOperations } from "@/components/issues/issue-detail/issue-activity/helper";
import { clearCommentDrafts } from "@/hooks/use-comment-draft";
import { IssueCommentStore } from "@/store/issue/issue-details/comment.store";

const operations = () => renderHook(() => useWorkItemCommentOperations("ws", "p", "i")).result.current;
const editor = () => screen.getByLabelText<HTMLTextAreaElement>("editor");
const type = (text: string) => fireEvent.change(editor(), { target: { value: text } });
const send = () => act(async () => void fireEvent.click(screen.getByText("send")));

const held = <T,>() => {
  let settle!: { resolve: (value: T) => void; reject: (reason?: unknown) => void };
  const promise = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
  return { promise, ...settle };
};

beforeEach(() => {
  store.createComment.mockReset();
  store.updateComment.mockReset();
  patchIssueComment.mockReset();
  clearCommentDrafts();
});

describe("a new comment", () => {
  it("stays in the editor when the request fails, and can be sent again", async () => {
    store.createComment.mockRejectedValueOnce({ error: "500" }).mockResolvedValueOnce({ id: "c" });
    render(<CommentCreate workspaceSlug="ws" projectId="p" entityId="i" activityOperations={operations()} />);

    type("<p>long thought</p>");
    await send();
    expect(editor().value).toBe("<p>long thought</p>");

    await send();
    expect(store.createComment).toHaveBeenLastCalledWith(
      "ws",
      "p",
      "i",
      expect.objectContaining({ comment_html: "<p>long thought</p>" })
    );
    expect(editor().value).toBe("<p></p>");
  });
});

describe("an unsent comment", () => {
  const composer = (entityId: string) => (
    <CommentsWrapper entityId={entityId} projectId="p" activityOperations={operations()} comments={[]} />
  );

  it("stays with its item, and is there again when that is opened again", async () => {
    store.createComment.mockRejectedValueOnce({ error: "500" }).mockResolvedValue({ id: "c" });
    const { rerender, unmount } = render(composer("a"));
    type("<p>about a</p>");
    await send();

    rerender(composer("b"));
    expect(editor().value).toBe("<p></p>");
    type("<p>about b</p>");
    unmount();

    const again = render(composer("a"));
    expect(editor().value).toBe("<p>about a</p>");
    await send();
    expect(store.createComment.mock.lastCall?.at(-1)).toMatchObject({ comment_html: "<p>about a</p>" });
    again.unmount();
    render(composer("a"));
    expect(editor().value).toBe("<p></p>");
  });

  describe("closed while it is being sent and opened again", () => {
    const sendAndReopen = async () => {
      const request = held<unknown>();
      store.createComment.mockReturnValueOnce(request.promise);
      const { unmount } = render(composer("a"));
      type("<p>one</p>");
      await send();
      type("<p>one</p><p>two</p>");
      unmount();
      return { request, again: render(composer("a")) };
    };

    it("shows only what is not on its way, so that nothing is sent twice", async () => {
      const { request } = await sendAndReopen();
      expect(editor().value).toBe("<p>two</p>");
      type("<p>two</p><p>three</p>");
      await act(async () => request.resolve({ id: "c" }));
      expect(editor().value).toBe("<p>two</p><p>three</p>");
    });

    it("shows all of it when it is refused", async () => {
      const { request } = await sendAndReopen();
      await act(async () => request.reject());
      expect(editor().value).toBe("<p>one</p><p>two</p>");
    });

    it.each([
      ["first", [0, 1]],
      ["last", [1, 0]],
    ])("keeps both texts when a second one is sent too and the older is refused %s", async (_order, order) => {
      const requests = [held<unknown>(), held<unknown>()];
      requests.forEach(({ promise }) => store.createComment.mockReturnValueOnce(promise));
      const { unmount } = render(composer("a"));
      type("<p>one</p>");
      await send();
      unmount();
      const again = render(composer("a"));
      type("<p>two</p>");
      await send();
      for (const index of order) await act(async () => requests[index].reject());
      const shown = editor().value;
      expect([shown.includes("<p>one</p>"), shown.includes("<p>two</p>"), shown.length]).toEqual([true, true, 20]);
      again.unmount();
      render(composer("a"));
      expect(editor().value).toBe(shown);
    });

    it("keeps what was typed in between when it is refused, also when it is closed by then", async () => {
      const { request, again } = await sendAndReopen();
      type("<p>three</p>");
      again.unmount();
      await act(async () => request.reject());
      render(composer("a"));
      expect(editor().value).toBe("<p>one</p><p>three</p>");
    });
  });
});

describe("words typed while a new comment is being sent", () => {
  const sendAndType = async (sent: string, typed: string) => {
    const request = held<unknown>();
    store.createComment.mockReturnValueOnce(request.promise);
    render(<CommentCreate workspaceSlug="ws" projectId="p" entityId="i" activityOperations={operations()} />);
    type(sent);
    await send();
    type(typed);
    await act(async () => request.resolve({ id: "c" }));
    return editor().value;
  };

  it("stay, without the part that was sent", async () => {
    expect(await sendAndType("<p>one</p>", "<p>one two</p>")).toBe("<p>two</p>");
  });
  it("stay with the whole word when they only made it longer", async () => {
    expect(await sendAndType("<p>buy milk</p>", "<p>buy milkshake</p>")).toBe("<p>buy milkshake</p>");
  });
  it("stay as paragraphs of their own", async () => {
    expect(await sendAndType("<p>one</p>", "<p>one</p><p>two</p>")).toBe("<p>two</p>");
  });
  it("stay together with the sent part when that was changed too", async () => {
    expect(await sendAndType("<p>one</p>", "<p>zero one</p>")).toBe("<p>zero one</p>");
  });
});

describe("an edited comment", () => {
  const comment = { id: "c", comment_html: "<p>before</p>" } as TIssueComment;
  const setIsEditing = vi.fn();
  const renderForm = () =>
    render(
      <CommentCardEditForm
        activityOperations={operations()}
        comment={comment}
        isEditing
        projectId="p"
        readOnlyEditorRef={null}
        setIsEditing={setIsEditing}
        workspaceId="w"
        workspaceSlug="ws"
      />
    );
  beforeEach(() => setIsEditing.mockReset());

  it("stays open with its text while the request runs and when it fails", async () => {
    const request = held<unknown>();
    store.updateComment.mockReturnValueOnce(request.promise);
    renderForm();

    type("<p>after</p>");
    await send();
    expect(setIsEditing).not.toHaveBeenCalled();

    await act(async () => request.reject());
    expect(setIsEditing).not.toHaveBeenCalled();
    expect(editor().value).toBe("<p>after</p>");
  });

  it("goes out once, however often Enter is pressed", async () => {
    const request = held<unknown>();
    store.updateComment.mockReturnValue(request.promise);
    renderForm();
    type("<p>after</p>");
    await act(async () => {
      for (let i = 0; i < 3; i++) fireEvent.keyDown(editor(), { key: "Enter" });
    });
    await act(async () => void fireEvent.keyDown(editor(), { key: "Enter" }));
    expect(store.updateComment).toHaveBeenCalledTimes(1);
    // Cancel, the last one: it would close the editor over a request that may still fail
    expect(screen.getAllByRole<HTMLButtonElement>("button").at(-1)?.disabled).toBe(true);
    await act(async () => request.resolve({}));
  });

  it("closes once the server has it", async () => {
    store.updateComment.mockResolvedValueOnce({});
    renderForm();

    type("<p>after</p>");
    await send();
    expect(setIsEditing).toHaveBeenCalledWith(false);
  });

  it("stays open when more was typed while the request ran", async () => {
    const request = held<unknown>();
    store.updateComment.mockReturnValueOnce(request.promise);
    renderForm();

    type("<p>after</p>");
    await send();
    type("<p>after that</p>");
    await act(async () => request.resolve({}));
    expect(setIsEditing).not.toHaveBeenCalled();
    expect(editor().value).toBe("<p>after that</p>");
  });
});

it("the store does not go on showing a text that the server refused", async () => {
  patchIssueComment.mockRejectedValueOnce(new Error("500"));
  const fetchActivities = vi.fn();
  const comments = new IssueCommentStore({ activity: { fetchActivities } } as never, "issues" as never);
  comments.commentMap = { c: { id: "c", comment_html: "<p>before</p>" } as TIssueComment };

  await expect(comments.updateComment("ws", "p", "i", "c", { comment_html: "<p>after</p>" })).rejects.toThrow("500");
  expect(comments.getCommentById("c")?.comment_html).toBe("<p>before</p>");
});
