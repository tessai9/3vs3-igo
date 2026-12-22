// エージェントが MCP の analyze で「KataGo に聞く」ときに、ブラウザで読んで文章にする部分。
// 生徒への質問に答える前に、変化(この手を打ったら?)や読み筋・地合い・弱い石を確かめられるようにする。
import { consultFacts, describeMove, groupName, positionNotes, weakGroups } from "../shared/coach.js";
import { BLACK, WHITE, type Game } from "../shared/game.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import { parseCoord, toCoord } from "../shared/agent.js";

/** 1回の analyze で読む量(先生の番の読みより少し深く) */
const ANALYZE_VISITS = 200;
const ANALYZE_MS = 3000;

/** 今の局面から moves を打った局面を作る。打てない手があれば理由の文字列 */
export function applyMoves(game: Game, moves: string[]): Game | string {
  const g = game.clone();
  for (const m of moves.slice(0, 8)) {
    const p = parseCoord(g.size, String(m));
    if (p === undefined) return `${m} は座標として読めません(例 D4 / pass)。`;
    const r = p === null ? g.pass() : g.play(p);
    if (!r.ok) return `${m} には打てません(${r.reason})。`;
  }
  return g;
}

/** KataGo の読みを、エージェント向けの文章にする */
export function analysisText(game: Game, a: SearchResult, moves: string[] = []): string {
  const toPlay = game.toPlay === BLACK ? "黒" : "白";
  const black = (v: number) => (game.toPlay === BLACK ? v : -v);
  // 所有の見込みから地合い(面積、コミ込み)を出す
  let area = 0;
  for (let p = 0; p < a.ownership.length; p++) area += black(a.ownership[p]);
  const lead = area - game.komi;
  const leadText = Math.abs(lead) < 1 ? "ほぼ互角" : `${lead > 0 ? "黒" : "白"}が約${Math.round(Math.abs(lead))}目リード`;
  const winBlack = game.toPlay === BLACK ? a.winrate : 1 - a.winrate;
  const cands = a.candidates
    .filter((c) => c.visits >= 2 && c.winrate !== null)
    .slice(0, 4)
    .map((c, i) => {
      const why = describeMove(game, c.move).join("、");
      const pv = (c.pv ?? [c.move]).map((m) => toCoord(game.size, m)).join(" ");
      return `  ${i + 1}. ${toCoord(game.size, c.move)} 勝率${pct(c.winrate!)}(読み${c.visits})${why ? ` 狙い: ${why}` : ""} / 読み筋: ${pv}`;
    });
  const weak = (c: 1 | 2) => weakGroups(game, a.ownership, c).slice(0, 2).map(groupName).join("、") || "なし";
  const head = moves.length ? `今の局面から ${moves.join(" ")} と進んだ局面` : "今の局面";
  return [
    `KataGo の読み(${head}、${game.moves.length}手まで、次は${toPlay}の番、${a.visits}局面):`,
    `- 黒の勝率 ${pct(winBlack)}、地合いの見込み: ${leadText}(コミ${game.komi}目込み)`,
    `- 候補手(勝率は打つ${toPlay}から見た値):`,
    ...(cands.length ? cands : ["  (候補なし)"]),
    `- 盤の様子(${toPlay}から見て): ${positionNotes(game, a.ownership).join("。") || "大きな弱点はありません"}`,
    `- 弱い石: 黒 ${weak(BLACK)} / 白 ${weak(WHITE)}`,
    `- 相談の材料(${toPlay}から見て):`,
    ...consultFacts(game, a.ownership, a.winrate, a.candidates).map((f) => `  ・${f}`),
    `(対局中は、ここに出た座標や最善手を生徒に言わないでください。どの石が弱い・どこを攻める、のように言葉で伝えます)`,
  ].join("\n");
}

/** 読んで文章にする */
export async function runAnalysis(game: Game, ev: Evaluator, moves: string[]): Promise<string> {
  const g = applyMoves(game, moves);
  if (typeof g === "string") return g;
  if (g.ended) return "その手順で終局します(両者パス)。";
  const a = await search(g.clone(), ev, { maxVisits: ANALYZE_VISITS, timeMs: ANALYZE_MS, rand: () => 0.5 });
  return analysisText(g, a, moves);
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
