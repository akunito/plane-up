// Item photos on screen (APLANE-84): the thumbnail of a row, the photo opened large, the photo in the item sheet.

import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PhotoRef } from "./photos";
import { Dialog, Icon, useCtx } from "./ui";

// One observer for every thumbnail: 500 rows would otherwise make 500.
const onVisible = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | null = null;

function whenVisible(el: Element, cb: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb(true);
    return () => {};
  }
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) onVisible.get(e.target)?.(e.isIntersecting);
  });
  onVisible.set(el, cb);
  observer.observe(el);
  return () => {
    observer?.unobserve(el);
    onVisible.delete(el);
  };
}

/**
 * A row's thumbnail, a button that opens the photo. Its box has its size before the image comes, so nothing moves.
 * Memoised on plain values: a tap renders the list again, not these.
 */
export const Thumb = memo(function Thumb({ item, project, asset, name }: PhotoRef & { name: string }) {
  const { c, t, showPhoto } = useCtx();
  const el = useRef<HTMLButtonElement>(null);
  // The icon waits for the row to be on screen: 500 of them drawn below the fold cost every tap.
  const [seen, setSeen] = useState(false);
  const url = useSyncExternalStore(
    useCallback((cb) => c.photos.on(asset, cb), [c, asset]),
    () => c.photos.thumb(asset)
  );
  useEffect(() => {
    let wanted = false;
    const want = (visible: boolean) => {
      if (visible === wanted) return;
      wanted = visible;
      if (visible) {
        setSeen(true);
        c.photos.want({ item, project, asset });
      } else c.photos.unwant(asset);
    };
    const stop = whenVisible(el.current!, want);
    return () => {
      stop();
      want(false);
    };
  }, [c, item, project, asset]);
  return (
    <button
      type="button"
      className="thumb"
      ref={el}
      aria-label={t("item_action", { item: name, action: t("photo_show") })}
      aria-haspopup="dialog"
      onClick={(e) => {
        // In the to-buy list the whole row is the checkbox's label: this tap must not tick it.
        e.preventDefault();
        showPhoto(item);
      }}
    >
      {url ? <img src={url} alt="" decoding="async" draggable={false} /> : seen ? Icon.image() : null}
    </button>
  );
});

/** The photo at its own size, from the device or downloaded. Key it by asset: it never changes photo. */
export function Photo({ item, project, asset, name }: PhotoRef & { name: string }) {
  const { c, t } = useCtx();
  const [src, setSrc] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    void c.photos.full({ item, project, asset }, attempt > 0).then((blob) => {
      if (!live) return undefined;
      setBroken(!blob);
      if (blob) setSrc((url = URL.createObjectURL(blob)));
      return undefined;
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [c, item, project, asset, attempt]);
  // The network is back, or the server answered: try again.
  useEffect(() => (broken ? c.photos.onRetry(() => setAttempt((n) => n + 1)) : undefined), [c, broken]);
  if (broken) return <p className="muted small">{t("photo_unavailable")}</p>;
  if (!src) return <p className="muted small">{t("loading")}</p>;
  return (
    <img
      className="item-photo"
      src={src}
      data-asset={asset}
      alt={t("photo_of", { item: name })}
      onError={() => setBroken(true)}
    />
  );
}

/** The photo opened from a row. Outside the row's <label>, where a tap on it would tick the row. */
export function PhotoDialog({ item, onClose }: { item: string; onClose: () => void }) {
  const { c, t } = useCtx();
  const s = useSyncExternalStore(c.subscribe, c.get);
  const data = s.phase === "ready" ? s.known[item]?.data : undefined;
  const asset = data?.photo;
  // Removed on another phone, signed out, another workspace: nothing to show any more.
  const over = !asset;
  useEffect(() => {
    if (over) onClose();
  }, [over, onClose]);
  // Back (or a link) goes to another screen: the photo does not stay over it.
  useEffect(() => {
    window.addEventListener("hashchange", onClose);
    return () => window.removeEventListener("hashchange", onClose);
  }, [onClose]);
  if (!data || !asset) return null;
  return (
    <Dialog title={data.name} onClose={onClose}>
      <div className="photo-large">
        <Photo key={asset} item={item} project={data.project.id} asset={asset} name={data.name} />
      </div>
      <div className="dialog-actions">
        <button type="button" className="primary" onClick={onClose}>
          {t("close")}
        </button>
      </div>
    </Dialog>
  );
}
