// 先生リンク1本ぶんの中身(Durable Object から切り離して、Node のテストで動かせるようにしてある)。
// ブラウザ(教育モード)から届く出来事をためておき、エージェントが MCP の wait_for_event で受け取る。
// エージェントの発言(say)と着手(play_move)はブラウザへ送る。
import { AGENT_IDLE_MS, AGENT_SAY_MAX, type AgentCandidate, type HostMsg, type LinkMsg } from "../../src/shared/agent.js";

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
}

/** ためておく出来事の数 */
const MAX_EVENTS = 200;
/** 1回の wait_for_event で渡す最大数(遅れて繋いだときに古いものまで渡さない) */
const MAX_DELIVER = 24;
/** 「最終応答」の知らせを送る最短の間隔 */
const SEEN_EVERY_MS = 3_000;
/** 先生の番の受付時間(ブラウザ側の待ちより少し長め。過ぎた答えは捨てる) */
const TURN_TTL_MS = 30_000;

export class TeacherHub {
  private events: LinkEvent[] = [];
  private seq = 0;
  /** エージェントに渡し終えた最後の seq */
  private cursor = 0;
  private waiters = new Set<() => void>();
  private pendingTurn: PendingTurn | null = null;
  private lastAgentAt = 0;
  private lastSeenSent = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  situation = "";
  hostConnected = false;
  agentActive = false;
  agentName = "";

  constructor(
    private toHost: (m: LinkMsg) => void,
    private now: () => number = () => Date.now(),
  ) {}

  // ---- ブラウザから ----

  fromHost(m: HostMsg) {
    if (m.t === "situation") {
      this.situation = String(m.text).slice(0, 4000);
      return;
    }
    if (m.t === "turn") {
      const candidates = (Array.isArray(m.candidates) ? m.candidates : [])
        .slice(0, 8)
        .filter((c) => c && typeof c.move === "string" && typeof c.winrate === "number");
      this.pendingTurn = { req: Number(m.req), teacher: Number(m.teacher) === 1 ? 1 : 0, candidates, at: this.now() };
      this.push("your_turn", m.text);
      return;
    }
    if (m.t === "event") this.push(String(m.kind).slice(0, 32), m.text);
  }

  /** ブラウザとのつながりが変わった */
  setHost(connected: boolean) {
    this.hostConnected = connected;
    // 繋ぎ直したブラウザに、エージェントの状態を知らせる
    if (connected) this.toHost({ t: "agent", active: this.agentActive, name: this.agentName || undefined });
    else this.pendingTurn = null;
  }

  private push(kind: string, text: unknown) {
    this.events.push({ seq: ++this.seq, kind, text: String(text ?? "").slice(0, 4000) });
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

  /** 新しい出来事を待って返す(timeoutMs までに何も無ければ空) */
  async wait(timeoutMs: number): Promise<LinkEvent[]> {
    if (!this.unread().length) {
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
    return out;
  }

  private unread() {
    return this.events.filter((e) => e.seq > this.cursor);
  }

  /** 先生として話す。うまくいかなければ理由を返す */
  say(teacher: number, text: string): string | null {
    if (!this.hostConnected) return "生徒のブラウザがつながっていません。";
    const t = String(text ?? "").trim();
    if (!t) return "text が空です。";
    if (t.length > AGENT_SAY_MAX) return `長すぎます(${AGENT_SAY_MAX}文字まで)。短く分けてください。`;
    this.toHost({ t: "say", teacher: teacher === 1 ? 1 : 0, text: t });
    return null;
  }

  /** 先生の番に、候補手から1つ選んで打つ。うまくいかなければ理由を返す */
  play(move: string, comment?: string): string | null {
    const turn = this.pendingTurn;
    if (!turn || this.now() - turn.at > TURN_TTL_MS) {
      this.pendingTurn = null;
      return "今はあなたの番ではありません(時間切れの場合は KataGo の最善手で打ち済みです)。";
    }
    const m = String(move ?? "").trim().toUpperCase();
    const c = turn.candidates.find((c) => c.move.toUpperCase() === m);
    if (!c) return `候補手から選んでください: ${turn.candidates.map((c) => c.move).join(", ")}`;
    const note = comment ? String(comment).trim().slice(0, AGENT_SAY_MAX) : undefined;
    this.pendingTurn = null;
    this.toHost({ t: "play", req: turn.req, move: c.move, comment: note || undefined });
    return null;
  }

  /** いま答えを待っている先生の番(get_situation 用) */
  turnInfo(): PendingTurn | null {
    const t = this.pendingTurn;
    return t && this.now() - t.at <= TURN_TTL_MS ? t : null;
  }

  dispose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const w of this.waiters) w();
  }
}
