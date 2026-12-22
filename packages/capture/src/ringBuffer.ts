/**
 * Fixed-capacity circular buffer for mono PCM16 samples.
 * Oldest samples are overwritten when capacity is exceeded.
 */
export class PcmRingBuffer {
  private readonly buf: Int16Array;
  private writeIndex = 0;
  private count = 0;
  private _totalWritten = 0;
  private _droppedSamples = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`Ring buffer capacity must be a positive integer, got ${capacity}`);
    }
    this.buf = new Int16Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  get totalWritten(): number {
    return this._totalWritten;
  }

  get droppedSamples(): number {
    return this._droppedSamples;
  }

  write(samples: Int16Array): void {
    const n = samples.length;
    if (n === 0) return;

    this._totalWritten += n;

    if (n >= this.capacity) {
      // Only the final capacity samples fit; everything previously stored plus
      // the skipped prefix of samples is dropped.
      this._droppedSamples += this.count + (n - this.capacity);
      this.buf.set(samples.subarray(n - this.capacity), 0);
      this.writeIndex = 0;
      this.count = this.capacity;
      return;
    }

    const overflow = this.count + n - this.capacity;
    if (overflow > 0) {
      this._droppedSamples += overflow;
    }

    const firstPart = Math.min(n, this.capacity - this.writeIndex);
    this.buf.set(samples.subarray(0, firstPart), this.writeIndex);
    const remaining = n - firstPart;
    if (remaining > 0) {
      this.buf.set(samples.subarray(firstPart), 0);
    }

    this.writeIndex = (this.writeIndex + n) % this.capacity;
    this.count = Math.min(this.capacity, this.count + n);
  }

  /**
   * Read up to maxSamples of the most recent samples in chronological order.
   */
  readRecent(maxSamples = this.count): Int16Array {
    const toRead = Math.max(0, Math.min(maxSamples, this.count));
    if (toRead === 0) return new Int16Array(0);

    const out = new Int16Array(toRead);
    const start = (this.writeIndex - toRead + this.capacity) % this.capacity;
    const firstPart = Math.min(toRead, this.capacity - start);
    out.set(this.buf.subarray(start, start + firstPart), 0);
    const remaining = toRead - firstPart;
    if (remaining > 0) {
      out.set(this.buf.subarray(0, remaining), firstPart);
    }
    return out;
  }

  /** Read all buffered samples in chronological order and clear the buffer. */
  drain(): Int16Array {
    const out = this.readRecent(this.count);
    this.clear();
    return out;
  }

  clear(): void {
    this.writeIndex = 0;
    this.count = 0;
  }
}
