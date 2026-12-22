// Item photos on the device (APLANE-84): the rows' thumbnails, and the photos themselves for a shop with no
// coverage. A photo is downloaded once, when a row showing it is first on screen (or the photo is opened); its
// thumbnail is made here from that download, and both are stored by asset id (the server gives a new photo a new
// id, so an entry never goes stale).
//
// Its own database, not a store in "plane-shopping": adding one there needs a version bump, and an app or worker
// of the previous version still running then fails to open the queue (VersionError).
//
// Everything stored belongs to one person in one workspace, written in the database itself and checked inside
// each transaction: a download that ends after a sign-out, or another tab, cannot store into or read from
// someone else's.

import type { ClientOptions, ImageEnv } from "@plane/inventory";
import { fetchPhoto, makeThumb } from "@plane/inventory";
import type { Known } from "./model";

/** 50 MB: a household catalogue of about 220 items with a photo each, at about 140 KB a photo, is about 31 MB. */
export const PHOTO_CAP = 50 * 1024 * 1024;
/** Downloads at once: each ends in a full-size decode, and the taps' own requests share the connection. */
const PARALLEL = 2;
/** "Used" is written at most this often per photo, so opening the list is not a write for every row. */
export const TOUCH_EVERY_MS = 60 * 60 * 1000;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 60 * 60 * 1000;

export interface PhotoRef {
  item: string;
  project: string;
  asset: string;
}

export interface PhotoMeta {
  id: string;
  item: string;
  /** The item's list when it was stored: what listed() and lists() go by for an item this page has not loaded. */
  list: string;
  /** Bytes of the photo and its thumbnail together. */
  size: number;
  used: number;
}

/** The database is not `owner`'s any more: another tab took it for its own workspace, or emptied it. */
export type Lost = "lost";

