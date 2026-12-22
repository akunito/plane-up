/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import Script from "next/script";
import { Links, Meta, Outlet, Scripts } from "react-router";
import type { LinksFunction } from "react-router";
import { ThemeProvider } from "next-themes";
// plane imports
import { SITE_DESCRIPTION, SITE_NAME } from "@plane/constants";
import { cn } from "@plane/utils";
// types
// assets
import favicon16 from "@/app/assets/favicon/favicon-16x16.png?url";
import favicon32 from "@/app/assets/favicon/favicon-32x32.png?url";
import faviconIco from "@/app/assets/favicon/favicon.ico?url";
import icon180 from "@/app/assets/icons/icon-180x180.png?url";
import icon512 from "@/app/assets/icons/icon-512x512.png?url";
import ogImage from "@/app/assets/og-image.png?url";
import globalStyles from "@/styles/globals.css?url";
import type { Route } from "./+types/root";
// components
import { LogoSpinner } from "@/components/common/logo-spinner";
// local
import { CustomErrorComponent } from "./error";
import { AppProvider } from "./provider";
// fonts
import "@fontsource-variable/inter";
import interVariableWoff2 from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import "@fontsource/material-symbols-rounded";
import "@fontsource/ibm-plex-mono";
import { DevBadge } from "@/components/dev-badge";

const APP_TITLE = "Plane | Simple, extensible, open-source project management tool.";

export const links: LinksFunction = () => [
  { rel: "icon", type: "image/png", sizes: "32x32", href: favicon32 },
  { rel: "icon", type: "image/png", sizes: "16x16", href: favicon16 },
  { rel: "shortcut icon", href: faviconIco },
  // use-credentials (APLANE-75): prod sits behind Cloudflare Access and a manifest is fetched WITHOUT cookies by
  // default, so it got the 302 to the sign-in page and the app was not installable (measured on the Realme
  // 2026-11-27: no manifest as served; "Plane" and no installability errors with the attribute).
  { rel: "manifest", href: "/site.webmanifest.json", crossOrigin: "use-credentials" },
  { rel: "apple-touch-icon", href: icon512 },
  { rel: "apple-touch-icon", sizes: "180x180", href: icon180 },
  { rel: "apple-touch-icon", sizes: "512x512", href: icon512 },
  { rel: "manifest", href: "/manifest.json", crossOrigin: "use-credentials" },
  { rel: "stylesheet", href: globalStyles },
  {
    rel: "preload",
    href: interVariableWoff2,
    as: "font",
    type: "font/woff2",
    crossOrigin: "anonymous",
  },
];

export function Layout({ children }: { children: ReactNode }) {
  const isSessionRecorderEnabled = parseInt(process.env.VITE_ENABLE_SESSION_RECORDER || "0");

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#fff" />
        {/* Meta info for PWA */}
        <meta name="application-name" content="Plane" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content={SITE_NAME} />
        <meta name="format-detection" content="telephone=no" />
        <meta name="mobile-web-app-capable" content="yes" />
        <Meta />
        <Links />
      </head>
      <body suppressHydrationWarning>
        <div id="context-menu-portal" />
        <div id="editor-portal" />
        <ThemeProvider themes={["light", "dark", "light-contrast", "dark-contrast", "custom"]} defaultTheme="system">
          {children}
        </ThemeProvider>
        <DevBadge />
        <Scripts />
        {!!isSessionRecorderEnabled && process.env.VITE_SESSION_RECORDER_KEY && (
          <Script id="clarity-tracking">
            {`(function(c,l,a,r,i,t,y){
              c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
              t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
              y=l.getElementsByTagName(r)[0];if(y){y.parentNode.insertBefore(t,y);}
          })(window, document, "clarity", "script", "${process.env.VITE_SESSION_RECORDER_KEY}");`}
          </Script>
        )}
      </body>
    </html>
  );
}

export const meta: Route.MetaFunction = () => [
  { title: APP_TITLE },
  { name: "description", content: SITE_DESCRIPTION },
  { property: "og:title", content: APP_TITLE },
  {
    property: "og:description",
    content: "Open-source project management tool to manage work items, cycles, and product roadmaps easily",
  },
  { property: "og:url", content: "https://app.plane.so/" },
  { property: "og:image", content: ogImage },
  { property: "og:image:width", content: "1200" },
  { property: "og:image:height", content: "630" },
  { property: "og:image:alt", content: "Plane - Modern project management" },
  {
    name: "keywords",
    content:
      "software development, plan, ship, software, accelerate, code management, release management, project management, work item tracking, agile, scrum, kanban, collaboration",
  },
  { name: "twitter:site", content: "@planepowers" },
  { name: "twitter:card", content: "summary_large_image" },
  { name: "twitter:image", content: ogImage },
  { name: "twitter:image:width", content: "1200" },
  { name: "twitter:image:height", content: "630" },
  { name: "twitter:image:alt", content: "Plane - Modern project management" },
];

export default function Root() {
  return (
    <AppProvider>
      {/* h-dvh, never h-screen: on mobile 100vh is the height with the browser bars HIDDEN, and this
          shell is overflow-hidden, so the page never scrolls and the bars never hide. The bottom strip
          (last sidebar rows, last list rows) sat under Edge Canary's bottom bar, unreachable (Android
          prod, 2026-11-13, APLANE-53 — device check of the fix recorded there). Playwright has no
          browser bars (vh == dvh there), so L1-28 pins it in source.
          The safe-area padding pairs with `viewport-fit=cover`, which app/(all)/layout.tsx and
          app/(home)/layout.tsx serve on every workspace page through <Meta/> — it takes effect only
          because <Meta/> renders AFTER the plain viewport meta in Layout and the last one wins. Cover
          lets iOS draw the page under the home indicator and the notch, and nothing else in apps/web
          moved content back out (APLANE-54).
          env() is 0 wherever the browser reports no unsafe area, and box-sizing is border-box, so
          h-dvh still includes the padding. No top inset, deliberately, until an iPhone says otherwise:
          with apple-mobile-web-app-status-bar-style "default" the page starts below the status bar, so
          the top inset is expected to be 0 anyway (not measured). <main> sits in the content box, so the
          absolute drawer inside it stays out of the unsafe strip; fixed overlays and ModalCore portals do
          not (bottom-docked sheets end 16 px from the bottom edge, APLANE-54 follow-up). */}
      <div
        className={cn(
          "relative flex h-dvh w-full flex-col overflow-hidden bg-canvas",
          "pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]",
          "desktop-app-container"
        )}
      >
        <main className="relative h-full w-full overflow-hidden">
          <Outlet />
        </main>
      </div>
    </AppProvider>
  );
}

// `ssr: false` still renders this once, at build time, into index.html, and the browser hydrates that markup: the
// first render must not read the theme or `window`. It did until APLANE-51: 42 x React #418 (Chromium) and a #423 (the whole
// document rebuilt on the client) on every load of `/`, measured on dev 2026-12-22. LogoSpinner picks its image from
// the theme, which the build does not know, so it waits for the mount.
export function HydrateFallback() {
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => setIsMounted(true), []);

  return (
    <div className="relative flex h-dvh w-full items-center justify-center bg-canvas">
      {isMounted && <LogoSpinner />}
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <CustomErrorComponent error={error} />;
}
