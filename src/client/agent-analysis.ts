// エージェントが MCP の analyze で「KataGo に聞く」ときに、ブラウザで読む部分。
// 生徒への質問に答える前に、変化(この手を打ったら?)や読み筋・地合い・弱い石を確かめられるようにする。
// ブラウザは項目だけを返し、文は中継が agent-events.ts の analysisText で組み立てる。
import { consultFacts, describeMove, groupName, positionNotes, weakGroups } from "../shared/coach.js";
import { BLACK, WHITE, type Game } from "../shared/game.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import { parseCoord, toCoord } from "../shared/agent.js";
import type { Analysis } from "../shared/agent-events.js";

/** 1回の analyze で読む量(先生の番の読みより少し深く) */
const ANALYZE_VISITS = 200;
const ANALYZE_MS = 3000;

/** 今の局面から moves を打った局面を作る。打てない手があれば、その理由 */
export function applyMoves(game: Game, moves: string[]): Game | Extract<Analysis, { error: string }> {
  const g = game.clone();
  for (const raw of moves.slice(0, 8)) {
    const m = String(raw).trim().toUpperCase();
    const p = parseCoord(g.size, m);
    if (p === undefined) return { error: "coord", move: m };
    const r = p === null ? g.pass() : g.play(p);
    if (!r.ok) return { error: "illegal", move: m };
  }
  return g;
}

/** KataGo の読みを、中継に送る項目にする */
export function analysisOf(game: Game, a: SearchResult, moves: string[] = []): Analysis {
  const black = (v: number) => (game.toPlay === BLACK ? v : -v);
  // 所有の見込みから地合い(面積、コミ込み)を出す
  let area = 0;
  for (let p = 0; p < a.ownership.length; p++) area += black(a.ownership[p]);
  const cands = a.candidates
    .filter((c) => c.visits >= 2 && c.winrate !== null)
    .slice(0, 4)
    .map((c) => ({
      move: toCoord(game.size, c.move),
      winrate: c.winrate!,
      visits: c.visits,
      why: describeMove(game, c.move),
      pv: (c.pv ?? [c.move]).map((m) => toCoord(game.size, m)),
    }));
  const weak = (c: 1 | 2) => weakGroups(game, a.ownership, c).slice(0, 2).map(groupName);
  return {
    moves: moves.map((m) => String(m).trim().toUpperCase()),
    no: game.moves.length,
    toPlay: game.toPlay === BLACK ? 1 : 2,
    visits: a.visits,
    win: game.toPlay === BLACK ? a.winrate : 1 - a.winrate,
    lead: area - game.komi,
    komi: game.komi,
    cands,
    notes: positionNotes(game, a.ownership),
    weak: [weak(BLACK), weak(WHITE)],
    facts: consultFacts(game, a.ownership, a.winrate, a.candidates),
  };
}

/** 読んで項目にする */
export async function runAnalysis(game: Game, ev: Evaluator, moves: string[]): Promise<Analysis> {
  const g = applyMoves(game, moves);
  if ("error" in g) return g;
  if (g.ended) return { error: "ended" };
  const a = await search(g.clone(), ev, { maxVisits: ANALYZE_VISITS, timeMs: ANALYZE_MS, rand: () => 0.5 });
  return analysisOf(g, a, moves);
}
