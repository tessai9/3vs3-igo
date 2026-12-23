import { test } from "node:test";
import assert from "node:assert/strict";
import { Game } from "../src/shared/game.ts";
import { adviceTalk, areaName, describeMove, explainMove, gradeMove, intentOf, ownershipLoss, placeName, planTalk, summarize, positionNotes, weakGroups, cutPoints, focusTalk, tendencies, isSettled, ownershipCells, consultFacts } from "../src/shared/coach.ts";
import { phrase } from "../src/shared/agent-events.ts";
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

test("反省会: 悪手の解説は、相手に何を許したかと最善手が何に活きるかを言う", () => {
  const g = new Game(9);
  const center = g.idx(4, 4);
  const right = g.idx(7, 4);
  const ownBest = new Array(81).fill(0);
  const ownPlayed = new Array(81).fill(0);
  for (const p of [g.idx(4, 4), g.idx(5, 4), g.idx(4, 5)]) ownBest[p] = 1;
  const text = explainMove({
    size: 9,
    grade: "bad",
    played: g.idx(0, 8),
    playedReasons: ["1線で境界を決める(ヨセ)"],
    best: center,
    bestReasons: ["辺や中央に地のもとを作る"],
    reply: { point: center, reasons: ["辺や中央に地のもとを作る"] },
    ownPlayed,
    ownBest,
  });
  assert.equal(
    text,
    "この手は相手が中央に展開しやすくなり、中央でおよそ3目損をして、悪手です。最善手は中央で、相手が打ちたい所を先に打って防ぎ、辺や中央に地のもとを作る。地を広げつつ、あとの中盤の足場になります。",
  );
  // 自分の石がアタリになる手
  const t2 = explainMove({ size: 9, grade: "dubious", played: right, playedReasons: ["ただし打った石がアタリになる"], best: center, bestReasons: ["相手の石を1子取る"], reply: null });
  assert.match(t2, /^この手は打った石がアタリになり、相手に取られやすくなり、疑問手です。最善手は中央で、相手の石を1子取る。石を取って/);
  assert.equal(ownershipLoss(9, ownBest, ownPlayed), null, "得をしているなら損は無い");
});

test("反省会: 総評は序盤・中盤・終盤の出来と、次に意識することを言う", () => {
  const s = summarize(
    [
      { moveIndex: 0, grade: "good", loss: 0.01 },
      { moveIndex: 6, grade: "best", loss: 0 },
      { moveIndex: 24, grade: "bad", loss: 0.3, problem: "territory" },
      { moveIndex: 30, grade: "dubious", loss: 0.15, problem: "territory" },
      { moveIndex: 50, grade: "good", loss: 0.02 },
    ],
    60,
  );
  assert.equal(
    s,
    "あなたの5手のうち、最善・好手が3手、疑問手・悪手が2手でした。序盤は安定していましたが、中盤で形勢を落としやすかったようです。次は、相手が広げたい所はどこか、打つ前に考えてみましょう。",
  );
  assert.match(summarize([{ moveIndex: 0, grade: "best", loss: 0 }], 10), /大きなミスはありませんでした/);
});

test("盤の様子: 弱い石・切れ目・攻めどき・薄い模様を、打つ点を言わずに言葉にする", () => {
  const g = board([
    ".........",
    ".BB......",
    ".W.......",
    ".........",
    ".........",
    "......W..",
    ".....B.W.",
    "......B..",
    ".........",
  ]);
  // 所有の見込み(黒から見た値): 左上の黒2子は安全、白1子は弱い。右下は黒石が危なく、白の模様は薄い
  const own = new Float32Array(81).fill(0);
  for (const p of [g.idx(1, 1), g.idx(2, 1)]) own[p] = 0.9;
  own[g.idx(1, 2)] = 0.2; // 白1子 → 白から見て -0.2 = 弱い
  own[g.idx(5, 6)] = 0.1;
  own[g.idx(6, 7)] = 0.2; // 黒2子は弱い(白から見ると攻めどき)
  for (const p of [g.idx(6, 5), g.idx(7, 6)]) own[p] = -0.9;
  for (let x = 6; x < 9; x++) for (let y = 0; y < 4; y++) own[g.idx(x, y)] = -0.5; // 右上は白の薄い模様
  const weak = weakGroups(g, own, 1);
  assert.equal(weak.length, 2);
  assert.deepEqual(weak.map((w) => w.area).sort(), ["下辺", "右下の隅"]);
  // 右下の黒2子(斜め)には、白に割り込まれる切れ目がある
  assert.ok(cutPoints(g, own, 1).length >= 1);
  const notes = positionNotes(g, own);
  assert.match(notes[0], /黒1子が弱く、攻められると取られそう/);
  assert.match(notes[1], /黒石に切れ目があり/);
  assert.match(notes[2], /^左上の隅の白1子は弱いので、攻めどき/);
  // 最善が白の弱い石のそばで攻める手なら「左上の白1子を攻めること」(座標は出さない)
  assert.match(focusTalk(g, own, g.idx(0, 2), ["相手の石をアタリにする"]), /^左上の隅の白1子を攻めること$/);
  assert.doesNotMatch(notes.join(""), /[A-T][0-9]/);
});

