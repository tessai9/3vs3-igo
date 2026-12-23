// 先生リンク1本ぶんの中身(Durable Object から切り離して、Node のテストで動かせるようにしてある)。
// ブラウザ(教育モード)から届く出来事をためておき、エージェントが MCP の wait_for_event で受け取る。
// エージェントの発言(say)と着手(play_move)はブラウザへ送る。
import { AGENT_IDLE_MS, AGENT_SAY_MAX, type AgentCandidate, type HostMsg, type LinkMsg } from "../../src/shared/agent.js";
import { analysisText, cleanCandidates, eventText, isMove, quoted, situationText, turnText } from "../../src/shared/agent-events.js";

export interface LinkEvent {
  seq: number;
  kind: string;
  text: string;
}

interface PendingTurn {
  req: number;
  teacher: number;
  candidates: AgentCandidate[];
  at: number;
  /** この番を知らせた your_turn の出来事の番号 */
  seq: number;
  /** エージェントに渡した時刻(まだなら 0) */
  deliveredAt: number;
}

/** 最後に受け付けた手(play_move の二重送信に「受付済み」と答えるため) */
interface AnsweredTurn {
  req: number;
  move: string;
  /** accepted = 受け付けた、expired = 期限切れで KataGo が打った */
  status: "accepted" | "expired";
}

/** ためておく出来事の数 */
const MAX_EVENTS = 200;
/** 1回の wait_for_event で渡す最大数(遅れて繋いだときに古いものまで渡さない) */
const MAX_DELIVER = 24;
/** analyze で、ブラウザの読みを待つ上限 */
const ANALYZE_TIMEOUT_MS = 12_000;
/** 同じ先生の同じ発言は、この時間内なら送り直しとみなして1回だけ出す */
const SAY_DEDUP_MS = 120_000;
/** 「最終応答」の知らせを送る最短の間隔 */
const SEEN_EVERY_MS = 3_000;
/**
 * 番の受付時間の上限。ふつうはブラウザが待ちきれたときに turn_expired で知らせてくるので、それより長めの保険
 * (ブラウザは届くのが遅れた分だけ待ちを延ばすので、最大 25+20 秒)
 */
const TURN_TTL_MS = 50_000;
/** 渡したのに答えが無い番は、wait_for_event のたびにこの秒数を過ぎたら渡し直す(返事を取りこぼした場合のため) */
const REDELIVER_AFTER_MS = 3_000;
/** 質問に添える、最近のやりとりの数 */
const TALK_MAX = 8;
/** ブラウザがいないまま、この時間を過ぎたら出来事を待たせずに返す(エージェントが空回りで待ち続けないように) */
const HOST_GONE_MS = 3 * 60_000;

export class TeacherHub {
  private events: LinkEvent[] = [];
  private seq = 0;
  /** エージェントに渡し終えた最後の seq */
  private cursor = 0;
  private waiters = new Set<() => void>();
  private pendingTurn: PendingTurn | null = null;
  private answered: AnsweredTurn | null = null;
  /** 最近の発言(返事が届かず送り直された say を二重に出さないため) */
  private recentSays: { key: string; at: number }[] = [];
  /** analyze の答え待ち */
  private analyses = new Map<number, (text: string | null) => void>();
  private analyzeReq = 0;
  /** 最近のやりとり(質問に添える) */
  private talk: string[] = [];
  private lastAgentAt = 0;
  private lastSeenSent = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  situation = "";
  hostConnected = false;
  private hostGoneAt = 0;
  agentActive = false;
  agentName = "";

  constructor(
    private toHost: (m: LinkMsg) => void,
    private now: () => number = () => Date.now(),
  ) {}

  // ---- ブラウザから ----

  fromHost(m: HostMsg) {
    if (m.t === "situation") {
      this.situation = situationText(m.s);
      return;
    }
    if (m.t === "turn") {
      const candidates = cleanCandidates(m.candidates);
      if (!candidates.length) return;
      this.push("your_turn", turnText(m.turn, candidates));
      this.pendingTurn = { req: Number(m.req), teacher: Number(m.teacher) === 1 ? 1 : 0, candidates, at: this.now(), seq: this.seq, deliveredAt: 0 };
      return;
    }
    if (m.t === "analysis") {
      const r = this.analyses.get(Number(m.req));
      this.analyses.delete(Number(m.req));
      r?.(analysisText(m.a).slice(0, 6000));
      return;
    }
    if (m.t === "turn_expired") {
      const t = this.pendingTurn;
      if (t && t.req === Number(m.req)) {
        this.pendingTurn = null;
        this.answered = { req: t.req, move: "", status: "expired" };
      }
      return;
    }
    if (m.t === "event") {
      const e = eventText(m.ev);
      if (!e) return;
      // 質問には、それまでのやりとり(生徒の質問とエージェントの発言)を添える。会話の続きとして答えられるように
      const ev = m.ev as { kind?: unknown; text?: unknown; move?: unknown };
      if (e.kind === "question" || e.kind === "move_question") {
        if (this.talk.length) e.text += `\n最近の会話:\n${this.talk.join("\n")}`;
        this.addTalk(`生徒: ${e.kind === "question" ? quoted(ev.text, 200) : `「${isMove(ev.move) ? ev.move : "?"} に打ったらどう?」`}`);
      }
      this.push(e.kind, e.text);
    }
  }

