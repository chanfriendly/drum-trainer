/**
 * Fourier transform of two real channels at once: left goes in as the real part, right as
 * the imaginary. Anything done alike to bins k and n - k then happens to both channels, so
 * the stereo picture can't drift apart.
 *
 * The one in alignment.ts stays separate on purpose: its rounding is baked into sync's
 * measured results.
 */
export class StereoFft {
  readonly re: Float64Array;
  readonly im: Float64Array;
  /** Hann: with frames a quarter apart, going in and out through it adds up to 1.5. */
  readonly window: Float64Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly reversed: Uint32Array;

  constructor(readonly size: number) {
    const angle = (i: number): number => (2 * Math.PI * i) / size;
    this.re = new Float64Array(size);
    this.im = new Float64Array(size);
    this.window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(angle(i)));
    this.cos = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos(angle(i)));
    this.sin = Float64Array.from({ length: size / 2 }, (_, i) => -Math.sin(angle(i)));
    this.reversed = new Uint32Array(size);
    for (let i = 1; i < size; i++) {
      this.reversed[i] = (this.reversed[i >> 1] >> 1) | (i & 1 ? size / 2 : 0);
    }
  }

  /** Load `size` windowed samples from `at` on, silence beyond the ends, and transform. */
  read([left, right]: Float32Array[], at: number): void {
    const { re, im, window, size } = this;
    for (let i = 0; i < size; i++) {
      const s = at + i;
      const inside = s >= 0 && s < left.length;
      re[i] = inside ? left[s] * window[i] : 0;
      im[i] = inside ? right[s] * window[i] : 0;
    }
    this.transform(re, im);
  }

  /** Transform back and add the result, windowed again, to `out` from `at` on. */
  addTo([left, right]: Float32Array[], at: number, gain: number): void {
    const { re, im, window, size } = this;
    this.transform(im, re);
    const from = Math.max(0, -at);
    const to = Math.min(size, left.length - at);
    for (let i = from; i < to; i++) {
      const g = (window[i] * gain) / size;
      left[at + i] += re[i] * g;
      right[at + i] += im[i] * g;
    }
  }

  /** Both channels' power at bin k. */
  power(k: number): number {
    const { re, im, size } = this;
    const m = (size - k) & (size - 1);
    return re[k] * re[k] + im[k] * im[k] + re[m] * re[m] + im[m] * im[m];
  }

  /** Turn bin k's phase by the angle with this cosine and sine. Not for the two end bins. */
  turn(k: number, c: number, s: number): void {
    const { re, im, size } = this;
    const m = size - k;
    const a = re[k];
    const b = im[k];
    const d = re[m];
    const e = im[m];
    re[k] = a * c - b * s;
    im[k] = a * s + b * c;
    re[m] = d * c + e * s;
    im[m] = e * c - d * s;
  }

  /**
   * In place. With the parts swapped it is the inverse, times `size`.
   * Plain variables, no `[a, b] = [b, a]`: a loop runs this 200 million steps.
   */
  private transform(re: Float64Array, im: Float64Array): void {
    const { size, cos, sin, reversed } = this;
    for (let i = 0; i < size; i++) {
      const j = reversed[i];
      if (i >= j) continue;
      const a = re[i];
      const b = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = a;
      im[j] = b;
    }
    // The first two rounds only add and swap.
    for (let i = 0; i < size; i += 4) {
      const a = re[i] + re[i + 1];
      const b = im[i] + im[i + 1];
      const c = re[i] - re[i + 1];
      const d = im[i] - im[i + 1];
      const e = re[i + 2] + re[i + 3];
      const f = im[i + 2] + im[i + 3];
      const g = re[i + 2] - re[i + 3];
      const h = im[i + 2] - im[i + 3];
      re[i] = a + e;
      im[i] = b + f;
      re[i + 1] = c + h;
      im[i + 1] = d - g;
      re[i + 2] = a - e;
      im[i + 2] = b - f;
      re[i + 3] = c - h;
      im[i + 3] = d + g;
    }
    for (let half = 4; half < size; half *= 2) {
      const step = size / 2 / half;
      for (let i = 0; i < size; i += 2 * half) {
        for (let p = i, w = 0; p < i + half; p++, w += step) {
          const q = p + half;
          const a = re[q] * cos[w] - im[q] * sin[w];
          const b = re[q] * sin[w] + im[q] * cos[w];
          re[q] = re[p] - a;
          im[q] = im[p] - b;
          re[p] += a;
          im[p] += b;
        }
      }
    }
  }
}
