// 教育モードの「先生」が使う、UI・推論ランタイムに依存しない部分。
// 一手の狙いを言葉にする(describeMove)のと、勝率の下がり具合から手を評価する(gradeMove)。
import { Game, opponent, type Color } from "./game.js";

export type Grade = "best" | "good" | "ok" | "dubious" | "bad";

export const GRADE_LABEL: Record<Grade, string> = {
  best: "最善",
  good: "好手",
  ok: "まずまず",
  dubious: "疑問手",
  bad: "悪手",
};

/**
 * 勝率(0〜1)がどれだけ下がったかで評価する。
 * 64局面程度の軽い読みなので、数%の差は誤差として「好手」に入れる。
 */
export function gradeMove(loss: number, isBest: boolean): Grade {
  if (isBest) return "best";
  if (loss < 0.04) return "good";
  if (loss < 0.1) return "ok";
  if (loss < 0.2) return "dubious";
  return "bad";
}

/** 打つ前の局面 game で point に打つ手の狙いを、短い言葉で並べる(大事な順)。打てない手なら空 */
export function describeMove(game: Game, point: number | null): string[] {
  if (point === null) return ["パスして終局に向かう"];
  const color = game.toPlay;
  const opp = opponent(color);
  const r = game.tryPlay(point, color);
  if (!r.ok) return [];
  const after = r.board!;
  const reasons: string[] = [];

  if (r.move.captured.length) reasons.push(`相手の石を${r.move.captured.length}子取る`);

  // 自分のアタリの石を助ける
  const savedOwn = game.neighbors(point).some((n) => game.board[n] === color && game.group(game.board, n).liberties.size === 1);
  if (savedOwn) reasons.push("アタリの石を逃げる");

  // 相手をアタリにする(取った石とは別に)
  const ataried = new Set<number>();
  for (const n of game.neighbors(point)) {
    if (after[n] !== opp) continue;
    const g = game.group(after, n);
    if (g.liberties.size === 1) ataried.add(Math.min(...g.stones));
  }
  if (ataried.size) reasons.push("相手の石をアタリにする");

  // 自分の別々の石をつなぐ / 相手の石を切り離す
  const ownGroups = new Set<number>();
  const oppGroups = new Set<number>();
  for (const n of game.neighbors(point)) {
    if (game.board[n] === color) ownGroups.add(Math.min(...game.group(game.board, n).stones));
    if (game.board[n] === opp) oppGroups.add(Math.min(...game.group(game.board, n).stones));
  }
  if (ownGroups.size >= 2) reasons.push("自分の石をつなぐ");
  if (oppGroups.size >= 2 && !r.move.captured.length) reasons.push("相手の石を切り離す");

  // 打った石が危ない
  const libs = game.group(after, point).liberties.size;
  if (libs === 1 && !r.move.captured.length) reasons.push("ただし打った石がアタリになる");

  if (reasons.length === 0) {
    const [x, y] = game.xy(point);
    const n = game.size;
    const edge = Math.min(x, y, n - 1 - x, n - 1 - y);
    const c = n <= 9 ? 2 : 3;
    const corner = Math.min(x, n - 1 - x) <= c && Math.min(y, n - 1 - y) <= c;
    const empty = game.board.filter((v) => v === 0).length / game.board.length;
    const nearOpp = game.neighbors(point).some((m) => game.board[m] === opp);
    const nearOwn = game.neighbors(point).some((m) => game.board[m] === color);
    if (edge === 0) reasons.push("1線で境界を決める(ヨセ)");
    else if (nearOpp) reasons.push("相手の石に迫って勢力を削る");
    else if (nearOwn) reasons.push("自分の石から伸びて地を広げる");
    else if (empty > 0.8 && corner) reasons.push("隅を占める(序盤は隅から)");
    else if (empty > 0.8) reasons.push("辺や中央に地のもとを作る");
    else reasons.push("広い所に先回りする");
  }
  return reasons;
}

