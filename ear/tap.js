// Sits on the microphone in the sound thread and hands on what comes by, about 20 times a second.
class Tap extends AudioWorkletProcessor {
    constructor() {
        super();
        this.held = new Float32Array(2048);
        this.count = 0;
        this.port.onmessage = () => this.give(true);
    }

    give(last) {
        this.port.postMessage({ sound: this.held.slice(0, this.count), last });
        this.count = 0;
    }

    process(inputs) {
        const sound = inputs[0][0];
        if (sound) {
            if (this.count + sound.length > this.held.length)
                this.give(false);
            this.held.set(sound, this.count);
            this.count += sound.length;
        }
        return true;
    }
}

registerProcessor("tap", Tap);
