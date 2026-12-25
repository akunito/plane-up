/**
 * APLANE-84: the main app's sign-out leaves nothing of the shopping app (/shopping/, same origin) that the next
 * person on the device could see: its last user is forgotten and the item photos it kept are deleted. The deletion
 * may be held up by an open shopping page, or refused: the sign-out neither waits for it nor fails with it.
 */
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IUser } from "@plane/types";
import { useAutosave } from "@/hooks/use-autosave";
import { useCommentDraft } from "@/hooks/use-comment-draft";
import type { RootStore } from "@/store/root.store";
import { UserStore } from "@/store/user";

const USER = "plane-shopping:user";

function signedIn() {
  const resetOnSignOut = vi.fn();
  const store = new UserStore({ resetOnSignOut } as unknown as RootStore);
  const signOut = vi.spyOn(store.authService, "signOut").mockResolvedValue(undefined);
  return { store, resetOnSignOut, signOut };
}

describe("signing out of the main app", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.setItem(USER, "ana");
    localStorage.setItem("unrelated", "1");
  });

  it("deletes the shopping app's photos, only them, and does not wait for it", async () => {
    // A request whose events never fire: what an open shopping page that holds the deletion up looks like.
    const deleteDatabase = vi.fn(() => ({}));
    vi.stubGlobal("indexedDB", { deleteDatabase });
    const { store, resetOnSignOut } = signedIn();
    await store.signOut();
    expect(deleteDatabase.mock.calls).toEqual([["plane-shopping-photos"]]);
    expect(localStorage.getItem(USER)).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("1");
    expect(resetOnSignOut).toHaveBeenCalledOnce();
  });

  it("completes when the browser refuses the deletion", async () => {
    vi.stubGlobal("indexedDB", {
      deleteDatabase: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    const { store, resetOnSignOut } = signedIn();
    await store.signOut();
    expect(localStorage.getItem(USER)).toBeNull();
    expect(resetOnSignOut).toHaveBeenCalledOnce();
  });

  it("deletes nothing when the server did not sign the person out", async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal("indexedDB", { deleteDatabase });
    const { store, signOut } = signedIn();
    signOut.mockRejectedValue(new Error("offline"));
    await expect(store.signOut()).rejects.toThrow("offline");
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(localStorage.getItem(USER)).toBe("ana");
  });
});

// APLANE-89: the device changed hands without a sign-out, and the new person opened only the main app.
describe("the main app loading its user", () => {
  function loading(id: string) {
    const fetchWorkspaces = vi.fn().mockResolvedValue([]);
    const store = new UserStore({ workspaceRoot: { fetchWorkspaces } } as unknown as RootStore);
    vi.spyOn(store.userService, "currentUser").mockResolvedValue({ id } as IUser);
    // Replaced whole: MobX defines their actions as not configurable, so they cannot be spied on.
    store.userProfile = { fetchUserProfile: async () => undefined } as unknown as typeof store.userProfile;
    store.userSettings = { fetchCurrentUserSettings: async () => undefined } as unknown as typeof store.userSettings;
    return { store, fetchWorkspaces };
  }

  beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    localStorage.setItem(USER, "ana");
    localStorage.setItem("plane-shopping:slug", "home");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("forgets the shopping app's last user when that is someone else, and nothing more", async () => {
    // Its queue and snapshots are in IndexedDB: any use of it here fails the test.
    const touched = vi.fn();
    vi.stubGlobal("indexedDB", new Proxy({}, { get: touched }));
    const { store } = loading("bo");
    await store.fetchCurrentUser();
    expect(localStorage.getItem(USER)).toBeNull();
    expect(localStorage.getItem("plane-shopping:slug")).toBe("home");
    expect(touched).not.toHaveBeenCalled();
    expect(store.isAuthenticated).toBe(true);
  });

  it("forgets the unsaved words of another account, and not those of the same one", async () => {
    const { store } = loading("ana");
    await store.fetchCurrentUser();
    const draft = () => renderHook(() => useCommentDraft("i")).result.current;
    const queue = () => {
      const { result } = renderHook(() =>
        useAutosave({ id: "title:i", value: "old", report: () => {}, send: async () => ({ isSaved: false }) })
      );
      return result.current;
    };
    draft().html = "<p>private</p>";
    queue().change({ text: "private" });

    await store.fetchCurrentUser();
    expect([draft().html, queue().unsaved?.text]).toEqual(["<p>private</p>", "private"]);

    vi.spyOn(store.userService, "currentUser").mockResolvedValue({ id: "bo" } as IUser);
    await store.fetchCurrentUser();
    expect([draft().html, queue().unsaved]).toEqual(["<p></p>", undefined]);
  });

  it("forgets them also when the requests that follow the user's fail", async () => {
    const { store, fetchWorkspaces } = loading("bo");
    fetchWorkspaces.mockRejectedValue(new Error("offline"));
    await expect(store.fetchCurrentUser()).rejects.toThrow("offline");
    expect(localStorage.getItem(USER)).toBeNull();
  });

  for (const stored of ["ana", null])
    it(`writes nothing when it is ${stored ? "the same person" : "nobody"}`, async () => {
      if (!stored) localStorage.removeItem(USER);
      const setItem = vi.spyOn(Storage.prototype, "setItem");
      const removeItem = vi.spyOn(Storage.prototype, "removeItem");
      await loading("ana").store.fetchCurrentUser();
      expect(setItem).not.toHaveBeenCalled();
      expect(removeItem).not.toHaveBeenCalled();
      expect(localStorage.getItem(USER)).toBe(stored);
    });

  for (const method of ["getItem", "removeItem"] as const)
    it(`starts when localStorage.${method} throws`, async () => {
      const refused = vi.fn(() => {
        throw new DOMException("blocked", "SecurityError");
      });
      vi.stubGlobal("localStorage", { getItem: () => "ana", removeItem: () => undefined, [method]: refused });
      const { store } = loading("bo");
      await store.fetchCurrentUser();
      expect(refused).toHaveBeenCalled();
      expect(store.isAuthenticated).toBe(true);
      expect(store.data?.id).toBe("bo");
    });
});
