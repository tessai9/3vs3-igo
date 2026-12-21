import { test } from "node:test";
import assert from "node:assert/strict";
import { Game } from "../src/shared/game.ts";
import { boardText, parseCoord, stripCoords, toCoord } from "../src/shared/agent.ts";

test("座標は I を飛ばし、行は下から数える", () => {
  assert.equal(toCoord(9, 0), "A9");
  assert.equal(toCoord(9, 80), "J1");
  assert.equal(toCoord(9, null), "pass");
  for (const p of [0, 8, 40, 72, 80]) assert.equal(parseCoord(9, toCoord(9, p)), p);
  assert.equal(parseCoord(9, "pass"), null);
  assert.equal(parseCoord(9, "I5"), undefined);
  assert.equal(parseCoord(9, "K1"), undefined);
});

test("盤の文字表示: 最後の手を括弧で囲む", () => {
  const g = new Game(9);
  g.play(parseCoord(9, "E5")!);
  g.play(parseCoord(9, "C3")!);
  const t = boardText(g);
  const lines = t.split("\n");
  assert.equal(lines[0], "   A B C D E F G H J");
  assert.equal(lines[5], " 5 . . . . X . . . .");
  assert.equal(lines[7], " 3 . .(O). . . . . .");
});

test("対局中のチャットから座標を伏せる", () => {
  assert.equal(stripCoords("D4に打ちましょう"), "(ここ)に打ちましょう");
  assert.equal(stripCoords("3-4の小目"), "(ここ)の小目");
  assert.equal(stripCoords("右上を広げます"), "右上を広げます");
  assert.equal(stripCoords("KataGoで勝率60%"), "KataGoで勝率60%");
});

test("エージェントに渡す候補: 最善から8%以内・最大5手、最善は必ず入る", async () => {
  const { candidatesOf } = await import("../src/client/agent-seats.ts");
  const g = new Game(9);
  const c = (move: number | null, visits: number, winrate: number | null) => ({ move, visits, prior: 0.1, winrate });
  const a = {
    move: 40,
    visits: 100,
    winrate: 0.6,
    ownership: new Float32Array(81),
    candidates: [c(40, 50, 0.61), c(20, 20, 0.57), c(60, 10, 0.5), c(24, 2, 0.9), c(56, 8, 0.55), c(30, 5, 0.58), c(50, 4, 0.59), c(12, 4, 0.6)],
  };
  const out = candidatesOf(g, a);
  assert.deepEqual(out.map((x) => x.move), ["E5", "C7", "C3", "D6", "F4"]);
  assert.equal(out[0].winrate, 0.6);
});