test("反省会のくせ: 深く入ってよい場面・守りすぎ・切られて弱くなった", () => {
  const t = tendencies([
    { grade: "dubious", loss: 0.12, bestReasons: ["広い所に先回りする"], ownPlayed: 0.6, ownBest: -0.5 },
    { grade: "ok", loss: 0.06, bestReasons: ["広い所に先回りする"], ownPlayed: 0.5, ownBest: -0.4 },
    { grade: "bad", loss: 0.3, bestReasons: ["自分の石をつなぐ"], problem: "attack", ownPlayed: 0.9, ownBest: 0.3 },
    { grade: "good", loss: 0.01, bestReasons: [], ownPlayed: 0.9, ownBest: -0.9 },
  ]);
  assert.equal(t[0].key, "shallow");
  assert.equal(t[0].count, 2);
  assert.ok(t.some((x) => x.key === "cut" && x.count === 1));
  assert.ok(t.some((x) => x.key === "overguard" && x.count === 1));
});

test("境界がほぼ決まれば終局して数えられる(死に石は所有の見込みで相手のもの)", () => {
  const g = board(["BBBBW", "B.BWW", "BBBW.", "BBWW.", "BWW.."]);
  const own = new Float32Array(25).map((_, p) => (g.board[p] === 1 || p === g.idx(1, 1) ? 0.95 : -0.95));
  assert.equal(isSettled(g, own), true);
  own[g.idx(4, 4)] = 0.4; // まだ決まっていない所が増えると、まだ
  own[g.idx(3, 4)] = 0.4;
  assert.equal(isSettled(g, own), false);
  assert.deepEqual(ownershipCells([0.9, -0.9, 0.1]), [1, 2, 0]);
  // 序盤(空点が多い)は数えない
  assert.equal(isSettled(new Game(9), new Float32Array(81).fill(0.9)), false);
});

test("相談の材料: 劣勢なら強気、踏み込みの損、戦いが一段落したか", () => {
  const g = new Game(9);
  // 右下で戦いがあった直後(直近の手はすべて右下)
  for (const p of [g.idx(6, 6), g.idx(7, 6), g.idx(6, 7), g.idx(7, 7)]) g.play(p);
  const own = new Float32Array(81).fill(0);
  for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) own[g.idx(x, y)] = -0.5; // 左上は相手の薄い模様
  for (const p of [g.idx(6, 6), g.idx(6, 7), g.idx(7, 6), g.idx(7, 7)]) own[p] = g.board[p] === g.toPlay ? 0.9 : -0.9;
  const away = [
    { move: g.idx(2, 2), winrate: 0.35, visits: 40 }, // 最善は左上(相手の模様の中)
    { move: g.idx(5, 5), winrate: 0.3, visits: 20 }, // 戦いの近く
  ];
  const f = consultFacts(g, own, 0.35, away);
  assert.match(f[0].text, /劣勢なので、多少の危険を取ってでも強気に/);
  assert.match(f[1].text, /差なし\(最善が踏み込む手\)。踏み込んでも損は小さい/);
  assert.match(f[2].text, /一段落.*続けて打つと勝率-5%/);
  // 最善が戦いの近くなら、まだ続いている
  const near = consultFacts(g, own, 0.7, [away[1], away[0]].map((c, i) => ({ ...c, winrate: i ? 0.6 : 0.7 })));
  assert.match(near[0].text, /優勢なので/);
  assert.match(near[2].text, /まだ続いている.*手を抜いて別の場所に打つと勝率-10%/);
  assert.deepEqual(f.map((x) => x.head), ["形勢", "踏み込み", "戦いの区切り"]);
  for (const x of [...f, ...near]) assert.equal(phrase(x.text, 300), x.text, x.text);
});
