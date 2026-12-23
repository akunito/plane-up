// What opens over a screen (a dialog, Plane's drawer) holds one history entry, so Android's Back closes it instead of
// leaving the screen (APLANE-73, APLANE-90). One module keeps the history as deep as what is open: a closed one's entry
// is taken back once, however it closed, and one that opens as another closes takes over its entry.
//
// Not CloseWatcher: it is missing in some browsers, so this would be needed anyway, and the drawer's links are about
// history entries.

import { useEffect, useRef, useState } from "react";

/** The drawer had it first; an entry an older version left (without `depth`) is still recognised. */
export const STATE_KEY = "planeNav";

interface Layer {
  onBack: () => void;
}

/** What is open and holds an entry, the topmost last. */
const layers: Layer[] = [];
/** Run once history is back to what is open. */
const landed: (() => void)[] = [];
/**
 * A traversal of ours has not landed: history.back() is async and history.state stays ours until popstate, so a second
 * tap (double tap on the scrim, Escape + tap) would go back a second time and leave the screen (audit). What opens
 * meanwhile pushes its entry once it lands.
 */
let going = false;

/** How many of our entries the current one is on top of, itself included. */
function depth(): number {
  const state = globalThis.history.state as { [STATE_KEY]?: boolean; depth?: number } | null;
  return state?.[STATE_KEY] ? (state.depth ?? 1) : 0;
}

/**
 * Makes the history as deep as what is open. With nothing open on an entry of ours it goes back over it: after a
 * reload (main.tsx), and when Back or Forward lands on one that a hash change buried under another screen.
 */
export function settle(): void {
  if (going) return;
  const at = depth();
  if (at > layers.length) {
    going = true;
    globalThis.history.go(layers.length - at);
    return;
  }
  for (let d = at + 1; d <= layers.length; d++) globalThis.history.pushState({ [STATE_KEY]: true, depth: d }, "");
  for (const f of landed.splice(0)) f();
}

function remove(layer: Layer): boolean {
  const i = layers.indexOf(layer);
  if (i >= 0) layers.splice(i, 1);
  return i >= 0;
}

// Never removed: an entry can be landed on after everything that knew of it is gone.
globalThis.addEventListener("popstate", () => {
  if (going) going = false;
  else {
    // A hash change lands here too, at depth 0: nothing stays open over another screen.
    const at = depth();
    // Out of `layers` even if it refuses to close (a delete being sent): its entry is gone. Pushing it again would have
    // no user gesture behind it, and Chromium's Back button then skips every entry of the page
    // (docs/history_manipulation_intervention.md).
    while (layers.length > at) layers.pop()!.onBack();
  }
  settle();
});
globalThis.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  // Should a back-forward cache restore ever bring the drawer (or a dialog) back open, it closes.
  going = false;
  while (layers.length > 0) layers.pop()!.onBack();
  settle();
});

/** Another screen, over the entry of what was just closed if it is still there: pushed, it would leave that one dead. */
export function goTo(hash: string): void {
  if (going) landed.push(() => goTo(hash));
  else if (depth() > 0) globalThis.location.replace(hash);
  else globalThis.location.hash = hash;
}

/**
 * `to` in the place of the screen `from`, if that is still the one shown. Never an entry more: no user gesture is behind
 * an answer that arrives late, and Chromium's Back button would skip every entry of the page (measured: Back while a
 * delete was being sent, then the next Back left the app).
 */
export function replaceScreen(from: string, to: string): void {
  if (going) landed.push(() => replaceScreen(from, to));
  else if (globalThis.location.hash === from) globalThis.location.replace(to);
}

/** Holds a history entry while the component is mounted; `onBack` closes it. */
export function useBackLayer(onBack: () => void) {
  const latest = useRef(onBack);
  latest.current = onBack;
  const [layer] = useState(() => {
    const self: Layer = { onBack: () => latest.current() };
    return {
      self,
      /** Goes back over the entry, then runs `then` (onBack by default). Once: a second call does nothing. */
      close: (then: () => void = self.onBack) => {
        if (!remove(self)) return;
        landed.push(then);
        settle();
      },
      /** Shows another screen in the entry's place, and closes. */
      goTo: (hash: string) => {
        // Chromium may fire popstate synchronously here (which closes what is open): removed first, it closes once.
        if (!remove(self)) return;
        goTo(hash);
        self.onBack();
      },
    };
  });
  useEffect(() => {
    layers.push(layer.self);
    settle();
    return () => {
      // Unmounted with its entry still current: take the entry back, or the next back press does nothing. In a task of
      // its own: what opens in the same commit takes the entry over (StrictMode's second mount too), and so does a
      // replaceScreen() right after (deleting an item unmounts its dialog, then changes the screen).
      if (remove(layer.self)) setTimeout(settle, 0);
    };
  }, [layer]);
  return layer;
}