/** 盤上の場所を、初心者にも分かる言い方にする(右上・中央 など) */
export function placeName(size: number, point: number): string {
  const x = point % size;
  const y = Math.floor(point / size);
  const third = (v: number) => (v < size / 3 ? 0 : v >= (size * 2) / 3 ? 2 : 1);
  const h = ["左", "", "右"][third(x)];
  const v = ["上", "", "下"][third(y)];
  if (!h && !v) return "中央";
  return `${h}${v}` || "中央";
}

/** 対局者の色から見た勝率に直す(search の winrate は手番側から見た値) */
export const winrateFor = (game: Game, winrateToPlay: number, color: Color) => (game.toPlay === color ? winrateToPlay : 1 - winrateToPlay);

// ---- 先生の方針の話し方(打つ場所はピンポイントで言わず、エリアと狙いだけ伝える) ----

export type Intent = "capture" | "save" | "attack" | "reduce" | "territory" | "corner" | "endgame" | "pass";

/** describeMove の言葉から、大まかな狙いに分ける */
export function intentOf(reasons: string[]): Intent {
  const has = (s: string) => reasons.some((r) => r.includes(s));
  if (has("パス")) return "pass";
  if (has("取る")) return "capture";
  if (has("逃げる")) return "save";
  if (has("アタリにする") || has("切り離す")) return "attack";
  if (has("迫って")) return "reduce";
  if (has("1線")) return "endgame";
  if (has("隅を占める")) return "corner";
  return "territory";
}

const AREA_WORD: Record<string, string> = { 右: "右辺", 左: "左辺", 上: "上辺", 下: "下辺", 中央: "中央" };

/** いくつかの点を「中央から右辺にかけて」のような言い方にする */
export function areaName(size: number, points: number[]): string {
  const names: string[] = [];
  for (const p of points) {
    const n = placeName(size, p);
    const w = AREA_WORD[n] ?? `${n}の隅`;
    if (!names.includes(w)) names.push(w);
  }
  if (names.length === 0) return "盤全体";
  if (names.length === 1) return names[0];
  return `${names[0]}から${names[1]}にかけて`;
}

/** 形勢(自分たちの勝率)から、打ち方の調子を決める */
export function toneOf(winrate: number): "steady" | "bold" | "normal" {
  return winrate >= 0.65 ? "steady" : winrate <= 0.4 ? "bold" : "normal";
}

/**
 * 先生が自分の番に言う方針。例) 「少し苦しいので、中央から右辺にかけて強気に相手の石を攻めます」
 * area は候補手のエリア、intent は一番の候補の狙い、winrate は先生たち(手番側)の勝率
 */
export function planTalk(area: string, intent: Intent, winrate: number): string {
  const tone = toneOf(winrate);
  const pre = tone === "steady" ? "リードしているので、" : tone === "bold" ? "少し苦しいので、" : "";
  const how = tone === "steady" ? "じっくり" : tone === "bold" ? "強気に" : "";
  switch (intent) {
    case "pass":
      return "もう打つ所はなさそうです。パスします。";
    case "capture":
      return `${pre}${area}の相手の石を${how}取りに行きます。`;
    case "save":
      return `${area}の味方の石が危ないので、まず助けます。`;
    case "attack":
      return `${pre}${area}の相手の石を${how}攻めます。`;
    case "reduce":
      return `${pre}${area}の相手の勢力を${how}削りに行きます。`;
    case "endgame":
      return `${area}の境界を${how}決めていきます。`;
    case "corner":
      return `まずは${area}を押さえます。`;
    default:
      return `${pre}${area}${area.endsWith("かけて") ? "、" : "で"}${how}地を広げていきます。`;
  }
}