  /** ブラウザとのつながりが変わった */
  setHost(connected: boolean) {
    this.hostConnected = connected;
    // 繋ぎ直したブラウザに、エージェントの状態を知らせる
    if (connected) this.toHost({ t: "agent", active: this.agentActive, name: this.agentName || undefined });
    else {
      this.pendingTurn = null;
      this.hostGoneAt = this.now();
    }
  }

  /** 対局が終わった・放置されたので、エージェントに待つのをやめてもらう */
  closed(text: string) {
    this.push("closed", text);
  }

  /** ブラウザがしばらくいない */
  get hostGone(): boolean {
    return !this.hostConnected && this.now() - this.hostGoneAt > HOST_GONE_MS;
  }

  private push(kind: string, text: string) {
    this.events.push({ seq: ++this.seq, kind, text: text.slice(0, 4000) });
    if (this.events.length > MAX_EVENTS) this.events.shift();
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  // ---- エージェントから ----

  /** MCP の呼び出しがあった(エージェントがいる印) */
  touchAgent(name?: string) {
    this.lastAgentAt = this.now();
    if (name) this.agentName = name.slice(0, 40);
    if (!this.agentActive) {
      this.agentActive = true;
      this.lastSeenSent = this.lastAgentAt;
      this.toHost({ t: "agent", active: true, name: this.agentName || undefined });
    } else if (this.lastAgentAt - this.lastSeenSent >= SEEN_EVERY_MS) {
      // 「最終応答◯秒前」の表示用。呼ぶたびに送ると多いので間引く
      this.lastSeenSent = this.lastAgentAt;
      this.toHost({ t: "seen" });
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.checkIdle(), AGENT_IDLE_MS + 1000);
  }

  checkIdle() {
    if (this.agentActive && this.now() - this.lastAgentAt > AGENT_IDLE_MS) {
      this.agentActive = false;
      this.toHost({ t: "agent", active: false });
    }
  }

  /**
   * 新しい出来事を待って返す(timeoutMs までに何も無ければ空)。
   * after を渡すと、その番号より後の出来事を全部渡し直す(返事を受け取りそこねたときの取りこぼし防止)。
   * 渡したのに答えが無い番(your_turn)は、返事が届かなかったかもしれないので、何度でも渡し直す
   */
  async wait(timeoutMs: number, after?: number): Promise<LinkEvent[]> {
    if (after !== undefined && Number.isFinite(after) && after >= 0 && after < this.cursor) this.cursor = after;
    if (this.hostGone) timeoutMs = 0;
    // 答えの無い番があるなら、長く待たずにそれを渡し直す
    const turn = this.turnInfo();
    if (turn?.deliveredAt) timeoutMs = Math.min(timeoutMs, Math.max(0, REDELIVER_AFTER_MS - (this.now() - turn.deliveredAt)));
    if (!this.unread().length && timeoutMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        this.waiters.add(done);
      });
    }
    const out = this.unread().slice(-MAX_DELIVER);
    if (out.length) this.cursor = out[out.length - 1].seq;
    const t = this.turnInfo();
    if (t && !out.some((e) => e.seq === t.seq)) {
      const ev = this.events.find((e) => e.seq === t.seq);
      if (ev && (t.deliveredAt === 0 || this.now() - t.deliveredAt >= REDELIVER_AFTER_MS)) out.push(ev);
    }
    if (t && t.deliveredAt === 0 && out.some((e) => e.seq === t.seq)) {
      t.deliveredAt = this.now();
      this.toHost({ t: "delivered", req: t.req });
    }
    return out;
  }

  /** 今までに出た最後の出来事の番号 */
  get lastSeq() {
    return this.seq;
  }

  private unread() {
    return this.events.filter((e) => e.seq > this.cursor);
  }

  /**
   * 先生として話す。うまくいかなければ理由を返す。
   * 返事が届かず同じ発言を送り直したときは、画面に二重に出さず "duplicate" を返す
   */
  say(teacher: number, text: string): string | null | "duplicate" {
    if (!this.hostConnected) return "生徒のブラウザがつながっていません。";
    const t = String(text ?? "").trim();
    if (!t) return "text が空です。";
    if (t.length > AGENT_SAY_MAX) return `長すぎます(${AGENT_SAY_MAX}文字まで)。短く分けてください。`;
    const who = teacher === 1 ? 1 : 0;
    const now = this.now();
    const key = `${who}:${t}`;
    this.recentSays = this.recentSays.filter((x) => now - x.at < SAY_DEDUP_MS);
    if (this.recentSays.some((x) => x.key === key)) return "duplicate";
    this.recentSays.push({ key, at: now });
    if (this.recentSays.length > 20) this.recentSays.shift();
    this.toHost({ t: "say", teacher: who, text: t });
    this.addTalk(`あなた: ${t}`);
    return null;
  }

  /**
   * 番に、候補手から1つ選んで打つ。結果を返す(ok = 受け付けた)。
   * 返事が届かず同じ手を送り直したときは「受付済み」、ブラウザが待ちきれず KataGo で打った後なら「期限切れ」と答える
   */
  play(move: string, comment?: string): { ok: boolean; text: string } {
    const m = String(move ?? "").trim().toUpperCase();
    const turn = this.pendingTurn;
    if (!turn || this.now() - turn.at > TURN_TTL_MS) {
      if (turn) this.answered = { req: turn.req, move: "", status: "expired" };
      this.pendingTurn = null;
      const a = this.answered;
      if (a?.status === "accepted" && a.move === m) return { ok: true, text: `受付済みです(${m} はもう打ってあります。続けて wait_for_event を呼んでください)。` };
      if (a?.status === "accepted") return { ok: false, text: `この番はもう ${a.move} で受け付けました。続けて wait_for_event を呼んでください。` };
      if (a?.status === "expired") return { ok: false, text: "期限切れです。返事が間に合わなかったので、KataGo の最善手で打ちました。次の your_turn を待ってください。" };
      return { ok: false, text: "今はあなたの番ではありません。wait_for_event で your_turn を待ってください。" };
    }
    const c = turn.candidates.find((c) => c.move.toUpperCase() === m);
    if (!c) return { ok: false, text: `候補手から選んでください: ${turn.candidates.map((c) => c.move).join(", ")}` };
    const note = comment ? String(comment).trim().slice(0, AGENT_SAY_MAX) : undefined;
    this.pendingTurn = null;
    this.answered = { req: turn.req, move: c.move, status: "accepted" };
    this.toHost({ t: "play", req: turn.req, move: c.move, comment: note || undefined });
    return { ok: true, text: `打ちました(${c.move} を受け付けました)。` };
  }

  /**
   * KataGo に聞く: ブラウザに、今の局面から moves を打った局面を読んでもらい、その文章を返す。
   * 読むのはブラウザ(生徒の端末)なので、つながっていなければ断る
   */
  async analyze(moves: unknown, timeoutMs = ANALYZE_TIMEOUT_MS): Promise<string> {
    if (!this.hostConnected) return "生徒のブラウザがつながっていないので、読めません。";
    if (this.analyses.size >= 2) return "前の analyze を読んでいる途中です。答えが返ってから呼んでください。";
    const list = (Array.isArray(moves) ? moves : []).slice(0, 8).map((m) => String(m).slice(0, 8));
    const req = ++this.analyzeReq;
    const text = await new Promise<string | null>((resolve) => {
      this.analyses.set(req, resolve);
      setTimeout(() => {
        if (this.analyses.delete(req)) resolve(null);
      }, timeoutMs);
      this.toHost({ t: "analyze", req, moves: list });
    });
    return text ?? "読み終わりませんでした(生徒の端末が忙しいか、つながりが切れています)。少しあとでもう一度呼んでください。";
  }

  private addTalk(line: string) {
    this.talk.push(line.slice(0, 300));
    if (this.talk.length > TALK_MAX) this.talk.shift();
  }

  /** いま答えを待っている先生の番(get_situation 用) */
  turnInfo(): PendingTurn | null {
    const t = this.pendingTurn;
    return t && this.now() - t.at <= TURN_TTL_MS ? t : null;
  }

  dispose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const r of this.analyses.values()) r(null);
    this.analyses.clear();
    for (const w of this.waiters) w();
  }
}
