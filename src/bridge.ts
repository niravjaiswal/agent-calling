import { ModelToPhone, PhoneToModel, fromBase64, toBase64, touchTones } from "./audio";
import type { Env } from "./env";

export interface Turn {
  who: "assistant" | "them";
  text: string;
}

export interface Result {
  outcome: string;
  summary: string;
  details?: string;
}

interface Hooks {
  sendDigits?: (digits: string) => Promise<void>;
  /** The assistant finished: hang up. */
  onFinished(result: Result): void;
  /** The voice model is gone and could not be brought back. */
  onModelLost(reason: string): void;
}

const GEMINI_LIVE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const SILENCE_BEFORE_SPEAKING_MS = 3000;
const MODEL_CONNECT_MS = 10_000;
const MAX_RECONNECTS = 3;
const MAX_WAITING_PACKETS = 250; // 5 seconds of caller audio

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: "end_call",
        description: "Hang up. Say goodbye out loud first. This is how the result reaches the person you work for.",
        parameters: {
          type: "OBJECT",
          properties: {
            outcome: {
              type: "STRING",
              enum: ["achieved", "partly_achieved", "not_achieved", "callback_needed", "voicemail", "wrong_number"],
            },
            summary: { type: "STRING", description: "What happened, in two or three sentences." },
            details: {
              type: "STRING",
              description: "Exact facts to keep: times, prices, names, confirmation numbers, and any open question.",
            },
          },
          required: ["outcome", "summary"],
        },
      },
      {
        name: "send_keys",
        description: "Press keys on the phone keypad, for automated menus and extensions.",
        parameters: {
          type: "OBJECT",
          properties: { digits: { type: "STRING", description: "Only 0-9, * and #. Use w for a half-second pause." } },
          required: ["digits"],
        },
      },
    ],
  },
];

/** Carries audio between one phone call and one Gemini Live session. */
export class Bridge {
  readonly transcript: Turn[] = [];

  private model?: WebSocket;
  private modelReady = false;
  private resumeHandle?: string;
  private reconnects = 0;

  private phone?: WebSocket;
  private streamId?: string;
  private live = false;
  private closed = false;
  private finishing = false;
  private someoneSpoke = false;
  private playingUntil = 0;
  private waiting: string[] = [];
  private timers = new Set<ReturnType<typeof setTimeout>>();

  private toModel = new PhoneToModel();
  private toPhone = new ModelToPhone();

  constructor(
    private env: Env,
    private instructions: string,
    private hooks: Hooks,
  ) {}

