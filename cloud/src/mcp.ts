// 先生リンクの MCP サーバー(Streamable HTTP の、セッションを持たない最小限の実装)。
// POST で JSON-RPC を1つ受けて、JSON で1つ返す(SSE は使わない)。
// Claude Code なら: claude mcp add --transport http go3v3-teacher https://<host>/api/teacher/<id>/mcp
import { AGENT_SAY_MAX } from "../../src/shared/agent.js";
import type { TeacherHub } from "./teacher-hub.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** wait_for_event の既定と上限(秒)。HTTP を長く握りすぎないよう短めにする */
const WAIT_DEFAULT = 20;
const WAIT_MAX = 25;

export const INSTRUCTIONS = `3人対3人の囲碁アプリ「go3v3」の教育モードで、あなたは生徒(黒1)と組む先生です。黒2の森先生・黒3の林先生として振る舞います。
・wait_for_event を繰り返し呼んで、対局の出来事を受け取ってください。
・your_turn が来たら、20秒以内に play_move で候補手から1つ選んで打ってください(25秒過ぎると KataGo の最善手で自動的に打たれます)。
・生徒への講評・方針・質問への答えは say で、日本語の1〜2文で短く話してください。
・対局中は座標(D4 など)を言わず、「右上」「中央」のような場所と、狙い・調子で伝えてください。座標を言ってよいのは game_end の後の反省会だけです。
・強さは KataGo が持っています。良し悪しの判定(grade)や勝率はそれに従い、自分の読みで覆さないでください。`;

const TEACH_PROMPT = `${INSTRUCTIONS}

進め方:
1. wait_for_event を呼ぶ(何も無ければまた呼ぶ)。
2. 届いた出来事ごとに:
   - student_move: 生徒の手に、grade に合った短い講評を say する(毎手でなくてよい。好手はほめ、疑問手・悪手は大事な所を場所と狙いで伝える)。
   - your_turn: 候補手から方針に合う手を選んで play_move。comment に打つ狙いを1文(座標なし)。
   - hint_request: 今どのあたりが大事か、場所と狙いと調子で助言する(打つ場所はピンポイントで言わない)。
   - question: 生徒の質問に答える。
   - game_end: 反省会。大事だった手を座標つきで2〜3個振り返り、総評を say する。
3. 1 に戻る。生徒が「もう一局」を選べば次の game_start が来ます。closed が来たら終わってください。`;

const TOOLS = [
  {
    name: "wait_for_event",
    description: "対局の新しい出来事(game_start / student_move / your_turn / opponent_move / teacher_move / hint_request / question / game_end)を待って受け取る。最大25秒待ち、何も無ければ空で返る。最後に今の盤面も付く。",
    inputSchema: {
      type: "object",
      properties: { timeout_seconds: { type: "number", description: `待つ秒数(1〜${WAIT_MAX}、既定 ${WAIT_DEFAULT})` } },
      additionalProperties: false,
    },
  },
  {
    name: "get_situation",
    description: "今の盤面・手番・形勢と、先生の番なら候補手を返す。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "say",
    description: `先生として生徒のチャットに話す(${AGENT_SAY_MAX}文字まで)。対局中は座標を言わない(言っても伏せ字になる)。`,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "話す内容(日本語、1〜2文)" },
        teacher: { type: "string", enum: ["森先生", "林先生"], description: "どちらの先生として話すか(既定は森先生)" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "play_move",
    description: "先生の番(your_turn)に、渡された候補手から1つ選んで打つ。候補手以外は打てない。",
    inputSchema: {
      type: "object",
      properties: {
        move: { type: "string", description: "候補手の座標(例: D4)か pass" },
        comment: { type: "string", description: "打つときに生徒へ話す狙い(座標なしの1文、省略可)" },
      },
      required: ["move"],
      additionalProperties: false,
    },
  },
];

type Json = Record<string, unknown>;
type RpcReq = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json };

