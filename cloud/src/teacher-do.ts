// 先生リンクの Durable Object。教育モードのブラウザ(WebSocket)と、外部エージェント(MCP)をつなぐ中継。
//   POST /init         リンクを作る(Worker から)
//   GET  (WebSocket)    生徒のブラウザがつなぐ(1本だけ。新しく来たら古い方を閉じる)
//   POST /mcp           エージェントの MCP 呼び出し
// 盤面や会話は保存しない(メモリだけ)。保存するのはリンクがあることだけで、使われなくなったら消す。
import { DurableObject } from "cloudflare:workers";
import type { HostMsg, LinkMsg } from "../../src/shared/agent.js";
import { handleMcpHttp } from "./mcp.js";
import { TeacherHub } from "./teacher-hub.js";
import type { Env } from "./worker.js";

/** 最後に使われてから、リンクを消すまで */
export const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MSG_WINDOW_MS = 10_000;
const MSG_LIMIT = 120;
const MSG_MAX_BYTES = 8 * 1024;

export class TeacherLinkDO extends DurableObject<Env> {
  private exists = false;
  private host: WebSocket | null = null;
  private hub = new TeacherHub((m) => this.toHost(m));
  private alarmSetAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.exists = (await ctx.storage.get<boolean>("exists")) === true;
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/init" && req.method === "POST") {
      if (this.exists) return new Response("exists", { status: 409 });
      this.exists = true;
      await this.ctx.storage.put("exists", true);
      this.keepAlive();
      return new Response("ok");
    }
    if (!this.exists) return new Response("link not found", { status: 404 });
    this.keepAlive();
    if (url.pathname.endsWith("/mcp")) {
      try {
        return await handleMcpHttp(req, this.hub);
      } catch (e) {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(e) } }, { status: 500 });
      }
    }
    if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });

    const pair = new WebSocketPair();
    const ws = pair[1];
    ws.accept();
    if (this.host) {
      try {
        this.host.close(4000, "replaced");
      } catch {}
    }
    this.host = ws;
    this.hub.setHost(true);

    let windowStart = Date.now();
    let count = 0;
    ws.addEventListener("message", (e) => {
      const now = Date.now();
      if (now - windowStart > MSG_WINDOW_MS) {
        windowStart = now;
        count = 0;
      }
      if (++count > MSG_LIMIT) return ws.close(1008, "too many messages");
      const data = typeof e.data === "string" ? e.data : "";
      if (!data || data.length > MSG_MAX_BYTES) return;
      let msg: HostMsg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || typeof (msg as { t?: unknown }).t !== "string") return;
      this.hub.fromHost(msg);
    });
    const close = () => {
      if (this.host !== ws) return;
      this.host = null;
      this.hub.setHost(false);
    };
    ws.addEventListener("close", close);
    ws.addEventListener("error", close);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** 使われている間は、消すまでの期限を延ばす(書き込みは1日1回まで) */
  private keepAlive() {
    const now = Date.now();
    if (now - this.alarmSetAt < 24 * 60 * 60 * 1000) return;
    this.alarmSetAt = now;
    void this.ctx.storage.setAlarm(now + LINK_TTL_MS);
  }

  async alarm() {
    if (this.host) return void (await this.ctx.storage.setAlarm(Date.now() + LINK_TTL_MS));
    this.hub.dispose();
    this.exists = false;
    await this.ctx.storage.deleteAll();
  }

  private toHost(m: LinkMsg) {
    try {
      this.host?.send(JSON.stringify(m));
    } catch {}
  }
}
