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

// ---- 盤の様子を具体的な言葉にする(どの石が弱い・切れ目・薄い模様)。打つ場所そのものは言わない ----

export interface GroupInfo {
  color: Color;
  stones: number[];
  libs: number;
  /** 持ち主から見た所有の平均(1 = 安全、-1 = ほぼ取られている) */
  safety: number;
  area: string;
}

const colorWord = (c: Color) => (c === 1 ? "黒" : "白");

/** 盤上の連と、その安全さ。own は手番側から見た所有(KataGo の ownership) */
export function groupsOf(game: Game, own: ArrayLike<number>): GroupInfo[] {
  const seen = new Set<number>();
  const out: GroupInfo[] = [];
  for (let p = 0; p < game.board.length; p++) {
    const c = game.board[p];
    if (c === 0 || seen.has(p)) continue;
    const g = game.group(game.board, p);
    for (const s of g.stones) seen.add(s);
    const sign = c === game.toPlay ? 1 : -1;
    const safety = g.stones.reduce((a, s) => a + own[s] * sign, 0) / g.stones.length;
    out.push({ color: c as Color, stones: g.stones, libs: g.liberties.size, safety, area: areaName(game.size, g.stones) });
  }
  return out;
}

/** 弱い連(取られそう・ダメが少ない)。大きい順 */
export function weakGroups(game: Game, own: ArrayLike<number>, color: Color): GroupInfo[] {
  return groupsOf(game, own)
    .filter((g) => g.color === color && g.safety > -0.6 && (g.safety < 0.35 || (g.libs <= 2 && g.safety < 0.8)))
    .sort((a, b) => b.stones.length - a.stones.length);
}

/** 「右上の黒3子(ダメ2つ)」のような呼び方 */
export function groupName(g: GroupInfo): string {
  return `${g.area}の${colorWord(g.color)}${g.stones.length}子${g.libs <= 2 ? `(ダメ${g.libs}つ)` : ""}`;
}

/** color の石どうしの切れ目(相手に割り込まれると2つに分かれる空点)。危ない連の近くだけ */
export function cutPoints(game: Game, own: ArrayLike<number>, color: Color): number[] {
  const groups = groupsOf(game, own);
  const idOf = new Map<number, GroupInfo>();
  for (const g of groups) for (const s of g.stones) idOf.set(s, g);
  const out: number[] = [];
  for (let p = 0; p < game.board.length; p++) {
    if (game.board[p] !== 0) continue;
    const mine = new Set<GroupInfo>();
    for (const n of game.neighbors(p)) if (game.board[n] === color) mine.add(idOf.get(n)!);
    if (mine.size < 2 || ![...mine].some((g) => g.safety < 0.7)) continue;
    // 相手がそこに打てて、打った石がすぐ取られないなら切られる
    const r = game.tryPlay(p, opponent(color));
    if (r.ok && game.group(r.board!, p).liberties.size >= 2) out.push(p);
  }
  return out;
}

/** 相手の模様のうち、まだ薄い(深く入れる)所。点が少なければ null */
export function thinFramework(game: Game, own: ArrayLike<number>, color: Color): string | null {
  const sign = color === game.toPlay ? 1 : -1;
  const pts: number[] = [];
  for (let p = 0; p < game.board.length; p++) {
    const v = own[p] * sign;
    if (game.board[p] === 0 && v < -0.25 && v > -0.75) pts.push(p);
  }
  return pts.length >= Math.max(4, game.board.length / 12) ? areaName(game.size, [pts[Math.floor(pts.length / 2)]]) : null;
}

/** 手番側(生徒)にとって、今の盤で気にするとよいこと(大事な順、最大3つ) */
export function positionNotes(game: Game, own: ArrayLike<number>): string[] {
  const me = game.toPlay;
  const notes: string[] = [];
  const myWeak = weakGroups(game, own, me);
  const theirWeak = weakGroups(game, own, opponent(me));
  if (myWeak[0]) notes.push(`${groupName(myWeak[0])}が弱く、攻められると取られそうです`);
  const cuts = cutPoints(game, own, me);
  if (cuts.length) notes.push(`${areaName(game.size, cuts.slice(0, 2))}の${colorWord(me)}石に切れ目があり、切られると弱い石が増えます`);
  if (theirWeak[0]) notes.push(`${groupName(theirWeak[0])}は弱いので、攻めどきです`);
  const thin = thinFramework(game, own, me);
  if (thin) notes.push(`相手の${thin}の模様はまだ薄く、深く入っても生きられそうです`);
  return notes.slice(0, 3);
}

const near = (game: Game, p: number, stones: number[], d = 2) => {
  const [x, y] = game.xy(p);
  return stones.some((s) => {
    const [sx, sy] = game.xy(s);
    return Math.abs(sx - x) + Math.abs(sy - y) <= d;
  });
};

