// The ear in the browser. While her finger is down it listens; when the finger lifts it gives her words, or "" for none.
// Everything happens on her device: the models are files next to this page, and no sound ever leaves it.
//
//   await Ear.load(part => ...)       part goes from 0 to 1
//   Ear.start()                       finger down. The first time the browser asks for the microphone
//   Ear.finish(text => ...)           finger up
//   await Ear.follow({ text, deaf })  no finger: listens on, and gives each sentence it hears, and when it began. Deaf while deaf() is true
//   Ear.flush()                       the sentence is over now
//   Ear.hear(samples, rate, text => ...)   ready-made sound, for tests
//   Ear.loudness                      of the last take: 0 a breath, about 0.5 plain talk, 1 a shout
//   Ear.listening                     true once the microphone really runs: only then should he look up
//   Ear.trouble                       "" or why there is no hearing: "denied", "no microphone", "broken". Ear.why says more
//   Ear.lean(["Jesse", "nettle"])      names of this game that it should expect to hear
(() => {
    const home = new URL("ear/", document.currentScript.src);
    const TAIL = 150;       // Milliseconds it goes on after the finger lifts: people let go on the last word.
    const LONGEST = 15;     // Seconds

    const Ear = window.Ear = { ready: false, listening: false, loudness: 0, trouble: "", load, start, finish, hear, lean, follow, flush() {} };
    const asked = new Map();
    let worker, loading, context, tap_ready, take, asked_number = 0, session_before;


    function load(on_progress) {
        return loading ??= new Promise((done, failed) => {
            prepare().catch(() => {});
            worker = new Worker(new URL("worker.js", home), { type: "module" });
            worker.onerror = e => { Ear.trouble = "broken"; failed(new Error(e.message || "The ear's worker did not start")); };
            worker.onmessage = ({ data }) => {
                if (data.part !== undefined)
                    on_progress?.(data.part);
                else if (data.broken) {
                    Ear.trouble = "broken";
                    Ear.why = data.broken;
                    if (data.id)
                        answer({ id: data.id, text: "", loudness: 0 });
                    else
                        failed(new Error(data.broken));
                } else if (data.ready) {
                    Ear.ready = true;
                    done();
                } else
                    answer(data);
            };
            worker.postMessage({ load: true });
        });
    }


    function lean(names) {
        load().then(() => worker.postMessage({ lean: Array.from(names) }), () => {});
    }


    function hear(samples, rate, on_text) {
        const sound = Float32Array.from(samples);
        const id = ++asked_number;
        asked.set(id, on_text);
        load().then(() => worker.postMessage({ id, sound, rate }, [sound.buffer]), () => answer({ id, text: "", loudness: 0 }));
    }


    function answer({ id, text, loudness, ...more }) {
        const on_text = asked.get(id);
        asked.delete(id);
        Ear.loudness = loudness;
        Ear.last = { text, loudness, ...more };
        on_text?.(text);
    }


    // Cuts what the microphone brings into sentences by loudness alone, which costs nothing. The worker then finds out
    // whether anybody spoke in them, and what.
    async function follow({ text, deaf }) {
        const START = 2, BEFORE = 8, QUIET = 16, SHORTEST = 5;      // In pieces of about 45 ms
        let floor = .01, before = [], sentence = null, loud = 0, quiet = 0, waiting = 0, began = 0;
        const over = () => {
            const pieces = sentence, enough = loud >= SHORTEST, since = began;
            sentence = null;
            loud = quiet = 0;
            // One that is still being read is enough: a noisy room must not pile up work.
            if (!pieces || !enough || waiting > 1)
                return;
            const sound = new Float32Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
            let at = 0;
            for (const piece of pieces) { sound.set(piece, at); at += piece.length; }
            waiting++;
            hear(sound, context.sampleRate, said => { waiting--; if (said) text(said, since); });
        };
        Ear.flush = over;
        await start(piece => {
            if (!piece.length)
                return;
            if (deaf()) {
                sentence = null;
                before = [];
                loud = quiet = 0;
                return;
            }
            const strength = Math.sqrt(piece.reduce((sum, x) => sum + x * x, 0) / piece.length);
            floor = Math.max(.0005, strength < floor ? .7 * floor + .3 * strength : floor * 1.004);
            const speaks = strength > Math.max(2.5 * floor, .004);
            if (!sentence) {
                before.push(piece);
                if (before.length > BEFORE)
                    before.shift();
                loud = speaks ? loud + 1 : 0;
                if (loud >= START) {
                    sentence = before;
                    began = performance.now();
                    before = [];
                    quiet = 0;
                }
                return;
            }
            sentence.push(piece);
            loud += speaks;
            quiet = speaks ? 0 : quiet + 1;
            if (quiet >= QUIET || sentence.length * piece.length > LONGEST * context.sampleRate)
                over();
        });
    }


    async function start(follower) {
        if (take)
            return;
        const mine = take = { sound: [], length: 0, follow: typeof follower === "function" ? follower : null };
        Ear.trouble = "";
        try {
            // The game may have asked Safari for loud playback. With that, Safari refuses the microphone.
            if (navigator.audioSession) {
                session_before ??= navigator.audioSession.type;
                navigator.audioSession.type = "play-and-record";
            }
            mine.stream = await navigator.mediaDevices.getUserMedia({ audio: {
                channelCount: 1,
                // All three off: Safari's echo cancelling makes the game's own sound quiet, and evened-out loudness hides a shout.
                echoCancellation: false, noiseSuppression: false, autoGainControl: false,
            } });
            if (!mine.over)
                await wire(mine);
        } catch (e) {
            Ear.trouble = e.name === "NotAllowedError" ? "denied" : e.name === "NotFoundError" ? "no microphone" : "broken";
            Ear.why = String(e);
        }
        // She let go while the browser was still asking, or it said no. The next time it will not ask.
        if (mine.over || !mine.tap)
            close(mine);
    }


    // Done while loading, so that the first take opens quickly.
    function prepare() {
        if (!context) {
            // The device's own rate: asking for 16000 here breaks in some browsers. The worker brings it down.
            context = new AudioContext({ latencyHint: "interactive" });
            tap_ready = context.audioWorklet.addModule(new URL("tap.js", home));
        }
        return tap_ready;
    }


    async function wire(mine) {
        await prepare();
        if (mine.over)
            return;
        wake(mine);
        mine.source = context.createMediaStreamSource(mine.stream);
        mine.tap = new AudioWorkletNode(context, "tap", { numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
        mine.tap.port.onmessage = ({ data }) => {
            if (data.sound.length && take === mine)
                Ear.listening = true;
            if (mine.follow) {
                mine.follow(data.sound);
                return;
            }
            if (mine.length < LONGEST * context.sampleRate) {
                mine.sound.push(data.sound);
                mine.length += data.sound.length;
            }
            if (data.last)
                mine.last?.();
        };
        mine.source.connect(mine.tap).connect(context.destination);
    }


    // Safari lets the sound system run without a touch once the microphone is on, but may need a moment to notice that.
    async function wake(mine) {
        while (!mine.over && context.state !== "running") {
            context.resume().catch(() => {});
            await pause(50);
        }
    }


    const pause = ms => new Promise(done => setTimeout(done, ms));


    async function finish(on_text) {
        const mine = take;
        // From here on the next take can begin, even while this one still gets its last bit of sound.
        take = undefined;
        Ear.listening = false;
        if (!mine) {
            on_text?.("");
            return;
        }
        mine.over = true;
        if (mine.follow) {
            close(mine);
            on_text?.("");
            return;
        }
        if (!mine.tap) {
            on_text?.("");
            return;
        }
        await pause(TAIL);
        await new Promise(done => { mine.last = done; mine.tap.port.postMessage("last"); setTimeout(done, 200); });
        const rate = context.sampleRate;
        close(mine);
        if (!mine.length) {
            // A phone call can leave the sound system stuck. The next take gets a new one.
            if (!take) {
                context.close();
                context = undefined;
            }
            on_text?.("");
            return;
        }
        const sound = new Float32Array(mine.length);
        let at = 0;
        for (const piece of mine.sound) {
            sound.set(piece, at);
            at += piece.length;
        }
        hear(sound, rate, on_text);
    }


    // The microphone is off at any other time, so the little light goes out and the game's sound gets its full voice back.
    function close(mine) {
        mine.source?.disconnect();
        mine.tap?.disconnect();
        mine.stream?.getTracks().forEach(t => t.stop());
        if (take === mine)
            take = undefined;
        if (take)
            return;
        Ear.listening = false;
        context?.suspend().catch(() => {});
        if (navigator.audioSession && session_before) {
            navigator.audioSession.type = session_before;
            session_before = undefined;
        }
    }


    // Where the microphone alone does not wake the sound system, a finger does.
    for (const touch of ["pointerup", "touchend", "click"]) window.addEventListener(touch, () => { if (take && context && context.state !== "running") context.resume().catch(() => {}); }, { capture: true, passive: true });

    // She went to another app with the finger still down: that is not an order.
    document.addEventListener("visibilitychange", () => { if (document.hidden && take) finish(); });
})();
