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