const ok = (id: RpcReq["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const err = (id: RpcReq["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** JSON-RPC を1つ処理する。通知(id なし)なら null */
export async function handleRpc(req: RpcReq, hub: TeacherHub): Promise<Json | null> {
  if (!req || typeof req !== "object" || typeof req.method !== "string") return err(null, -32600, "invalid request");
  const isNotification = req.id === undefined;
  const p = (req.params ?? {}) as Json;
  if (isNotification) return null;
  switch (req.method) {
    case "initialize": {
      const asked = String(p.protocolVersion ?? "");
      const info = (p.clientInfo ?? {}) as Json;
      hub.touchAgent(typeof info.name === "string" ? info.name : undefined);
      return ok(req.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: "go3v3-teacher", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(req.id, {});
    case "tools/list":
      return ok(req.id, { tools: TOOLS });
    case "prompts/list":
      return ok(req.id, { prompts: [{ name: "teach", description: "go3v3 の教育モードで先生を始める" }] });
    case "prompts/get":
      if (p.name !== "teach") return err(req.id, -32602, "unknown prompt");
      return ok(req.id, { description: "go3v3 の先生", messages: [{ role: "user", content: { type: "text", text: TEACH_PROMPT } }] });
    case "tools/call":
      hub.touchAgent();
      return ok(req.id, await callTool(String(p.name ?? ""), (p.arguments ?? {}) as Json, hub));
    default:
      return err(req.id, -32601, `method not found: ${req.method}`);
  }
}

async function callTool(name: string, args: Json, hub: TeacherHub) {
  switch (name) {
    case "wait_for_event": {
      const sec = Math.min(WAIT_MAX, Math.max(1, Number(args.timeout_seconds) || WAIT_DEFAULT));
      const evs = await hub.wait(sec * 1000);
      hub.touchAgent();
      const body = evs.length ? evs.map((e) => `[${e.seq}] ${e.kind}\n${e.text}`).join("\n\n") : "(新しい出来事はありません。もう一度 wait_for_event を呼んでください)";
      const host = hub.hostConnected ? "" : "\n\n(生徒のブラウザは今つながっていません)";
      const board = evs.length && hub.situation ? `\n\n--- 今の局面 ---\n${hub.situation}` : "";
      return text(body + host + board);
    }
    case "get_situation": {
      const turn = hub.turnInfo();
      const t = turn ? `\n\n先生の番(${turn.teacher === 1 ? "林先生" : "森先生"})です。候補手: ${turn.candidates.map((c) => `${c.move}(黒の勝率${Math.round(c.winrate * 100)}%)`).join(", ")}` : "";
      return text((hub.situation || "(まだ対局の情報がありません)") + t + (hub.hostConnected ? "" : "\n\n(生徒のブラウザは今つながっていません)"));
    }
    case "say": {
      const e = hub.say(args.teacher === "林先生" ? 1 : 0, String(args.text ?? ""));
      return e ? text(e, true) : text("話しました。");
    }
    case "play_move": {
      const e = hub.play(String(args.move ?? ""), typeof args.comment === "string" ? args.comment : undefined);
      return e ? text(e, true) : text("打ちました。");
    }
    default:
      return text(`unknown tool: ${name}`, true);
  }
}

/** HTTP の入口。1件か配列(古い版のバッチ)を受ける */
export async function handleMcpHttp(req: Request, hub: TeacherHub): Promise<Response> {
  if (req.method === "GET") return new Response("SSE is not supported", { status: 405, headers: { allow: "POST, DELETE" } });
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  if (raw.length > 64 * 1024) return Response.json(err(null, -32600, "too large"), { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json(err(null, -32700, "parse error"), { status: 400 });
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.slice(0, 16).map((b) => handleRpc(b as RpcReq, hub)))).filter((x) => x);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const res = await handleRpc(body as RpcReq, hub);
  return res ? Response.json(res) : new Response(null, { status: 202 });
}
