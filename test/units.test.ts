import { describe, expect, it } from "vitest";
import { ModelToPhone, PhoneToModel, mulawDecode, mulawEncode, touchTones } from "../src/audio";
import { checkNumber } from "../src/rules";

const tone = (hz: number, rate: number, seconds = 0.5) =>
  Int16Array.from({ length: rate * seconds }, (_, i) => 10000 * Math.sin((2 * Math.PI * hz * i) / rate));

/** Strength of one frequency in a signal. */
function strength(samples: ArrayLike<number>, hz: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    re += samples[i]! * Math.cos((2 * Math.PI * hz * i) / rate);
    im += samples[i]! * Math.sin((2 * Math.PI * hz * i) / rate);
  }
  return (2 * Math.hypot(re, im)) / samples.length;
}

const bytes = (samples: Int16Array) => new Uint8Array(samples.buffer);

describe("audio", () => {
  it("round-trips every mu-law code", () => {
    for (let code = 0; code < 256; code++) {
      if (code === 0x7f) continue; // Negative zero.
      expect(mulawEncode(mulawDecode(code))).toBe(code);
    }
    expect(mulawDecode(0x00)).toBe(-32124); // Reference values from G.711.
    expect(mulawDecode(0x80)).toBe(32124);
    expect(mulawEncode(0)).toBe(0xff);
  });

  it("keeps a voice-band tone from model to phone, whatever the chunk sizes", () => {
    const pcm = bytes(tone(1000, 24000));
    const convert = new ModelToPhone();
    const out: number[] = [];
    for (let at = 0, size = 1; at < pcm.length; at += size, size = (size * 7) % 1999) {
      const chunk = convert.convert(pcm.slice(at, at + size));
      expect(chunk.length % 160).toBe(0);
      out.push(...chunk);
    }
    out.push(...convert.flush());
    expect(out.length).toBe(4000);
    const heard = out.map(mulawDecode);
    expect(strength(heard, 1000, 8000)).toBeGreaterThan(9000);
  });

  it("removes sound a phone line would alias", () => {
    const heard = Array.from(new ModelToPhone().convert(bytes(tone(6000, 24000))), mulawDecode);
    expect(strength(heard, 2000, 8000)).toBeLessThan(200);
  });

  it("keeps a tone from phone to model", () => {
    const mulaw = Uint8Array.from(tone(800, 8000), mulawEncode);
    const pcm = new PhoneToModel().convert(mulaw);
    expect(pcm.length).toBe(mulaw.length * 4);
    expect(strength(new Int16Array(pcm.buffer), 800, 16000)).toBeGreaterThan(9000);
  });

  it("makes the two tones of a key", () => {
    const heard = Array.from(touchTones("5").slice(0, 1600), mulawDecode);
    expect(strength(heard, 770, 8000)).toBeGreaterThan(6000);
    expect(strength(heard, 1336, 8000)).toBeGreaterThan(6000);
    expect(strength(heard, 697, 8000)).toBeLessThan(500);
  });
});

describe("checkNumber", () => {
  it("normalizes US numbers", () => {
    for (const input of ["(734) 555-0123", "1-734-555-0123", "+1 734.555.0123"]) {
      expect(checkNumber(input, "+1")).toBe("+17345550123");
    }
  });

  it("refuses emergency, premium, foreign and malformed numbers", () => {
    for (const input of ["911", "+1911", "+19115550123", "+19005550123", "+17349765012", "+18765550123", "+442079460000", "hello"]) {
      expect(() => checkNumber(input, "+1"), input).toThrow();
    }
  });

  it("follows the allowed prefixes", () => {
    expect(checkNumber("+442079460000", "+1, +44")).toBe("+442079460000");
    expect(checkNumber("+18765550123", "+1,+1876")).toBe("+18765550123");
  });
});
