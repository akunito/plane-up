/**
 * APLANE-51 — the markup apps/web prerenders into index.html hydrates without a mismatch, whatever the theme.
 *
 * `ssr: false` still renders `HydrateFallback` once, at build time, where there is no window and next-themes has no
 * theme. The fallback used to branch on both, so the browser's first render differed on every load: 42 x React #418 (Chromium)
 * and a #423 on `/`, measured on dev 2026-12-22.
 *
 * Two halves of the build render are simulated, because this suite runs in one jsdom process: `window` is removed for
 * the server render, and `useTheme` returns an undefined theme (next-themes decides "am I a server" when its module
 * loads, and vitest does not reload packages between imports). Only the fallback under its ThemeProvider is hydrated,
 * not the whole `Layout`.
 */
import { act } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import type { ReactElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/provider", () => ({ AppProvider: () => null }));
vi.mock("@/app/error", () => ({ CustomErrorComponent: () => null }));

const ORIGINAL_WINDOW = globalThis.window;
const unmounts: (() => void)[] = [];

const inTheme = (children: ReactElement) => (
  <ThemeProvider themes={["light", "dark"]} defaultTheme="system">
    {children}
  </ThemeProvider>
);

/** next-themes' own script carries suppressHydrationWarning and a nonce attribute that differs by design. */
const withoutScript = (html: string) => html.replace(/<script[^>]*>[\s\S]*?<\/script>/, "");

/** The build-time render: no window, no theme. */
async function prerender(): Promise<string> {
  vi.resetModules();
  vi.doMock("next-themes", async (importOriginal) => ({
    ...(await importOriginal<typeof import("next-themes")>()),
    useTheme: () => ({ themes: [], setTheme: () => {}, resolvedTheme: undefined }),
  }));
  const { HydrateFallback } = await import("@/app/root");
  // A concrete theme, so ThemeProvider itself does not ask the missing window for the colour scheme.
  localStorage.setItem("theme", "light");
  vi.stubGlobal("window", undefined);
  try {
    return renderToString(inTheme(<HydrateFallback />));
  } finally {
    vi.stubGlobal("window", ORIGINAL_WINDOW);
    localStorage.clear();
    vi.doUnmock("next-themes");
    vi.resetModules();
  }
}

/** Hydrates `html` and returns the errors React recovered from, plus the container. */
async function hydrate(html: string, element: ReactElement) {
  const complaints: string[] = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  await act(async () => {
    const root = hydrateRoot(container, element, { onRecoverableError: (e) => complaints.push(String(e)) });
    unmounts.push(() => {
      root.unmount();
      container.remove();
    });
  });
  return { complaints, container };
}

let systemIsDark = false;

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: systemIsDark, addListener: () => {}, removeListener: () => {} }));
});

afterEach(() => {
  act(() => unmounts.splice(0).forEach((unmount) => unmount()));
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("apps/web HydrateFallback hydration (APLANE-51)", () => {
  it("the detector sees a structural mismatch, and stays quiet on a match", async () => {
    const child = (
      <div>
        <p />
      </div>
    );
    expect((await hydrate("<div></div>", <div />)).complaints).toEqual([]);
    expect((await hydrate("<div></div>", child)).complaints.join("\n")).toMatch(/hydrat/i);
  });

  it.each([
    { stored: null, dark: false, logo: "light" },
    { stored: null, dark: true, logo: "dark" },
    { stored: "light", dark: true, logo: "light" },
    { stored: "dark", dark: false, logo: "dark" },
  ])("stored theme $stored, system dark $dark: hydrates clean, then shows the $logo logo", async (c) => {
    systemIsDark = c.dark;
    const html = await prerender();
    if (c.stored) localStorage.setItem("theme", c.stored);
    const { HydrateFallback } = await import("@/app/root");

    const { complaints, container } = await hydrate(html, inTheme(<HydrateFallback />));

    expect(complaints).toEqual([]);
    expect(container.querySelector("img")?.getAttribute("src")).toContain(`logo-spinner-${c.logo}`);

    // A wrong attribute (a logo picked by theme) is not a recoverable error, and React's development warning about it
    // fires once per process, so the first render is also compared as text. Effects do not run in renderToString.
    expect(withoutScript(renderToString(inTheme(<HydrateFallback />)))).toBe(withoutScript(html));
  });
});
