import type { Env } from "./env";

export interface DialRequest {
  to: string;
  callId: string;
  streamUrl: string;
  eventsUrl: string;
  limitSeconds: number;
}

export type CarrierEvent =
  | { type: "answered" }
  | { type: "ended"; status: "completed" | "busy" | "no_answer" | "failed"; reason: string };

export interface Carrier {
  name: string;
  /** Rough US cost in dollars per started minute, including audio streaming. */
  ratePerMinute: number;
  /** Whether the audio stream opening means somebody picked up. */
  streamMeansAnswered: boolean;
  /** Returns the carrier's own id for the call. */
  dial(request: DialRequest): Promise<string>;
  hangUp(carrierId: string): Promise<void>;
  /** Missing when digits must be played as tones in the audio instead. */
  sendDigits?(carrierId: string, digits: string): Promise<void>;
  parseEvent(request: Request): Promise<CarrierEvent | undefined>;
}

const RING_SECONDS = 35;

export function carrierFrom(env: Env): Carrier {
  if (env.TELNYX_API_KEY) return telnyx(env);
  if (env.TWILIO_ACCOUNT_SID) return twilio(env);
  throw new Error("No phone carrier is set up. Run `npm run setup`.");
}

async function send(carrier: string, url: string, init: RequestInit): Promise<any> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${carrier} refused the request (${response.status}): ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

function telnyx(env: Env): Carrier {
  const api = env.TELNYX_API_URL ?? "https://api.telnyx.com/v2";
  const post = (path: string, body: object) =>
    send("Telnyx", `${api}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const action = (id: string, name: string, body: object = {}) =>
    post(`/calls/${encodeURIComponent(id)}/actions/${name}`, body);

  return {
    name: "Telnyx",
    ratePerMinute: 0.0105,
    streamMeansAnswered: false,

    async dial(request) {
      const result = await post("/calls", {
        connection_id: env.TELNYX_CONNECTION_ID,
        from: env.FROM_NUMBER,
        to: request.to,
        command_id: request.callId,
        webhook_url: request.eventsUrl,
        timeout_secs: RING_SECONDS,
        retry_on_timeout: false,
        time_limit_secs: request.limitSeconds,
        stream_url: request.streamUrl,
        stream_track: "inbound_track",
        stream_codec: "PCMU",
        stream_bidirectional_mode: "rtp",
        stream_bidirectional_codec: "PCMU",
      });
      return result.data.call_control_id;
    },
    async hangUp(id) {
      await action(id, "hangup");
    },
    async sendDigits(id, digits) {
      await action(id, "send_dtmf", { digits, duration_millis: 200 });
    },
    async parseEvent(request) {
      const { data } = (await request.json()) as any;
      if (data?.event_type === "call.answered") return { type: "answered" };
      if (data?.event_type !== "call.hangup") return undefined;
      const cause = String(data.payload?.hangup_cause ?? "unknown");
      const status =
        cause === "user_busy"
          ? "busy"
          : ["timeout", "no_answer", "originator_cancel"].includes(cause)
            ? "no_answer"
            : ["normal_clearing", "time_limit"].includes(cause)
              ? "completed"
              : "failed";
      return { type: "ended", status, reason: cause };
    },
  };
}

function twilio(env: Env): Carrier {
  const calls = `${env.TWILIO_API_URL ?? "https://api.twilio.com"}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls`;
  const post = (url: string, form: Record<string, string>) =>
    send("Twilio", url, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` },
      body: new URLSearchParams(form),
    });

  return {
    name: "Twilio",
    ratePerMinute: 0.0184,
    streamMeansAnswered: true,

    async dial(request) {
      const result = await post(`${calls}.json`, {
        To: request.to,
        From: env.FROM_NUMBER,
        Twiml: `<Response><Connect><Stream url="${request.streamUrl}"/></Connect></Response>`,
        StatusCallback: request.eventsUrl,
        Timeout: String(RING_SECONDS),
        TimeLimit: String(request.limitSeconds),
      });
      return result.sid;
    },
    async hangUp(id) {
      await post(`${calls}/${encodeURIComponent(id)}.json`, { Status: "completed" });
    },
    async parseEvent(request) {
      const form = new URLSearchParams(await request.text());
      const state = form.get("CallStatus") ?? "";
      const status = { completed: "completed", busy: "busy", "no-answer": "no_answer", canceled: "no_answer", failed: "failed" }[state];
      if (!status) return undefined;
      return { type: "ended", status: status as "completed", reason: form.get("ErrorMessage") ?? state };
    },
  };
}
