// The page around the garden: loading, her keyboard, her finger on the talk button, and his voice.
(() => {
    const el = id => document.getElementById(id);
    const bar = el("bar"), talk = el("talk"), words = el("words"), news = el("news"), line = el("line").firstChild;
    let say = null, hush = 0;

    const tell = (text, seconds) => {
        clearTimeout(hush);
        news.textContent = text;
        news.hidden = !text;
        if (seconds) hush = setTimeout(() => news.hidden = true, seconds * 1000);
    };
    const megabytes = n => Math.round(n / 1e6);

    // A phone that runs out of room closes the page without a word, and would do so every time. So a mark stays while the
    // garden is in front of her. Found again at the start, it means the page died: the next one goes without his hearing,
    // the one after that without his voice too. After three days he tries the next thing again.
    const kept = (key, value) => { try { value === undefined || (value === "" ? localStorage.removeItem(key) : localStorage.setItem(key, value)); return localStorage.getItem(key); } catch { return null; } };
    let [without, since] = (kept("garden-without") || "0 0").split(" ").map(Number);
    const died = kept("garden-open") === "1";
    if (died || without && Date.now() - since > 3 * 864e5) {
        without = died ? Math.min(without + 1, 2) : without - 1;
        kept("garden-without", `${without} ${Date.now()}`);
    }
    const mark = () => kept("garden-open", document.hidden ? "" : "1");
    document.addEventListener("visibilitychange", mark);
    addEventListener("pagehide", () => kept("garden-open", ""));
    addEventListener("pageshow", mark);
    if (without > 0) delete window.Ear;
    if (without > 1) delete window.Voice;

    // Her garden is opened while the rest still loads: the first time that takes some seconds.
    const opened = new Promise(done => window.keeper ? keeper.open("garden", done) : done(false));

    // Called by the game.
    window.Page = {
        // Which mind he has: a list of its pieces. A list with a new name is fetched anew.
        model: new URL("model/bram.json", document.baseURI).href,
        opened(onOpen) { opened.then(onOpen); },
        ready(onWords) {
            say = onWords;
            el("state").textContent = "";
            el("line").hidden = true;
            el("go").hidden = false;
        },
        arriving(part) { tell(part < 1 ? `Jesse is still asleep. Waking him: ${Math.round(part * 100)}%` : "Jesse is getting up..."); },
        awake(works) {
            this.note(works ? "awake" : "never woke");
            works ? tell("Jesse is awake.", 4) : tell("Jesse won't wake up on this phone. The garden still works to look at.");
            if (works) voiceThenEar();
        },
        notes: [],
        note(what) { this.notes.push(what); if (this.notes.length > 300) this.notes.shift(); },
        said(text) { (window.Voice?.ready ? Voice.say(text, "jesse") : Promise.resolve()).then(() => on && attend()); },
    };

    // One after the other, and only once he is awake: a phone gives a page little room, and loading takes the most.
    let ear_news = "";
    const voiceThenEar = async () => {
        await window.Voice?.load?.(() => {}).catch(e => console.warn("voice:", e));
        if (!window.Ear) return;
        try {
            await Ear.load(part => { ear_news = `He can't hear yet: ${Math.round(part * 100)}% is here. You can type it.`; talk.textContent = `His hearing is coming: ${Math.round(part * 100)}%`; });
            ear_news = "";
            Page.note("hears");
            listen(false);
        } catch (e) {
            ear_news = `His hearing did not start on this phone. You can type it. (${e.message || e})`;
            talk.textContent = "He can't hear: type it";
            Page.note(ear_news);
        }
    };

    const send = text => { if (say && text.trim()) say(text); };

    el("go").addEventListener("click", () => {
        el("start").hidden = true;
        bar.hidden = false;
        navigator.storage?.persist?.();
    });
    el("form").addEventListener("submit", e => {
        e.preventDefault();
        send(words.value);
        words.value = "";
        words.blur();
    });

    // Once she has allowed the microphone he listens by himself. "Jesse" makes a sentence his; for some seconds after his
    // answer, or after a press on the button, the name is not needed. A press while he listens to her turns the ear off.
    const NAME = /\bjess(e|ie|y|i|ey)?\b/i, PATIENCE = 12000, SILENT = 5000, HELD = 600;
    let on = false, opening = false, until = 0, pressed = 0, spoke_at = 0;
    const attentive = () => performance.now() < until;
    const label = text => { if (talk.textContent !== text) talk.textContent = text; };
    const show = () => {
        if (!window.Ear?.ready) return;
        talk.classList.toggle("down", on && attentive());
        label(opening ? "Opening the microphone..." : !on ? "Tap to talk" : attentive() ? "Listening..." : "Say \"Jesse...\"");
    };
    const attend = () => { until = performance.now() + PATIENCE; show(); };
    const reasons = {
        "denied": "Safari doesn't let the garden use the microphone. Tap the page settings next to the address and allow it.",
        "no microphone": "There is no microphone here. You can type it.",
    };
    const deaf = () => {
        if (window.Voice?.talking) spoke_at = performance.now();
        return performance.now() - spoke_at < 350;
    };
    // It counts when she began to speak: writing it down can take a slow phone longer than his patience.
    const heard = (text, began) => {
        const his = began < until || NAME.test(text);
        Page.note(`ear: ${(performance.now() / 1000).toFixed(1)} s, ${his ? "for him" : "not for him"}: ${text}`);
        if (!his) return;
        until = 0;
        tell(`You said: ${text}`, 5);
        send(text);
        show();
    };
    const listen = async asked => {
        if (on || opening) return;
        opening = true;
        show();
        await Ear.follow({ text: heard, deaf });
        for (const late = performance.now() + SILENT; !Ear.trouble && !Ear.listening && performance.now() < late;) await new Promise(done => setTimeout(done, 50));
        opening = false;
        on = Ear.listening;
        if (!on) {
            const why = reasons[Ear.trouble] || `The microphone did not start. You can type it. (${Ear.why || "no sound came"})`;
            Ear.finish();
            Page.note(`ear: ${why}`);
            // Not asked for, no complaint: Safari may want her finger first.
            if (asked) tell(why, 12);
        } else if (!asked) tell("Just say \"Jesse\" and talk to him.", 7);
        show();
    };
    const silence = () => { Ear.finish(); on = false; until = 0; show(); };
    talk.hidden = !window.Ear;
    talk.addEventListener("pointerdown", async e => {
        e.preventDefault();
        if (!window.Ear?.ready) return tell(ear_news || "He can't hear yet. A moment, or type it.", 5);
        pressed = performance.now();
        if (on && attentive()) return silence();
        window.Voice?.stop?.();
        if (!on) await listen(true);
        if (on) attend();
    });
    for (const what of ["pointerup", "pointercancel"]) window.addEventListener(what, () => {
        if (pressed && on && performance.now() - pressed > HELD) Ear.flush();
        pressed = 0;
    });
    setInterval(show, 300);
    let again = false;
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) { again = on; on = false; } else if (again) { again = false; listen(false); }
    });
    addEventListener("contextmenu", e => e.preventDefault());

    // The keyboard covers the bottom of the page: the bar rides on top of it.
    const ride = () => bar.style.transform = `translateY(${Math.min(0, visualViewport.offsetTop + visualViewport.height - innerHeight)}px)`;
    if (window.visualViewport) for (const what of ["resize", "scroll"]) visualViewport.addEventListener(what, ride);

    const engine = new Engine(Object.assign(GODOT, { canvas: el("canvas"), focusCanvas: false }));
    const missing = Engine.getMissingFeatures({ threads: THREADS });
    if (missing.length) { el("state").textContent = `This browser can't show the garden: ${missing.join(", ")}`; return; }
    engine.startGame({ onProgress(now, all) {
        if (!all) return;
        line.style.width = `${now / all * 100}%`;
        el("state").textContent = `Getting the garden ready: ${megabytes(now)} of ${megabytes(all)} MB`;
    } }).catch(error => el("state").textContent = `The garden did not open: ${error.message || error}`);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("offline.js").catch(() => {});
})();
