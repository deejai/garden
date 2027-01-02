// What makes a voice small, frail and nervous without making it a machine. The sound is played a little faster, like a record,
// which lifts the voice and the size of the throat together and needs no stretching. The speed itself is never quite steady: it
// wanders slowly, and now and then it shivers, each time at another pace. A shiver of one fixed pace is what sounded robotic.
const TAPS = 16;
const STEPS = 256;
const TABLE = table();

export class Bend {
    /** person: rate (1.2 is a fifth faster and higher), wander and shiver in semitones */
    constructor(from, to, { rate = 1, wander = 0, shiver = 0 }, random = Math.random) {
        Object.assign(this, { step: rate * from / to, tick: Math.round(to / 100), wander, shiver });
        this.slow = drift(1.1, random);
        this.pace = drift(1.6, random);
        this.fear = drift(1.2, random);
        this.turn = 0;
        this.now = this.next = 0;
        this.made = 0;
        this.at = TAPS / 2;
        this.kept = new Float32Array(TAPS);
    }

    /** The next piece of sound in, as much bent sound out as it is good for. */
    push(sound) {
        const all = new Float32Array(this.kept.length + sound.length);
        all.set(this.kept);
        all.set(sound, this.kept.length);
        const out = new Float32Array(Math.ceil(all.length / this.step * 1.3) + 1);
        const end = all.length - TAPS / 2;
        let count = 0;
        while (this.at < end) {
            const whole = Math.floor(this.at);
            const row = Math.round((this.at - whole) * STEPS) * TAPS;
            let sum = 0;
            for (let i = 0; i < TAPS; i++) sum += all[whole - TAPS / 2 + 1 + i] * TABLE[row + i];
            out[count++] = sum;
            this.at += this.step * this.speed();
        }
        const used = Math.max(0, Math.floor(this.at) - TAPS / 2);
        this.kept = all.slice(used);
        this.at -= used;
        return out.slice(0, count);
    }

    speed() {
        const part = this.made++ % this.tick;
        if (part === 0) {
            this.now = this.next;
            this.turn += 2 * Math.PI * (6 + 1.8 * this.pace()) / 100;
            const fear = Math.max(0, .3 + .6 * this.fear());
            this.next = this.wander * this.slow() + this.shiver * fear * Math.sin(this.turn);
        }
        return 2 ** ((this.now + (this.next - this.now) * part / this.tick) / 12);
    }
}

/** A number that wanders around 0, about 1 wide, at most so many times a second. Asked 100 times a second. */
function drift(often, random) {
    const keep = Math.exp(-2 * Math.PI * often / 100);
    const width = Math.sqrt((1 - keep) * (1 + keep ** 2) / (1 + keep) ** 3);
    let a = 0, b = 0;
    const step = () => {
        a = keep * a + (1 - keep) * (random() + random() + random() - 1.5) * 2;
        b = keep * b + (1 - keep) * a;
        return b / width;
    };
    for (let i = 0; i < 300; i++) step();
    return step;
}

/** A windowed sinc: the way to read between two samples without adding a hiss. */
function table() {
    const rows = new Float32Array((STEPS + 1) * TAPS);
    for (let s = 0; s <= STEPS; s++) {
        let sum = 0;
        for (let i = 0; i < TAPS; i++) {
            const x = i - TAPS / 2 + 1 - s / STEPS;
            const window = .5 + .5 * Math.cos(Math.PI * Math.max(-1, Math.min(1, x / (TAPS / 2))));
            sum += rows[s * TAPS + i] = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * window;
        }
        for (let i = 0; i < TAPS; i++) rows[s * TAPS + i] /= sum;
    }
    return rows;
}
