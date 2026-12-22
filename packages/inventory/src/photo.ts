// Item photos (APLANE-66). Online only: the device queue never carries a photo. Flow: shrink on the device →
// POST photo/ (the server makes a pending row and a presigned POST) → the bytes go straight to storage →
// PATCH photo/<id>/ confirms it, and it becomes THE photo (the server soft-deletes the previous one).
//
// The re-encode is not optional: a phone photo is 3–8 MB against the server's 5 MB FILE_SIZE_LIMIT, and
// drawing it onto a canvas drops its EXIF, GPS position included, before anything leaves the phone.

import { requestJson } from "./client";
import type { ClientOptions, Fetched } from "./client";

export const PHOTO_MAX_SIDE = 1600;
export const PHOTO_TYPE = "image/jpeg";
/** The server's default FILE_SIZE_LIMIT; a smaller server limit comes back as `too_large` with `limit`. */
export const PHOTO_LIMIT = 5 * 1024 * 1024;
const QUALITIES = [0.82, 0.7, 0.55, 0.4];

export function fitSize(width: number, height: number, max = PHOTO_MAX_SIDE): { width: number; height: number } {
  const longest = width > height ? width : height;
  if (longest <= max) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export interface Decoded {
  width: number;
  height: number;
  close(): void;
}

/** What shrinking needs from the browser; injectable so it is testable without a canvas. */
export interface ImageEnv<D extends Decoded = Decoded> {
  decode(file: Blob): Promise<D>;
  encode(image: D, width: number, height: number, quality: number): Promise<Blob>;
}

function paint(
  g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null,
  image: CanvasImageSource,
  width: number,
  height: number
) {
  if (!g) throw new Error("no 2d context");
  // JPEG has no transparency: without a fill a transparent PNG comes out black (phase 8 audit).
  g.fillStyle = "#fff";
  g.fillRect(0, 0, width, height);
  g.drawImage(image, 0, 0, width, height);
}

/**
 * More than 4 times smaller in one step, the canvas default ("low") may skip pixels. Every thumbnail of a full-size
 * photo is, and so is an upload whose original is more than 4 times the size it is stored at.
 */
function smooth(
  g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null,
  image: ImageBitmap,
  width: number
) {
  if (g && image.width > width * 4) g.imageSmoothingQuality = "high";
}

export const browserImageEnv: ImageEnv<ImageBitmap & Decoded> = {
  // from-image: phones store portrait shots as rotated landscape plus an EXIF flag, which the re-encode drops.
  // A browser that rejects the option still decodes without it (as stored: sideways when the phone rotated it
  // only by EXIF) rather than refusing the photo.
  decode: (file) => createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => createImageBitmap(file)),
  async encode(image, width, height, quality) {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const g = canvas.getContext("2d");
      smooth(g, image, width);
      paint(g, image, width, height);
      return canvas.convertToBlob({ type: PHOTO_TYPE, quality });
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    smooth(g, image, width);
    paint(g, image, width, height);
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => {
          if (b) resolve(b);
          else reject(new Error("encode failed"));
        },
        PHOTO_TYPE,
        quality
      );
    });
  },
};

/** A JPEG of at most PHOTO_MAX_SIDE on its longest side and at most `limit` bytes, or null if it cannot be. */
export async function shrinkPhoto<D extends Decoded>(
  file: Blob,
  env: ImageEnv<D>,
  limit = PHOTO_LIMIT
): Promise<Blob | null> {
  const image = await env.decode(file);
  try {
    const { width, height } = fitSize(image.width, image.height);
    for (let i = 0; i < QUALITIES.length; i++) {
      // Sequential on purpose: each lower quality is tried only when the one before did not fit.
      // oxlint-disable-next-line no-await-in-loop
      const out = await env.encode(image, width, height, QUALITIES[i]);
      if (out.size > 0 && out.size <= limit) return out;
    }
    return null;
  } finally {
    image.close();
  }
}

/** The rows' thumbnails (APLANE-84): 48 CSS px at 3x, cut square by the page, so the SHORT side is what counts. */
export const THUMB_SHORT = 144;
/** Bounds a panorama, which the short side alone would leave thousands of pixels long. */
export const THUMB_LONG = 432;
const THUMB_QUALITY = 0.7;

export function thumbSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, THUMB_SHORT / Math.min(width, height), THUMB_LONG / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Made on the device from the stored photo. Rejects when the image cannot be decoded. */
export async function makeThumb<D extends Decoded>(photo: Blob, env: ImageEnv<D>): Promise<Blob> {
  const image = await env.decode(photo);
  try {
    const { width, height } = thumbSize(image.width, image.height);
    return await env.encode(image, width, height, THUMB_QUALITY);
  } finally {
    image.close();
  }
}

