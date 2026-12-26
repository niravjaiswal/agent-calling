import { DurableObject } from "cloudflare:workers";
import { Bridge, type Result, type Turn } from "./bridge";
import { type Carrier, type CarrierEvent, carrierFrom } from "./carriers";
import type { Env } from "./env";
import { handleMcp } from "./mcp";
import { type Task, callerInstructions, checkNumber } from "./rules";

export type Status = "dialing" | "in_progress" | "completed" | "no_answer" | "busy" | "failed" | "canceled";

/** What an agent sees. */
export interface CallView {
  call_id: string;
  status: Status;
  to: string;
  goal: string;
  outcome?: string;
  summary?: string;
  details?: string;
  end_reason?: string;
  seconds?: number;
  estimated_cost_usd?: number;
  transcript?: Turn[];
}

interface Row extends Record<string, SqlStorageValue> {
  id: string;
  secret: string;
  carrier_id: string | null;
  status: Status;
  task: string;
  limit_seconds: number;
  created_at: number;
  answered_at: number | null;
  ended_at: number | null;
  end_reason: string | null;
  result: string | null;
  transcript: string | null;
}

export interface CallRequest extends Task {
  max_minutes?: number;
}

const DAY_MS = 86_400_000;
const DIAL_LIMIT_MS = 90_000;
const MAX_AT_ONCE = 2;
const REPEAT_WINDOW_MS = 120_000;
const KEEP_DAYS = 30;

const isActive = (row: Row) => row.status === "dialing" || row.status === "in_progress";

