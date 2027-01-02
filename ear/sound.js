// What a speech model wants to see of a sound: 80 bands of pitch, 100 times a second, the way Kaldi makes them.
const RATE = 16000;
const LONG = 400;
const STEP = 160;
const SIZE = 512;
const BANDS = 80;
const window_shape = Float64Array.from({ length: LONG }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (LONG - 1))) ** 0.85);
const turn_cos = Float64Array.from({ length: SIZE / 2 }, (_, i) => Math.cos(2 * Math.PI * i / SIZE));
const turn_sin = Float64Array.from({ length: SIZE / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / SIZE));
const bands = triangles();


export function picture(samples) {
    const count = Math.floor((samples.length + STEP / 2) / STEP);
    const data = new Float32Array(count * BANDS);
    const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
    for (let f = 0; f < count; f++) {
        const from = STEP * f + STEP / 2 - LONG / 2;
        re.fill(0);
        im.fill(0);
        let mean = 0;
        for (let i = 0; i < LONG; i++) {
            // Past the ends the sound is mirrored.
            let at = from + i;
            while (at < 0 || at >= samples.length)
                at = at < 0 ? -at - 1 : 2 * samples.length - 1 - at;
            re[i] = samples[at];
            mean += re[i] / LONG;
        }
        for (let i = LONG - 1; i >= 0; i--)
            re[i] = (re[i] - mean - 0.97 * (re[Math.max(i - 1, 0)] - mean)) * window_shape[i];
        spectrum(re, im);
        for (let b = 0; b < BANDS; b++) {
            let sum = 0;
            for (const [bin, weight] of bands[b])
                sum += weight * (re[bin] ** 2 + im[bin] ** 2);
            data[f * BANDS + b] = Math.log(Math.max(sum, 1.1920929e-7));
        }
    }
    return { data, count };
}


// A whisper and a shout reach the models equally loud. `loudest` is how loud it really was, over its loudest quarter of a second.
export function evened(samples) {
    let loudest = 0, peak = 0;
    for (let at = 0; at + 512 <= samples.length; at += 512) {
        peak = Math.max(peak, power(samples.subarray(at, at + 512)));
        loudest = Math.max(loudest, power(samples.subarray(at, at + 4096)));
    }
    const gain = Math.min(0.12 / Math.max(peak, 1e-6), 60);
    return { even: samples.map(s => Math.max(-1, Math.min(1, s * gain))), loudest };
}


// Down to 16000 a second from whatever the microphone gives, usually 48000 or 44100, without the high tones folding back.
export function slowed(samples, rate) {
    if (rate === RATE)
        return samples;
    const ratio = rate / RATE, reach = 16 * Math.max(ratio, 1), cut = 0.92 / Math.max(ratio, 1);
    const out = new Float32Array(Math.floor(samples.length / ratio));
    for (let i = 0; i < out.length; i++) {
        const middle = i * ratio;
        let sum = 0, all = 0;
        for (let at = Math.max(0, Math.ceil(middle - reach)); at <= Math.min(samples.length - 1, middle + reach); at++) {
            const x = (at - middle) * cut;
            const weight = (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * (0.5 + 0.5 * Math.cos(Math.PI * (at - middle) / reach));
            sum += samples[at] * weight;
            all += weight;
        }
        out[i] = sum / all;
    }
    return out;
}


function power(samples) {
    let sum = 0;
    for (const s of samples)
        sum += s * s;
    return Math.sqrt(sum / Math.max(samples.length, 1));
}


function triangles() {
    const mel = hz => 1127 * Math.log(1 + hz / 700);
    const low = mel(20), step = (mel(RATE / 2 - 400) - low) / (BANDS + 1);
    return Array.from({ length: BANDS }, (_, b) => {
        const some = [];
        for (let bin = 0; bin < SIZE / 2; bin++) {
            const x = (mel(bin * RATE / SIZE) - low) / step - b;
            if (x > 0 && x < 2)
                some.push([bin, x <= 1 ? x : 2 - x]);
        }
        return some;
    });
}


function spectrum(re, im) {
    for (let i = 1, j = 0; i < SIZE; i++) {
        let bit = SIZE >> 1;
        for (; j & bit; bit >>= 1)
            j ^= bit;
        j ^= bit;
        if (i < j)
            [re[i], re[j]] = [re[j], re[i]];
    }
    for (let half = 1; half < SIZE; half *= 2)
        for (let start = 0; start < SIZE; start += 2 * half)
            for (let k = 0; k < half; k++) {
                const c = turn_cos[k * SIZE / 2 / half], s = turn_sin[k * SIZE / 2 / half], a = start + k, b = a + half;
                const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
                re[b] = re[a] - x;
                im[b] = im[a] - y;
                re[a] += x;
                im[a] += y;
            }
}