const photoPath = (opts: ClientOptions, projectId: string, itemId: string) =>
  `workspaces/${encodeURIComponent(opts.slug)}/projects/${encodeURIComponent(projectId)}/inventory/items/${encodeURIComponent(itemId)}/photo/`;

/** The <img> source of a confirmed photo: the server redirects to a short-lived storage URL. */
export const photoUrl = (opts: ClientOptions, projectId: string, itemId: string, assetId: string) =>
  `${opts.base}/api/${photoPath(opts, projectId, itemId)}${encodeURIComponent(assetId)}/`;

export type PhotoFetch =
  | { kind: "ok"; photo: Blob }
  /** The server says this person has no such photo (replaced, removed, no access): asking again will not help. */
  | { kind: "gone" }
  /** No network, signed out, a server or storage failure: worth another try later. */
  | { kind: "failed" };

/**
 * The bytes of a confirmed photo. Always asked by its Plane address, never by a storage URL kept from before
 * (those expire); no-store, so the HTTP cache keeps neither the redirect nor a second copy of the photo.
 */
export async function fetchPhoto(
  opts: ClientOptions,
  projectId: string,
  itemId: string,
  assetId: string,
  signal?: AbortSignal
): Promise<PhotoFetch> {
  // By hand: AbortSignal.any is missing in browsers this app still opens in (Safari before 17.4), and there every
  // photo would fail.
  const stop = new AbortController();
  const abort = () => stop.abort();
  const timer = setTimeout(abort, 60_000);
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const res = await (opts.fetchImpl ?? fetch)(photoUrl(opts, projectId, itemId, assetId), {
      credentials: "same-origin",
      cache: "no-store",
      signal: stop.signal,
    });
    // Storage answers a refused or expired link 403 too, after the redirect: only Plane's own answer is final.
    if (!res.ok) return { kind: !res.redirected && (res.status === 403 || res.status === 404) ? "gone" : "failed" };
    // A sign-in page or the main app's HTML can come with a 200.
    if (!(res.headers.get("content-type") ?? "").startsWith("image/")) return { kind: "failed" };
    const photo = await res.blob();
    return photo.size > 0 ? { kind: "ok", photo } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

interface Started {
  asset_id: string;
  upload_data: { url: string; fields: Record<string, string> };
}

/**
 * Upload an already shrunk photo and make it the item's photo. Answers the item's payload and `asset`, the id these
 * bytes have: the payload's photo is the item's current one, another phone's when both confirm at once. A failure at
 * storage is "failed"/"server" (or "offline"); the pending row it leaves is the server's to expire.
 */
export async function uploadPhoto<T>(
  opts: ClientOptions,
  projectId: string,
  itemId: string,
  photo: Blob,
  /** Called just before the confirming request: the payload it answers is as fresh as that moment, not as the
   * start of an upload that can take two minutes (merges by fetch time drop it otherwise; phase 8 audit F1). */
  beforeConfirm?: () => void
): Promise<Exclude<Fetched<T>, { kind: "ok" }> | (Extract<Fetched<T>, { kind: "ok" }> & { asset: string })> {
  const path = photoPath(opts, projectId, itemId);
  const started = await requestJson<Started>(opts, "POST", path, { type: photo.type, size: photo.size });
  if (started.kind !== "ok") return started;
  const { asset_id, upload_data } = started.body;
  const form = new FormData();
  for (const [key, value] of Object.entries(upload_data.fields)) form.append(key, value);
  // Last: S3 ignores form fields after the file.
  form.append("file", photo);
  let stored: Response;
  try {
    stored = await (opts.fetchImpl ?? fetch)(upload_data.url, {
      method: "POST",
      body: form,
      // Storage is another service: no Plane cookies to it, as in the main app's uploader (withCredentials false).
      credentials: "omit",
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    return { kind: "failed", failure: "offline", status: 0 };
  }
  if (!stored.ok) return { kind: "failed", failure: "server", status: stored.status };
  beforeConfirm?.();
  const out = await requestJson<T>(opts, "PATCH", `${path}${encodeURIComponent(asset_id)}/`, {});
  return out.kind === "ok" ? { ...out, asset: asset_id } : out;
}

export const removePhoto = <T>(opts: ClientOptions, projectId: string, itemId: string) =>
  requestJson<T>(opts, "DELETE", photoPath(opts, projectId, itemId));
