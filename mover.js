// The planner of Jesse's body for a web page: `window.mover`, with mover.wasm and what he learned, jesse-moves.bin, beside this file.
// What each call does is said in Native/mover/src/lib.rs. Numbers come and go as text with commas: Godot hands over nothing better.
(() => {
    "use strict";
    const near = (name) => fetch(new URL(name, document.currentScript.src)).then((answer) => {
        if (!answer.ok) throw new Error(`${name}: ${answer.status}`);
        return answer.arrayBuffer();
    });
    let lib = null;
    const put = (numbers) => {
        const at = lib.room(numbers.length);
        new Float32Array(lib.memory.buffer, at, numbers.length).set(numbers);
    };
    const got = (long) => new Float32Array(lib.memory.buffer, lib.room(long), long).join(",");
    const read = (text) => (text ? Float32Array.from(text.split(","), Number) : new Float32Array());

    window.mover = {
        is_ready: () => lib !== null,
        begin(stands, which, many, times) {
            const numbers = read(stands);
            put(numbers);
            return lib.begin((numbers.length - 4) / 6, which, many, times) === 1;
        },
        more: (ideas) => (lib.more(ideas) === 1 ? got(3) : ""),
        push_begin(stands, many, times, anew) {
            const numbers = read(stands);
            put(numbers);
            return lib.push_begin(numbers.length, many, times, anew ? 1 : 0) === 1;
        },
        push_more: (ideas) => (lib.push_more(ideas) === 1 ? got(3) : ""),
        over: (well) => lib.over(well ? 1 : 0),
        memories: () => got(22 * lib.memories()),
        remember(moments) {
            const numbers = read(moments);
            put(numbers);
            lib.remember(numbers.length / 22);
        },
    };
    // Without it he goes by fixed steps, as before.
    Promise.all([near("mover.wasm"), near("jesse-moves.bin"), near("jesse-pushes.bin")]).then(async ([wasm, learned, pushes]) => {
        const made = (await WebAssembly.instantiate(wasm, {})).instance.exports;
        lib = made;
        put(new Float32Array(pushes));
        made.learn_push();
        put(new Float32Array(learned));
        if (made.learn((Math.random() * 2 ** 32) >>> 0) !== 1) {
            lib = null;
            throw new Error("what he learned is not whole");
        }
    }).catch((why) => console.warn(`Mover: ${why}`));
})();
