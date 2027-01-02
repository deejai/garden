// Runs beside the page, so the game never stands still while the ear works. Fetches the model files once and keeps them.
import { open, hear, lean } from "./listen.js";
import { slowed } from "./sound.js";

const STORE = "ear-3";      // Raise the number when a model file changes.
const OLD = ["ear-1", "ear-2"];
const BITE = 4e6;           // Kept in pieces of so many bytes: the browser hands over a kept file whole, and a big one twice.
const FILES = {             // With their sizes in bytes, for the progress.
    engine: ["ort.wasm", 14848852],
    speech: ["speech.onnx", 1246164],
    pieces: ["words/pieces.json", 3444],
    decoder: ["words/decoder.onnx", 540688],
    joiner: ["words/joiner.onnx", 259417],
    encoder: ["words/encoder.onnx", 7077812],
    weights: ["words/encoder.bin", 65808256],
};
const ALL = Object.values(FILES).reduce((sum, [, size]) => sum + size, 0);

let come = 0, told = 0;
let turn = Promise.resolve();


self.onmessage = ({ data }) => {
    // One after the other: the models can't do two things at once.
    turn = turn.then(async () => {
        if (data.load)
            await load();
        else if (data.lean)
            lean(data.lean);
        else
            await answer(data);
    }).catch(e => self.postMessage({ broken: String(e), id: data.id }));
};


async function load() {
    // The files of an earlier version would only fill her phone.
    for (const old of OLD)
        self.caches?.delete(old).catch(() => {});
    const files = {};
    for (const name in FILES)
        files[name] = await fetched(...FILES[name]);
    await open(files);
    // The first time is slow, so it is not left to her.
    await hear(new Float32Array(16000));
    self.postMessage({ part: 1 });
    self.postMessage({ ready: true });
}


async function fetched(name, size) {
    const url = new URL(name, import.meta.url).href;
    // Not every page may keep files (a private window, for one). Then they are fetched each time.
    const store = await self.caches?.open(STORE).catch(() => null);
    const file = new Uint8Array(size);
    let at = 0;
    const take = bytes => {
        file.set(bytes, at);
        at += bytes.length;
        come += bytes.length;
        if (come - told > ALL / 200) {
            told = come;
            self.postMessage({ part: Math.min(0.95, 0.95 * come / ALL) });
        }
    };
    const pieces = Array.from({ length: Math.ceil(size / BITE) }, (_, i) => `${url}?piece=${i}`);
    for (const piece of pieces) {
        const kept = await store?.match(piece).catch(() => null);
        if (!kept)
            break;
        const bytes = new Uint8Array(await kept.arrayBuffer());
        take(bytes);
        bytes.buffer.transfer?.(0);
    }
    if (at === size)
        return file;
    come -= at;
    at = 0;
    const answer = await fetch(url);
    if (!answer.ok)
        throw new Error(`${name}: ${answer.status}`);
    // Straight into one block of the right size, so that it is never in memory twice.
    const reader = answer.body.getReader();
    for (let got = await reader.read(); !got.done; got = await reader.read())
        take(got.value);
    if (at !== size)
        throw new Error(`${name} has ${at} bytes, not ${size}`);
    for (const [i, piece] of store ? pieces.entries() : [])
        await store.put(piece, new Response(file.subarray(i * BITE, (i + 1) * BITE))).catch(() => {});
    return file;
}


async function answer({ id, sound, rate }) {
    const began = performance.now();
    const got = await hear(slowed(sound, rate));
    self.postMessage({ id, ...got, seconds: sound.length / rate, took: performance.now() - began });
}
