// His voice in the browser. A small speech model (Phonon 31M) runs on her phone in a Web Worker, on one thread; no server.
//
//   await Voice.load(part => ...)      part goes from 0 to 1. The files are fetched once and kept in the browser's cache
//   await Voice.say("Yes, Tolani.", "jesse")   ends when he has finished speaking, or was stopped. Lines wait for each other
//   Voice.stop()                       silence at once; what was waiting is dropped
//   Voice.ready                        true once he can speak. Before that, and if it never comes, say() ends at once, in silence
//   Voice.talking                      above 0 while he speaks: his own voice is no order
//   Voice.trouble                      "" or why there is no voice
//
// A browser gives no sound before her first tap. A line that is said earlier waits for that tap.
(() => {
    const HOME = new URL("voice/", document.currentScript.src).href;
    // rate: smaller and higher. wander and shiver: how unsteady, in semitones. life: how freely the model acts the line.
    const PEOPLE = {
        jesse: { rate: 1.12, wander: .3, shiver: .5, life: .6, gain: 1 },
        teddy: { rate: 1.24, wander: .2, shiver: .2, life: .6, gain: 1 },
        mortlake: { rate: 1.2, wander: .3, shiver: .35, life: .6, gain: 1 },
    };
    // The model guesses from the spelling, so some words are spelled as they sound.
    const SOUNDS = [[/\btolani\b/gi, "Talahni"], [/\bdandelion/gi, "dandy-lion"]];
    // Seconds of sound he keeps in hand when he had to stop because the phone could not keep up.
    const BREATH = .35;
    // The silence around a line, counted in letters.
    const PAUSES = 8;

    const Voice = window.Voice = { load, say, stop, ready: false, trouble: "", talking: 0 };
    let model, Bend, loading, context;
    let line = Promise.resolve();
    let round = 0;
    let playing = new Set();
    let quit = () => {};
    // Seconds of work for one second of speech. Above 1 he must think ahead before he opens his mouth.
    let effort = .8;
    // Seconds of speech for one letter. Both are learned from every line he says.
    let slowness = .1;
    let practised = false;


    function load(on_progress) {
        return loading ??= wake(on_progress).catch(error => {
            loading = null;
            Voice.trouble = String(error?.message ?? error);
            throw error;
        });
    }


    async function wake(on_progress) {
        const [{ PhononTTS }, bend] = await Promise.all([import(HOME + "phonon/index.js"), import(HOME + "bend.js")]);
        Bend = bend.Bend;
        const got = {};
        const people = Object.keys(PEOPLE);
        model = await PhononTTS.load({
            lang: "en",
            device: "cpu",
            threads: 1,
            // A little slower than normal, because PEOPLE play him faster.
            conditions: { duration_delta: .15 },
            model: {
                weights: { q8: HOME + "model/phonon-31m.gguf" },
                tokenizer: HOME + "model/tokenizer.json",
                config: HOME + "model/config.json",
                voices: Object.fromEntries(people.map(who => [who, `${HOME}people/${who}.safetensors`])),
            },
            voices: people,
            // Nearly everything is in the one big file.
            onProgress({ file, loaded, total }) {
                if (file === "weights" && total) on_progress?.(got.part = Math.max(got.part ?? 0, .97 * loaded / total));
            },
        });
        await practise();
        Voice.ready = true;
        Voice.trouble = "";
        on_progress?.(1);
    }


    /** Two words that nobody hears. They wake the engine and show how fast this phone is. */
    async function practise() {
        for (const words of ["Yes.", "I was already going."]) await measured(words, {}, () => {});
        practised = true;
    }


    async function measured(text, how, on_sound) {
        const start = performance.now();
        let samples = 0;
        for await (const sound of model.stream(text, how)) {
            samples += sound.length;
            on_sound(sound);
        }
        if (!samples || how.signal?.aborted) return;
        // Believed at once when it is bad news, slowly when it is good: a phone that also thinks and draws has its moments.
        const this_time = (performance.now() - start) / 1000 / (samples / model.sampleRate);
        effort = practised ? Math.max(this_time, .7 * effort + .3 * this_time) : this_time;
        slowness = samples / model.sampleRate / (text.length + PAUSES);
    }


    function say(text, who) {
        const mine = round;
        const said = line.then(async () => {
            await loading?.catch(() => {});
            if (mine !== round || !Voice.ready) return;
            Voice.talking++;
            try { await speak(spoken(text), PEOPLE[who] ?? PEOPLE.jesse, who in PEOPLE ? who : "jesse"); } finally { Voice.talking--; }
        });
        line = said.catch(error => { Voice.trouble = String(error?.message ?? error); });
        return line;
    }


    /** Only what a mouth can say: no *sighs*, no pictures. */
    function spoken(text) {
        text = String(text).replace(/\*[^*]*\*|\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\p{Extended_Pictographic}|[*_#~"“”]/gu, "").replace(/\s+/g, " ").trim();
        for (const [word, sound] of SOUNDS) text = text.replace(word, sound);
        return text;
    }


    async function speak(text, person, who) {
        if (!/[\p{L}\d]/u.test(text)) return;
        const stopped = new AbortController();
        const over = new Promise(end => { quit = () => { stopped.abort(); end(); }; });
        await Promise.race([over, perform(text, person, who, stopped.signal)]);
    }


    async function perform(text, person, who, signal) {
        await awake();
        if (signal.aborted) return;
        const bend = new Bend(model.sampleRate, context.sampleRate, person);
        const how = { voice: who, temperature: person.life, seed: Math.floor(Math.random() * 2 ** 48), signal };
        // A quick phone thinks faster than he talks. A slow one takes it sentence by sentence and thinks on in the pauses.
        const strain = 1.1 * effort * person.rate;
        const parts = strain < 1 ? [text] : sentences(text);
        const held = [];
        let held_seconds = 0;
        let enough = 0;
        let begun = false;
        let time = 0;
        let last;

        const play = () => {
            if (signal.aborted || !held.length) return;
            const now = context.currentTime;
            const late = time < now + .01;
            if (late && begun) {
                begun = false;
                enough = BREATH;
            }
            if (!begun && held_seconds + Math.max(0, time - now) < enough) return;
            begun = true;
            if (late) time = now + .03;
            const sound = new Float32Array(held.reduce((sum, x) => sum + x.length, 0));
            let at = 0;
            for (const x of held.splice(0)) { sound.set(x, at); at += x.length; }
            held_seconds = 0;
            if (late) for (let i = 0; i < 200 && i < sound.length; i++) sound[i] *= i / 200;
            const buffer = context.createBuffer(1, sound.length, context.sampleRate);
            buffer.getChannelData(0).set(sound);
            const source = last = context.createBufferSource();
            source.buffer = buffer;
            source.connect(context.destination);
            source.onended = () => { playing.delete(source); source.done = true; source.after?.(); };
            playing.add(source);
            source.start(time);
            time += buffer.duration;
        };

        for (const part of parts) {
            if (signal.aborted) return;
            // So much must be ready before he starts that he never has to stop in the middle of a word.
            enough = .25 + 1.15 * Math.max(0, slowness * (part.length + PAUSES) / person.rate * (1 - 1 / strain));
            begun = false;
            let quiet = true;
            await measured(part, how, sound => {
                // The model waits a moment before it speaks. She has waited long enough.
                if (quiet) {
                    const start = sound.findIndex(x => Math.abs(x) > .01);
                    if (start < 0) return;
                    quiet = false;
                    sound = sound.subarray(Math.max(0, start - 480));
                }
                const bent = bend.push(sound).map(x => Math.max(-1, Math.min(1, x * person.gain)));
                if (!bent.length) return;
                held.push(bent);
                held_seconds += bent.length / context.sampleRate;
                play();
            });
            begun = false;
            enough = 0;
            play();
        }
        if (last && !last.done) await new Promise(end => { last.after = end; });
    }


    /** Very short ones stay with the next: the model needs a few words to find its tone. */
    function sentences(text) {
        const all = [];
        for (const one of text.match(/[^.!?…]+[.!?…]*\s*/g) ?? [text]) {
            if (all.length && all.at(-1).length < 12) all[all.length - 1] += one;
            else all.push(one);
        }
        return all;
    }


    function stop() {
        round++;
        for (const source of playing) {
            source.onended = null;
            source.stop();
        }
        playing.clear();
        quit();
    }


    // The sound opens with her first tap. iOS also closes it now and then, after a call or in the background: every tap opens it again.

    function awake() {
        context ??= open();
        return new Promise(on => {
            const look = () => {
                if (context.state !== "running") return;
                context.removeEventListener("statechange", look);
                on();
            };
            context.addEventListener("statechange", look);
            look();
        });
    }


    function open() {
        // Without this, an iPhone with its ring switch on silent plays nothing. The ear changes it while she speaks.
        try {
            if (navigator.audioSession?.type === "auto") navigator.audioSession.type = "playback";
        } catch {}
        return new (window.AudioContext ?? window.webkitAudioContext)({ latencyHint: "interactive" });
    }


    function tapped() {
        context ??= open();
        if (context.state !== "running") context.resume().catch(() => {});
    }


    for (const tap of ["pointerdown", "pointerup", "touchend", "click", "keydown"]) window.addEventListener(tap, tapped, { capture: true, passive: true });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && context) tapped(); });
})();