/** 最善手が何をする手かを、場所を明かさずに石や模様の言葉で言う(「右上の黒3子を守ること」など) */
export function focusTalk(game: Game, own: ArrayLike<number>, best: number | null, bestReasons: string[]): string {
  if (best === null) return "もう打つ所が無いのでパスすること";
  const me = game.toPlay;
  const intent = intentOf(bestReasons);
  const area = areaName(game.size, [best]);
  const mine = weakGroups(game, own, me).find((g) => near(game, best, g.stones));
  const theirs = weakGroups(game, own, opponent(me)).find((g) => near(game, best, g.stones));
  if (intent === "save" && mine) return `${groupName(mine)}を先に守ること`;
  if ((intent === "capture" || intent === "attack") && theirs) return `${groupName(theirs)}を${intent === "capture" ? "取ること" : "攻めること"}`;
  if (cutPoints(game, own, me).some((c) => near(game, best, [c], 1))) return `${area}の切れ目を先につないで、石を強くすること`;
  if (mine) return `${groupName(mine)}を強くすること`;
  if (theirs) return `${groupName(theirs)}に迫ること`;
  const thin = thinFramework(game, own, me);
  // own は手番側から見た値。最善が相手の模様の中なら「入る」手
  if (own[best] < -0.25) return `${thin ?? area}の相手の模様に${thin ? "深く" : ""}入って削ること`;
  switch (intent) {
    case "reduce":
      return `${area}の相手の勢力を削ること`;
    case "endgame":
      return `${area}の境界を先に決めること`;
    case "corner":
      return `${area.endsWith("隅") ? area : `${area}の隅`}を先に押さえること`;
    default:
      return `${area}の広い所に先回りすること`;
  }
}

/** 反省会の傾向分析に使う、1手ぶんの記録 */
export interface TendencyMove {
  grade: Grade;
  loss: number;
  bestReasons: string[];
  problem?: Intent | "self-atari";
  /** 打つ前の局面での、打った点・最善の点の所有(生徒から見た値) */
  ownPlayed?: number;
  ownBest?: number;
}

/** 何度も出た打ち方のくせ。多い順に「◯回: 説明」 */
export function tendencies(ms: TendencyMove[]): { key: string; count: number; text: string; advice: string }[] {
  const miss = ms.filter((m) => m.grade !== "best" && m.grade !== "good");
  const kinds: { key: string; test: (m: TendencyMove) => boolean; text: string; advice: string }[] = [
    {
      key: "shallow",
      test: (m) => m.ownBest !== undefined && m.ownPlayed !== undefined && m.ownBest < -0.25 && m.ownPlayed > 0.25,
      text: "相手の地にもっと深く入ってよい場面で、自分の陣地側に打った",
      advice: "相手の模様がまだ薄いうちは、遠慮せず深く入って打ってみましょう。生きられることが多いです。",
    },
    {
      key: "overguard",
      test: (m) => m.ownPlayed !== undefined && m.ownPlayed > 0.7,
      text: "もう自分の地になっている所に打った(守りすぎ)",
      advice: "自分の地がもう固い所は手を抜いて、まだ決まっていない所に回りましょう。",
    },
    {
      key: "cut",
      test: (m) => m.problem === "attack" || m.problem === "capture",
      text: "そのあと切られたり攻められたりして、石が弱く(取られやすく)なった",
      advice: "石と石の間に切れ目が無いか確かめ、弱い石は先につないで守りましょう。",
    },
    {
      key: "selfatari",
      test: (m) => m.problem === "self-atari",
      text: "打った石がアタリになった",
      advice: "打った石のダメ(逃げ道)がいくつ残るか、打つ前に数えましょう。",
    },
    {
      key: "missedattack",
      test: (m) => ["capture", "attack"].includes(intentOf(m.bestReasons)),
      text: "相手の弱い石を攻める・取るチャンスを逃した",
      advice: "相手の石のダメが少ないときは、攻めるチャンスがないか先に探しましょう。",
    },
  ];
  return kinds
    .map((k) => ({ key: k.key, count: miss.filter(k.test).length, text: k.text, advice: k.advice }))
    .filter((k) => k.count > 0)
    .sort((a, b) => b.count - a.count);
}

/**
 * KataGo の所有の見込みで、もう境界が決まっているか(とことんヨセなくても数えられるか)。
 * own は手番側から見た値。決まっていない空点・石がほとんど無ければ true
 */
export function isSettled(game: Game, own: ArrayLike<number>): boolean {
  const empties = game.board.filter((c) => c === 0).length;
  if (empties > game.board.length * 0.55) return false;
  let unsettled = 0;
  for (let p = 0; p < game.board.length; p++) {
    const v = Math.abs(own[p]);
    // 空点のダメ(どちらの地でもない所)は 0 付近なので数えない。0.25〜0.75 は「まだ決まっていない」
    if (v > 0.25 && v < 0.75) unsettled++;
  }
  return unsettled <= Math.max(1, Math.floor(game.size / 9));
}

