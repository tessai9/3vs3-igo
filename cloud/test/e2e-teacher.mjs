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

const { id } = await (await fetch(`${BASE}/api/teacher`, { method: "POST" })).json();
assert.match(id, /^[A-HJKMNP-Z2-9]{8}$/);
const mcp = `${BASE}/api/teacher/${id}/mcp`;
assert.equal((await fetch(`${BASE}/api/teacher/aaaaaaaaaaaaaaaaaaaa/mcp`, { method: "POST", body: "{}" })).status, 404);
assert.equal((await fetch(`${BASE}/api/teacher/ZZZZ-ZZZZ/mcp`, { method: "POST", body: "{}" })).status, 404);

// ブラウザ役
const host = new WebSocket(`${WS}/api/teacher/${id}/ws`);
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
host.send(JSON.stringify({ t: "situation", text: "盤面テキスト" }));
host.send(JSON.stringify({ t: "turn", req: 1, teacher: 0, text: "森先生の番", candidates: [{ move: "E5", winrate: 0.55 }] }));
const got = (await waiting).content[0].text;
assert.match(got, /your_turn\n森先生の番/);
assert.match(got, /盤面テキスト/);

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
const said2 = await rpc(shared, "tools/call", { name: "say", arguments: { code, text: "スマホからこんにちは" } });
assert.equal(said2.isError, undefined);
await waitMsg((m) => m.t === "say" && m.text === "スマホからこんにちは");
const missing = await rpc(shared, "tools/call", { name: "join", arguments: { code: "ZZZZ-ZZZZ" } });
assert.equal(missing.isError, true);

host.close();
console.log("teacher link e2e ok");
