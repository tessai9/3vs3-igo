import { test } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/shared/room.ts";
import { sgfFileName, sgfResult, toSgf } from "../src/shared/sgf.ts";
import type { RoomView, ServerMsg } from "../src/shared/protocol.ts";

const seats = [
  ["た]ろう", 1, 0],
  ["CPU-A", 1, 1],
  ["CPU-B", 1, 2],
  ["はなこ", 2, 0],
  ["CPU-C", 2, 1],
  ["CPU-D", 2, 2],
].map(([name, color, index]) => ({ name, color, index, kind: "human", online: true })) as RoomView["seats"];

test("SGF: ヘッダ(盤・コミ・ルール・チーム名・結果)と着手・パスを書く", () => {
  const sgf = toSgf({
    size: 9,
    komi: 7,
    moves: [40, 0, null, 80],
    seats,
    result: { black: 45, white: 36, komi: 7, winner: 1, ownership: [], reason: "pass" },
    date: new Date(2026, 11, 21),
  });
  assert.match(sgf, /^\(;GM\[1\]FF\[4\]CA\[UTF-8\]/);
  assert.match(sgf, /SZ\[9\]KM\[7\]RU\[Chinese\]DT\[2026-12-21\]/);
  assert.match(sgf, /PB\[た\\]ろう・CPU-A・CPU-B\]/, "] はエスケープする");
  assert.match(sgf, /PW\[はなこ・CPU-C・CPU-D\]/);
  assert.match(sgf, /RE\[B\+2\]/);
  const moves = [...sgf.matchAll(/;([BW])\[([a-z]*)\]C\[([^\]]*)\]/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(moves, [
    ["B", "ee", "黒1 た\\"], // コメント内も ] がエスケープされる(正規表現はそこで止まる)
    ["W", "aa", "白1 はなこ"],
    ["B", "", "黒2 CPU-A"],
    ["W", "ii", "白2 CPU-C"],
  ]);
  assert.ok(sgf.endsWith(")\n"));
});

test("SGF: 結果の書き方", () => {
  assert.equal(sgfResult(null), null);
  assert.equal(sgfResult({ black: 0, white: 0, komi: 7, winner: 2, ownership: [], reason: "resign" }), "W+R");
  assert.equal(sgfResult({ black: 40, white: 41, komi: 7, winner: 2, ownership: [], reason: "pass" }), "W+8");
  assert.match(sgfFileName(new Date(2026, 0, 2, 3, 4)), /^go3v3-20260102-0304\.sgf$/);
});

test("部屋の状態: 手順は終局後だけ届く", () => {
  const room = new Room("t", { cpuDelayMs: 60_000, moveSeconds: 600 });
  let last: RoomView | null = null;
  room.join("a", (m: ServerMsg) => m.t === "state" && (last = m.room));
  room.handle("a", { t: "hello", name: "あ" });
  room.handle("a", { t: "sit", seat: 0 });
  room.handle("a", { t: "start", size: 9 });
  room.handle("a", { t: "move", point: 40 });
  assert.deepEqual(last!.moves, []);
  room.handle("a", { t: "resign" });
  assert.equal(last!.status, "ended");
  assert.deepEqual(last!.moves, [40]);
  room.dispose();
});
