// jsdom has no object URLs: a fake that remembers which are live, so a test can also see what was let go.

export function fakeObjectUrls(): Map<string, Blob> {
  const live = new Map<string, Blob>();
  let n = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${++n}`;
    live.set(url, blob as Blob);
    return url;
  };
  URL.revokeObjectURL = (url) => void live.delete(url);
  return live;
}
