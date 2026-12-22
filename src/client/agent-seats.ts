// 外部AIエージェント(MCP でつないだ Claude Code など)に、盤の席を任せる部分。
// 教育モードの先生・相手、CPU対戦の空席、友達部屋の空席のどれでも同じ流れで打つ:
//   KataGo で読む → 最善から勝率8%以内の候補(最大5手)を渡す → エージェントが選ぶ → 時間内に答えが無ければ KataGo の最善
import { AGENT_AFTER_DELIVERY_MS, AGENT_EXTEND_MAX_MS, AGENT_MOVE_WAIT_MS, boardText, parseCoord, toCoord, type AgentCandidate, type LinkMsg } from "../shared/agent.js";
import { describeMove } from "../shared/coach.js";
import type { Game } from "../shared/game.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import type { AgentLink } from "./agent-link.js";

/** 最善からこれ以上勝率が下がる手は、エージェントに渡さない */
const MAX_LOSS = 0.08;
const MAX_CANDIDATES = 5;

export interface AgentAnswer {
  /** null はパス */
  move: number | null;
  comment: string;
}

/** エージェントに頼んだ一手の結果(画面の「KataGo代打ち」表示用) */
export interface AgentTurnLog {
  /** 誰の手か(森先生・白2 など) */
  who: string;
  /** 何手目(1始まり) */
  moveNo: number;
  /** agent = エージェントが選んだ、katago = 返事が無く KataGo の最善で代打ち */
  by: "agent" | "katago";
  /** 代打ちのとき、your_turn がエージェントに届いていたか(届いていなければ通信切れの疑い) */
  delivered?: boolean;
}

export class AgentSeats {
  link: AgentLink | null = null;
  /** エージェントに任せている席 */
  seats = new Set<number>();
  /** いまエージェントの返事を待っている手 */
  thinking: { who: string; since: number; waitMs: number; delivered: boolean } | null = null;
  /** 最後に頼んだ手の結果 */
  last: AgentTurnLog | null = null;
  /** thinking / last が変わった */
  onStatus: () => void = () => {};
  private req = 0;
  private waits = new Map<number, (m: { move: string; comment?: string } | null) => void>();
  /** 届いた知らせ(delivered)を受けたら、待ちを延ばす */
  private onDelivered = new Map<number, () => void>();

  /** エージェントがつながっていて、呼びかけに応じているか */
  get active(): boolean {
    return !!this.link?.agentActive;
  }

  /** この席をエージェントが打つか */
  plays(seat: number): boolean {
    return this.active && this.seats.has(seat);
  }

  /** 中継からのメッセージのうち、着手の答えを受け取る。受け取ったら true */
  onLinkMsg(m: LinkMsg): boolean {
    if (m.t === "delivered") {
      this.onDelivered.get(m.req)?.();
      return true;
    }
    if (m.t !== "play") return false;
    const r = this.waits.get(m.req);
    this.waits.delete(m.req);
    r?.({ move: m.move, comment: m.comment });
    return true;
  }

  /** 出来事を知らせる(つながっていなければ何もしない) */
  event(kind: string, text: string) {
    if (this.link?.state === "open") this.link.send({ t: "event", kind, text });
  }

  /** 今の局面を渡しておく(get_situation と wait_for_event の末尾に付く) */
  situation(game: Game, head: string) {
    if (this.link?.state !== "open") return;
    this.link.send({ t: "situation", text: `${head}\n${boardText(game)}` });
  }

