'use strict';

class EcouterPcmFramer extends AudioWorkletProcessor {
  constructor(options = {}) {
    super();
    const requestedRate = Number(options.processorOptions?.targetSampleRate) || 16000;
    const requestedDuration = Number(options.processorOptions?.frameDurationMs) || 20;
    this.targetSampleRate = Math.max(8000, Math.min(48000, requestedRate));
    this.frameDurationMs = Math.max(20, Math.min(40, requestedDuration));
    this.frameSamples = Math.round(this.targetSampleRate * this.frameDurationMs / 1000);
    this.sourceSamplesPerTargetSample = sampleRate / this.targetSampleRate;
    this.pending = new Float32Array(0);
    this.readPosition = 0;
    this.outputFrame = new Float32Array(this.frameSamples);
    this.outputOffset = 0;
    this.outputSampleCounter = 0;
    this.captureStartContextTime = null;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event.data?.type === 'stop') this.active = false;
    };
  }

  appendInput(input) {
    const channelCount = input.length;
    if (!channelCount || !input[0]?.length) return;
    const frameLength = input[0].length;
    const mono = new Float32Array(frameLength);
    for (let channelIndex = 0; channelIndex < channelCount; channelIndex += 1) {
      const channel = input[channelIndex];
      for (let index = 0; index < frameLength; index += 1) {
        mono[index] += channel[index] / channelCount;
      }
    }
    const combined = new Float32Array(this.pending.length + mono.length);
    combined.set(this.pending);
    combined.set(mono, this.pending.length);
    this.pending = combined;
  }

  emitFrame() {
    const samples = this.outputFrame;
    let energy = 0;
    let peak = 0;
    for (let index = 0; index < samples.length; index += 1) {
      const value = samples[index];
      energy += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    const startSample = this.outputSampleCounter;
    const endSample = startSample + samples.length;
    const startContextTime = this.captureStartContextTime
      + startSample / this.targetSampleRate;
    const endContextTime = this.captureStartContextTime
      + endSample / this.targetSampleRate;
    this.port.postMessage({
      type: 'pcm-frame',
      samples,
      sampleRate: this.targetSampleRate,
      startSample,
      endSample,
      startContextTime,
      endContextTime,
      rms: Math.sqrt(energy / samples.length),
      peak,
    }, [samples.buffer]);
    this.outputSampleCounter = endSample;
    this.outputFrame = new Float32Array(this.frameSamples);
    this.outputOffset = 0;
  }

  resample() {
    while (this.readPosition + 1 < this.pending.length) {
      const leftIndex = Math.floor(this.readPosition);
      const fraction = this.readPosition - leftIndex;
      const left = this.pending[leftIndex];
      const right = this.pending[leftIndex + 1];
      this.outputFrame[this.outputOffset] = left + (right - left) * fraction;
      this.outputOffset += 1;
      this.readPosition += this.sourceSamplesPerTargetSample;
      if (this.outputOffset === this.outputFrame.length) this.emitFrame();
    }
    // Keep one source sample as interpolation history. `readPosition` can step
    // beyond the end of a 128-sample render quantum when downsampling; slicing
    // the whole quantum in that case would silently lose one input sample per
    // callback and make the PCM sample clock drift away from AudioContext time.
    const consumed = Math.min(
      Math.floor(this.readPosition),
      Math.max(0, this.pending.length - 1),
    );
    if (consumed > 0) {
      this.pending = this.pending.slice(consumed);
      this.readPosition -= consumed;
    }
  }

  process(inputs) {
    if (!this.active) return false;
    if (this.captureStartContextTime === null) {
      this.captureStartContextTime = currentFrame / sampleRate;
    }
    this.appendInput(inputs[0] || []);
    this.resample();
    return true;
  }
}

registerProcessor('ecouter-pcm-framer', EcouterPcmFramer);