export interface PhotoDb {
  /** Opens it for `owner`, deleting everything first when it was someone else's. */
  claim(owner: string): Promise<PhotoMeta[]>;
  /** Stores a photo, deleting what evict() says. The deleted ids, or null when nothing was stored. */
  put(owner: string, meta: PhotoMeta, full: Blob, thumb: Blob, cap: number): Promise<string[] | null | Lost>;
  get(owner: string, id: string, kind: "full" | "thumb"): Promise<Blob | null | Lost>;
  update(owner: string, ids: readonly string[], change: { used: number } | { list: string }): Promise<void>;
  drop(owner: string, ids: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

/**
 * What to delete so that `incoming` fits under `cap`: the item's other photos first (an item has one), then the
 * least recently used. Null when it cannot fit at all.
 */
export function evict(stored: readonly PhotoMeta[], incoming: PhotoMeta, cap: number): string[] | null {
  if (incoming.size > cap) return null;
  const out: string[] = [];
  let rest: PhotoMeta[] = [];
  let total = incoming.size;
  for (const m of stored) {
    if (m.id === incoming.id) continue;
    if (m.item === incoming.item) out.push(m.id);
    else {
      rest.push(m);
      total += m.size;
    }
  }
  if (total <= cap) return out;
  rest = rest.toSorted((a, b) => a.used - b.used);
  for (let i = 0; i < rest.length && total > cap; i++) {
    out.push(rest[i]!.id);
    total -= rest[i]!.size;
  }
  return out;
}

const DB = "plane-shopping-photos";
const STORES = ["owner", "meta", "blobs"];
const blobKey = (id: string, kind: "full" | "thumb") => `${id}:${kind}`;

export function idbPhotos(factory: IDBFactory = indexedDB): PhotoDb {
  let db: Promise<IDBDatabase> | null = null;
  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB, 1);
      req.addEventListener("upgradeneeded", () => {
        for (const name of STORES) req.result.createObjectStore(name);
      });
      req.addEventListener("success", () => {
        // Lets another tab delete or upgrade the database; the next call opens it again.
        req.result.addEventListener("versionchange", () => {
          req.result.close();
          db = null;
        });
        req.result.addEventListener("close", () => (db = null));
        resolve(req.result);
      });
      req.addEventListener("error", () => {
        db = null;
        reject(req.error);
      });
    }));

  /** One transaction. `body` gets whether the database is `owner`'s, read inside that same transaction. */
  async function run<T>(
    mode: IDBTransactionMode,
    owner: string | null,
    empty: T,
    body: (tx: IDBTransaction, mine: boolean, done: (value: T) => void) => void
  ): Promise<T> {
    const tx = (await open()).transaction(STORES, mode);
    return new Promise<T>((resolve, reject) => {
      let result = empty;
      const get = tx.objectStore("owner").get("owner");
      get.addEventListener("success", () => body(tx, get.result === owner, (value) => (result = value)));
      tx.addEventListener("complete", () => resolve(result));
      tx.addEventListener("abort", () => reject(tx.error));
    });
  }

  const remove = (tx: IDBTransaction, ids: readonly string[]) => {
    for (const id of ids) {
      tx.objectStore("meta").delete(id);
      tx.objectStore("blobs").delete(blobKey(id, "full"));
      tx.objectStore("blobs").delete(blobKey(id, "thumb"));
    }
  };

  return {
    claim: (owner) =>
      run<PhotoMeta[]>("readwrite", owner, [], (tx, mine, done) => {
        if (!mine) {
          for (const name of STORES) tx.objectStore(name).clear();
          tx.objectStore("owner").put(owner, "owner");
          return;
        }
        const all = tx.objectStore("meta").getAll();
        all.addEventListener("success", () => done(all.result as PhotoMeta[]));
      }),
    put: (owner, meta, full, thumb, cap) =>
      run<string[] | null | Lost>("readwrite", owner, null, (tx, mine, done) => {
        if (!mine) return done("lost");
        const all = tx.objectStore("meta").getAll();
        all.addEventListener("success", () => {
          const out = evict(all.result as PhotoMeta[], meta, cap);
          if (!out) return;
          remove(tx, out);
          tx.objectStore("meta").put(meta, meta.id);
          tx.objectStore("blobs").put(full, blobKey(meta.id, "full"));
          tx.objectStore("blobs").put(thumb, blobKey(meta.id, "thumb"));
          done(out);
        });
      }),
    get: (owner, id, kind) =>
      run<Blob | null | Lost>("readonly", owner, null, (tx, mine, done) => {
        if (!mine) return done("lost");
        const get = tx.objectStore("blobs").get(blobKey(id, kind));
        get.addEventListener("success", () => done((get.result as Blob | undefined) ?? null));
      }),
    update: (owner, ids, change) =>
      run<void>("readwrite", owner, undefined, (tx, mine) => {
        if (!mine) return;
        const store = tx.objectStore("meta");
        for (const id of ids) {
          const get = store.get(id);
          get.addEventListener("success", () => {
            if (get.result) store.put({ ...(get.result as PhotoMeta), ...change }, id);
          });
        }
      }),
    drop: (owner, ids) =>
      run<void>("readwrite", owner, undefined, (tx, mine) => {
        if (mine) remove(tx, ids);
      }),
    clear: () =>
      run<void>("readwrite", null, undefined, (tx) => {
        for (const name of STORES) tx.objectStore(name).clear();
      }),
  };
}

