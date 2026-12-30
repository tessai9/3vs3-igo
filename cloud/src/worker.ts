// Cloudflare Workers の入口。
//   GET  /api/queue?name=..        (WebSocket) クイックマッチの待ち行列に並ぶ
//   POST /api/rooms                フレンド部屋を作り、招待コードを返す
//   GET  /api/rooms/:id/ws?name=&token=   (WebSocket) 対局部屋に入る
//   POST /api/teacher              教育モードに外部AIエージェントを先生として招くリンクを作る
//   GET  /api/teacher/:id/ws?key=  (WebSocket) 教育モードのブラウザがリンクにつなぐ(key は作った人だけが持つ)
//   POST /api/teacher/:id/revoke   参加コードを無効にする(本文に key)
//   POST /api/teacher/:id/mcp      エージェントの MCP(Streamable HTTP、Claude Code 用。リンクごとの URL)
//   POST /api/feedback             遊んだあとの感想を受け取る
//   GET  /api/feedback             感想の一覧を CSV で返す(パスワードは FEEDBACK_KEY)
//   POST /mcp                      エージェントの MCP の共通の入口(スマホの Claude アプリ・Meta Muse 用。参加コードで対局を選ぶ)
// どの入口も、IPごとのレート制限(Workers Rate Limiting、無料プランで使える)をかける。
// 旧UI向けの自由部屋ルート /ws?room= は、誰でも部屋をいくらでも作れてしまうので廃止した。
// 対局の中身は既存の src/server/room.ts をそのまま Durable Object の中で動かす。
import { inviteCode, isInviteCode } from "./queue.js";
import { handleMcpHttp, handleSharedRpc, type Json } from "./mcp.js";
import { accessEntry, type Note } from "./access-log.js";
import { BODY_MAX, parseFeedback } from "../../src/shared/feedback.js";
import { JOIN_CODE_CHARS, isJoinCode, normalizeJoinCode } from "../../src/shared/agent.js";
export { MatchmakerDO } from "./matchmaker-do.js";
export { GameRoomDO } from "./room-do.js";
export { TeacherLinkDO } from "./teacher-do.js";
export { FeedbackDO } from "./feedback-do.js";

export interface Env {
  MATCHMAKER: DurableObjectNamespace;
  ROOM: DurableObjectNamespace;
  TEACHER: DurableObjectNamespace;
  FEEDBACK: DurableObjectNamespace;
  /** 感想の一覧を見るためのパスワード(Secret)。短いもの・未登録なら、だれも見られない */
  FEEDBACK_KEY?: string;
  /** 待ち時間(ms)。テストでは短くする */
  QUEUE_WAIT_MS?: string;
  CPU_DELAY_MS?: string;
  MOVE_SECONDS?: string;
  /** 放置とみなす時間(ms)。テストで短くするときだけ使う */
  IDLE_MS?: string;
  /** 部屋を作る回数の制限(IPごと) */
  CREATE_LIMITER?: RateLimit;
  /** WebSocket 接続の回数の制限(IPごと) */
  CONNECT_LIMITER?: RateLimit;
  /** 感想を送る・一覧を開く回数の制限(IPごと、別々に数える) */
  FEEDBACK_LIMITER?: RateLimit;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

const tooMany = () => json({ error: "too many requests" }, 429);

/** 制限に引っかかったら true。バインディングが無い環境(テストなど)では制限しない */
async function limited(limiter: RateLimit | undefined, req: Request, note: Note, prefix = ""): Promise<boolean> {
  if (!limiter) return false;
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: prefix + ip });
  if (!success) note.limited = true;
  return !success;
}

const FEEDBACK_KEY_MIN = 16;

/** 感想の一覧を見てよいか。ブラウザで開けるように Basic 認証を使う(ユーザー名は何でもよい) */
async function canReadFeedback(req: Request, key: string): Promise<boolean> {
  const m = (req.headers.get("authorization") ?? "").match(/^Basic (\S+)$/i);
  if (!m) return false;
  let given: string;
  try {
    given = atob(m[1]);
  } catch {
    return false;
  }
  given = given.slice(given.indexOf(":") + 1);
  // かかった時間から鍵を推測されないように、同じ長さのハッシュどうしを比べる
  const hash = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await hash(given), await hash(key));
}