/** あなたへの助言。どこに打つかは言わず、どのあたりで何を考えるとよいかだけ */
export function adviceTalk(area: string, intent: Intent): string {
  switch (intent) {
    case "pass":
      return "もう大きな所は残っていなさそうです。";
    case "capture":
      return `${area}に、取れそうな相手の石がありますよ。`;
    case "save":
      return `${area}の味方の石が危ないかもしれません。`;
    case "attack":
      return `${area}の相手の石を攻めるチャンスです。`;
    case "reduce":
      return `${area}の相手の勢力が大きくなりそうです。削りたいところですね。`;
    case "endgame":
      return `${area}の境界がまだ決まっていません。`;
    case "corner":
      return `${area}がまだ空いています。`;
    default:
      return `${area}が広く空いています。地を広げたい場面です。`;
  }
}

// ---- 反省会(終局後の振り返り)のコメント ----

export interface MistakeInput {
  size: number;
  grade: Grade;
  /** あなたの手(null はパス)とその狙い */
  played: number | null;
  playedReasons: string[];
  /** 先生の最善手とその狙い */
  best: number | null;
  bestReasons: string[];
  /** あなたの手のあと、相手がいちばん打ちたい手とその狙い(相手目線) */
  reply: { point: number; reasons: string[] } | null;
  /** あなたの手を打った後 / 最善手を打った後 の所有の見込み(あなたの色から見て -1〜1) */
  ownPlayed?: ArrayLike<number>;
  ownBest?: ArrayLike<number>;
}

/** 最善手と比べて、あなたの地(所有)がどのあたりで何目くらい減ったか */
export function ownershipLoss(size: number, ownPlayed: ArrayLike<number>, ownBest: ArrayLike<number>): { area: string; points: number } | null {
  const diffs: { p: number; d: number }[] = [];
  let total = 0;
  for (let p = 0; p < size * size; p++) {
    const d = ownBest[p] - ownPlayed[p];
    total += d;
    if (d > 0.3) diffs.push({ p, d });
  }
  if (diffs.length === 0 || total < 1.5) return null;
  diffs.sort((a, b) => b.d - a.d);
  return { area: areaName(size, diffs.slice(0, 3).map((x) => x.p)), points: Math.round(total) };
}

const REPLY_EFFECT: Record<Intent, (area: string) => string> = {
  capture: (a) => `相手に${a}の石を取られやすくなり`,
  attack: (a) => `相手に${a}の石を攻められやすくなり`,
  reduce: (a) => `相手に${a}へ踏み込まれやすくなり`,
  territory: (a) => `相手が${a}に展開しやすくなり`,
  corner: (a) => `相手に${a}を先に押さえられ`,
  save: (a) => `相手に${a}の弱い石を助ける余裕を与え`,
  endgame: (a) => `相手に${a}の境界を先に決められ`,
  pass: () => `相手に楽をさせ`,
};

const BEST_EFFECT: Record<Intent, string> = {
  capture: "石を取って形勢をはっきり良くします",
  attack: "相手の石を弱くして、主導権を握れます",
  reduce: "相手の勢力を抑え、あとの中盤で活きます",
  territory: "地を広げつつ、あとの中盤の足場になります",
  corner: "隅の地を確保し、あとの戦いの足場になります",
  save: "弱い石を先に安定させ、あとの戦いが楽になります",
  endgame: "ヨセで確実に得をします",
  pass: "無理をせず終局に向かえます",
};

