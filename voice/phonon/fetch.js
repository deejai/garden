// Downloads, kept in the Cache API so a model is fetched once per browser rather than once
// per page load. The HTTP cache cannot be relied on for this: browsers cap the size of a
// single entry well below the ~150-240 MB a checkpoint weighs.

/** Bump to orphan everything cached by an older, incompatible version of this package. */
export const CACHE_NAME = 'phonon-tts-v1';

export async function openCache() {
  // Absent outside secure contexts (plain http other than localhost), and it can throw
  // where storage is blocked. Either way the download still works, it just is not kept.
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

/**
 * Fetch `url` as bytes, from the cache when it is there. With `write: false` the cache is
 * still read, but a download is left out of it, for a caller that stores it elsewhere: the
 * worker, whose own writes do not last in WebKit (see `storeBytes`).
 *
 * @param {string} url
 * @param {{ cache?: boolean, write?: boolean, onProgress?: (p: { loaded: number, total: number | null, cached: boolean }) => void }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function fetchBytes(url, { cache = true, write = true, onProgress } = {}) {
  const store = cache ? await openCache() : null;
  if (store) {
    const bytes = await readPieces(store, url).catch(() => null);
    if (bytes) {
      onProgress?.({ loaded: bytes.length, total: bytes.length, cached: true });
      return bytes;
    }
  }

  const response = await fetch(url);
  if (!response.ok) throw new Error(`failed to fetch ${url}: HTTP ${response.status}`);

  // Stored from a clone, streamed alongside the read below, rather than from the finished
  // buffer: `new Response(bytes)` would copy the whole checkpoint once more.
  const stored = store && write
    ? store.put(url, response.clone()).catch((e) => {
        // Usually the storage quota. Not fatal: the next load downloads again.
        console.warn(`[phonon-tts] could not cache ${url}: ${e}`);
      })
    : null;

  const length = Number(response.headers.get('content-length'));
  const total = Number.isFinite(length) && length > 0 ? length : null;
  const bytes = await readBody(response, total, (loaded) =>
    onProgress?.({ loaded, total, cached: false }),
  );
  await stored;
  return bytes;
}

// Changed for this game: a file is kept in pieces. The browser hands over a kept file whole, and a big one takes twice its size
// in memory for a while. The first piece says how long the file is.
const BITE = 4e6;
const pieceOf = (url, i) => `${url}?piece=${i}`;

async function readPieces(store, url) {
  let file = null;
  for (let i = 0, at = 0; !file || at < file.length; i++) {
    const hit = await store.match(pieceOf(url, i));
    if (!hit) return null;
    file ??= new Uint8Array(Number(hit.headers.get('x-whole')));
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (!bytes.length) return null;
    file.set(bytes, at);
    at += bytes.length;
    bytes.buffer.transfer?.(0);
  }
  return file;
}

async function readBody(response, total, onChunk) {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  // Read straight into one buffer when the size is known, so a 240 MB download is not held
  // twice at the end.
  let buffer = new Uint8Array(total ?? 1 << 20);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > buffer.length) {
      const grown = new Uint8Array(Math.max(buffer.length * 2, loaded + value.length));
      grown.set(buffer.subarray(0, loaded));
      buffer = grown;
    }
    buffer.set(value, loaded);
    loaded += value.length;
    onChunk(loaded);
  }
  return loaded === buffer.length ? buffer : buffer.slice(0, loaded);
}

/**
 * Keep `bytes` in the cache as the response for `url`.
 *
 * This is how the worker's downloads are cached: it hands them to the page, which stores them
 * here. WebKit (Safari, and so every browser on iOS) drops the Cache API writes of a worker
 * once the worker is terminated, which this package's is on `dispose()` and whenever the page
 * goes, so a checkpoint the worker cached for itself was downloaded again on every load there.
 * The page's writes last in every browser. A whole buffer rather than a stream, so the write
 * never waits on the page's main thread.
 *
 * @param {string} url
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {Promise<boolean>} whether it was stored.
 */
export async function storeBytes(url, bytes) {
  const store = await openCache();
  if (!store) return false;
  try {
    const all = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i * BITE < all.length; i++) {
      await store.put(pieceOf(url, i), new Response(all.subarray(i * BITE, (i + 1) * BITE), { headers: { 'x-whole': String(all.length) } }));
    }
    await store.delete(url);
    return true;
  } catch (e) {
    // Usually the storage quota. Not fatal: the next load downloads again.
    console.warn(`[phonon-tts] could not cache ${url}: ${e}`);
    return false;
  }
}

/**
 * Delete every file this package has cached.
 *
 * @returns {Promise<boolean>} whether there was anything to delete.
 */
export async function clearCache() {
  if (typeof caches === 'undefined') return false;
  return caches.delete(CACHE_NAME);
}