/** The same contract in memory, for tests. */
export function memoryPhotos(): PhotoDb & { metas: Map<string, PhotoMeta> } {
  let mine: string | null = null;
  const metas = new Map<string, PhotoMeta>();
  const blobs = new Map<string, Blob>();
  const remove = (ids: readonly string[]) => {
    for (const id of ids) {
      metas.delete(id);
      blobs.delete(blobKey(id, "full"));
      blobs.delete(blobKey(id, "thumb"));
    }
  };
  return {
    metas,
    async claim(owner) {
      if (mine !== owner) {
        metas.clear();
        blobs.clear();
        mine = owner;
      }
      return [...metas.values()];
    },
    async put(owner, meta, full, thumb, cap) {
      if (mine !== owner) return "lost";
      const out = evict([...metas.values()], meta, cap);
      if (!out) return null;
      remove(out);
      metas.set(meta.id, meta);
      blobs.set(blobKey(meta.id, "full"), full);
      blobs.set(blobKey(meta.id, "thumb"), thumb);
      return out;
    },
    get: async (owner, id, kind) => (mine === owner ? (blobs.get(blobKey(id, kind)) ?? null) : "lost"),
    async update(owner, ids, change) {
      if (mine !== owner) return;
      for (const id of ids) {
        const m = metas.get(id);
        if (m) metas.set(id, { ...m, ...change });
      }
    },
    async drop(owner, ids) {
      if (mine === owner) remove(ids);
    },
    async clear() {
      mine = null;
      metas.clear();
      blobs.clear();
    },
  };
}

/** No IndexedDB (a private window): photos show online and nothing is kept. */
const NO_DB: PhotoDb = {
  claim: async () => [],
  put: async () => null,
  get: async () => null,
  update: async () => {},
  drop: async () => {},
  clear: async () => {},
};

export const devicePhotos = (): PhotoDb => (typeof indexedDB === "undefined" ? NO_DB : idbPhotos());

export interface PhotosDeps {
  db: PhotoDb;
  client: () => ClientOptions;
  /** Whether the page knows whose session it is (Controller.ownsStore): nothing is downloaded before. */
  mayFetch: () => boolean;
  /** Whether `owner` is still who this device has signed in, and the workspace on screen: see reclaim(). */
  current: (owner: string) => boolean;
  /** The item's photo and list as this page knows them now; undefined when it has not loaded the item. */
  item: (id: string) => { photo: string | null; list: string } | undefined;
  imageEnv: ImageEnv;
  now: () => number;
  cap?: number;
}

type Listener = () => void;

interface Download {
  ref: PhotoRef;
  list: string;
  stop: AbortController;
  /** Stopped because its photo was not the item's any more: its failure says nothing about the photo. */
  stopped: boolean;
  done: Promise<Blob | null>;
}

export class Photos {
  private owner: string | null = null;
  /** The last one, kept across forget(): the same person signing in again finds the same rows on screen. */
  private lastOwner: string | null = null;
  /** Advances with every change of owner: what an older generation started is thrown away when it ends. */
  private gen = 0;
  private ready: Promise<void> = Promise.resolve();
  /** What the database holds, by asset id, as this page knows it. */
  private index = new Map<string, { item: string; list: string; used: number }>();
  /** Object URLs of the thumbnails seen in this page load. */
  private urls = new Map<string, { item: string; url: string }>();
  /** Thumbnails on screen now, with how many places show each. */
  private wanted = new Map<string, { ref: PhotoRef; places: number }>();
  private failed = new Map<string, { times: number; retryAt: number; project: string }>();
  private downloads = new Map<string, Download>();
  /** Photos this device just uploaded: taken from here instead of the network. One per item, until it is stored. */
  private seeds = new Map<string, { ref: PhotoRef; photo: Blob; at: number }>();
  /** Items that were known and are not any more; one can come back (moved to another list). */
  private gone = new Set<string>();
  /** Set by the first loss since open(): see reclaim(). */
  private reclaimed: Promise<boolean> | null = null;
  private active = 0;
  private touched = new Set<string>();
  private touchTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private retryListeners = new Set<Listener>();

  constructor(private readonly deps: PhotosDeps) {}

  // ---------------------------------------------------------------- whose they are

  open(owner: string): void {
    if (this.owner === owner) return;
    this.forgetPage();
    this.owner = owner;
    // Rows still on screen from another person or workspace: not to be asked for as this one.
    if (this.lastOwner !== owner) this.wanted.clear();
    this.lastOwner = owner;
    const gen = this.gen;
    this.ready = this.deps.db.claim(owner).then(
      (metas) => {
        if (gen !== this.gen) return undefined;
        this.fill(metas);
        for (const { ref } of this.wanted.values()) this.show(ref);
        return undefined;
      },
      () => {
        // The database refused to open: photos still show online, unkept.
        if (gen === this.gen) this.pump();
      }
    );
  }

