import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

export const ACCESS_KEY = "test-access-key";

const body = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text;
};

/** 24 kHz PCM of a 1 kHz tone, as base64. */
const speech = (ms: number) =>
  Buffer.from(
    Int16Array.from({ length: 24 * ms }, (_, i) => 10000 * Math.sin((2 * Math.PI * 1000 * i) / 24000)).buffer,
  ).toString("base64");

/** One connection to the stand-in for Gemini Live. */
export class ModelSession {
  audioBytes = 0;
  texts: string[] = [];
  toolResponses: any[] = [];
  constructor(
    public setup: any,
    public socket: WebSocket,
  ) {}
  send(message: object) {
    // Gemini sends its JSON in binary frames.
    this.socket.send(Buffer.from(JSON.stringify(message)));
  }
  hears(text: string) {
    this.send({ serverContent: { inputTranscription: { text } } });
  }
  says(text: string, ms = 200) {
    this.send({ serverContent: { outputTranscription: { text } } });
    this.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: speech(ms) } }] } } });
    this.send({ serverContent: { turnComplete: true } });
  }
  calls(name: string, args: object) {
    this.send({ toolCall: { functionCalls: [{ id: `fc-${name}`, name, args }] } });
  }
}

/** The phone line of one call, as the carrier sees it. */
export class Line {
  received: any[] = [];
  audio = Buffer.alloc(0);
  hungUp = false;
  digits = "";
  socket?: WebSocket;
  constructor(
    public id: string,
    public to: string,
    public dialed: any,
    private streamUrl: string,
    private eventsUrl: string,
    private kind: "telnyx" | "twilio",
  ) {}

  async event(type: "answered" | "ended", cause = "normal_clearing") {
    if (this.kind === "telnyx") {
      const event_type = type === "answered" ? "call.answered" : "call.hangup";
      const payload = { call_control_id: this.id, hangup_cause: type === "ended" ? cause : undefined };
      await fetch(this.eventsUrl, { method: "POST", body: JSON.stringify({ data: { event_type, payload } }) });
    } else if (type === "ended") {
      await fetch(this.eventsUrl, { method: "POST", body: new URLSearchParams({ CallSid: this.id, CallStatus: cause }) });
    }
  }

  async answer() {
    const socket = new WebSocket(this.streamUrl);
    this.socket = socket;
    await new Promise((resolve, reject) => {
      socket.on("open", resolve);
      socket.on("error", reject);
    });
    socket.on("message", (data) => {
      const message = JSON.parse(String(data));
      this.received.push(message);
      if (message.event === "media") this.audio = Buffer.concat([this.audio, Buffer.from(message.media.payload, "base64")]);
    });
    socket.send(JSON.stringify({ event: "connected" }));
    socket.send(JSON.stringify({ event: "start", ...(this.kind === "twilio" && { streamSid: "MZ1" }), start: {} }));
    await this.event("answered");
  }

  speak(packets = 10) {
    for (let i = 0; i < packets; i++) {
      const payload = Buffer.alloc(160, 0x20).toString("base64");
      this.socket!.send(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
    }
  }
}

/** Stands in for Gemini Live, Telnyx and Twilio, and runs the Worker against them. */
export class World {
  sessions: ModelSession[] = [];
  lines: Line[] = [];
  refuseModel = false;
  url = "";
  private worker?: ChildProcess;
  private server: Server;

  constructor(
    private kind: "telnyx" | "twilio",
    private port: number,
    private vars: Record<string, string> = {},
  ) {
    this.server = createServer(async (request, response) => {
      const text = await body(request);
      const path = request.url ?? "";
      const json = (value: object) => response.setHeader("content-type", "application/json").end(JSON.stringify(value));
      const existing = this.lines.find((line) => path.includes(line.id));
      if (path === "/telnyx/calls") {
        const dialed = JSON.parse(text);
        const line = new Line(`v3:call-${this.lines.length}`.replace(":", ""), dialed.to, dialed, dialed.stream_url, dialed.webhook_url, "telnyx");
        this.lines.push(line);
        return json({ data: { call_control_id: line.id } });
      }
      if (path.endsWith("/Calls.json")) {
        const dialed = Object.fromEntries(new URLSearchParams(text));
        const streamUrl = dialed.Twiml!.match(/url="([^"]+)"/)![1]!;
        const line = new Line(`CA${this.lines.length}x`, dialed.To!, dialed, streamUrl, dialed.StatusCallback!, "twilio");
        this.lines.push(line);
        return json({ sid: line.id });
      }
      if (existing && (path.endsWith("/hangup") || text.includes("Status=completed"))) {
        existing.hungUp = true;
        existing.socket?.close();
        return json({ data: {} });
      }
      if (existing && path.endsWith("/send_dtmf")) {
        existing.digits += JSON.parse(text).digits;
        return json({ data: {} });
      }
      response.statusCode = 404;
      response.end("{}");
    });
    new WebSocketServer({ server: this.server }).on("connection", (socket) => {
      if (this.refuseModel) return socket.close(1008, "API key not valid");
      let session: ModelSession | undefined;
      socket.on("message", (data) => {
        const message = JSON.parse(String(data));
        if (message.setup) {
          session = new ModelSession(message.setup, socket);
          this.sessions.push(session);
          session.send({ setupComplete: {} });
        }
        if (message.realtimeInput?.audio) session!.audioBytes += Buffer.from(message.realtimeInput.audio.data, "base64").length;
        if (message.realtimeInput?.text) session!.texts.push(message.realtimeInput.text);
        if (message.toolResponse) session!.toolResponses.push(...message.toolResponse.functionResponses);
      });
    });
  }

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const fakes = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    const vars: Record<string, string> = {
      ACCESS_KEY,
      OWNER_NAME: "Sam",
      GEMINI_API_KEY: "gemini-key",
      GEMINI_WS_URL: `${fakes}/gemini`,
      FROM_NUMBER: "+17345550100",
      ...(this.kind === "telnyx"
        ? { TELNYX_API_KEY: "telnyx-key", TELNYX_CONNECTION_ID: "app-1", TELNYX_API_URL: `${fakes}/telnyx` }
        : { TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "twilio-key", TWILIO_API_URL: fakes }),
      ...this.vars,
    };
    const state = mkdtempSync(join(tmpdir(), "agent-calling-"));
    const args = ["wrangler", "dev", "--port", String(this.port), "--inspector-port", "0", "--persist-to", state];
    for (const [key, value] of Object.entries(vars)) args.push("--var", `${key}:${value}`);
    this.worker = spawn("npx", args, { env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, detached: true });
    let log = "";
    this.worker.stdout!.on("data", (d) => (log += d));
    this.worker.stderr!.on("data", (d) => (log += d));
    this.url = `http://localhost:${this.port}`;
    await until(async () => (await fetch(this.url)).ok, 45_000).catch(() => {
      throw new Error(`The Worker did not start:\n${log}`);
    });
  }

  stop() {
    if (this.worker?.pid) process.kill(-this.worker.pid, "SIGTERM");
    this.server.closeAllConnections();
    this.server.close();
  }

  async api(path: string, init: RequestInit = {}): Promise<any> {
    const headers = { authorization: `Bearer ${ACCESS_KEY}`, "content-type": "application/json" };
    return (await fetch(`${this.url}/api/calls${path}`, { headers, ...init })).json();
  }

  call(to: string, goal = "Book a table") {
    return this.api("", { method: "POST", body: JSON.stringify({ to, goal }) });
  }

  line = (to: string) => this.lines.find((line) => line.to === to)!;
}

export async function until(check: () => unknown, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // Not yet.
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
