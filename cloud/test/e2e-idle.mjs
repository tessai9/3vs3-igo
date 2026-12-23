// 放置した接続が切られること。wrangler dev を --var IDLE_MS:1500 で立ち上げて流す(run-e2e.sh)。
import WebSocket from "ws";
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://127.0.0.1:8788";
const WS = BASE.replace(/^http/, "ws");
const post = async (p, body) => (await fetch(BASE + p, { method: "POST", body: body && JSON.stringify(body) })).json();
const closeCode = (ws) => new Promise((r) => ws.on("close", r));
const open = (ws) => new Promise((res, rej) => ws.on("open", res).on("error", rej));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 友達部屋: 操作している間は切れず、止めると全員が切れる
const { code } = await post("/api/rooms");
const a = new WebSocket(`${WS}/api/rooms/${code}/ws?name=a`);
const b = new WebSocket(`${WS}/api/rooms/${code}/ws?name=b`);
const closed = Promise.all([closeCode(a), closeCode(b)]);
await Promise.all([open(a), open(b)]);
for (let i = 0; i < 6; i++) {
  a.send(JSON.stringify({ t: "sit", seat: i % 2 }));
  await sleep(500);
}
assert.equal(a.readyState, WebSocket.OPEN, "操作している間は切れない");
assert.deepEqual(await closed, [4001, 4001]);
// 切れたあとも、つなぎ直せば入れる
const again = new WebSocket(`${WS}/api/rooms/${code}/ws?name=a`);
await open(again);
again.close();

const rpc = (id, name, args = {}) => post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { code: id, ...args } } });
// 中継: 対局が動かなければ切れ、エージェントには終わるように伝える
{
  const { id, key } = await post("/api/teacher");
  const host = new WebSocket(`${WS}/api/teacher/${id}/ws?key=${key}`);
  const end = closeCode(host);
  await open(host);
  const got = await rpc(id, "wait_for_event", { timeout_seconds: 10 });
  assert.match(got.result.content[0].text, /closed\n/);
  assert.ok([4001, 4002].includes(await end));
}
// 中継: 対局は動いていても、エージェントが来なければ切れる
{
  const { id, key } = await post("/api/teacher");
  const host = new WebSocket(`${WS}/api/teacher/${id}/ws?key=${key}`);
  const end = closeCode(host);
  await open(host);
  const t = setInterval(() => host.readyState === WebSocket.OPEN && host.send(JSON.stringify({ t: "turn_expired", req: 0 })), 200);
  assert.equal(await end, 4002);
  clearInterval(t);
}
console.log("ok - 放置した接続を切る");
process.exit(0);
