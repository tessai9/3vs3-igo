// 先生リンクの Durable Object。教育モードのブラウザ(WebSocket)と、外部エージェント(MCP)をつなぐ中継。
//   POST /init         リンクを作り、ブラウザ用の鍵(key)を返す(Worker から)
//   GET  ?key= (WebSocket)  生徒のブラウザがつなぐ(1本だけ。新しく来たら古い方を閉じる)
//   POST /revoke       リンクを無効にする(本文に key)
//   POST /mcp           エージェントの MCP 呼び出し
// 参加コードはエージェントに渡すもので、人に見られることもある。コードだけではブラウザ側にはなれないように、
// ブラウザは作ったときにだけ受け取る key でつなぐ。
// 盤面や会話は保存しない(メモリだけ)。保存するのは key だけで、使われなくなったら消す。
// つないだままだと無料枠(DO の実行時間)を使い続けるので、放置されたブラウザは切る。
import { DurableObject } from "cloudflare:workers";
import { CLOSE_IDLE, CLOSE_NO_AGENT, CLOSE_REPLACED, CLOSE_REVOKED, type HostMsg, type LinkMsg } from "../../src/shared/agent.js";
import { handleMcpHttp } from "./mcp.js";
import { TeacherHub } from "./teacher-hub.js";
import type { Env } from "./worker.js";

/** 最後に使われてから、リンクを消すまで */
export const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** ブラウザから何も届かない(対局が動かない)まま、この時間がたったら切る */
const HOST_IDLE_MS = 15 * 60_000;
/** エージェントが来ない・離れたまま、この時間がたったら切る */
const NO_AGENT_MS = 10 * 60_000;
const MSG_WINDOW_MS = 10_000;
const MSG_LIMIT = 120;
const MSG_MAX_BYTES = 8 * 1024;

export class TeacherLinkDO extends DurableObject<Env> {
  /** ブラウザ用の鍵。空ならリンクは無い(key の無い古いリンクも、無いものとして扱う) */
  private key = "";
  private host: WebSocket | null = null;
  private hub = new TeacherHub((m) => this.toHost(m));
  private alarmSetAt = 0;
  private lastHostAt = 0;
  private lastAgentAt = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.key = (await ctx.storage.get<string>("key")) ?? "";
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/init" && req.method === "POST") {
      if (this.key) return new Response("exists", { status: 409 });
      this.key = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
      await this.ctx.storage.put("key", this.key);
      this.keepAlive();
      return Response.json({ key: this.key });
    }
    if (!this.key) return new Response("link not found", { status: 404 });
    if (url.pathname.endsWith("/revoke")) {
      if ((await req.text()) !== this.key) return new Response("forbidden", { status: 403 });
      this.host?.close(CLOSE_REVOKED, "revoked");
      await this.remove();
      return new Response("ok");
    }
    this.keepAlive();
    if (url.pathname.endsWith("/mcp")) {
      this.lastAgentAt = Date.now();
      try {
        return await handleMcpHttp(req, this.hub);
      } catch (e) {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(e) } }, { status: 500 });
      }
    }
    if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    if (url.searchParams.get("key") !== this.key) return new Response("forbidden", { status: 403 });

    const pair = new WebSocketPair();
    const ws = pair[1];
    ws.accept();
    if (this.host) {
      try {
        this.host.close(CLOSE_REPLACED, "replaced");
      } catch {}
    }
    this.host = ws;
    this.hub.setHost(true);
    this.lastHostAt = this.lastAgentAt = Date.now();
    this.watchIdle();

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
      this.lastHostAt = now;
      this.hub.fromHost(msg);
    });
    const close = () => {
      if (this.host !== ws) return;
      this.dropHost();
    };
    ws.addEventListener("close", close);
    ws.addEventListener("error", close);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private dropHost() {
    this.host = null;
    this.hub.setHost(false);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** 放置されたブラウザを切る(テストでは IDLE_MS で短くする) */
  private watchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const test = Number(this.env.IDLE_MS) || 0;
    const hostEnd = this.lastHostAt + (test || HOST_IDLE_MS);
    const agentEnd = this.lastAgentAt + (test || NO_AGENT_MS);
    this.idleTimer = setTimeout(() => {
      const ws = this.host;
      if (!ws) return;
      const now = Date.now();
      const idle = now >= this.lastHostAt + (test || HOST_IDLE_MS);
      if (!idle && now < this.lastAgentAt + (test || NO_AGENT_MS)) return this.watchIdle();
      this.dropHost();
      if (idle) this.hub.closed("対局がしばらく動いていないので、つながりを切りました。wait_for_event をくり返さずに終わってください。利用者に声をかけられたら、また join してください。");
      ws.close(idle ? CLOSE_IDLE : CLOSE_NO_AGENT, "idle");
    }, Math.max(10, Math.min(hostEnd, agentEnd) - Date.now()));
  }

  private async remove() {
    if (this.host) this.dropHost();
    this.hub.dispose();
    // 残っている出来事や盤面を、同じコードの次のリンクに持ち越さない
    this.hub = new TeacherHub((m) => this.toHost(m));
    this.key = "";
    this.alarmSetAt = 0;
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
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
    await this.remove();
  }

  private toHost(m: LinkMsg) {
    try {
      this.host?.send(JSON.stringify(m));
    } catch {}
  }
}
