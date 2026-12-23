// 先生リンク(外部AIエージェントの先生)のE2E: ブラウザ役の WebSocket と、エージェント役の MCP 呼び出し。
import WebSocket from "ws";
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const WS = BASE.replace(/^http/, "ws");

let rpcId = 0;
async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assert.equal(r.status, 200);
  return (await r.json()).result;
}

const { id, key } = await (await fetch(`${BASE}/api/teacher`, { method: "POST" })).json();
assert.match(id, /^[A-HJKMNP-Z2-9]{8}$/);
const mcp = `${BASE}/api/teacher/${id}/mcp`;
assert.equal((await fetch(`${BASE}/api/teacher/aaaaaaaaaaaaaaaaaaaa/mcp`, { method: "POST", body: "{}" })).status, 404);
assert.equal((await fetch(`${BASE}/api/teacher/ZZZZ-ZZZZ/mcp`, { method: "POST", body: "{}" })).status, 404);

// 参加コードを知っているだけ(key 無し・違う key)では、ブラウザ側になれない
for (const q of ["", "?key=", "?key=nope"]) {
  const bad = new WebSocket(`${WS}/api/teacher/${id}/ws${q}`);
  assert.equal(await new Promise((r) => bad.on("unexpected-response", (_q, res) => r(res.statusCode)).on("open", () => r(101))), 403);
}

// ブラウザ役
const host = new WebSocket(`${WS}/api/teacher/${id}/ws?key=${key}`);
const fromLink = [];
host.on("message", (d) => fromLink.push(JSON.parse(String(d))));
await new Promise((res, rej) => (host.on("open", res), host.on("error", rej)));
const waitMsg = async (pred) => {
  for (let i = 0; i < 100; i++) {
    const m = fromLink.find(pred);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timeout: " + JSON.stringify(fromLink));
};

// エージェント役
const init = await rpc(mcp, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-agent", version: "1" } });
assert.equal(init.serverInfo.name, "go3v3-teacher");
await waitMsg((m) => m.t === "agent" && m.active && m.name === "e2e-agent");

// 待っている間に出来事が届く
const waiting = rpc(mcp, "tools/call", { name: "wait_for_event", arguments: { timeout_seconds: 5 } });
host.send(JSON.stringify({ t: "situation", s: { learn: true, size: 9, board: "0".repeat(81), last: null, no: 0, status: "playing", turnSeat: 1, captures: [0, 0] } }));
host.send(JSON.stringify({ t: "turn", req: 1, teacher: 0, turn: { no: 2, seconds: 20, role: { k: "teacher" } }, candidates: [{ move: "E5", winrate: 0.55 }] }));
const got = (await waiting).content[0].text;
assert.match(got, /your_turn\n森先生\(黒2\)の番/);
assert.match(got, /次は黒2の番/);

const played = await rpc(mcp, "tools/call", { name: "play_move", arguments: { move: "E5", comment: "中央を固めます" } });
assert.equal(played.isError, undefined);
await waitMsg((m) => m.t === "play" && m.req === 1 && m.move === "E5" && m.comment === "中央を固めます");
const said = await rpc(mcp, "tools/call", { name: "say", arguments: { text: "いい調子です", teacher: "林先生" } });
assert.equal(said.isError, undefined);
await waitMsg((m) => m.t === "say" && m.teacher === 1 && m.text === "いい調子です");

// 共通の入口(スマホのエージェント用): 参加コードをツールに付けて呼ぶ。ハイフン・小文字でもよい
const shared = `${BASE}/mcp`;
const sinit = await rpc(shared, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "phone", version: "1" } });
assert.equal(sinit.serverInfo.name, "go3v3-teacher");
const stools = await rpc(shared, "tools/list", {});
assert.ok(stools.tools.every((t) => t.inputSchema.required.includes("code")));
const code = `${id.slice(0, 4)}-${id.slice(4)}`.toLowerCase();
const joined = await rpc(shared, "tools/call", { name: "join", arguments: { code } });
assert.match(joined.content[0].text, /参加しました/);
assert.match(joined.content[0].text, /go3v3 以外のツール/);
const said2 = await rpc(shared, "tools/call", { name: "say", arguments: { code, text: "スマホからこんにちは" } });
assert.equal(said2.isError, undefined);
await waitMsg((m) => m.t === "say" && m.text === "スマホからこんにちは");
const missing = await rpc(shared, "tools/call", { name: "join", arguments: { code: "ZZZZ-ZZZZ" } });
assert.equal(missing.isError, true);

// まとめ送りは断る(レート制限をすり抜けて、たくさんのコードを試せないように)
const batch = await fetch(shared, { method: "POST", body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]) });
assert.equal(batch.status, 400);

// 参加コードの無効化: key が違えば断り、合っていればブラウザもエージェントも使えなくなる
const revoke = (body) => fetch(`${BASE}/api/teacher/${id}/revoke`, { method: "POST", body });
assert.equal((await revoke("nope")).status, 403);
const closed = new Promise((r) => host.on("close", r));
assert.equal((await revoke(key)).status, 200);
assert.equal(await closed, 4003);
assert.equal((await rpc(shared, "tools/call", { name: "join", arguments: { code } })).isError, true);
console.log("teacher link e2e ok");