  /** Nobody is signed in, or it is not known who: every photo leaves the device. */
  forget(): void {
    this.forgetPage();
    this.ready = this.deps.db.clear().catch(() => {
      // claim() deletes them before anyone else's are stored.
    });
  }

  private fill(metas: readonly PhotoMeta[]): void {
    for (const m of metas) this.index.set(m.id, { item: m.item, list: m.list, used: m.used });
  }

  private forgetPage(): void {
    this.gen++;
    for (const d of this.downloads.values()) d.stop.abort();
    // The aborted ones do not give their places back: see pump().
    this.active = 0;
    this.seeds.clear();
    this.gone.clear();
    this.reclaimed = null;
    this.owner = null;
    this.index.clear();
    this.failed.clear();
    this.touched.clear();
    this.downloads.clear();
    const shown = [...this.urls];
    this.urls.clear();
    for (const [id, { url }] of shown) {
      URL.revokeObjectURL(url);
      this.tell(id);
    }
  }

  /** Runs a database call; when the store turns out not to be ours, claims it again and repeats the call. */
  private async owned<T>(call: () => Promise<T | Lost>): Promise<T | null> {
    const gen = this.gen;
    let out = await call();
    if (out === "lost" && gen === this.gen && (await (this.reclaimed ??= this.reclaim())) && gen === this.gen)
      out = await call();
    if (out !== "lost") return out;
    if (gen === this.gen) this.index.clear();
    return null;
  }

  /**
   * Once per open(). Two tabs of the same person on different workspaces take the store from each other: each
   * deletes the other's photos once more, then the first to lose it again goes on without one (its photos are
   * downloaded and shown, not kept) until it is opened again. Without the limit every scroll in either tab would
   * delete and download again what the other had just stored. Not after a sign-out: that would store the photos
   * of someone who has left.
   */
  private async reclaim(): Promise<boolean> {
    const gen = this.gen;
    const owner = this.owner;
    this.index.clear();
    if (!owner || !this.deps.current(owner)) return false;
    const metas = await this.deps.db.claim(owner).catch(() => null);
    if (gen !== this.gen || !metas) return false;
    this.fill(metas);
    return true;
  }

  // ---------------------------------------------------------------- thumbnails

  thumb = (asset: string): string | null => this.urls.get(asset)?.url ?? null;