  /** Opens the voice model. Rejects if it can't, so that nobody is called without a voice ready. */
  async connect(): Promise<void> {
    const url = new URL(this.env.GEMINI_WS_URL ?? GEMINI_LIVE);
    url.searchParams.set("key", this.env.GEMINI_API_KEY);
    const socket = new WebSocket(url.toString().replace(/^http/, "ws"));
    socket.binaryType = "arraybuffer";

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error("The voice model did not answer in time."));
        socket.close();
      }, MODEL_CONNECT_MS);
      let ready = false;

      socket.addEventListener("open", () => socket.send(JSON.stringify({ setup: this.setup() })));
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
        if (message.setupComplete) {
          clearTimeout(deadline);
          ready = true;
          if (this.closed) {
            reject(new Error("The call was canceled."));
            return socket.close();
          }
          const previous = this.model;
          this.model = socket;
          this.modelReady = true;
          previous?.close();
          for (const audio of this.waiting.splice(0)) this.sendAudio(audio);
          resolve();
        } else if (socket === this.model) {
          this.onModelMessage(message);
        }
      });
      const gone = (reason: string) => {
        clearTimeout(deadline);
        if (!ready) reject(new Error(`The voice model refused the connection: ${reason}`));
        else if (socket === this.model) void this.reconnect(reason);
      };
      socket.addEventListener("close", (event) => gone(event.reason || `code ${event.code}`));
      socket.addEventListener("error", () => gone("connection error"));
    });
  }

  private setup() {
    let instructions = this.instructions;
    if (!this.resumeHandle && this.transcript.length) {
      const soFar = this.transcript.map((t) => `${t.who === "them" ? "Them" : "You"}: ${t.text}`).join("\n");
      instructions += `\n\nThe line dropped for a moment. The call so far, which you should carry on without greeting again:\n${soFar}`;
    }
    return {
      model: `models/${this.env.GEMINI_MODEL}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.env.GEMINI_VOICE } } },
      },
      systemInstruction: { parts: [{ text: instructions }] },
      tools: TOOLS,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
    };
  }

  /** Google closes connections after about ten minutes, so a longer call moves to a new one. */
  private async reconnect(reason: string): Promise<void> {
    if (this.closed || this.finishing || !this.modelReady) return;
    this.modelReady = false;
    while (!this.closed && this.reconnects < MAX_RECONNECTS) {
      this.reconnects++;
      try {
        await this.connect();
        this.reconnects = 0;
        return;
      } catch (error) {
        reason = (error as Error).message;
        this.resumeHandle = undefined;
      }
    }
    if (!this.closed) this.hooks.onModelLost(reason);
  }

  attachPhone(socket: WebSocket, onStart: () => void, onGone: () => void): void {
    this.phone = socket;
    socket.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") return;
      const message = JSON.parse(data);
      if (message.event === "start") {
        this.streamId = message.streamSid;
        onStart();
      } else if (message.event === "media") {
        if (!this.live || (message.media.track && message.media.track !== "inbound")) return;
        const audio = toBase64(this.toModel.convert(fromBase64(message.media.payload)));
        if (this.modelReady) this.sendAudio(audio);
        else if (this.waiting.push(audio) > MAX_WAITING_PACKETS) this.waiting.shift();
      } else if (message.event === "stop") {
        onGone();
      }
    });
    socket.addEventListener("close", onGone);
    socket.addEventListener("error", onGone);
  }

  /** Somebody picked up. Before this, the line only carries ringing. */
  answered(limitSeconds: number): void {
    if (this.live || this.closed) return;
    this.live = true;
    this.later(SILENCE_BEFORE_SPEAKING_MS, () => {
      if (!this.someoneSpoke) this.tell("The call is connected and they have not spoken yet. Give your opening line now.");
    });
    this.later(Math.max(0, limitSeconds - 40) * 1000, () =>
      this.tell("The call is about to reach its time limit. Wrap up now, say goodbye and call end_call."),
    );
    this.later(limitSeconds * 1000, () =>
      this.finish({ outcome: "partly_achieved", summary: "The call reached its time limit. See the transcript." }),
    );
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of [this.model, this.phone]) {
      try {
        socket?.close();
      } catch {
        // Already closed.
      }
    }
  }

  private onModelMessage(message: any): void {
    if (message.sessionResumptionUpdate) {
      const { resumable, newHandle } = message.sessionResumptionUpdate;
      if (resumable && newHandle) this.resumeHandle = newHandle;
    }
    if (message.goAway) void this.reconnect("the session reached its time limit");

    const content = message.serverContent;
    if (content) {
      if (content.inputTranscription?.text) this.heard("them", content.inputTranscription.text);
      if (content.outputTranscription?.text) this.heard("assistant", content.outputTranscription.text);
      if (content.interrupted && !this.finishing) this.stopPlaying();
      for (const part of content.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) this.play(this.toPhone.convert(fromBase64(part.inlineData.data)));
      }
      if (content.turnComplete || content.generationComplete) this.play(this.toPhone.flush());
    }
    for (const call of message.toolCall?.functionCalls ?? []) void this.runTool(call);
  }

  private async runTool(call: { id: string; name: string; args?: any }): Promise<void> {
    if (call.name === "end_call") {
      this.play(this.toPhone.flush());
      const { outcome, summary, details } = call.args ?? {};
      this.finish({ outcome: outcome ?? "not_achieved", summary: summary ?? "", details });
      return;
    }
    let response: object = { result: "Keys pressed. Listen for what comes next." };
    if (call.name === "send_keys") {
      const digits = String(call.args?.digits ?? "").replace(/[^0-9*#w]/g, "");
      try {
        if (!digits) throw new Error("No valid keys were given.");
        if (this.hooks.sendDigits) await this.hooks.sendDigits(digits);
        else this.play(touchTones(digits));
      } catch (error) {
        response = { error: (error as Error).message };
      }
    } else {
      response = { error: `There is no tool named ${call.name}.` };
    }
    this.toModelSocket({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response }] } });
  }

  /** Hangs up once the goodbye has finished playing. */
  private finish(result: Result): void {
    if (this.finishing || this.closed) return;
    this.finishing = true;
    this.later(Math.min(15_000, Math.max(0, this.playingUntil - Date.now()) + 500), () => this.hooks.onFinished(result));
  }

  private heard(who: Turn["who"], text: string): void {
    this.someoneSpoke = true;
    const last = this.transcript.at(-1);
    if (last?.who === who) last.text += text;
    else this.transcript.push({ who, text: text.trimStart() });
  }

  private play(mulaw: Uint8Array): void {
    if (!mulaw.length || !this.phone || this.closed) return;
    this.someoneSpoke = true;
    this.playingUntil = Math.max(Date.now(), this.playingUntil) + mulaw.length / 8;
    this.toPhoneSocket({ event: "media", media: { payload: toBase64(mulaw) } });
  }

  private stopPlaying(): void {
    this.toPhone.reset();
    this.playingUntil = 0;
    this.toPhoneSocket({ event: "clear" });
  }

  private tell(text: string): void {
    if (!this.finishing) this.toModelSocket({ realtimeInput: { text: `[Note from the phone system: ${text}]` } });
  }

  private sendAudio(data: string): void {
    this.toModelSocket({ realtimeInput: { audio: { data, mimeType: "audio/pcm;rate=16000" } } });
  }

  private toModelSocket(message: object): void {
    if (this.modelReady && this.model?.readyState === WebSocket.OPEN) this.model.send(JSON.stringify(message));
  }

  private toPhoneSocket(message: object): void {
    if (this.phone?.readyState !== WebSocket.OPEN) return;
    this.phone.send(JSON.stringify(this.streamId ? { ...message, streamSid: this.streamId } : message));
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }
}
