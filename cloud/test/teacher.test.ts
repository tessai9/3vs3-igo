import { test } from "node:test";
import assert from "node:assert/strict";
import { TeacherHub } from "../src/teacher-hub.ts";
import { handleRpc, handleSharedRpc } from "../src/mcp.ts";
import type { LinkMsg } from "../../src/shared/agent.ts";

function hub() {
  const sent: LinkMsg[] = [];
  let now = 1_000_000;
  const h = new TeacherHub((m) => sent.push(m), () => now);
  h.setHost(true);
  sent.length = 0;
  return { h, sent, tick: (ms: number) => (now += ms) };
}

test("出来事は wait で1回だけ渡り、来るまで待つ", async () => {
  const { h } = hub();
  h.fromHost({ t: "event", kind: "game_start", text: "開始" });
  const a = await h.wait(1000);
  assert.deepEqual(a.map((e) => e.kind), ["game_start"]);
  const waiting = h.wait(5000);
  setTimeout(() => h.fromHost({ t: "event", kind: "student_move", text: "1手目" }), 10);
  const b = await waiting;
  assert.deepEqual(b.map((e) => e.kind), ["student_move"]);
  assert.deepEqual(await h.wait(20), []);
  h.dispose();
});

test("play_move は候補手だけ受け付け、1回でおしまい", () => {
  const { h, sent } = hub();
  assert.match(h.play("D4")!, /あなたの番ではありません/);
  h.fromHost({ t: "turn", req: 7, teacher: 1, text: "番です", candidates: [{ move: "E5", winrate: 0.6 }, { move: "C3", winrate: 0.55 }] });
  assert.match(h.play("A1")!, /E5, C3/);
  assert.equal(h.play("c3", "右下を固めます"), null);
  assert.deepEqual(sent.at(-1), { t: "play", req: 7, move: "C3", comment: "右下を固めます" });
  assert.match(h.play("E5")!, /あなたの番ではありません/);
  h.dispose();
});

test("時間切れの先生の番には打てない", () => {
  const { h, tick } = hub();
  h.fromHost({ t: "turn", req: 1, teacher: 0, text: "", candidates: [{ move: "E5", winrate: 0.6 }] });
  tick(31_000);
  assert.match(h.play("E5")!, /あなたの番ではありません/);
  h.dispose();
});

test("say は長さを確かめ、ブラウザが無ければ断る", () => {
  const { h, sent } = hub();
  assert.equal(h.say(1, "いい手です"), null);
  assert.deepEqual(sent.at(-1), { t: "say", teacher: 1, text: "いい手です" });
  assert.ok(h.say(0, "あ".repeat(301)));
  h.setHost(false);
  assert.match(h.say(0, "こんにちは")!, /つながっていません/);
  h.dispose();
});

test("MCP 呼び出しでエージェントが来たことをブラウザに知らせ、しばらく来なければ外す", () => {
  const { h, sent, tick } = hub();
  h.touchAgent("claude-code");
  assert.deepEqual(sent.at(-1), { t: "agent", active: true, name: "claude-code" });
  tick(91_000);
  h.checkIdle();
  assert.deepEqual(sent.at(-1), { t: "agent", active: false });
  h.dispose();
});

test("参加中の MCP 呼び出しは、3秒に1回まで seen で知らせる", () => {
  const { h, sent, tick } = hub();
  h.touchAgent();
  const n = sent.length;
  tick(1000);
  h.touchAgent();
  assert.equal(sent.length, n);
  tick(2500);
  h.touchAgent();
  assert.deepEqual(sent.at(-1), { t: "seen" });
  assert.equal(sent.length, n + 1);
  h.dispose();
});

test("MCP: initialize・tools/list・tools/call", async () => {
  const { h, sent } = hub();
  const init = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test" } } }, h)) as any;
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.match(init.result.instructions, /座標/);
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, h), null);
  const list = (await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, h)) as any;
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ["join", "wait_for_event", "get_situation", "say", "play_move"]);

  h.fromHost({ t: "situation", text: "盤面" });
  h.fromHost({ t: "event", kind: "question", text: "なぜ?" });
  const w = (await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wait_for_event", arguments: { timeout_seconds: 1 } } }, h)) as any;
  assert.match(w.result.content[0].text, /question\nなぜ\?/);
  assert.match(w.result.content[0].text, /盤面/);

  const s = (await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "say", arguments: { text: "よい質問です", teacher: "林先生" } } }, h)) as any;
  assert.equal(s.result.isError, undefined);
  assert.deepEqual(sent.at(-1), { t: "say", teacher: 1, text: "よい質問です" });

  const bad = (await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "play_move", arguments: { move: "D4" } } }, h)) as any;
  assert.equal(bad.result.isError, true);
  const unknown = (await handleRpc({ jsonrpc: "2.0", id: 6, method: "nope" }, h)) as any;
  assert.equal(unknown.error.code, -32601);
  h.dispose();
});

test("MCP の共通の入口: 参加コード付きのツール、tools/call はコードのリンクへ回す", async () => {
  const list = (await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, null)) as any;
  for (const t of list.result.tools) assert.ok(t.inputSchema.required.includes("code"), t.name);
  const init = (await handleSharedRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }, async () => undefined)) as any;
  assert.equal(init.result.serverInfo.name, "go3v3-teacher");

  const seen: string[] = [];
  const forward = async (code: string) => {
    seen.push(code);
    return code === "ABCDEFGH" ? { jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "ok" }] } } : undefined;
  };
  const call = (code: string) => handleSharedRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "join", arguments: { code } } }, forward) as Promise<any>;
  assert.equal((await call("abcd-efgh")).result.content[0].text, "ok");
  assert.deepEqual(seen, ["ABCDEFGH"]);
  assert.match((await call("ZZZZ-ZZZZ")).result.content[0].text, /見つかりません/);
  assert.match((await call("??")).result.content[0].text, /参加コード/);
  assert.equal(seen.length, 2);
});
