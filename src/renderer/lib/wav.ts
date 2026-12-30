/** 16-bit stereo WAV, turned down only if the sum would clip. */
export function encodeWav(left: Float32Array, right: Float32Array, rate: number): Blob {
  let peak = 1;
  for (let i = 0; i < left.length; i++) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  const gain = 32767 / peak;
  const samples = new Int16Array(left.length * 2);
  for (let i = 0; i < left.length; i++) {
    samples[2 * i] = Math.round(left[i] * gain);
    samples[2 * i + 1] = Math.round(right[i] * gain);
  }

  const header = new DataView(new ArrayBuffer(44));
  const tag = (at: number, s: string): void => {
    for (let i = 0; i < 4; i++) header.setUint8(at + i, s.charCodeAt(i));
  };
  tag(0, "RIFF");
  header.setUint32(4, 36 + samples.byteLength, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 2, true); // channels
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 4, true); // bytes per second
  header.setUint16(32, 4, true); // bytes per frame
  header.setUint16(34, 16, true); // bits per sample
  tag(36, "data");
  header.setUint32(40, samples.byteLength, true);
  return new Blob([header, samples]);
}