async function handleFeedback(req: Request, env: Env, note: Note): Promise<Response> {
  const store = env.FEEDBACK.get(env.FEEDBACK.idFromName("global"));
  if (req.method === "POST") {
    if (await limited(env.FEEDBACK_LIMITER, req, note)) return tooMany();
    // 1文字は最大3バイト。大きすぎる本文は読む前に断る
    if (Number(req.headers.get("content-length") ?? 0) > BODY_MAX * 3) return json({ error: "too large" }, 413);
    const fb = parseFeedback(await req.text());
    if (!fb) return json({ error: "bad request" }, 400);
    const r = await store.fetch("https://feedback/add", { method: "POST", body: JSON.stringify(fb) });
    return json({ ok: r.ok }, r.status);
  }
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  if (await limited(env.FEEDBACK_LIMITER, req, note, "read:")) return tooMany();
  const key = env.FEEDBACK_KEY ?? "";
  if (key.length < FEEDBACK_KEY_MIN) return new Response(`FEEDBACK_KEY(${FEEDBACK_KEY_MIN}文字以上)を登録すると見られます`, { status: 503 });
  if (!(await canReadFeedback(req, key))) {
    // 鍵なしの1回目は、ブラウザがパスワードを聞く前の普通の動き
    if (req.headers.has("authorization")) note.guess = true;
    return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="go3v3 feedback"' } });
  }
  const r = await store.fetch("https://feedback/csv");
  return new Response(r.body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="go3v3-feedback.csv"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * 新しいリンクの参加コード(8文字、約40ビット)。スマホでエージェントに伝えやすい長さにした。
 * 当て推量は、MCP の入口のレート制限(IPごとに1分120回)があるので現実的でない
 */
function joinCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => JOIN_CODE_CHARS[b % JOIN_CODE_CHARS.length]).join("");
}

async function handle(req: Request, env: Env, note: Note): Promise<Response> {
  const url = new URL(req.url);
  const isWs = req.headers.get("upgrade") === "websocket";
  if (isWs && (await limited(env.CONNECT_LIMITER, req, note))) return tooMany();
  if (url.pathname === "/api/queue") {
    // 待ち行列は1つの Durable Object にまとめる(カジュアル規模なら1つで足りる)
    return env.MATCHMAKER.get(env.MATCHMAKER.idFromName("global")).fetch(req);
  }
  if (url.pathname === "/api/rooms" && req.method === "POST") {
    if (await limited(env.CREATE_LIMITER, req, note)) return tooMany();
    for (let i = 0; i < 3; i++) {
      const code = inviteCode();
      const stub = env.ROOM.get(env.ROOM.idFromName(`friend:${code}`));
      const r = await stub.fetch("https://room/init", { method: "POST", body: JSON.stringify({ mode: "friend", roomId: code }) });
      if (r.ok) return json({ code });
    }
    return json({ error: "could not create a room" }, 503);
  }
  if (url.pathname === "/api/teacher" && req.method === "POST") {
    if (await limited(env.CREATE_LIMITER, req, note)) return tooMany();
    for (let i = 0; i < 3; i++) {
      const id = joinCode();
      const r = await env.TEACHER.get(env.TEACHER.idFromName(id)).fetch("https://link/init", { method: "POST" });
      if (r.ok) return json({ id, ...((await r.json()) as { key: string }) });
    }
    return json({ error: "could not create a link" }, 503);
  }
  const t = url.pathname.match(/^\/api\/teacher\/([A-Za-z0-9-]{8,9})\/(ws|mcp|revoke)$/);
  if (t) {
    // MCP の長い待ち(wait_for_event)も1回と数える。CONNECT_LIMITER は1分120回なので足りる
    if (!isWs && (await limited(env.CONNECT_LIMITER, req, note))) return tooMany();
    const code = normalizeJoinCode(t[1]);
    if (!isJoinCode(code)) return new Response("not found", { status: 404 });
    const link = env.TEACHER.get(env.TEACHER.idFromName(code));
    if (t[2] !== "revoke") return link.fetch(req);
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    // アプリ(別オリジン)からも結果を読めるように、CORS のヘッダーを付けて返す
    const r = await link.fetch(req);
    return json({ ok: r.ok }, r.status);
  }
  if (url.pathname === "/mcp") {
    if (await limited(env.CONNECT_LIMITER, req, note)) return tooMany();
    return handleMcpHttp(req, (rpc) =>
      handleSharedRpc(rpc, async (code, r) => {
        const res = await env.TEACHER.get(env.TEACHER.idFromName(code)).fetch("https://link/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(r),
        });
        if (res.status === 404) {
          note.guess = true;
          return undefined;
        }
        return res.status === 202 ? null : ((await res.json()) as Json);
      }),
      false,
    );
  }
  const m = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9-]{6,64})\/ws$/);
  if (m) {
    const id = m[1];
    const name = isInviteCode(id.toUpperCase()) ? `friend:${id.toUpperCase()}` : `match:${id}`;
    return env.ROOM.get(env.ROOM.idFromName(name)).fetch(req);
  }
  if (url.pathname === "/api/feedback") return handleFeedback(req, env, note);
  if (url.pathname === "/api/health") return json({ ok: true });
  return new Response("not found", { status: 404 });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const note: Note = {};
    const start = Date.now();
    let status = 500;
    try {
      const res = await handle(req, env, note);
      status = res.status;
      return res;
    } finally {
      // 失敗して例外になったときも残す
      console.log(accessEntry(req, status, Date.now() - start, note));
    }
  },
} satisfies ExportedHandler<Env>;
