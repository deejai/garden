// Sound in, words out. No page and no microphone here: worker.js calls this, and so can a test.
// Silero finds where somebody speaks, if anybody does. Zipformer, a model trained on GigaSpeech, writes down that part.
// It leans towards the names in this game, which no general model expects.
import * as ort from "./ort.mjs";
import { picture, evened } from "./sound.js";

export const RATE = 16000;
const FRAME = 512;          // Silero looks at 32 ms at a time, with the 4 ms before it.
const BEFORE = 64;
const WIDTH = 6;            // So many readings are kept side by side.
const NEAR = 10;            // Pieces less likely than this (natural logarithm) under the best one are not looked at.
const NAME = 3.5;           // What a further piece of a name is worth, of a common word, and the first piece of either.
const COMMON = 1.5;
const FIRST = 1.5;
const SHORTEST = 6;         // Frames of speech. A cough is less, "stop" is about 11.
const EMPTY = 0;            // The first three pieces are no letters.
const UNKNOWN = 2;
const DEEDS = "pull throw fill put bring clear water sit stop go weed".split(" ");
const NAMES = "Jesse Tolani ferry dandelion nettle rose bucket well bench fence ball".split(" ");

// The engine asks for room for 4 GB at once, which iPhones have refused. The ear has never needed more than 205 MB.
const ROOM = 512 * 16;      // In blocks of 64 KB
const Memory = WebAssembly.Memory;
WebAssembly.Memory = function (asked) {
    return new Memory({ ...asked, maximum: Math.min(asked.maximum ?? ROOM, ROOM) });
};

let speech, encoder, decoder, joiner, pieces, names, tree;
const heads = new Map();    // What the decoder makes of the last two pieces. Always the same, so asked only once.


export async function open(files) {
    // One thread: her page is not isolated, and more threads would need that.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmBinary = files.engine.buffer;
    ort.env.logLevel = "error";
    const model = file => ort.InferenceSession.create(file, { executionProviders: ["wasm"], enableMemPattern: false });
    speech = await model(files.speech);
    decoder = await model(files.decoder);
    joiner = await model(files.joiner);
    // Its weights are a file apart: inside the model they would be in the engine's memory twice, 83 MB more for good.
    encoder = await ort.InferenceSession.create(files.encoder, { executionProviders: ["wasm"], enableMemPattern: false,
        externalData: [{ path: "encoder.bin", data: files.weights }] });
    pieces = JSON.parse(new TextDecoder().decode(files.pieces));
    // The engine has its own copy now. Left to the garbage collector they would stay for a while.
    for (const file of [files.encoder, files.weights, files.speech, files.decoder, files.joiner])
        file.buffer.transfer?.(0);
    lean(NAMES);
}


// The names to expect: things, people. Plurals come by themselves.
export function lean(words) {
    names = words;
    tree = {};
    for (const [list, worth] of [[DEEDS, COMMON], [names, NAME]])
        for (const word of list.flatMap(w => w.toLowerCase().split(/[\s_]+/)).filter(Boolean)) {
            let node = tree;
            for (const letter of word) {
                node = node[letter] ??= { worth: 0 };
                node.worth = Math.max(node.worth, worth);
            }
            node.whole = true;
            (node.s ??= { worth: 0 }).whole = true;
        }
}


// Gives { text, sure, loudness, voiced }. Nobody speaking gives an empty text. `voiced` is how many seconds somebody spoke.
export async function hear(samples) {
    const { even, loudest } = evened(samples);
    const part = await spoken(even);
    if (!part)
        return { text: "", sure: 0, loudness: 0, voiced: 0 };
    const { said, sure } = await read(await understood(even.subarray(part.from, part.to)));
    // A cough, a laugh or a sigh sounds a little like a word.
    const sigh = part.voiced < 0.35 && sure < -0.5 || /^\W*(i|a|ah|oh|uh|um|hm+|mm+|huh|ha)?\W*$/.test(said);
    return { text: sigh ? "" : tidy(said), sure, loudness: Math.max(0, Math.min(1, (20 * Math.log10(loudest) + 45) / 40)), voiced: part.voiced };
}


// Where speech begins and ends, or null.
async function spoken(samples) {
    if (samples.length < RATE / 10)
        return null;
    const count = Math.ceil(samples.length / FRAME);
    const frames = new Float32Array(count * (BEFORE + FRAME));
    for (let i = 0; i < count; i++) {
        const from = i * FRAME - BEFORE;
        frames.set(samples.subarray(Math.max(from, 0), (i + 1) * FRAME), i * (BEFORE + FRAME) + Math.max(-from, 0));
    }
    const nothing = () => new ort.Tensor("float32", new Float32Array(128), [1, 1, 128]);
    const chances = (await speech.run({ input: new ort.Tensor("float32", frames, [count, BEFORE + FRAME]), h: nothing(), c: nothing() })).speech_probs.data;
    let first = -1, last = -1, voiced = 0;
    chances.forEach((chance, i) => {
        if (chance > 0.5) {
            voiced++;
            if (first < 0)
                first = i;
        }
        if (first >= 0 && chance > 0.3)
            last = i;
    });
    if (voiced < SHORTEST)
        return null;
    return { from: Math.max(0, first * FRAME - RATE * 0.3), to: Math.min(samples.length, (last + 1) * FRAME + RATE * 0.3), voiced: voiced * FRAME / RATE };
}


