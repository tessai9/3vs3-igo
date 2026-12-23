import { test } from "node:test";
import assert from "node:assert/strict";
import { FinishOffer } from "../src/client/finish-offer.js";
import { Room } from "../src/shared/room.js";
import type { Game } from "../src/shared/game.js";
import type { RoomView, ServerMsg } from "../src/shared/protocol.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

/** 黒が左5列・白が右4列を持ち、白地に黒の死に石が1つある終盤。手番は moves の偶奇で決まる */
function lateGame(seat: number, extraPass: boolean) {
  const xs: [number, number][][] = [[], []];
  for (let y = 0; y < 9; y++) for (const x of [4, 3, 2]) xs[0].push([x, y]);
  for (let y = 0; y < 9; y++) for (const x of [5, 6]) xs[1].push([x, y]);
  xs[0].push([8, 4]);
  const moves: (number | null)[] = [];
  for (let i = 0; i < xs[0].length; i++) {
    moves.push(xs[0][i][1] * 9 + xs[0][i][0]);
    // 最後の黒の後は手番を選べるように空けておく
    if (i < xs[0].length - 1) moves.push(xs[1][i] ? xs[1][i][1] * 9 + xs[1][i][0] : null);
  }
  if (extraPass) moves.push(null);
  const room = new Room("t", { cpu: () => new Promise(() => {}), moveSeconds: 0 });
  room.restore({ v: 1, size: 9, moves, status: "playing", result: null, log: [], seats: Array.from({ length: 6 }, (_, i) => ({ name: i === seat ? "私" : "", key: null })) });
  return room;
}

function sit(room: Room, offer: FinishOffer) {
  const box: { view: RoomView | null } = { view: null };
  room.join("me", (m: ServerMsg) => {
    if (m.t !== "state") return;
    box.view = m.room;
    offer.update(m.room);
  });
  room.handle("me", { t: "hello", name: "私" });
  return box;
}

/** 左5列は黒、右4列は白(黒の死に石も白のもの)を、手番側から見た値にする */
const settled = async (g: Game) => ({
  ownership: new Float32Array(81).map((_, p) => (p % 9 <= 4 ? 0.95 : -0.95) * (g.toPlay === 1 ? 1 : -1)),
});

for (const [label, extraPass] of [["黒", true], ["白", false]] as const) {
  test(`CPU対戦: 境界が決まれば${label}番の自分が数えて終局でき、死に石は相手の地になる`, async () => {
    const seat = lateGame(0, extraPass).turnSeat();
    const room = lateGame(seat, extraPass);
    let evals = 0;
    let offers = 0;
    const offer = new FinishOffer(room, (g) => (evals++, settled(g)));
    offer.onOffer = () => offers++;
    const box = sit(room, offer);
    assert.equal(box.view!.turnSeat, box.view!.you.seat);
    await tick();
    room.handle("me", { t: "pin", point: 0 }); // 状態が届き直しても読み直さない
    await tick();
    assert.deepEqual([offer.ready, evals, offers], [true, 1, 1]);
    offer.finish();
    assert.equal(box.view!.status, "ended");
    assert.deepEqual([box.view!.result!.black, box.view!.result!.white], [45, 36]);
    assert.equal(offer.canFinish, false);
    room.dispose();
  });
}

test("CPU対戦: 打った後は次の自分の番まで押せない。ネットが使えなければ出さない", async () => {
  const seat = lateGame(0, true).turnSeat();
  const room = lateGame(seat, true);
  const offer = new FinishOffer(room, settled);
  const box = sit(room, offer);
  await tick();
  room.handle("me", { t: "move", point: 0 });
  assert.deepEqual([offer.canFinish, offer.ready], [true, false]);
  offer.finish();
  assert.equal(box.view!.status, "playing");
  room.dispose();

  const room2 = lateGame(seat, true);
  const offer2 = new FinishOffer(room2, () => Promise.reject(new Error("no model")));
  sit(room2, offer2);
  await tick();
  assert.equal(offer2.canFinish, false);
  room2.dispose();
});
