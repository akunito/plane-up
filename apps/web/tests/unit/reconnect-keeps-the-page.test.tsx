/**
 * APLANE-106 — when the connection comes back SWR asks for the workspace again. The page stays: it holds the only copy
 * of a comment, a new work item or an edit that is not sent yet.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { expect, it, vi } from "vitest";

const requests = vi.hoisted(() => [] as ((member: object) => void)[]);
const route = vi.hoisted(() => ({ workspaceSlug: "ws" }));
const store = vi.hoisted(() => ({ permissions: undefined as unknown }));
const nothing = vi.hoisted(() => async () => ({}));

vi.mock("@/services/workspace.service", () => ({
  WorkspaceService: class {
    workspaceMemberMe = () => new Promise((resolve) => requests.push(resolve));
    getWorkspaceUserProjectsRole = nothing;
  },
}));
vi.mock("next/navigation", () => ({ useParams: () => route }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("@/components/common/logo-spinner", () => ({ LogoSpinner: () => <div>spinner</div> }));
vi.mock("@/hooks/use-platform-os", () => ({ usePlatformOS: () => ({}) }));
vi.mock("@/hooks/store/use-favorite", () => ({ useFavorite: () => ({ fetchFavorite: nothing }) }));
vi.mock("@/hooks/store/use-member", () => ({ useMember: () => ({ workspace: { fetchWorkspaceMembers: nothing } }) }));
vi.mock("@/hooks/store/use-project", () => ({ useProject: () => ({ fetchPartialProjects: nothing }) }));
vi.mock("@/hooks/store/use-project-state", () => ({ useProjectState: () => ({ fetchWorkspaceStates: nothing }) }));
vi.mock("@/hooks/store/use-workspace", () => ({
  useWorkspace: () => ({
    workspaces: { w: { id: "w", slug: "ws" }, x: { id: "x", slug: "other" } },
    fetchSidebarNavigationPreferences: nothing,
    fetchProjectNavigationPreferences: nothing,
  }),
}));
vi.mock("@/hooks/store/user", () => ({
  useUser: () => ({ data: { id: "u" } }),
  useUserPermissions: () => store.permissions,
}));

import { WorkspaceAuthWrapper } from "@/layouts/auth-layout/workspace-wrapper";
import { UserPermissionStore } from "@/store/user/base-permissions.store";

const app = () => (
  <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
    <WorkspaceAuthWrapper>
      <textarea aria-label="comment" />
    </WorkspaceAuthWrapper>
  </SWRConfig>
);
const cache = new Map();
const answer = () => act(async () => requests.splice(0).forEach((resolve) => resolve({ role: 20 })));

it("the page and what is typed in it stay while the workspace is asked for again", async () => {
  store.permissions = new UserPermissionStore({ router: {} } as never);
  const { rerender } = render(app());
  await act(async () => {});
  expect(screen.getByText("spinner")).toBeTruthy();
  await answer();
  const box = screen.getByLabelText<HTMLTextAreaElement>("comment");
  fireEvent.change(box, { target: { value: "not sent yet" } });

  await act(async () => void window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(requests.length).toBe(1));
  expect(screen.queryByText("spinner")).toBeNull();
  await answer();
  expect(screen.getByLabelText("comment")).toBe(box);
  expect(box.value).toBe("not sent yet");

  // Another workspace, which is not known yet, still waits
  route.workspaceSlug = "other";
  rerender(app());
  await act(async () => {});
  expect(screen.getByText("spinner")).toBeTruthy();
});
