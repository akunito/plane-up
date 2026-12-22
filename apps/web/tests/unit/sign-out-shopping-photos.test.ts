/**
 * APLANE-84: the main app's sign-out leaves nothing of the shopping app (/shopping/, same origin) that the next
 * person on the device could see: its last user is forgotten and the item photos it kept are deleted. The deletion
 * may be held up by an open shopping page, or refused: the sign-out neither waits for it nor fails with it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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
