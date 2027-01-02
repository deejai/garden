// Keeps the page on her device, so that the garden opens without internet. A new version comes in with the next visit.
const NAME = "garden";
// The mind, the voice and the ear keep their big files themselves. A second copy here would only fill the phone up.
const THEIRS = ["model/", "voice/model/phonon-31m.gguf", "ear/words/encoder.bin"].map(at => new URL(at, location).pathname);
const theirs = address => THEIRS.some(path => new URL(address).pathname.startsWith(path));
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
    await clients.claim();
    const kept = await caches.open(NAME);
    for (const old of await kept.keys()) if (theirs(old.url)) await kept.delete(old);
})()));
self.addEventListener("fetch", e => {
    const url = new URL(e.request.url);
    if (e.request.method !== "GET" || url.origin !== location.origin || theirs(url) || e.request.headers.has("range")) return;
    e.respondWith((async () => {
        const kept = await caches.open(NAME);
        try {
            const fresh = await fetch(e.request, { cache: "no-cache" });
            if (fresh.ok) await kept.put(e.request, fresh.clone());
            // A host in trouble answers too, with an error.
            return fresh.ok ? fresh : await kept.match(e.request, { ignoreSearch: true }) || fresh;
        } catch (error) {
            return await kept.match(e.request, { ignoreSearch: true }) || Promise.reject(error);
        }
    })());
});