  /** 候補手を渡して選んでもらう。waitMs 以内に答えが無い・打てない手なら null */
  /**
   * 候補手を渡して選んでもらう。waitMs 以内に答えが無い・打てない手なら null。
   * your_turn がエージェントに届くのが遅れたら(通信切れの再接続など)、届いてから AGENT_AFTER_DELIVERY_MS は待つ。
   * ただし maxWaitMs を超えては待たない(友達部屋の持ち時間など)
   */
  async request(game: Game, text: string, cands: AgentCandidate[], waitMs = AGENT_MOVE_WAIT_MS, teacher = 0, who = "", maxWaitMs = waitMs + AGENT_EXTEND_MAX_MS): Promise<AgentAnswer | null> {
    const link = this.link;
    if (!link || link.state !== "open" || !this.active || !cands.length) return null;
    const req = ++this.req;
    const moveNo = game.moves.length + 1;
    const thinking = { who, since: Date.now(), waitMs, delivered: false };
    this.thinking = thinking;
    this.onStatus();
    const r = await this.ask(link, req, game, text, cands, waitMs, teacher, maxWaitMs);
    this.thinking = null;
    this.last = { who, moveNo, by: r ? "agent" : "katago", delivered: thinking.delivered };
    this.onStatus();
    return r;
  }

  private async ask(link: AgentLink, req: number, game: Game, text: string, cands: AgentCandidate[], waitMs: number, teacher: number, maxWaitMs: number): Promise<AgentAnswer | null> {
    const started = Date.now();
    const answer = new Promise<{ move: string; comment?: string } | null>((resolve) => {
      this.waits.set(req, resolve);
      let timer: ReturnType<typeof setTimeout>;
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.onDelivered.delete(req);
          if (!this.waits.delete(req)) return;
          // 待ちきれなかったことを中継に知らせる(遅れて届いた play_move には「期限切れ」と答えてもらう)
          link.send({ t: "turn_expired", req });
          resolve(null);
        }, Math.max(1000, ms));
      };
      arm(waitMs);
      this.onDelivered.set(req, () => {
        this.onDelivered.delete(req);
        if (this.thinking) this.thinking.delivered = true;
        // 届くのが遅れた分だけ延ばす(届いてから最低 AGENT_AFTER_DELIVERY_MS、ただし maxWaitMs まで)
        const elapsed = Date.now() - started;
        const until = Math.min(maxWaitMs, Math.max(waitMs, elapsed + AGENT_AFTER_DELIVERY_MS));
        if (until > waitMs) {
          if (this.thinking) this.thinking.waitMs = until;
          arm(until - elapsed);
          this.onStatus();
        }
      });
    });
    link.send({ t: "turn", req, teacher, text: `${text}\n${Math.max(1, Math.floor(waitMs / 1000) - 1)}秒以内に play_move で1つ選んでください。`, candidates: cands });
    const r = await answer;
    if (!r) return null;
    const move = parseCoord(game.size, r.move);
    if (move === undefined || (move !== null && !game.tryPlay(move).ok)) return null;
    return { move, comment: r.comment ?? "" };
  }

  /**
   * 席の手を選んでもらう(KataGo で読むところから)。
   * 返り値 undefined は「エージェントが打たなかった」(呼び出し側の CPU で打つ)
   */
  async pick(game: Game, ev: Evaluator, role: string, opts: { waitMs?: number; maxWaitMs?: number; extra?: string; visits?: number; who?: string } = {}): Promise<AgentAnswer | undefined> {
    const started = Date.now();
    let a: SearchResult;
    try {
      a = await search(game.clone(), ev, { maxVisits: opts.visits ?? 80, timeMs: 1500, rand: () => 0.5 });
    } catch {
      return undefined;
    }
    const cands = candidatesOf(game, a);
    const text = `${role}の番です(${game.moves.length + 1}手目)。${opts.extra ?? ""}\nKataGo の候補手(上から読みの多い順、勝率は打つ側から見た値):\n${candidateLines(game, cands)}`;
    const waitMs = (opts.waitMs ?? AGENT_MOVE_WAIT_MS) - (Date.now() - started);
    const maxWaitMs = (opts.maxWaitMs ?? (opts.waitMs ?? AGENT_MOVE_WAIT_MS) + AGENT_EXTEND_MAX_MS) - (Date.now() - started);
    const r = await this.request(game, text, cands, waitMs, 0, opts.who ?? "", maxWaitMs);
    if (r) return r;
    // 時間切れ: KataGo の最善で打つ
    return { move: a.candidates.length ? a.candidates[0].move : a.move, comment: "" };
  }

  /** 待っている答えを全部打ち切る(リンクを切ったときなど) */
  cancelAll() {
    for (const r of this.waits.values()) r(null);
    this.waits.clear();
    this.onDelivered.clear();
    this.thinking = null;
  }

  /** 画面に出す、エージェントの今の様子(つないでいなければ空) */
  statusText(now = Date.now()): string {
    const l = this.link;
    return l ? agentStatusText({ state: l.state, active: l.agentActive, lastSeenAt: l.lastSeenAt, thinking: this.thinking, last: this.last }, now) : "";
  }
}

