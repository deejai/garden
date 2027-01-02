// The mind in the browser: a small language model that runs on her phone, with no server behind it.
// Godot reaches it through JavaScriptBridge, with strings, numbers and callbacks only:
//   Mind.load(url, onProgress(loaded, total), context) -> Promise   fetches the model once, keeps it on the phone, wakes it.
//                                                          The address is one .gguf, or a .json list of its pieces made by Tools/web-model.
//                                                          context, if given: how many tokens he can keep in his head (else 2048)
//   Mind.ready                                             true once it can think
//   Mind.prepare(system, onProgress(read, total)) -> Promise   reads the part that never changes, once; another text is another character
//   Mind.look(text)                                        reads how the next turn will begin (what he sees) before anybody has spoken.
//                                                          An ask() that begins with the same text then only has to read the rest
//   Mind.ask(text, grammar, temperature, minP, onDone(text, trouble), onText(text so far), drafts)   the next turn of the same short talk.
//                                                          drafts: of so many answers he gives the one he is surest of, as far as there is time
//   Mind.idle() -> Promise                                 when all that was asked so far is done
//   Mind.fresh()                                           forgets the talk, keeps what prepare() read
//   Mind.how, Mind.why                                     "gpu" or "cpu", and why not another way
//   Mind.stop()                                            ends the thought at once; its onDone still comes, with trouble "stopped"
// The thinking happens in a Web Worker (wllama, which is llama.cpp as WebAssembly), on the graphics chip if that works and on
// the processor if not. Everything it needs lies in mind/ next to this file.
(() => {
    const ENGINE = "wllama-4.1.0"
    const HERE = new URL("mind/", document.currentScript.src).href
    const CONTEXT = 2048
    const LONGEST = 200
    // A way that has not woken after so many seconds is stuck.
    const PATIENCE = 90
    // Tokens that the processor reads at once. stop() is heard between two bites, so they are small.
    const BITE = 8
    // The engine can go back to places it has marked in what it read, two for each thing it reads. After this many things
    // without going back, the marks in the sheet may have been given to others.
    const MARKS = 16
    const STEPS = 4
    const SHEETS_KEPT = 8
    // Another draft is begun only when it will be there before so many milliseconds are over.
    const HASTE = 800
    const NOTES = "mind"
    // Pieces of the model that are on their way at the same time, how often one is tried, and how long it may be silent.
    const HANDS = 3
    const TRIES = 6
    const SILENCE = 30000
    const BUSY = "Another open page is fetching the mind and gets no further. Close that page, then open this one again."
    // After the page has died of the graphics chip, the chip rests for so many visits or days, and twice as long each further time.
    const REST = { visits: 3, days: 2 }

    let parts = null
    let engine = null
    // Where the engine's own file lies after it was fetched.
    let tool = ""
    let model = null
    let context = CONTEXT
    let quiet = ""
    // Whether the engine has really put the model on the graphics chip. It goes on without a word when it could not.
    let onGraphics = false
    let sheet = newSheet()
    let talk = newTalk()
    // The beginning of a turn that was read ahead of time.
    let ahead = null
    // What the engine has in its head right now: which sheet, what came last after it, how many things since the sheet, and
    // which scene it has marked the end of.
    let head = emptyHead()
    // Some models cannot go back to a mark. Then the sheet is put into the head again each time.
    let goesBack = true
    // Thoughts wait for each other here.
    let line = Promise.resolve()
    let thoughts = new Set()
    let thinking = Promise.resolve()
    let loading = null

    const Mind = { load, prepare, look, ask, fresh, stop, idle: () => line, ready: false, how: "", why: "", took: {} }
    window.Mind = Mind

    function newTalk() {
        return { said: [] }
    }

    function newSheet() {
        return { tokens: [], name: "", state: null }
    }

    function emptyHead() {
        return { sheet: null, last: null, steps: 0, scene: "" }
    }

    // Waking

    function load(url, onProgress, size) {
        url = new URL(url, document.baseURI).href
        onProgress ??= () => {}
        size ||= CONTEXT
        // Asked twice at once: one work for both.
        if (loading?.url === url && loading.size === size) {
            loading.heard.push(onProgress)
            return loading.work
        }
        const mine = { url, size, heard: [onProgress] }
        const before = loading?.work.catch(() => {})
        mine.work = (async () => {
            await before
            await start(url, (loaded, total) => mine.heard.forEach(hear => hear(loaded, total)), size)
        })().finally(() => { if (loading === mine) loading = null })
        loading = mine
        return mine.work
    }

    async function start(url, onProgress, size) {
        if (trial) watch("")
        stop()
        ahead?.off.abort()
        Mind.ready = false
        Mind.how = Mind.why = ""
        const lacks = await missing()
        if (lacks) throw new Error(lacks)
        const failed = async error => { throw await unfetched(error) }
        parts ??= await again(async last => {
            // Some browsers remember that a file did not come and do not ask for it again, unless it has another address.
            const anew = last ? `?${Date.now()}` : ""
            return { ...await import(`${HERE}wllama.js${anew}`), ...await import(`${HERE}grammar.js${anew}`) }
        }).catch(failed)
        await engine?.exit()
        engine = newEngine()
        context = size
        await navigator.storage.persist?.().catch(() => false)
        const tooled = fetchTool().catch(failed)
        tooled.catch(() => {})
        const before = model?.id
        model = await (new URL(url).pathname.endsWith(".json") ? inPieces(url, onProgress) : inOne(url, onProgress))
        if (model.id !== before) [sheet, talk, goesBack] = [newSheet(), newTalk(), true]
        await tooled
        const open = await ways()
        try {
            await wake(open)
        } catch (error) {
            // Whatever is wrong with it: the next visit begins with a new one, and not with the same trouble for ever.
            if (!error.blameless) await drop(model.file).catch(() => {})
            throw error
        }
        await tidy(model).catch(() => {})
    }

    async function missing() {
        if (!window.isSecureContext) return "The mind only works on a page that begins with https."
        try {
            await navigator.storage.getDirectory()
        } catch {
            return "This browser cannot keep the mind on the phone. A private window never can, and an old iOS cannot either."
        }
        return ""
    }

    function newEngine() {
        const listen = (...what) => { onGraphics ||= /WebGPU model buffer size/.test(what[0]) }
        const silent = { debug: listen, log: listen, warn() {}, error(...what) { console.warn("mind:", ...what) } }
        const it = new parts.Wllama({ default: HERE + "wllama.wasm" }, { logger: silent })
        it.setCompat({ wasm: HERE + "wllama-compat.wasm" })
        return it
    }

    /** The engine itself, 10 or 17 MB. Fetched here, so that a bad network is not mistaken for a bad phone or a bad model. */
    async function fetchTool() {
        const file = await again(async last => {
            const answer = await fetch(engine.getWorkerResources().wasmPath, { cache: last ? "reload" : "default" })
            const file = await answer.blob()
            if (!answer.ok || await file.slice(1, 4).text() !== "asm") throw new Error("something else came instead of its engine")
            return file
        })
        URL.revokeObjectURL(tool)
        tool = URL.createObjectURL(new Blob([file], { type: "application/wasm" }))
        engine.pathConfig = { default: tool }
        engine.setCompat({ wasm: tool })
    }

    /** A phone loses its network all the time: tries again, each time after a longer pause. */
    async function again(work, tries = TRIES) {
        for (let pause = 1000, last = null; ; pause *= 2) {
            try {
                return await work(last)
            } catch (error) {
                // Waiting makes no room.
                if (--tries <= 0 || error?.name === "QuotaExceededError") throw error
                last = error
                await new Promise(done => setTimeout(done, pause))
            }
        }
    }

    // Fetching. The engine's own shelf in the browser's file store holds the model, a mark for each good piece, and the sheets.

    function shelf() {
        return engine.cacheManager.sb
    }

    /** One file, the way the engine does it: a broken download goes on where it stopped, if the server can do that. */
    async function inOne(url, onProgress) {
        let lacks = 0
        try {
            const progressCallback = ({ loaded, total }) => { lacks = total - loaded; onProgress(loaded, total) }
            const got = await released(() => engine.modelManager.getModelOrDownload({ url }, { progressCallback }))
            const file = got.files[0].name
            if (await (await shelf().read(file)).slice(0, 4).text() === "GGUF") return { id: `${url} ${got.size}`, file }
            await drop(file)
            throw new Error("something else came instead, perhaps the login page of a network")
        } catch (error) {
            throw await unfetched(error, lacks)
        }
    }

    /** In pieces, because a free host takes no big files. Good pieces stay on the phone, so that a broken download loses little. */
    async function inPieces(url, onProgress) {
        const listFile = `list-${await digest(url)}`
        const old = await shelf().read(listFile).then(file => file.text()).then(checked).catch(() => null)
        let list
        try {
            list = await again(() => newestList(url, old ? 4000 : 20000), old ? 1 : TRIES)
            await gather(list, url, onProgress)
        } catch (error) {
            // The mind from last time is better than none.
            if (!old || (await lacking(old)).length) throw await unfetched(error, list ? sum(await lacking(list)) : 0)
            console.warn("mind: the one from last time, because", said(error))
            list = old
        }
        onProgress(list.size, list.size)
        return { id: list.text, file: list.file, list, listFile, isNew: list.text !== old?.text }
    }

    async function newestList(url, patience) {
        const answer = await fetch(url, { cache: "no-cache", signal: AbortSignal.timeout(patience) })
        if (!answer.ok) throw new Error(`the list of its pieces is not there (${answer.status})`)
        return checked(await answer.text())
    }

    /** A login page is no list, and half a list is none either. */
    function checked(text) {
        let list
        try { list = JSON.parse(text) } catch { throw new Error("something else came instead of the list of its pieces, perhaps the login page of a network") }
        const file = `mind-${String(list?.name).replace(/[^\w.-]/g, "_")}`
        let at = 0
        const pieces = list?.pieces?.map((piece, i) => {
            const it = { ...piece, at, mark: `${file}.good.${i}.${piece.sha256}` }
            at += piece.size
            return it
        })
        if (!list?.name || !at || at !== list.size || !pieces.every(piece => piece.file && piece.size > 0 && /^[0-9a-f]{64}$/.test(piece.sha256))) throw new Error("the list of its pieces is wrong")
        return { text, file, size: at, pieces }
    }

    /** The pieces that are not on the phone, or not the right ones. */
    async function lacking(list) {
        const here = new Map((await shelf().list()).map(({ key, size }) => [key, size]))
        // The mark of a piece is worth nothing when the browser has emptied or cut the file.
        return list.pieces.filter(piece => !here.has(piece.mark) || !(here.get(list.file) >= piece.at + piece.size))
    }

    async function gather(list, url, onProgress) {
        for (let before = 0, still = 0; ; still++) {
            const lacks = sum(await lacking(list))
            if (!lacks) return
            const mine = await navigator.locks.request("mind", { ifAvailable: true }, async lock => lock && (await fetchPieces(list, url, onProgress), true))
            if (mine) return
            // Another page that is open does it already. This one only watches.
            if (lacks !== before) still = 0
            if (still > 30) throw plain(BUSY)
            before = lacks
            onProgress(list.size - lacks, list.size)
            await new Promise(done => setTimeout(done, 2000))
        }
    }

    async function fetchPieces(list, url, onProgress) {
        const lacks = await lacking(list)
        if (!lacks.length) return
        const box = shelf()
        const long = Math.min(list.size, Math.max(0, await box.getSize(list.file)))
        await makeRoom(list.size - long, list)
        // The marks of pieces that are cut or have changed go before the new ones come.
        const right = list.pieces.filter(piece => !lacks.includes(piece)).map(piece => piece.mark)
        for (const { key } of await box.list()) if (key.startsWith(`${list.file}.good.`) && !right.includes(key)) await box.delete(key)
        let come = list.size - sum(lacks), most = 0, last = 0
        const tell = more => {
            come += more
            most = Math.max(most, come)
            if (performance.now() - last < 100) return
            last = performance.now()
            onProgress(most, list.size)
        }
        const writer = await released(() => box.openWriter(list.file, long))
        let broken = null
        const hand = async () => {
            // One buffer for all pieces of this hand, so that the phone never holds more than a few of them.
            const desk = new Uint8Array(Math.max(...list.pieces.map(piece => piece.size)))
            try {
                for (let piece; !broken && (piece = lacks.shift());) {
                    await again(() => fetchPiece(new URL(piece.file, url), piece, desk, tell))
                    for (let from = 0; from < piece.size; from += 4e6) {
                        const block = desk.slice(from, Math.min(from + 4e6, piece.size))
                        await writer.write(piece.at + from, block)
                        free(block)
                    }
                    await box.write(piece.mark, new Blob([]).stream())
                }
            } catch (error) {
                broken ??= error
            } finally {
                free(desk)
            }
        }
        await Promise.all(Array.from({ length: HANDS }, hand))
        await writer.close().catch(() => {})
        if (broken) throw broken
    }

    /** One piece onto the desk. Nothing but the right piece passes. */
    async function fetchPiece(address, piece, desk, tell) {
        const off = new AbortController()
        let clock = 0
        let got = 0
        const patient = () => {
            clearTimeout(clock)
            clock = setTimeout(() => off.abort(new Error("the network went silent")), SILENCE)
        }
        try {
            patient()
            const answer = await fetch(address, { cache: "no-store", signal: off.signal })
            if (!answer.ok) throw new Error(`a piece of it is not there (${answer.status})`)
            const reader = answer.body.getReader()
            for (let it; !(it = await reader.read()).done;) {
                patient()
                if (got + it.value.length > piece.size) throw new Error("a piece of it is too long")
                desk.set(it.value, got)
                got += it.value.length
                tell(it.value.length)
            }
            if (got !== piece.size) throw new Error("a piece of it is too short")
            if (await digest(desk.subarray(0, got), "SHA-256") !== piece.sha256) throw new Error("a piece of it was damaged on the way")
        } catch (error) {
            off.abort()
            tell(-got)
            throw error
        } finally {
            clearTimeout(clock)
        }
    }

    /** After a reload the page from before may still have its hand on the file for a moment. */
    async function released(work) {
        for (let tries = 5; ; tries--) {
            try {
                return await work()
            } catch (error) {
                if (error?.name !== "NoModificationAllowedError" || !tries) throw error
                await new Promise(done => setTimeout(done, 2000))
            }
        }
    }

    function sum(pieces) {
        return pieces.reduce((all, piece) => all + piece.size, 0)
    }

    async function digest(data, way = "SHA-1") {
        const bytes = new Uint8Array(await crypto.subtle.digest(way, typeof data === "string" ? new TextEncoder().encode(data) : data))
        return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")
    }

    /** Gives big memory back at once. The browser alone may take its time. */
    function free(bytes) {
        if (bytes?.byteLength) bytes.buffer.transfer?.(0)
    }

    async function roomLeft() {
        const { quota = Infinity, usage = 0 } = await navigator.storage.estimate().catch(() => ({}))
        return Math.max(0, quota - usage)
    }

    async function makeRoom(need, list) {
        const left = await roomLeft()
        if (need <= left) return
        // No room for the old one and the new one together. The old one only goes when that is enough.
        const others = (await shelf().list()).filter(({ key }) => !belongs(key, list.file)).reduce((all, { size }) => all + size, 0)
        if (need > left + others) throw await noRoom(need, left + others)
        await tidy(list)
    }

    async function noRoom(need, left) {
        left ??= await roomLeft()
        // The browser sometimes promises more than the phone has.
        const why = left < need ? `this page may only keep ${Math.floor(left / 1e6)} MB more` : "the phone is full"
        return plain(`There is no room for the mind: it needs ${need > 0 ? `${Math.ceil(need / 1e6)} MB` : "some"} more, and ${why}. Delete something on the phone, then open this page again.`)
    }

    /** An error that already says it in words for her. */
    function plain(words) {
        return Object.assign(new Error(words), { plain: true })
    }

    async function unfetched(error, lacks = 0) {
        if (error?.plain) return error
        if (error?.name === "QuotaExceededError") return await noRoom(lacks)
        if (error?.name === "NoModificationAllowedError") return plain(BUSY)
        return plain(`The mind could not be fetched: ${said(error)}. Open the page again when the network is better.`)
    }

    /** Whether something on the shelf is this file, a mark of it, or what the engine notes about it. */
    function belongs(key, file) {
        return key.replace(/^(__metadata__)?(__partial__)?/, "").split(".good.")[0] === file
    }

    async function drop(file) {
        for (const { key } of await shelf().list()) if (belongs(key, file) && key !== file) await shelf().delete(key)
        // The engine that failed on it may still have its hand on it for a moment.
        await again(() => shelf().delete(file), 4)
    }

    /** Only one mind lives here. What belongs to another goes: its file, its list, and the sheets that it has read. */
    async function tidy({ file, list, listFile, isNew }) {
        for (const { key } of await shelf().list()) {
            if (!belongs(key, file) && !key.startsWith(`read-${file}-`) && key !== listFile) await shelf().delete(key)
        }
        // Kept only now that it has woken: without a network this is the list that counts.
        if (isNew) await shelf().write(listFile, new Blob([list.text]).stream())
    }

    // Which way he thinks

    // What this phone has shown of itself. When the browser refuses to keep it, only this page knows.
    let notes = {}
    // The way that a death of this page would be blamed on, and a lock by which another page can see that this one still lives.
    let trial = ""
    let proven = false
    let visited = ""
    const ME = `mind-${Math.random()}`
    navigator.locks?.request(ME, () => new Promise(() => {})).catch(() => {})

    function remember(more) {
        try {
            notes = { ...JSON.parse(localStorage.getItem(NOTES)), ...more }
            localStorage.setItem(NOTES, JSON.stringify(notes))
        } catch {
            notes = { ...notes, ...more }
        }
    }

    function watch(how) {
        trial = how
        remember({ trying: seen() ? how : "", who: ME, day: Date.now() / 864e5 })
    }

    /** Only a page that is looked at counts as died: the phone may close one in the background for its own reasons. */
    function seen() {
        return !document.hidden
    }
    document.addEventListener("visibilitychange", () => trial && watch(trial))
    window.addEventListener("pageshow", () => trial && watch(trial))
    window.addEventListener("pagehide", () => trial && remember({ trying: "" }))

    /** He has thought once on this way, so it is a good one. The graphics chip stays watched, because it can still fail later. */
    function proved() {
        if (proven) return
        proven = true
        remember({ rests: { ...notes.rests, [Mind.how]: undefined } })
        if (Mind.how === "cpu") watch("")
    }

    /** The graphics chip first. A way on which the page died the last time is not tried again at once. */
    async function ways() {
        const about = `${model.file} ${navigator.userAgent}`
        remember({})
        // Another model or another browser: all is open again, except what the page has just died of.
        if (notes.about !== about) notes = { ...notes, about, visit: 0, rests: {} }
        const alive = (await navigator.locks?.query().catch(() => null))?.held.some(lock => lock.name === notes.who)
        if (notes.trying && !alive) rest(notes.trying, "the page died of it")
        remember({ ...notes, trying: "", visit: notes.visit + (visited === about ? 0 : 1) })
        visited = about
        const graphics = await navigator.gpu?.requestAdapter().catch(() => null)
        const open = (graphics?.features.has("shader-f16") ? ["gpu", "cpu"] : ["cpu"]).filter(rested)
        if (open.length) return open
        // Said once. Who then tries again gets another try.
        remember({ rests: { ...notes.rests, cpu: undefined } })
        throw plain("This phone closed the page whenever the mind woke up: it has too little free memory. Close other pages and apps, then try again.")
    }

    function rest(how, why) {
        remember({ rests: { ...notes.rests, [how]: { why, times: (notes.rests?.[how]?.times ?? 0) + 1, visit: notes.visit, day: notes.day } } })
    }

    function rested(how) {
        const it = notes.rests?.[how]
        if (!it) return true
        const visits = notes.visit - it.visit
        const long = 2 ** (it.times - 1)
        // Never on the very next visit, however many days later that is: two deaths in a row look like a broken page.
        if (visits > 1 && (how === "cpu" || visits > REST.visits * long || Date.now() / 864e5 - it.day > REST.days * long)) return true
        blame(how, `${it.why} before`)
        return false
    }

    async function wake(open) {
        // Too slow or too little memory: that is not the fault of the file, and a new one would not help.
        let blameless = false
        for (const how of open) {
            proven = false
            watch(how)
            try {
                await engine.exit()
                onGraphics = false
                head = emptyHead()
                const file = await engine.cacheManager.open(model.file)
                if (!file) throw new Error("the browser has thrown it away")
                await inTime(engine.loadModel([file], settings(how)))
                quiet = manner()
                if (how === "gpu" && !onGraphics) throw new Error("the engine cannot use this graphics chip")
                if ((how === "gpu" || !model.list) && !await inTime(sane())) throw new Error("it writes nonsense")
                Mind.how = how
                Mind.ready = true
                return
            } catch (error) {
                blame(how, said(error))
                blameless ||= error === stuck || /out of memory|\bOOM\b/i.test(said(error))
                // She should not wait so long on every visit.
                if (how === "gpu" && error === stuck) rest(how, said(error))
                watch("")
            }
        }
        await engine.exit()
        throw Object.assign(plain(`This phone cannot carry the mind (${Mind.why}).`), { blameless })
    }

    function blame(how, what) {
        Mind.why += `${Mind.why && "; "}${how}: ${what}`
    }

    function settings(how) {
        const bite = how === "cpu" ? BITE : 256
        return {
            n_gpu_layers: how === "cpu" ? 0 : 99999,
            n_ctx: context,
            n_parallel: 1,
            n_batch: bite,
            n_ubatch: bite,
            n_ctx_checkpoints: MARKS,
            cache_idle_slots: false,
        }
    }

    /** How this model wants its turns written. */
    function manner() {
        const form = engine.getChatTemplate() ?? ""
        if (!form.includes("<|im_start|>")) throw new Error("this model takes turns in a way that mind.js does not know")
        // Models that may think aloud first are told that they already have.
        return form.includes("enable_thinking") ? "<think>\n\n</think>\n\n" : ""
    }

    /**
     * Some graphics chips calculate wrongly without a word, and a file without a list may be damaged. Whoever was taught this game
     * is sure of the first; a model as it was published can go on with the second, which ours have forgotten.
     */
    async function sane() {
        for (const [prompt, sure] of [
            ["<|im_start|>user\nball: a red ball, light\nbucket: a tin bucket, light\nhands: nothing\n\nTolani: bring me the ball<|im_end|>\n<|im_start|>assistant\nWANT: the ball\nDO:", "bring ball to tolani"],
            ["the cat, the dog, the cat, the dog, the cat, the", "dog"],
        ]) {
            const answer = await engine.createCompletion({ prompt, max_tokens: 6, temperature: 0 })
            if (answer.choices[0].text.includes(sure)) return true
        }
        return false
    }

    const stuck = new Error("it got stuck")
    function inTime(work) {
        let clock
        let left = PATIENCE
        // Counted second by second: a phone that was put away in between has not used any up.
        const late = new Promise((_, fail) => { clock = setInterval(() => --left || fail(stuck), 1000) })
        return Promise.race([work, late]).finally(() => clearInterval(clock))
    }

    // Reading the part that never changes

    function prepare(system, onProgress) {
        ahead?.off.abort()
        const work = line.then(() => carried(() => read(system, onProgress ?? (() => {}))))
        line = work.catch(() => {})
        return work
    }

    /** What was read is kept on the phone, so that the next visit does not have to read it again. */
    async function read(system, onProgress) {
        awake()
        const began = performance.now()
        const text = `<|im_start|>system\n${system}<|im_end|>\n`
        const name = `read-${model.file}-${await digest([ENGINE, model.id, Mind.how, context, MARKS, text].join("\n"))}`
        const tokens = await engine.tokenize(text, { addSpecial: true })
        const mine = { tokens, name, state: null }
        head = emptyHead()
        let bytes = await restore(mine)
        const again = !bytes
        if (again) {
            const onData = chunk => { if (chunk.prompt_progress) onProgress(chunk.prompt_progress.processed, tokens.length) }
            await engine.createCompletion({ prompt: tokens, max_tokens: 0, cache_prompt: false, stream: true, return_progress: true, onData })
            const state = await engine.saveSlotState()
            bytes = state.length
            try {
                const store = engine.cacheManager
                await store.write(name, new Blob([state]).stream(), { etag: "", originalSize: bytes, originalURL: "" })
                free(state)
                const sheets = (await store.list()).filter(file => file.name.startsWith("read-"))
                if (sheets.length > SHEETS_KEPT) await store.deleteMany(file => file.name.startsWith("read-") && file.name !== name)
            } catch {
                // No room on the phone. Then this page keeps it.
                if (state.length) mine.state = state
            }
        }
        sheet = mine
        talk = newTalk()
        head = { sheet, last: null, steps: 0 }
        ahead = null
        Mind.took = { read: tokens.length, readMs: performance.now() - began, again, stateBytes: bytes }
    }

    /** Puts a sheet that was read before back into the engine's head. Says how big it was, or 0 when that did not work. */
    async function restore({ tokens, name, state }) {
        const kept = state ?? await shelf().read(name).then(file => file?.arrayBuffer()).then(data => data && new Uint8Array(data)).catch(() => null)
        if (!kept?.length) return 0
        const size = kept.length
        const count = await engine.restoreSlotState(kept).catch(() => 0)
        if (kept !== state) free(kept)
        return count === tokens.length ? size : 0
    }

    /**
     * Before something new is read: does it go on after what came last, or does it begin behind the sheet again? The engine goes back
     * there by itself, without a copy of all it has read. Only when it may have lost the way, the sheet is put into its head again.
     */
    async function turnTo(last, next) {
        const back = !last || head.last !== last
        if (sheet.name && (head.sheet !== sheet || back && (head.steps > STEPS || !goesBack))) {
            await restore(sheet)
            head = { sheet, last: null, steps: 0 }
        }
        head = { sheet, last: next, steps: back ? 1 : head.steps + 1, scene: head.scene }
        return back
    }

    function look(text) {
        ahead?.off.abort()
        const mine = ahead = { text, begun: false, off: new AbortController() }
        line = line.then(async () => {
            mine.off.signal.throwIfAborted()
            awake()
            await turnTo(null, mine)
            // What he sees, up to the first empty line, is read as a thing of its own, so that the engine marks its end. When only
            // what he remembers has changed, he goes back to there and not to the sheet: that is less than half as much to read.
            const scene = text.split("\n\n", 1)[0]
            if (goesBack && scene !== text && head.scene !== scene) {
                head.scene = ""
                await readOn(scene, mine)
                head.scene = scene
            }
            mine.begun = true
            await readOn(text, mine)
        }).catch(() => {})
    }

    async function readOn(text, mine) {
        await engine.createCompletion({ prompt: [...sheet.tokens, `<|im_start|>user\n${harmless(text)}`], max_tokens: 0, cache_prompt: true, stream: true, onData() {}, abortSignal: mine.off.signal })
    }

    /** Nobody may end the turn from inside it. */
    function harmless(text) {
        return text.replaceAll("<|", "< |")
    }

    // Thinking

    function awake() {
        if (!Mind.ready) throw new Error("the mind is not awake yet")
    }

    function ask(text, grammar, temperature, minP, onDone, onText, drafts) {
        const thought = { talk, text, grammar, temperature, minP, onDone, onText: onText ?? (() => {}), drafts: drafts || 1, sure: 0, off: new AbortController(), written: "" }
        thoughts.add(thought)
        if (ahead && !text.startsWith(ahead.text)) ahead.off.abort()
        line = line.then(() => thoughts.has(thought) && (thinking = answer(thought)))
    }

    async function answer(thought) {
        let trouble = ""
        try {
            await think(thought)
            proved()
        } catch (error) {
            trouble = thought.off.signal.aborted ? "stopped" : said(error)
        }
        end(thought, trouble)
    }

    function end(thought, trouble) {
        if (!thoughts.delete(thought)) return
        try {
            thought.onDone(thought.written, trouble)
        } catch (error) {
            console.error("mind:", error)
        }
    }

    function fresh() {
        talk = newTalk()
    }

    function stop() {
        const all = [...thoughts]
        for (const thought of all) thought.off.abort()
        // Those that have not begun wait for the one before them, but not until a whole sheet is read.
        thinking.then(() => all.forEach(thought => end(thought, "stopped")))
    }

    async function think(thought) {
        thought.off.signal.throwIfAborted()
        awake()
        const rules = parts.toGBNF(thought.grammar)
        const before = thought.talk.said
        const known = before.length === 0 && ahead?.begun && thought.text.startsWith(ahead.text) ? ahead : null
        // The whole turn in one piece, also when its beginning was read ahead: cut in two, it would fall into other tokens, and he
        // would think something else. The engine finds by itself how much of it he knows.
        const asked = [`<|im_start|>user\n${harmless(thought.text)}<|im_end|>\n<|im_start|>assistant\n${quiet}`]
        const last = known ?? (before.length ? thought.talk : null)
        const turns = [...before, ...asked]
        const began = performance.now()
        let tokens = await carried(() => write(thought, turns, rules, last))
        let best = { written: thought.written, sure: thought.sure }
        for (let made = 1; made < thought.drafts && (performance.now() - began) * (made + 1) / made < HASTE; made++) {
            const others = await carried(() => write(thought, turns, rules, thought.talk))
            if (thought.sure > best.sure) [tokens, best] = [others, { written: thought.written, sure: thought.sure }]
        }
        thought.written = best.written
        thought.talk.said = [...before, ...asked, ...tokens, "<|im_end|>\n"]
    }

    /** The graphics chip can be taken away in the middle of the game. Then the processor does this work, from its beginning. */
    async function carried(work) {
        try {
            return await work()
        } catch (error) {
            const alive = engine?.isModelLoaded() && await engine.tokenize("a").then(() => true, () => false)
            // Not ready: another load() has begun, or none has ended.
            if (alive || !Mind.ready) throw error
            blame(Mind.how, said(error))
            Mind.ready = false
            await wake(["cpu"])
            return await work()
        }
    }

    async function write(thought, turns, rules, before) {
        const began = performance.now()
        let first = 0
        thought.written = ""
        const back = await turnTo(before, thought.talk)
        const swapped = performance.now() - began
        const tokens = []
        const sure = []
        let last = null
        await engine.createCompletion({
            prompt: [...sheet.tokens, ...turns],
            grammar: rules,
            temperature: thought.temperature,
            min_p: thought.minP,
            top_k: 40,
            samplers: ["top_k", "min_p", "temperature"],
            max_tokens: LONGEST,
            cache_prompt: true,
            ...(thought.drafts > 1 && { logprobs: 1 }),
            // Only so do the numbers of the tokens come back, and with them he need not read his own words again.
            verbose: true,
            stream: true,
            abortSignal: thought.off.signal,
            onData(chunk) {
                last = chunk
                const piece = chunk.choices?.[0]?.text ?? ""
                const inside = chunk.__verbose
                if (inside && !inside.stop) tokens.push(...inside.tokens)
                for (const one of chunk.choices?.[0]?.logprobs?.content ?? []) sure.push(one.logprob)
                if (piece === "" || inside?.stop) return
                first ||= performance.now() - began
                thought.written += piece
                thought.onText(thought.written)
            },
        })
        // How likely he found his own words, in the middle.
        thought.sure = sure.length ? sure.reduce((a, b) => a + b, 0) / sure.length : -Infinity
        const t = last?.timings ?? {}
        // It has read the sheet again, so it cannot go back.
        if (back && t.cache_n < sheet.tokens.length - 2 * BITE) goesBack = false
        Mind.took = { firstMs: first, allMs: performance.now() - began, swapMs: swapped, cached: t.cache_n, read: t.prompt_n, readMs: t.prompt_ms, wrote: t.predicted_n, writeMs: t.predicted_ms, ...(thought.drafts > 1 && { sure: thought.sure.toFixed(2), said: thought.written }) }
        if (last?.choices?.[0]?.finish_reason === "length") throw new Error("he was cut off: that was longer than he can keep in his head")
        return tokens.filter(token => !engine.isTokenEOG(token))
    }

    function said(error) {
        return String(error?.message ?? error)
    }
})()