/** 「この手は相手が中央に展開しやすくなり、悪手です。最善手は中央へのノビを防ぎ、あとの中盤で活きます」くらいの解説 */
export function explainMove(m: MistakeInput): string {
  if (m.grade === "best") return `最善です。${m.playedReasons.join("、")}という狙いどおりの一手でした。`;
  if (m.grade === "good") return `好手です。${m.playedReasons.join("、")}という狙いが良い手でした。`;

  // この手の問題
  let why: string;
  if (m.played !== null && m.playedReasons.includes("ただし打った石がアタリになる")) why = "打った石がアタリになり、相手に取られやすくなり";
  else if (m.reply) why = REPLY_EFFECT[intentOf(m.reply.reasons)](areaName(m.size, [m.reply.point]));
  else why = "あまり大きくない所に打ってしまい";
  const loss = m.ownPlayed && m.ownBest ? ownershipLoss(m.size, m.ownPlayed, m.ownBest) : null;
  // 所有の見込みは粗いので、大きすぎる数字は「大きく」とだけ言う
  const lossText = !loss || loss.points < 2 ? "" : loss.points > 10 ? `、${loss.area}で大きく損をして` : `、${loss.area}でおよそ${loss.points}目損をして`;
  const first = `${m.played === null ? "このパスは" : "この手は"}${why}${lossText}、${GRADE_LABEL[m.grade]}です。`;

  // 最善手の良さ
  if (m.best === null) return `${first}最善はパスでした。`;
  const intent = intentOf(m.bestReasons);
  const area = areaName(m.size, [m.best]);
  const prevents = m.reply && m.reply.point === m.best ? "相手が打ちたい所を先に打って防ぎ、" : "";
  const what = m.bestReasons.filter((r) => !r.startsWith("ただし")).join("、");
  return `${first}最善手は${area}で、${prevents}${what ? what + "。" : ""}${BEST_EFFECT[intent]}。`;
}

export interface SummaryMove {
  moveIndex: number;
  grade: Grade;
  loss: number;
  /** 悪かった手で、相手に許したこと(explainMove と同じ分類)。自分の石がアタリになったときは "self-atari" */
  problem?: Intent | "self-atari";
}

/** 反省会の総評。序盤・中盤・終盤の出来と、次に意識すること */
export function summarize(moves: SummaryMove[], totalMoves: number): string {
  if (moves.length === 0) return "";
  const good = moves.filter((m) => m.grade === "best" || m.grade === "good").length;
  const bad = moves.filter((m) => m.grade === "dubious" || m.grade === "bad").length;
  const parts: string[] = [`あなたの${moves.length}手のうち、最善・好手が${good}手、疑問手・悪手が${bad}手でした。`];

  // 序盤・中盤・終盤で平均の損を比べる
  const phases = ["序盤", "中盤", "終盤"].map((name, i) => {
    const ms = moves.filter((m) => Math.min(2, Math.floor((m.moveIndex / Math.max(1, totalMoves)) * 3)) === i);
    return { name, n: ms.length, avg: ms.length ? ms.reduce((s, m) => s + m.loss, 0) / ms.length : 0 };
  });
  const played = phases.filter((p) => p.n > 0);
  if (played.length >= 2) {
    const best = played.reduce((a, b) => (b.avg < a.avg ? b : a));
    const worst = played.reduce((a, b) => (b.avg > a.avg ? b : a));
    if (worst.avg - best.avg > 0.04) parts.push(`${best.name}は安定していましたが、${worst.name}で形勢を落としやすかったようです。`);
    else parts.push("最初から最後まで、打ち方にむらが少なかったです。");
  }

  // よくあった失敗から、次に意識すること
  const probs = moves.filter((m) => (m.grade === "dubious" || m.grade === "bad") && m.problem).map((m) => m.problem!);
  const count = new Map<string, number>();
  for (const p of probs) count.set(p, (count.get(p) ?? 0) + 1);
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const advice: Record<string, string> = {
    "self-atari": "打った石の逃げ道(ダメ)がいくつ残るか、打つ前に数えてみましょう。",
    capture: "自分の石のダメが減っていないか、ときどき確かめましょう。",
    attack: "自分の弱い石を先に守ると、攻められにくくなります。",
    reduce: "自分の模様の入り口を先に閉じることを意識しましょう。",
    territory: "相手が広げたい所はどこか、打つ前に考えてみましょう。",
    corner: "序盤は隅、次に辺、最後に中央の順を意識しましょう。",
    endgame: "終盤は、境界の大きい所から順に打っていきましょう。",
  };
  if (bad === 0) parts.push("大きなミスはありませんでした。この調子です!");
  else parts.push(`次は、${advice[top ?? ""] ?? "大きい所はどこか、打つ前に盤全体を見渡してみましょう。"}`);
  return parts.join("");
}
