// Phone audio is 8 kHz mu-law. Gemini Live takes 16 kHz PCM16 and returns 24 kHz PCM16, little-endian.

const DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const magnitude = (((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 7);
  DECODE[i] = u & 0x80 ? 0x84 - magnitude : magnitude - 0x84;
}

export function mulawEncode(sample: number): number {
  let s = Math.max(-32635, Math.min(32635, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  s = Math.abs(s) + 0x84;
  const exponent = 31 - Math.clz32(s) - 7;
  return ~(sign | (exponent << 4) | ((s >> (exponent + 3)) & 0x0f)) & 0xff;
}

export const mulawDecode = (byte: number): number => DECODE[byte & 0xff]!;

export function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** 8 kHz mu-law to 16 kHz PCM16, interpolating across packet boundaries. */
export class PhoneToModel {
  private last = 0;

  convert(mulaw: Uint8Array): Uint8Array {
    const out = new DataView(new ArrayBuffer(mulaw.length * 4));
    for (let i = 0; i < mulaw.length; i++) {
      const sample = mulawDecode(mulaw[i]!);
      out.setInt16(i * 4, (this.last + sample) >> 1, true);
      out.setInt16(i * 4 + 2, sample, true);
      this.last = sample;
    }
    return new Uint8Array(out.buffer);
  }
}

// Low-pass at 3.4 kHz before keeping every third sample, so speech above 4 kHz does not alias.
const TAPS = 33;
const FILTER = (() => {
  const cutoff = 3400 / 24000;
  const taps = Array.from({ length: TAPS }, (_, i) => {
    const x = i - (TAPS - 1) / 2;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    return sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (TAPS - 1)));
  });
  const sum = taps.reduce((a, b) => a + b, 0);
  return Float64Array.from(taps, (t) => t / sum);
})();

const FRAME = 160; // 20 ms, the smallest packet Telnyx accepts

/** 24 kHz PCM16 to 8 kHz mu-law, in whole 20 ms frames. */
export class ModelToPhone {
  private samples: number[] = new Array(TAPS - 1).fill(0);
  private oddByte: number | undefined;
  private frame: number[] = [];

  convert(pcm: Uint8Array): Uint8Array {
    let bytes = pcm;
    if (this.oddByte !== undefined) {
      bytes = new Uint8Array(pcm.length + 1);
      bytes[0] = this.oddByte;
      bytes.set(pcm, 1);
      this.oddByte = undefined;
    }
    if (bytes.length % 2) this.oddByte = bytes[bytes.length - 1];

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i + 1 < bytes.length; i += 2) this.samples.push(view.getInt16(i, true));

    let at = 0;
    for (; at + TAPS <= this.samples.length; at += 3) {
      let sum = 0;
      for (let t = 0; t < TAPS; t++) sum += this.samples[at + t]! * FILTER[t]!;
      this.frame.push(mulawEncode(sum));
    }
    this.samples = this.samples.slice(at);
    return Uint8Array.from(this.frame.splice(0, this.frame.length - (this.frame.length % FRAME)));
  }

  /** The end of an utterance, padded with silence to a whole frame. */
  flush(): Uint8Array {
    if (!this.frame.length) return new Uint8Array();
    const out = new Uint8Array(FRAME).fill(0xff);
    out.set(this.frame);
    this.reset();
    return out;
  }

  reset(): void {
    this.samples = new Array(TAPS - 1).fill(0);
    this.oddByte = undefined;
    this.frame = [];
  }
}

const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477];
const KEYS = "123456789*0#";

/** Touch tones as audio, for carriers that cannot send digits while audio is streaming. */
export function touchTones(digits: string): Uint8Array {
  const out: number[] = [];
  for (const digit of digits) {
    const key = KEYS.indexOf(digit);
    if (key < 0) {
      out.push(...new Array(4000).fill(0xff)); // "w": half a second's pause
      continue;
    }
    const row = ROWS[Math.floor(key / 3)]!;
    const column = COLUMNS[key % 3]!;
    for (let i = 0; i < 1600; i++) {
      const t = (2 * Math.PI * i) / 8000;
      out.push(mulawEncode(7000 * (Math.sin(row * t) + Math.sin(column * t))));
    }
    out.push(...new Array(800).fill(0xff));
  }
  return Uint8Array.from(out);
}