/** 所有の見込みで数える(死に石は相手のものとして数える)。own は黒から見た値 */
export function ownershipCells(own: ArrayLike<number>): (0 | 1 | 2)[] {
  return Array.from(own, (v) => (v > 0.5 ? 1 : v < -0.5 ? 2 : 0));
}

// ---- 相談の材料(「強気に踏み込んでいい?」「この戦いは一段落?」に KataGo の数字で答えるため) ----

export interface ConsultCandidate {
  move: number | null;
  /** 打つ側から見た勝率(読みが少なければ null) */
  winrate: number | null;
  visits: number;
}

/**
 * 相談によくある問いへの、KataGo の見立て。own・winrate は手番側から見た値。
 * 打つ点は言わず、「踏み込む手の中で一番良いもの」「戦いの続き」の勝率の差で話せるようにする
 */
export interface ConsultFact {
  head: "形勢" | "踏み込み" | "戦いの区切り";
  /** coach.ts の決まった言葉だけ(英字・記号なし。agent-events.ts の phrase を通る) */
  text: string;
}

export function consultFacts(game: Game, own: ArrayLike<number>, winrate: number, cands: ConsultCandidate[]): ConsultFact[] {
  const out: ConsultFact[] = [];
  const me = game.toPlay === 1 ? "黒" : "白";
  const tone = toneOf(winrate);
  out.push({
    head: "形勢",
    text:
      `${me}の勝率${Math.round(winrate * 100)}%。` +
      (tone === "bold" ? "劣勢なので、多少の危険を取ってでも強気に行く価値がある" : tone === "steady" ? "優勢なので、危険を減らして安全に打つのが良い" : "互角なので、無理をせず大きい所を"),
  });
  const ok = cands.filter((c) => c.winrate !== null && c.visits >= 2) as (ConsultCandidate & { winrate: number })[];
  if (!ok.length) return out;
  const best = ok[0];
  // 相手の模様(手番側から見て所有が -0.25 より相手寄り)に踏み込む手
  const deep = ok.find((c) => c.move !== null && own[c.move] < -0.25);
  if (deep) {
    const d = best.winrate - deep.winrate;
    out.push({
      head: "踏み込み",
      text:
        `相手の模様の中に打つ手のうち一番良いものは、最善と比べて勝率${d < 0.005 ? "の差なし(最善が踏み込む手)" : `-${Math.round(d * 100)}%`}。` +
        (d < 0.05 ? "踏み込んでも損は小さい" : d < 0.12 ? "踏み込むと少し損。形勢が苦しいなら選択肢" : "今は踏み込むと損が大きい"),
    });
  } else out.push({ head: "踏み込み", text: "読みの候補に、相手の模様に入る手は入っていない(今は踏み込む時ではなさそう)" });
  // 最近の戦い: 直近6手のまわり
  const recent = game.moves.slice(-6).map((m) => m.point).filter((p): p is number => p !== null);
  if (recent.length) {
    const nearFight = (p: number | null) => p !== null && recent.some((r) => manhattan(game, p, r) <= 2);
    const area = areaName(game.size, recent.slice(-3));
    const weakNear = [...weakGroups(game, own, game.toPlay), ...weakGroups(game, own, opponent(game.toPlay))].filter((g) => g.stones.some((s) => nearFight(s)));
    const bestNear = nearFight(best.move);
    const fightBest = ok.find((c) => nearFight(c.move));
    const awayBest = ok.find((c) => !nearFight(c.move));
    if (!bestNear && weakNear.length === 0)
      out.push({ head: "戦いの区切り", text: `${area}の戦いは一段落(読みの最善は別の場所。続けて打つと${fightBest ? lossWord(best.winrate - fightBest.winrate) : "候補外"})` });
    else
      out.push({
        head: "戦いの区切り",
        text: `${area}の戦いはまだ続いている(${bestNear ? "読みの最善もこの近く" : "最善は別の場所だが"}${weakNear.length ? `、近くに弱い石は${weakNear.slice(0, 2).map(groupName).join("、")}` : ""}${awayBest && bestNear ? `。手を抜いて別の場所に打つと${lossWord(best.winrate - awayBest.winrate)}` : ""})`,
      });
  }
  return out;
}

/** 勝率の差の言い方(1%未満は「差はほとんど無い」) */
const lossWord = (d: number) => (d < 0.01 ? "勝率の差はほとんど無い(どちらでもよい)" : `勝率-${Math.round(d * 100)}%`);

const manhattan = (game: Game, a: number, b: number) => {
  const [ax, ay] = game.xy(a);
  const [bx, by] = game.xy(b);
  return Math.abs(ax - bx) + Math.abs(ay - by);
};
