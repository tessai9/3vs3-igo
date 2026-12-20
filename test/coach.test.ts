import { test } from "node:test";
import assert from "node:assert/strict";
import { Game } from "../src/shared/game.ts";
import { adviceTalk, areaName, describeMove, gradeMove, intentOf, placeName, planTalk } from "../src/shared/coach.ts";
import { Room } from "../src/shared/room.ts";
import type { RoomView, ServerMsg } from "../src/shared/protocol.ts";

/** "x" で始まる行を上から並べた盤を作る(B=黒 W=白)。手番は toPlay */
function board(rows: string[], toPlay: 1 | 2 = 1): Game {
  const g = new Game(rows.length);
  rows.forEach((r, y) => [...r].forEach((c, x) => (g.board[g.idx(x, y)] = c === "B" ? 1 : c === "W" ? 2 : 0)));
  g.toPlay = toPlay;
  return g;
}

test("取る手・アタリを逃げる手・アタリにする手を言葉にする", () => {
  const g = board([
    ".W.......",
    "WB.......",
    ".W.......",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
  ], 2);
  // 白が (2,1) に打つと黒1子を取る
  assert.deepEqual(describeMove(g, g.idx(2, 1)).slice(0, 1), ["相手の石を1子取る"]);
  // 黒の番なら (2,1) はアタリを逃げる手
  g.toPlay = 1;
  assert.ok(describeMove(g, g.idx(2, 1)).includes("アタリの石を逃げる"));
  // 打てない所は空
  assert.deepEqual(describeMove(g, g.idx(1, 1)), []);
  assert.deepEqual(describeMove(g, null), ["パスして終局に向かう"]);
});

test("つなぐ手と、打った石がアタリになる手", () => {
  const g = board([
    ".........",
    ".B.B.....",
    "..W......",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
  ]);
  assert.ok(describeMove(g, g.idx(2, 1)).includes("自分の石をつなぐ"));
  const h = board([
    ".W.......",
    "W.W......",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
    ".........",
  ]);
  assert.ok(describeMove(h, h.idx(1, 1)).includes("ただし打った石がアタリになる"));
});

test("序盤の隅、評価の段階、場所の名前", () => {
  const g = new Game(9);
  assert.deepEqual(describeMove(g, g.idx(2, 2)), ["隅を占める(序盤は隅から)"]);
  assert.equal(gradeMove(0.5, true), "best");
  assert.equal(gradeMove(0.02, false), "good");
  assert.equal(gradeMove(0.07, false), "ok");
  assert.equal(gradeMove(0.15, false), "dubious");
  assert.equal(gradeMove(0.3, false), "bad");
  assert.equal(placeName(9, g.idx(0, 0)), "左上");
  assert.equal(placeName(9, g.idx(4, 4)), "中央");
  assert.equal(placeName(9, g.idx(8, 4)), "右");
  assert.equal(placeName(9, g.idx(4, 8)), "下");
});

test("教育モード向けの部屋: 時間無制限・CPU席の名前・相手が打ってもピンが残る・onMove", async () => {
  const moves: [number, number | null][] = [];
  const room = new Room("learn", {
    moveSeconds: 0,
    cpuDelayMs: 0,
    cpuNames: [undefined, "森先生", "林先生"],
    keepPinsOnOpponentMove: true,
    // 先生・相手は左上から順に空いている所へ打つ
    cpu: (g) => g.board.findIndex((c, p) => c === 0 && g.tryPlay(p).ok),
    onMove: (before, seat, point) => moves.push([seat, point]),
  });
  let view: RoomView | null = null;
  room.join("me", (m: ServerMsg) => m.t === "state" && (view = m.room));
  room.handle("me", { t: "hello", name: "生徒" });
  room.handle("me", { t: "sit", seat: 0 });
  room.handle("me", { t: "start", size: 9 });
  const v = () => view as unknown as RoomView;
  assert.equal(v().deadline, null, "時間無制限なら締切が無い");
  assert.equal(v().seats[1].name, "森先生");
  assert.equal(v().seats[4].name, "CPU");
  room.handle("me", { t: "move", point: 40 });
  // 白の番に黒のピンを立てる → 白が打っても残る
  room.handle("me", { t: "pin", point: 20 });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(moves.length >= 2, "CPUが打った");
  assert.deepEqual(moves[0], [0, 40]);
  assert.equal(moves[1][0], 3, "次は白1");
  // 先生(黒2)が打つと黒のピンは消える
  assert.ok(moves.some(([s]) => s === 1));
  assert.equal(room.teamPins(1).length, 0);
  room.dispose();
});

test("相手が打ってもピンが残るのは keepPinsOnOpponentMove のときだけ", () => {
  for (const keep of [false, true]) {
    const room = new Room("t", { cpuDelayMs: 60_000, moveSeconds: 600, keepPinsOnOpponentMove: keep });
    room.join("a", () => {});
    room.join("b", () => {});
    room.handle("a", { t: "sit", seat: 0 });
    room.handle("b", { t: "sit", seat: 3 });
    room.handle("a", { t: "start", size: 9 });
    room.handle("a", { t: "move", point: 0 });
    room.handle("a", { t: "pin", point: 10 });
    room.handle("b", { t: "move", point: 80 });
    assert.equal(room.teamPins(1).length, keep ? 1 : 0);
    room.dispose();
  }
});

test("先生の方針は場所をピンポイントで言わず、エリアと狙いと調子で話す", () => {
  const g = new Game(9);
  assert.equal(areaName(9, [g.idx(4, 4), g.idx(7, 4)]), "中央から右辺にかけて");
  assert.equal(areaName(9, [g.idx(1, 1)]), "左上の隅");
  assert.equal(planTalk("中央から右辺にかけて", "territory", 0.8), "リードしているので、中央から右辺にかけて、じっくり地を広げていきます。");
  assert.equal(planTalk("右辺", "capture", 0.3), "少し苦しいので、右辺の相手の石を強気に取りに行きます。");
  assert.equal(intentOf(["相手の石を2子取る"]), "capture");
  assert.equal(intentOf(["相手の石をアタリにする"]), "attack");
  assert.match(adviceTalk("左下の隅", "corner"), /左下の隅がまだ空いています/);
});
