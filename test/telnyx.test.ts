import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ACCESS_KEY, World, until } from "./fakes";

const world = new World("telnyx", 8791, { DAILY_CALL_LIMIT: "50" });
beforeAll(() => world.start(), 60_000);
afterAll(() => world.stop());

const latest = () => world.sessions.at(-1)!;

async function mcp(token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${world.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
  );
  const use = async (name: string, args: object) => {
    const result: any = await client.callTool({ name, arguments: args as any });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { client, use };
}

it("makes a whole call over MCP", async () => {
  const { client, use } = await mcp(ACCESS_KEY);
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["make_call", "get_call", "hang_up", "list_calls"]);

  const call = await use("make_call", { to: "734-555-0101", goal: "Book a table for 2 on Friday", context: "Name: Sam" });
  expect(call.status).toBe("dialing");
  const line = world.line("+17345550101");
  expect(line.dialed).toMatchObject({ connection_id: "app-1", from: "+17345550100", stream_bidirectional_codec: "PCMU" });
  const model = latest();
  expect(JSON.stringify(model.setup)).toContain("Book a table for 2 on Friday");

  await line.answer();
  line.speak(10);
  await until(() => model.audioBytes === 10 * 160 * 4);
  model.hears("Hello, ");
  model.hears("Luigi's.");
  model.says("Hi, I'm an AI assistant calling for Sam.");
  await until(() => line.audio.length === 1600); // 200 ms
  expect(line.received.every((m) => m.streamSid === undefined)).toBe(true);

  const waiting = use("get_call", { call_id: call.call_id, wait_seconds: 20 });
  model.says("Goodbye!", 600);
  model.calls("end_call", { outcome: "achieved", summary: "Booked.", details: "Friday 7pm" });
  const saidGoodbyeAt = Date.now();
  const result = await waiting;
  expect(Date.now() - saidGoodbyeAt).toBeGreaterThan(600); // The goodbye plays out first.
  expect(result).toMatchObject({ status: "completed", outcome: "achieved", summary: "Booked.", details: "Friday 7pm" });
  expect(result.transcript).toEqual([
    { who: "them", text: "Hello, Luigi's." },
    { who: "assistant", text: "Hi, I'm an AI assistant calling for Sam.Goodbye!" },
  ]);
  await until(() => line.hungUp);
  expect((await use("list_calls", {}))[0].call_id).toBe(call.call_id);
  await expect(use("make_call", { to: "911", goal: "x" })).rejects.toThrow("not a full phone number");
});