async function understood(samples) {
    // It reads the last word better with a little quiet after it.
    let dust = 1;       // Not Math.random: the same sound has to give the same words.
    const longer = new Float32Array(samples.length + RATE / 2).map(() => ((dust = dust * 48271 % 2147483647) / 2147483647 - 0.5) * 0.001);
    longer.set(samples);
    const { data, count } = picture(longer);
    const got = await encoder.run({ x: new ort.Tensor("float32", data, [1, count, 80]), x_lens: new ort.Tensor("int64", BigInt64Array.of(BigInt(count)), [1]) });
    return got.encoder_out;
}


// Goes through the sound step by step with several readings at once. A reading: its pieces, how likely, its place in the tree of
// names, and what it has gained there.
async function read(sound) {
    const [, steps, size] = sound.dims;
    let readings = [{ key: "", said: [], chance: 0, node: null, half: 0, gain: 0 }];
    for (let step = 0; step < steps; step++) {
        const logits = await judged(readings, sound.data.subarray(step * size, (step + 1) * size), size);
        const next = new Map();
        readings.forEach((r, i) => {
            const row = logits.subarray(i * pieces.length, (i + 1) * pieces.length);
            const top = Math.max(...row);
            let all = 0;
            for (const l of row)
                all += Math.exp(l - top);
            for (let piece = 0; piece < row.length; piece++) {
                if (row[piece] < top - NEAR)
                    continue;
                const chance = r.chance + row[piece] - top - Math.log(all);
                const same = piece === EMPTY || piece === UNKNOWN;
                const key = same ? r.key : r.key + piece + " ";
                const old = next.get(key);
                if (old)
                    old.chance = Math.max(old.chance, chance) + Math.log1p(Math.exp(-Math.abs(old.chance - chance)));
                else
                    next.set(key, same ? { ...r, chance } : { ...leant(r, pieces[piece]), key, said: [...r.said, piece], chance });
            }
        });
        readings = [...next.values()].sort((a, b) => b.chance + b.gain - a.chance - a.gain).slice(0, WIDTH);
    }
    // A name that stopped half way gives back what it gained.
    for (const r of readings)
        if (r.node && !r.node.whole)
            r.gain -= r.half;
    readings.sort((a, b) => b.chance + b.gain - a.chance - a.gain);
    const best = readings[0];
    return { said: best.said.map(p => pieces[p]).join(""), sure: best.chance / Math.max(best.said.length, 1) };
}


async function judged(readings, sound, size) {
    const pairs = readings.map(r => [r.said.at(-2) ?? 0, r.said.at(-1) ?? 0]);
    for (const pair of pairs)
        if (!heads.has(pair.join()))
            heads.set(pair.join(), (await decoder.run({ y: new ort.Tensor("int64", BigInt64Array.from(pair, BigInt), [1, 2]) })).decoder_out.data);
    const sounds = new Float32Array(readings.length * size), before = new Float32Array(readings.length * size);
    pairs.forEach((pair, i) => {
        sounds.set(sound, i * size);
        before.set(heads.get(pair.join()), i * size);
    });
    const dims = [readings.length, size];
    return (await joiner.run({ encoder_out: new ort.Tensor("float32", sounds, dims), decoder_out: new ort.Tensor("float32", before, dims) })).logit.data;
}


// Each piece that goes on along a name gains something. Rare names have many pieces and gain most: they need it.
function leant(r, piece) {
    let { node, half, gain } = r;
    let letters = piece;
    if (piece[0] === " ") {
        if (node && !node.whole)
            gain -= half;
        node = tree;
        half = 0;
        letters = piece.slice(1);
    }
    for (const letter of letters) {
        node = node?.[letter];
        if (!node)
            return { node: null, half: 0, gain: gain - half };
    }
    if (!node || !letters)
        return { node, half, gain };
    const more = half ? node.worth : Math.min(node.worth, FIRST);
    return { node, half: half + more, gain: gain + more };
}


function tidy(text) {
    let clean = text.trim().replace(/\bto-(day|night|morrow)\b/g, "to$1").replace(/\bi\b/g, "I");
    for (const name of names)
        if (/^[A-Z]/.test(name))
            clean = clean.replace(new RegExp(`\\b${name}\\b`, "gi"), name);
    return clean && clean[0].toUpperCase() + clean.slice(1);
}
