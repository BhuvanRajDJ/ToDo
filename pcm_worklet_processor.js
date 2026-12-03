/**
 * Static AudioWorkletProcessor that batches microphone Float32 samples into
 * transferable Int16 PCM ArrayBuffers for Gemini Live audio streaming.
 */
class AuroraPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = 2048;
    this._buffer = new Float32Array(this._chunkSize);
    this._writeIndex = 0;
  }

  _flushBuffer() {
    const pcm16 = new Int16Array(this._writeIndex);
    for (let i = 0; i < this._writeIndex; i++) {
      const s = Math.max(-1, Math.min(1, this._buffer[i]));
      pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    this._writeIndex = 0;
    this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
  }

  process(inputs) {
    const input = inputs && inputs[0];
    const channelData = input && input[0];
    if (!channelData || channelData.length === 0) {
      return true;
    }

    let readIndex = 0;
    while (readIndex < channelData.length) {
      const remaining = this._chunkSize - this._writeIndex;
      const toCopy = Math.min(remaining, channelData.length - readIndex);
      this._buffer.set(channelData.subarray(readIndex, readIndex + toCopy), this._writeIndex);
      this._writeIndex += toCopy;
      readIndex += toCopy;

      if (this._writeIndex >= this._chunkSize) {
        this._flushBuffer();
      }
    }

    return true;
  }
}

registerProcessor("aurora-pcm-processor", AuroraPcmProcessor);
