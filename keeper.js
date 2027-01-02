// The Keeper for a web page: `window.keeper`, with NotchDB in keeper.wasm, which lies beside this file.
//
//     keeper.open("tolani", ok => ...)      first, and once that said true all else gives its answer at once:
//     keeper.remember(who, what, about, weight, at)   a number; `about` is a list, or one as JSON
//     keeper.recall(who, words, most, now)            JSON: [{id, what, about, weight, at, heard_from}]
//     keeper.latest(who, most)                        the same
//     keeper.tell(from, to, id, at)                   true or false
//     keeper.feel(who, about, change, why, at)        a number
//     keeper.feelings(who)                            JSON: [{about, value, why, at}]
//     keeper.keep(name, value)   keeper.kept(name)    true or false; a text
//     keeper.forget_all()                             true or false
//     keeper.flush(ok => ...)                         says when all that was done before is on the device
//
// The database works on files in memory. Right after each call that writes, what changed in them goes to IndexedDB in one
// transaction, and what is written meanwhile in the next: so either all of it is there or nothing, whenever the page is closed
// or the phone locked, and what is there is always as it was after some call. (Nothing is left to do as the page is hidden.)
// If the game is opened a second time the first one keeps nothing more.
(() => {
    "use strict";
    const wasm = fetch(new URL("keeper.wasm", document.currentScript.src)).then((answer) => {
        if (!answer.ok) throw new Error(`keeper.wasm: ${answer.status}`);
        return answer.arrayBuffer();
    }).then(WebAssembly.compile);
    wasm.catch(() => {}); // (Said by `open`.)

    let lib = null;      // What the engine offers, while it is open.
    let name = "";
    let store = null;    // The browser's database.
    let opening = 0;     // The how manieth time this is that it was opened. Each has a mark there.
    let numbers = [];    // The files that are there.
    let written = 0, there = 0;    // How many calls wrote something, and up to which of them all is there.
    let busy = false, failed = false, lost = false;
    let waiting = [];    // Who wants to know when all is there, and up to which call.

    const complain = (why) => console.error(`Keeper ${why}`);
    const asked = (request) => new Promise((yes, no) => {
        request.onsuccess = () => yes(request.result);
        request.onerror = () => no(request.error);
    });
    const ended = (change) => new Promise((yes, no) => {
        change.oncomplete = yes;
        change.onabort = () => no(change.error ?? new Error("it was taken back"));
    });

    function connect() {
        const request = indexedDB.open(`keeper ${name}`, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("all");
        return asked(request);
    }

    // Texts go to the engine with a nought between them.
    function give(bytes) {
        const at = lib.room(bytes.length);
        new Uint8Array(lib.memory.buffer, at, bytes.length).set(bytes);
    }
    const write = new TextEncoder(), read = new TextDecoder();
    const together = (texts) => write.encode(texts.map((text) => String(text).replaceAll("\0", "")).join("\0"));

    function call(what, texts, ...numbers) {
        if (!lib) {
            complain(`cannot ${what}: nothing is open`);
            return 0;
        }
        try {
            give(together(texts));
            return lib[what](...numbers);
        } catch (why) {
            // It stopped in the middle, and cannot go on. What was brought to the device before is whole.
            lib = null;
            complain(`stopped at ${what}, and has to be opened again: ${why}`);
            answer(false);
            return 0;
        }
    }
    const given_back = (long) => new Uint8Array(lib.memory.buffer, lib.out(), long);
    const text = (long) => (lib && long ? read.decode(given_back(long)) : "");
    const json = (long) => text(long) || "[]";

    // Something was written: when whoever did it is done all of it goes to the device together.
    function wrote(answer) {
        written++;
        queueMicrotask(bring);
        return answer;
    }

    // Brings what changed to the device; or all there is, if it did not get there the last time.
    function bring() {
        if (busy || lost || !lib || there === written) return;
        const mine = lib, till = written, long = call("changed", [], failed ? 1 : 0);
        if (!long) {
            answer(false);
            return;
        }
        busy = true;
        save(given_back(long).slice()).then(() => {
            if (lib !== mine) return;
            [busy, failed, there] = [false, false, till];
            answer(true);
            bring();
        }, (why) => {
            if (lib !== mine) return;
            lost = why?.name === "ConstraintError";
            if (lost) complain("keeps nothing more: the game was opened somewhere else");
            else if (!failed) complain(`could not bring all to the device, and tries again: ${why}`);
            failed = true;
            answer(false);
            if (!lost) setTimeout(again, 300, mine);
        });
    }

    async function save(bytes) {
        const view = new DataView(bytes.buffer);
        let at = 4 + view.getUint32(0, true);
        const files = JSON.parse(read.decode(bytes.subarray(4, at)));
        const change = store.transaction("all", "readwrite", { durability: "strict" }), all = change.objectStore("all");
        // If it was opened again since, there is such a mark already: then this fails, and the rest with it.
        all.add(0, ["opened", opening + 1]);
        all.delete(["opened", opening + 1]);
        const still = files.map((file) => file[1]);
        if (failed) all.delete(IDBKeyRange.bound([0], [""]));
        else numbers.filter((n) => !still.includes(n)).forEach((n) => all.delete(IDBKeyRange.bound([n], [n, []])));
        while (at < bytes.length) {
            const [number, place, long] = [0, 4, 8].map((n) => view.getUint32(at + n, true));
            all.put(bytes.slice(at + 12, at + 12 + long), [number, place]);
            at += 12 + long;
        }
        all.put(files, "files");
        change.commit(); // (So it needs nothing more from this page, which may be put to sleep.)
        let late;
        await Promise.race([ended(change), new Promise((_, no) => { late = setTimeout(no, 10000, "the browser gives no answer"); })])
            .finally(() => clearTimeout(late));
        numbers = still;
    }

    // Safari may lose its database while the phone sleeps: so it connects anew.
    async function again(mine) {
        if (lib !== mine) return;
        try {
            store.close();
            const anew = await connect();
            if (lib !== mine) {
                anew.close();
                return;
            }
            store = anew;
        } catch {
            answer(false);
            setTimeout(again, 300, mine);
            return;
        }
        busy = false;
        bring();
    }

    // Tells those who wait for what is there now; or all, if it cannot be brought there.
    function answer(ok) {
        const now = waiting.filter((one) => !ok || one.till <= there);
        waiting = waiting.filter((one) => !now.includes(one));
        now.forEach((one) => one.done?.(ok));
    }

    async function open(of) {
        await new Promise((done) => keeper.close(done));
        name = of;
        // (Safari may clear away what a page keeps, if nobody came for a week. Not if this is granted.)
        navigator.storage?.persist?.().catch(() => {});
        const engine = await wasm;
        store = await connect();
        const change = store.transaction("all", "readwrite"), all = change.objectStore("all");
        const [places, parts] = await Promise.all([asked(all.getAllKeys()), asked(all.getAll())]);
        const files = parts[places.indexOf("files")] ?? [];
        opening = 1 + Math.max(0, ...places.filter((place) => place[0] === "opened").map((place) => place[1]));
        all.put(0, ["opened", opening]);
        await ended(change);

        const made = await WebAssembly.instantiate(engine, {
            keeper: { complain: (at, long) => complain(read.decode(new Uint8Array(made.exports.memory.buffer, at, long))) },
            notchdb: {
                clock: () => performance.now(),
                wall: () => Date.now(),
                chance: () => crypto.getRandomValues(new Uint32Array(1))[0],
            },
        });
        lib = made.exports;
        for (const [called, number, long] of files) {
            give(write.encode(called));
            lib.file(number, long);
        }
        places.forEach((place, i) => {
            if (typeof place[0] !== "number") return;
            give(parts[i]);
            lib.part(...place);
        });
        numbers = files.map((file) => file[1]);
        [busy, failed, lost, written, there] = [false, false, false, 1, 0];
        if (!lib.open()) {
            lib = null;
            return false;
        }
        bring();
        return new Promise((done) => keeper.flush(done));
    }

    const keeper = {
        open(of, done) {
            open(of).catch((why) => {
                lib = null;
                complain(`cannot open: ${why}`);
                return false;
            }).then((ok) => done?.(ok));
        },
        remember(who, what, about, weight, at) {
            const all = typeof about === "string" ? JSON.parse(about || "[]") : about ?? [];
            return wrote(call("remember", [who, what, ...all], weight, at));
        },
        recall: (who, words, most, now) => json(call("recall", [who, words], most, now)),
        latest: (who, most) => json(call("latest", [who], most)),
        tell: (from, to, id, at) => wrote(call("tell", [from, to], id, at) === 1),
        feel: (who, about, change, why, at) => wrote(call("feel", [who, about, why], change, at)),
        feelings: (who) => json(call("feelings", [who])),
        keep: (of, value) => wrote(call("keep", [of, value]) === 1),
        kept: (of) => text(call("kept", [of])),
        forget_all: () => wrote(call("forget_all", []) === 1),
        flush(done) {
            if (!lib || lost) done?.(false);
            else if (there === written) done?.(true);
            else waiting.push({ till: written, done });
        },
        // Lets go of it, once all is on the device.
        close(done) {
            const over = () => {
                lib = null;
                store?.close();
                store = null;
                done?.(true);
            };
            if (lib) keeper.flush(over);
            else over();
        },
        // How many bytes of memory it takes.
        memory: () => lib?.memory.buffer.byteLength ?? 0,
    };
    window.keeper = keeper;
})();
