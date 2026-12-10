// Capture continuously on the audio rendering thread, independent of HTTP requests.
class PCMRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(Math.round(sampleRate * 4));
    this.position = 0;
    this.enabled = true;
    this.port.onmessage = event => {
      if (event.data === 'stop') {
        this.enabled = false;
        if (this.position) this.emit(this.buffer.slice(0, this.position));
        this.port.postMessage({type: 'stopped'});
      }
    };
  }
  emit(pcm) { this.port.postMessage({type: 'audio', pcm}, [pcm.buffer]); }
  process(inputs, outputs) {
    // Output remains silent, preventing microphone feedback through speakers.
    if (!this.enabled) return true;
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const count = channels[0].length;
    for (let i = 0; i < count; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] / channels.length;
      this.buffer[this.position++] = sample;
      if (this.position === this.buffer.length) {
        this.emit(this.buffer);
        this.buffer = new Float32Array(Math.round(sampleRate * 4));
        this.position = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-recorder', PCMRecorder);

