// 教育モードのブラウザ側で、外部AIエージェントの先生リンク(Workers の TeacherLinkDO)につなぐ。
// リンクの id は端末に覚えておくので、エージェント側の MCP 登録は一度だけでよい。
import { formatJoinCode, isJoinCode, type HostMsg, type LinkMsg } from "../shared/agent.js";
import { API_ORIGIN, WS_ORIGIN } from "./config.js";

const STORE_KEY = "go3v3.teacher.link";

export type LinkState = "off" | "connecting" | "open" | "error";

export class AgentLink {
  state: LinkState = "off";
  /** エージェントが MCP で呼びかけてきている間 true */
  agentActive = false;
  agentName = "";
  /** エージェントから最後に何か届いた時刻(Date.now())。0 はまだ */
  lastSeenAt = 0;
  error = "";
  onMessage: (m: LinkMsg) => void = () => {};
  onChange: () => void = () => {};

  private ws: WebSocket | null = null;
  private retry = 0;
  private closed = false;

  constructor(readonly id: string) {}

  /** 前に作ったリンク(あれば)。参加コードの無い古い形式(20文字の id)は使わない */
  static saved(): string | null {
    try {
      const id = localStorage.getItem(STORE_KEY);
      return id && isJoinCode(id) ? id : null;
    } catch {
      return null;
    }
  }

  static forget() {
    try {
      localStorage.removeItem(STORE_KEY);
    } catch {}
  }

  /** 新しいリンクを作る */
  static async create(): Promise<string> {
    const r = await fetch(`${API_ORIGIN}/api/teacher`, { method: "POST" });
    if (!r.ok) throw new Error(r.status === 404 ? "この環境ではAIエージェントの先生を使えません(公開版で使ってください)" : `リンクを作れませんでした(${r.status})`);
    const { id } = (await r.json()) as { id: string };
    try {
      localStorage.setItem(STORE_KEY, id);
    } catch {}
    return id;
  }

  /** 参加コード(ABCD-EFGH) */
  get code() {
    return formatJoinCode(this.id);
  }

  /** スマホの Claude アプリ(カスタムコネクタ)や Meta Muse に一度登録する、共通の MCP の URL */
  static get sharedUrl() {
    return `${API_ORIGIN}/mcp`;
  }

  /** このリンク専用の MCP の URL(Claude Code 用) */
  get mcpUrl() {
    return `${API_ORIGIN}/api/teacher/${this.id}/mcp`;
  }

  /** エージェントに送る頼み文 */
  prompt(role: "teach" | "play"): string {
    const what = role === "teach" ? "先生として" : "プレイヤーとして";
    return (
      `go3v3(3人対3人の囲碁アプリ)の対局に、${what}参加してください。` +
      `go3v3 の MCP サーバー(${AgentLink.sharedUrl}、認証なし)を使い、参加コード ${this.code} で join を呼んでから、` +
      `対局が終わるまで wait_for_event を繰り返してください(your_turn には play_move で答えます)。`
    );
  }

  /** Claude Code に登録するコマンド */
  get command() {
    return `claude mcp add --transport http go3v3-teacher ${this.mcpUrl}`;
  }

  connect() {
    this.closed = false;
    this.state = "connecting";
    this.onChange();
    const ws = new WebSocket(`${WS_ORIGIN}/api/teacher/${this.id}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.state = "open";
      this.error = "";
      this.onChange();
    };
    ws.onmessage = (e) => {
      let m: LinkMsg;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.t !== "agent" || m.active) this.lastSeenAt = Date.now();
      if (m.t === "seen") return;
      if (m.t === "agent") {
        this.agentActive = m.active;
        if (m.name) this.agentName = m.name;
        this.onChange();
      }
      this.onMessage(m);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.agentActive = false;
      if (this.closed || e.code === 4000) {
        this.state = "off";
        return this.onChange();
      }
      // リンクが消えていた(期限切れなど)ときは、何度も繋ぎ直さない
      if (this.retry >= 6) {
        this.state = "error";
        this.error = "先生リンクにつながりません。作り直してください。";
        return this.onChange();
      }
      this.state = "connecting";
      this.onChange();
      setTimeout(() => !this.closed && this.connect(), Math.min(15_000, 1000 * 2 ** this.retry++));
    };
  }

  send(m: HostMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  close() {
    this.closed = true;
    this.agentActive = false;
    this.ws?.close();
    this.ws = null;
    this.state = "off";
    this.onChange();
  }
}