export interface AgentStatusInput {
  state: "off" | "connecting" | "open" | "error";
  active: boolean;
  lastSeenAt: number;
  thinking: AgentSeats["thinking"];
  last: AgentTurnLog | null;
}

/** 「🤖 接続中・最終応答 5秒前」のような1行 */
export function agentStatusText(s: AgentStatusInput, now: number): string {
  if (s.state === "off") return "";
  if (s.state === "error") return "🤖 中継につながりません";
  if (s.state === "connecting") return "🤖 中継につないでいます…";
  if (!s.active) return s.lastSeenAt ? "🤖 エージェントは離れています(返事が90秒以上ありません)" : "🤖 エージェントの参加を待っています";
  const ago = (t: number) => {
    const sec = Math.max(0, Math.floor((now - t) / 1000));
    return sec < 60 ? `${sec}秒前` : `${Math.floor(sec / 60)}分前`;
  };
  const head = `🤖 接続中・最終応答 ${s.lastSeenAt ? ago(s.lastSeenAt) : "—"}`;
  if (s.thinking) {
    const sec = Math.floor((now - s.thinking.since) / 1000);
    const limit = Math.max(1, Math.floor(s.thinking.waitMs / 1000));
    return `${head} ・ ${s.thinking.who ? `${s.thinking.who}の手を` : ""}考え中 ${Math.min(sec, limit)}/${limit}秒(過ぎたら KataGo が代打ち)`;
  }
  if (s.last?.by === "katago")
    return `${head} ・ ${s.last.moveNo}手目${s.last.who ? `(${s.last.who})` : ""}は${s.last.delivered === false ? "エージェントに番が届かず(通信切れ)" : "返事が無く"} KataGo が代打ち`;
  return head;
}

/** KataGo の読みから、エージェントに渡す候補手(最善から勝率8%以内、最大5手)。勝率は打つ側から見た値 */
export function candidatesOf(game: Game, a: SearchResult): AgentCandidate[] {
  const best = a.candidates.length ? a.candidates[0].move : a.move;
  // 基準はルートの平均(低訪問の候補値はぶれるので、教育モードの講評と同じ考え方)
  const bestWin = a.winrate;
  const out: AgentCandidate[] = [];
  for (const c of a.candidates) {
    const w = c.move === best ? bestWin : c.visits >= 3 ? c.winrate : null;
    if (w === null || bestWin - w >= MAX_LOSS) continue;
    out.push({ move: toCoord(game.size, c.move), winrate: w });
    if (out.length >= MAX_CANDIDATES) break;
  }
  if (!out.length) out.push({ move: toCoord(game.size, best), winrate: bestWin });
  return out;
}

/** 候補手を、狙いの言葉つきの行にする */
export function candidateLines(game: Game, cands: AgentCandidate[]): string {
  return cands
    .map((c) => {
      const p = parseCoord(game.size, c.move);
      const why = p === undefined ? "" : describeMove(game, p).join("、");
      return `- ${c.move}: 勝率${Math.round(c.winrate * 100)}%${why ? `(${why})` : ""}`;
    })
    .join("\n");
}
