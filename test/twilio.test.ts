import { afterAll, beforeAll, expect, it } from "vitest";
import { World, until } from "./fakes";

const world = new World("twilio", 8792, { DAILY_CALL_LIMIT: "2" });
beforeAll(() => world.start(), 60_000);
afterAll(() => world.stop());

it("makes a call, plays keys as tones, and stops at the daily limit", async () => {
  const call = await world.call("+17345550101");
  const line = world.line("+17345550101");
  await line.answer();
  const model = world.sessions.at(-1)!;
  line.speak(10);
  await until(() => model.audioBytes === 10 * 160 * 4);

  model.calls("send_keys", { digits: "5" });
  await until(() => line.audio.length === 2400); // A 200 ms tone and 100 ms of quiet.
  expect(line.received.every((m) => m.streamSid === "MZ1")).toBe(true);

  model.calls("end_call", { outcome: "voicemail", summary: "Reached voicemail." });
  await until(async () => (await world.api(`/${call.call_id}`)).status === "completed");
  expect((await world.api(`/${call.call_id}`)).outcome).toBe("voicemail");
  await until(() => line.hungUp);

  const busy = await world.call("+17345550102");
  await world.line("+17345550102").event("ended", "busy");
  expect((await world.api(`/${busy.call_id}`)).status).toBe("busy");
  expect((await world.call("+17345550103")).error).toContain("limit of 2 calls");
});