/** One instance holds every call: its record in SQLite and, while it is live, its audio. */
export class Phone extends DurableObject<Env> {
  private bridges = new Map<string, Bridge>();
  private waiters = new Map<string, Set<() => void>>();
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, secret TEXT NOT NULL, carrier_id TEXT, status TEXT NOT NULL, task TEXT NOT NULL,
      limit_seconds INTEGER NOT NULL, created_at INTEGER NOT NULL, answered_at INTEGER, ended_at INTEGER,
      end_reason TEXT, result TEXT, transcript TEXT)`);
    // A call that was live when this instance restarted has lost its audio.
    for (const row of this.rows("status = 'in_progress'")) {
      this.ctx.waitUntil(this.end(row.id, "failed", "The server restarted during the call."));
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "carrier") return this.fromCarrier(request, parts[1] ?? "", parts[2] ?? "", parts[3] ?? "");
    if (parts[0] === "mcp") return handleMcp(request, this, url.origin);
    if (parts[0] === "api" && parts[1] === "calls") return this.fromApi(request, url, parts[2], parts[3]);
    return new Response("Not found", { status: 404 });
  }

  // What an agent can do

  async makeCall(request: CallRequest, origin: string): Promise<CallView> {
    const to = checkNumber(request.to, this.env.ALLOWED_PREFIXES);
    if (!request.goal?.trim()) throw new Error("Say what the call should achieve in `goal`.");
    const now = Date.now();

    // Agents retry. The same request must not ring somebody twice.
    const repeat = this.rows("created_at > ?", now - REPEAT_WINDOW_MS).find((row) => {
      const task = JSON.parse(row.task) as Task;
      return task.to === to && (isActive(row) || (task.goal === request.goal && row.status !== "failed"));
    });
    if (repeat) return this.view(repeat);

    if (this.rows("status IN ('dialing', 'in_progress')").length >= MAX_AT_ONCE) {
      throw new Error(`${MAX_AT_ONCE} calls are already running. Wait for one to finish.`);
    }
    const dailyLimit = Number(this.env.DAILY_CALL_LIMIT) || 20;
    if (this.rows("created_at > ?", now - DAY_MS).length >= dailyLimit) {
      throw new Error(`The limit of ${dailyLimit} calls in 24 hours is reached.`);
    }

    const carrier = carrierFrom(this.env);
    const id = crypto.randomUUID();
    const secret = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const ceiling = Number(this.env.MAX_CALL_MINUTES) || 10;
    const limitSeconds = Math.round(Math.max(1, Math.min(ceiling, request.max_minutes ?? ceiling)) * 60);
    const { max_minutes: _, ...rest } = request;
    const task: Task = { ...rest, to };

    this.sql.exec(
      "INSERT INTO calls (id, secret, status, task, limit_seconds, created_at) VALUES (?, ?, 'dialing', ?, ?, ?)",
      id, secret, JSON.stringify(task), limitSeconds, now,
    );
    await this.schedule();

    try {
      await this.bridgeFor(this.row(id)!, carrier).connect();
      if (!isActive(this.row(id)!)) return this.view(this.row(id)!); // Canceled meanwhile.
      const base = `${origin}/carrier/${id}/${secret}`;
      const carrierId = await carrier.dial({
        to,
        callId: id,
        streamUrl: `${base.replace(/^http/, "ws")}/stream`,
        eventsUrl: `${base}/events`,
        limitSeconds: limitSeconds + 60,
      });
      this.sql.exec("UPDATE calls SET carrier_id = ? WHERE id = ?", carrierId, id);
      // The call may have been canceled or ended while the carrier was replying.
      if (!isActive(this.row(id)!)) await carrier.hangUp(carrierId).catch(() => {});
    } catch (error) {
      await this.end(id, "failed", (error as Error).message);
    }
    return this.view(this.row(id)!);
  }

  /** Returns as soon as the call ends, or after `waitSeconds`. */
  async getCall(id: string, waitSeconds = 0): Promise<CallView> {
    const row = this.row(id);
    if (!row) throw new Error(`There is no call with the id ${id}.`);
    if (isActive(row) && waitSeconds > 0) {
      await new Promise<void>((resolve) => {
        const waiting = this.waiters.get(id) ?? new Set();
        this.waiters.set(id, waiting);
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(50, waitSeconds) * 1000);
        waiting.add(done);
      });
    }
    return this.view(this.row(id)!);
  }

  async hangUp(id: string): Promise<CallView> {
    const row = this.row(id);
    if (!row) throw new Error(`There is no call with the id ${id}.`);
    if (isActive(row)) await this.end(id, "canceled", "Hung up on request.");
    return this.view(this.row(id)!);
  }

  listCalls(limit = 10): CallView[] {
    return this.sql
      .exec<Row>("SELECT * FROM calls ORDER BY created_at DESC LIMIT ?", Math.max(1, Math.min(50, limit)))
      .toArray()
      .map((row) => ({ ...this.view(row), transcript: undefined }));
  }

  // What the phone company sends

  private async fromCarrier(request: Request, id: string, secret: string, kind: string): Promise<Response> {
    const row = this.row(id);
    // The address holds a random secret per call, so only the carrier we dialed through knows it.
    if (!row || row.secret !== secret) return new Response("Not found", { status: 404 });
    const carrier = carrierFrom(this.env);

    if (kind === "events") {
      const event = await carrier.parseEvent(request);
      if (event) await this.onCarrierEvent(id, event);
      return new Response(null, { status: 204 });
    }
    if (kind === "stream" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (!isActive(row)) return new Response("The call has ended", { status: 410 });
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      server.accept();
      let bridge = this.bridges.get(id);
      if (!bridge) {
        // This instance restarted while the phone was ringing.
        bridge = this.bridgeFor(row, carrier);
        bridge.connect().catch((error) => this.end(id, "failed", error.message));
      }
      bridge.attachPhone(
        server,
        () => carrier.streamMeansAnswered && this.onAnswered(id),
        () => {
          if (this.row(id)?.status === "in_progress") void this.end(id, "completed", "The other person hung up.");
        },
      );
      if (row.status === "in_progress") bridge.answered(row.limit_seconds);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Not found", { status: 404 });
  }

  private async onCarrierEvent(id: string, event: CarrierEvent): Promise<void> {
    if (event.type === "answered") return this.onAnswered(id);
    const wasAnswered = this.row(id)?.answered_at != null;
    if (event.status === "completed" && !wasAnswered) await this.end(id, "no_answer", event.reason);
    else await this.end(id, wasAnswered ? "completed" : event.status, wasAnswered ? "The line closed." : event.reason);
  }

  private onAnswered(id: string): void {
    const row = this.row(id);
    if (row?.status !== "dialing") return;
    this.sql.exec("UPDATE calls SET status = 'in_progress', answered_at = ? WHERE id = ?", Date.now(), id);
    this.bridges.get(id)?.answered(row.limit_seconds);
  }

  // Keeping track

  private bridgeFor(row: Row, carrier: Carrier): Bridge {
    const instructions = callerInstructions(JSON.parse(row.task), this.env.OWNER_NAME);
    const bridge = new Bridge(this.env, instructions, {
      sendDigits: carrier.sendDigits && ((digits) => carrier.sendDigits!(this.row(row.id)!.carrier_id!, digits)),
      onFinished: (result) => void this.end(row.id, "completed", "The assistant finished the call.", result),
      onModelLost: (reason) => void this.end(row.id, "failed", `The voice model dropped out: ${reason}`),
    });
    this.bridges.set(row.id, bridge);
    return bridge;
  }

  /** The only place a call ends. Safe to call twice: the first reason wins. */
  private async end(id: string, status: Status, reason: string, result?: Result): Promise<void> {
    const row = this.row(id);
    if (!row || !isActive(row)) return;
    const bridge = this.bridges.get(id);
    this.sql.exec(
      "UPDATE calls SET status = ?, end_reason = ?, ended_at = ?, result = ?, transcript = ? WHERE id = ?",
      status, reason, Date.now(), result ? JSON.stringify(result) : null, JSON.stringify(bridge?.transcript ?? []), id,
    );
    bridge?.close();
    this.bridges.delete(id);
    for (const wake of [...(this.waiters.get(id) ?? [])]) wake();
    this.waiters.delete(id);
    if (row.carrier_id) {
      await carrierFrom(this.env)
        .hangUp(row.carrier_id)
        .catch(() => {}); // It fails when they hung up first.
    }
  }

  /** Catches calls whose carrier never reported back, and clears old records. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const row of this.rows("status IN ('dialing', 'in_progress')")) {
      if (now >= this.deadline(row)) {
        await this.end(row.id, row.status === "dialing" ? "no_answer" : "failed", "The phone company stopped reporting on this call.");
      }
    }
    this.sql.exec("DELETE FROM calls WHERE created_at < ?", now - KEEP_DAYS * DAY_MS);
    await this.schedule();
  }

  private deadline(row: Row): number {
    return row.answered_at ? row.answered_at + (row.limit_seconds + 90) * 1000 : row.created_at + DIAL_LIMIT_MS;
  }

  private async schedule(): Promise<void> {
    const active = this.rows("status IN ('dialing', 'in_progress')").map((row) => this.deadline(row));
    const oldest = this.sql.exec<{ t: number | null }>("SELECT MIN(created_at) AS t FROM calls").one().t;
    if (oldest !== null) active.push(oldest + KEEP_DAYS * DAY_MS + 1000);
    if (active.length) await this.ctx.storage.setAlarm(Math.min(...active));
  }

  private row(id: string): Row | undefined {
    return this.rows("id = ?", id)[0];
  }

  private rows(where: string, ...values: SqlStorageValue[]): Row[] {
    return this.sql.exec<Row>(`SELECT * FROM calls WHERE ${where} ORDER BY created_at`, ...values).toArray();
  }

  private view(row: Row): CallView {
    const task = JSON.parse(row.task) as Task;
    const result = row.result ? (JSON.parse(row.result) as Result) : undefined;
    const transcript = row.transcript ? JSON.parse(row.transcript) : this.bridges.get(row.id)?.transcript;
    const seconds = row.answered_at ? Math.round(((row.ended_at ?? Date.now()) - row.answered_at) / 1000) : undefined;
    return {
      call_id: row.id,
      status: row.status,
      to: task.to,
      goal: task.goal,
      ...result,
      end_reason: row.end_reason ?? undefined,
      seconds,
      estimated_cost_usd:
        seconds === undefined ? undefined : Number((Math.ceil(seconds / 60) * carrierFrom(this.env).ratePerMinute).toFixed(4)),
      transcript,
    };
  }

  // The same actions over plain HTTPS, for agents that cannot use MCP

  private async fromApi(request: Request, url: URL, id?: string, action?: string): Promise<Response> {
    try {
      if (request.method === "POST" && !id) return Response.json(await this.makeCall(await request.json(), url.origin));
      if (request.method === "POST" && id && action === "hangup") return Response.json(await this.hangUp(id));
      if (request.method === "GET" && id) {
        return Response.json(await this.getCall(id, Number(url.searchParams.get("wait")) || 0));
      }
      if (request.method === "GET") return Response.json({ calls: this.listCalls() });
      return new Response("Not found", { status: 404 });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 400 });
    }
  }
}