  on(asset: string, listener: Listener): () => void {
    let set = this.listeners.get(asset);
    if (!set) this.listeners.set(asset, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(asset) === set) this.listeners.delete(asset);
    };
  }

  private tell(asset: string): void {
    for (const l of this.listeners.get(asset) ?? []) l();
  }

  /** The thumbnail is on screen. */
  want(ref: PhotoRef): void {
    const w = this.wanted.get(ref.asset);
    if (w) {
      w.places++;
      return;
    }
    this.wanted.set(ref.asset, { ref, places: 1 });
    void this.ready.then(() => this.show(ref));
  }

  /** It left the screen: a download not started yet is not made. */
  unwant(asset: string): void {
    const w = this.wanted.get(asset);
    if (w && --w.places === 0) this.wanted.delete(asset);
  }

  private show(ref: PhotoRef): void {
    if (!this.owner || !this.wanted.has(ref.asset) || this.urls.has(ref.asset)) return;
    if (this.index.has(ref.asset)) void this.showStored(ref);
    else this.pump();
  }

  private async showStored(ref: PhotoRef): Promise<void> {
    const gen = this.gen;
    const blob = await this.owned(() => this.deps.db.get(this.owner!, ref.asset, "thumb")).catch(() => null);
    // The photo may have been replaced or removed while it was read.
    if (gen !== this.gen || this.isStale(ref)) return;
    if (blob) {
      this.setThumb(ref, blob);
      this.touch(ref.asset);
    } else {
      // Another tab evicted it, or took the store.
      this.index.delete(ref.asset);
      this.pump();
    }
  }

  private setThumb(ref: PhotoRef, blob: Blob): void {
    if (this.urls.has(ref.asset)) return;
    this.urls.set(ref.asset, { item: ref.item, url: URL.createObjectURL(blob) });
    this.tell(ref.asset);
  }

  private dropThumb(asset: string): void {
    const shown = this.urls.get(asset);
    if (!shown) return;
    this.urls.delete(asset);
    URL.revokeObjectURL(shown.url);
    this.tell(asset);
  }

  /**
   * Known not to be the item's photo now. An item this page never loaded says nothing. It can pass: a refresh that
   * read the server before an upload, or a move seen half way, is put right by the next answer. So it is never
   * recorded as a failure, whose wait would hide a good photo; what is stale is only not asked for.
   */
  private isStale(ref: PhotoRef): boolean {
    const now = this.deps.item(ref.item);
    return now ? now.photo !== ref.asset : this.gone.has(ref.item);
  }

  private fail({ asset, project }: PhotoRef, wait?: number): void {
    const times = (this.failed.get(asset)?.times ?? 0) + 1;
    const retryAt = this.deps.now() + (wait ?? Math.min(RETRY_MS * 2 ** (times - 1), RETRY_MAX_MS));
    this.failed.set(asset, { times, retryAt, project });
  }

  /** Also when it failed under another project: its item moved, and the photo's address with it. */
  private due({ asset, project }: PhotoRef): boolean {
    const f = this.failed.get(asset);
    return !f || f.project !== project || this.deps.now() >= f.retryAt;
  }

  /** Starts downloads for the thumbnails on screen that have none, PARALLEL at a time. */
  private pump(): void {
    if (!this.owner || !this.deps.mayFetch()) return;
    for (const [asset, { ref }] of this.wanted) {
      if (this.active >= PARALLEL) return;
      if (this.urls.has(asset) || this.index.has(asset) || this.downloads.has(asset) || !this.due(ref)) continue;
      if (this.isStale(ref)) continue;
      this.active++;
      const gen = this.gen;
      void this.download(ref).then(() => {
        if (gen !== this.gen) return undefined;
        this.active--;
        this.pump();
        return undefined;
      });
    }
  }

  // ---------------------------------------------------------------- the photo itself

  /** From the device, or downloaded (and then kept); null when it cannot be had now. `again`: nobody asked, a screen
   * tries by itself, so a failed download waits its turn. */
  async full(ref: PhotoRef, again = false): Promise<Blob | null> {
    await this.ready;
    const gen = this.gen;
    if (!this.owner) return null;
    if (this.index.has(ref.asset)) {
      const blob = await this.owned(() => this.deps.db.get(this.owner!, ref.asset, "full")).catch(() => null);
      if (gen !== this.gen) return null;
      if (blob) {
        this.touch(ref.asset);
        return blob;
      }
      this.index.delete(ref.asset);
    }
    return this.deps.mayFetch() && (!again || this.due(ref)) ? this.download(ref) : null;
  }

  /** Never rejects. */
  private download(ref: PhotoRef): Promise<Blob | null> {
    const running = this.downloads.get(ref.asset);
    if (running) return running.done;
    const d: Download = {
      ref,
      list: this.deps.item(ref.item)?.list ?? "",
      stop: new AbortController(),
      stopped: false,
      done: Promise.resolve(null),
    };
    this.downloads.set(ref.asset, d);
    d.done = this.fetchAndKeep(d).finally(() => {
      if (this.downloads.get(ref.asset) !== d) return;
      this.downloads.delete(ref.asset);
      if (!this.isStale(ref)) this.seeds.delete(ref.asset);
      // It may be the item's photo again by now: nothing else would start it before the next answer.
      if (d.stopped) this.settle();
    });
    return d.done;
  }

  private async fetchAndKeep(d: Download): Promise<Blob | null> {
    const { ref } = d;
    const gen = this.gen;
    const seed = this.seeds.get(ref.asset)?.photo;
    const out = seed
      ? { kind: "ok" as const, photo: seed }
      : await fetchPhoto(this.deps.client(), ref.project, ref.item, ref.asset, d.stop.signal);
    if (gen !== this.gen) return null;
    if (this.isStale(ref)) return null;
    if (out.kind !== "ok") {
      if (!d.stopped) this.fail(ref, out.kind === "gone" ? RETRY_MAX_MS : undefined);
      return null;
    }
    const shown = await this.keep(d, out.photo, gen);
    if (gen !== this.gen) return null;
    if (this.isStale(ref)) return null;
    // No thumbnail could be made: the row keeps its icon and waits, the photo itself is still good to show.
    if (shown) this.failed.delete(ref.asset);
    else this.fail(ref);
    return out.photo;
  }

  /** A photo this device just uploaded, called when its confirmation arrived and before its item is known to have it. */
  seed(ref: PhotoRef, photo: Blob): void {
    // Signed out during the upload, or the item was deleted meanwhile.
    if (!this.owner || this.gone.has(ref.item)) return;
    for (const [asset, s] of this.seeds) if (s.ref.item === ref.item) this.seeds.delete(asset);
    this.seeds.set(ref.asset, { ref, photo, at: this.deps.now() });
  }

  /**
   * What the server said items have, asked for at `startedAt`. A held upload whose item has another photo, or none,
   * was replaced for good only when the question was asked after the upload's confirmation had arrived: an older one
   * may have been read before the upload committed (N1).
   */
  answered(items: readonly { id: string; photo?: string | null }[], startedAt: number): void {
    for (const [asset, { ref, at }] of this.seeds)
      if (startedAt > at && items.some((i) => i.id === ref.item && i.photo !== asset)) this.seeds.delete(asset);
  }

  /**
   * Brings the store in line with the items known now: uploads whose item has them are stored, whether or not a
   * row shows them, thumbnails that are good again start, and the list of a photo's item is written when it moved.
   */
  settle(): void {
    const gen = this.gen;
    // After ready, and so also after the state this answer belongs to is set.
    void this.ready.then(() => {
      if (gen !== this.gen || !this.owner) return undefined;
      for (const { ref } of this.seeds.values()) if (!this.isStale(ref)) void this.download(ref);
      for (const [asset, entry] of this.index) {
        const list = this.deps.item(entry.item)?.list;
        if (!list || list === entry.list) continue;
        entry.list = list;
        void this.deps.db.update(this.owner, [asset], { list }).catch(() => undefined);
      }
      this.pump();
      return undefined;
    });
  }

  /**
   * Shows the thumbnail and stores both. False when no thumbnail was made. The item must still have this photo
   * when it is stored, not only when the download began: one that ends late would put back a deleted item's
   * photo, or evict the newer photo of the same item.
   */
  private async keep(d: Download, photo: Blob, gen: number): Promise<boolean> {
    const { ref } = d;
    let thumb: Blob;
    try {
      thumb = await makeThumb(photo, this.deps.imageEnv);
    } catch {
      return false;
    }
    const over = () => gen !== this.gen || this.isStale(ref);
    if (over()) return false;
    this.setThumb(ref, thumb);
    const used = this.deps.now();
    const list = this.deps.item(ref.item)?.list ?? d.list;
    const meta: PhotoMeta = { id: ref.asset, item: ref.item, list, size: photo.size + thumb.size, used };
    let evicted: string[] | null = null;
    try {
      evicted = await this.owned(async () =>
        over() ? null : this.deps.db.put(this.owner!, meta, photo, thumb, this.deps.cap ?? PHOTO_CAP)
      );
    } catch {
      // Storage full or refused: shown now, downloaded again next time.
    }
    if (gen !== this.gen) return false;
    if (evicted) {
      for (const id of evicted) this.index.delete(id);
      this.index.set(ref.asset, { item: ref.item, list, used });
      // Replaced or deleted while it was being written: reconcile() could not see it yet.
      if (over()) this.letGo([ref.asset]);
    }
    return true;
  }

  // ---------------------------------------------------------------- upkeep

  /**
   * After a server answer: photos of items whose photo is now another one or none, and of items that were known
   * and are not any more (deleted, or no longer visible to this person), leave the device, and their downloads
   * stop. An item merely not loaded in this page says nothing about its photo.
   */
  reconcile(before: Record<string, Known>, after: Record<string, Known>): void {
    if (!this.owner) return;
    for (const item of this.gone) if (item in after) this.gone.delete(item);
    for (const item in before) if (!(item in after)) this.gone.add(item);
    // Deleted, as far as this page knows. If it only moved, its photo is downloaded when it is seen again.
    for (const [asset, { ref }] of this.seeds) if (this.gone.has(ref.item)) this.seeds.delete(asset);
    const stale = (asset: string, item: string) => {
      const now = after[item];
      return now ? now.data.photo !== asset : item in before;
    };
    for (const [asset, d] of this.downloads)
      if (stale(asset, d.ref.item)) {
        d.stopped = true;
        d.stop.abort();
      }
    const out = new Set<string>();
    for (const [asset, { item }] of this.index) if (stale(asset, item)) out.add(asset);
    // Also the thumbnails shown but not stored (no room, no database).
    for (const [asset, { item }] of this.urls) if (stale(asset, item)) out.add(asset);
    this.letGo([...out]);
    this.settle();
  }

  /**
   * After every item of a list was loaded: photos of its items that are not there any more, deleted while this app
   * was closed. reconcile() cannot tell, it never knew them. An item known by now is reconcile()'s business (it
   * may have moved to another list, or been created since the list was asked for).
   */
  listed(list: string, items: ReadonlySet<string>): void {
    this.sweep((e) => e.list === list && !items.has(e.item) && !this.deps.item(e.item));
  }

  /** The lists this person can see now: photos of any other list leave the device. */
  lists(visible: ReadonlySet<string>): void {
    this.sweep((e) => !visible.has(e.list));
  }

  private sweep(gone: (entry: { item: string; list: string }) => boolean): void {
    const gen = this.gen;
    void this.ready.then(() => {
      if (gen !== this.gen) return undefined;
      const out: string[] = [];
      for (const [asset, entry] of this.index) if (gone(entry)) out.push(asset);
      this.letGo(out);
      return undefined;
    });
  }

  private letGo(assets: readonly string[]): void {
    if (assets.length === 0 || !this.owner) return;
    for (const asset of assets) {
      this.index.delete(asset);
      this.dropThumb(asset);
    }
    void this.deps.db.drop(this.owner, assets).catch(() => undefined);
  }

  private touch(asset: string): void {
    const entry = this.index.get(asset);
    const now = this.deps.now();
    if (!entry || now - entry.used < TOUCH_EVERY_MS) return;
    entry.used = now;
    this.touched.add(asset);
    this.touchTimer ??= setTimeout(() => {
      this.touchTimer = null;
      if (!this.owner || this.touched.size === 0) return;
      const ids = [...this.touched];
      this.touched.clear();
      void this.deps.db.update(this.owner, ids, { used: this.deps.now() }).catch(() => undefined);
    }, 1000);
  }

  /** The server just answered: what failed is tried again once its wait is over. */
  retry(): void {
    this.pump();
    for (const l of this.retryListeners) l();
  }

  /** The network is back: no waits. */
  online(): void {
    this.failed.clear();
    this.retry();
  }

  onRetry(listener: Listener): () => void {
    this.retryListeners.add(listener);
    return () => this.retryListeners.delete(listener);
  }
}