it("lets an agent sign in with OAuth", async () => {
  const denied = await fetch(`${world.url}/mcp`, { method: "POST" });
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toContain("resource_metadata");

  const meta: any = await (await fetch(`${world.url}/.well-known/oauth-authorization-server`)).json();
  const redirect = "https://agent.example/callback";
  const client: any = await (
    await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "<b>Agent</b>", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "s1",
    resource: `${world.url}/mcp`,
  });
  const open = async () => {
    const page = await fetch(`${meta.authorization_endpoint}?${query}`);
    const html = await page.text();
    expect(html).not.toContain("<b>Agent</b>");
    return { handle: html.match(/name="handle" value="([^"]+)"/)![1]!, cookie: page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
  };
  const submit = ({ handle, cookie }: { handle: string; cookie: string }, key: string) =>
    fetch(`${meta.authorization_endpoint}?${query}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: world.url },
      body: new URLSearchParams({ handle, key, decision: "approve" }),
    });

  expect((await submit(await open(), "wrong")).status).toBe(403);
  const approved = await submit(await open(), ACCESS_KEY);
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const token: any = await (
    await fetch(meta.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier }),
    })
  ).json();
  const { client: agent } = await mcp(token.access_token);
  expect((await agent.listTools()).tools).toHaveLength(4);
});

it("refuses requests without the key and carrier messages without the call's secret", async () => {
  expect((await fetch(`${world.url}/api/calls`)).status).toBe(401);
  await expect(mcp("nope")).rejects.toThrow();
  const call = await world.call("+17345550102");
  expect((await fetch(`${world.url}/carrier/${call.call_id}/guess/events`, { method: "POST", body: "{}" })).status).toBe(404);
  await world.api(`/${call.call_id}/hangup`, { method: "POST" });
  expect(world.line("+17345550102").hungUp).toBe(true);
});

it("does not ring twice when the agent retries", async () => {
  const first = await world.call("+17345550103");
  const second = await world.call("+17345550103");
  expect(second.call_id).toBe(first.call_id);
  expect(world.lines.filter((l) => l.to === "+17345550103")).toHaveLength(1);
  const canceled = await world.api(`/${first.call_id}/hangup`, { method: "POST" });
  expect(canceled.status).toBe("canceled");
});

it("reports busy and unanswered lines", async () => {
  const busy = await world.call("+17345550104");
  await world.line("+17345550104").event("ended", "user_busy");
  expect((await world.api(`/${busy.call_id}`)).status).toBe("busy");
  const missed = await world.call("+17345550105");
  await world.line("+17345550105").event("ended", "timeout");
  expect((await world.api(`/${missed.call_id}`)).status).toBe("no_answer");
});

it("keeps the transcript when they hang up first", async () => {
  const call = await world.call("+17345550106");
  const line = world.line("+17345550106");
  await line.answer();
  latest().hears("Not interested.");
  await until(async () => (await world.api(`/${call.call_id}`)).transcript.length);
  line.socket!.close();
  await until(async () => (await world.api(`/${call.call_id}`)).status === "completed");
  const result = await world.api(`/${call.call_id}`);
  expect(result.outcome).toBeUndefined();
  expect(result.transcript[0].text).toBe("Not interested.");
});

it("starts talking when the other side stays silent, and stops when interrupted", async () => {
  const call = await world.call("+17345550107");
  const line = world.line("+17345550107");
  await line.answer();
  const model = latest();
  await until(() => model.texts.some((t) => t.includes("opening line")));
  model.says("Hello there", 3000);
  await until(() => line.audio.length > 8000);
  model.send({ serverContent: { interrupted: true } });
  await until(() => line.received.some((m) => m.event === "clear"));
  await world.api(`/${call.call_id}/hangup`, { method: "POST" });
});

it("presses keys through the carrier", async () => {
  const call = await world.call("+17345550108");
  const line = world.line("+17345550108");
  await line.answer();
  latest().calls("send_keys", { digits: "1w2#" });
  await until(() => latest().toolResponses.length);
  expect(line.digits).toBe("1w2#");
  await world.api(`/${call.call_id}/hangup`, { method: "POST" });
});

it("moves to a new voice session without losing the call", async () => {
  const call = await world.call("+17345550109");
  const line = world.line("+17345550109");
  await line.answer();
  const first = latest();
  first.send({ sessionResumptionUpdate: { resumable: true, newHandle: "h1" } });
  first.send({ goAway: { timeLeft: "10s" } });
  await until(() => latest() !== first);
  expect(latest().setup.sessionResumption).toEqual({ handle: "h1" });
  line.speak(5);
  await until(() => latest().audioBytes === 5 * 160 * 4);

  const second = latest();
  second.socket.terminate(); // And once without warning.
  await until(() => latest() !== second);
  expect((await world.api(`/${call.call_id}`)).status).toBe("in_progress");
  await world.api(`/${call.call_id}/hangup`, { method: "POST" });
});

it("calls nobody when the voice model is unavailable", async () => {
  world.refuseModel = true;
  const call = await world.call("+17345550110");
  world.refuseModel = false;
  expect(call.status).toBe("failed");
  expect(call.end_reason).toContain("API key not valid");
  expect(world.line("+17345550110")).toBeUndefined();
});
