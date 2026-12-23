// 教育モードのブラウザ側で、外部AIエージェントの先生リンク(Workers の TeacherLinkDO)につなぐ。
// リンクの id(参加コード)と key(ブラウザだけの鍵)は端末に覚えておくので、エージェント側の MCP 登録は一度だけでよい。
// key は画面にも頼み文にも出さない。参加コードを人に見られても、ブラウザ側にはなりすませない。
import { CLOSE_IDLE, CLOSE_NO_AGENT, CLOSE_REPLACED, CLOSE_REVOKED, formatJoinCode, isJoinCode, type HostMsg, type LinkMsg } from "../shared/agent.js";
import { API_ORIGIN, WS_ORIGIN } from "./config.js";

const STORE_KEY = "go3v3.agent.link";

export interface LinkCred {
  id: string;
  key: string;
}

export type LinkState = "off" | "connecting" | "open" | "error";

export class AgentLink {
  state: LinkState = "off";
  /** エージェントが MCP で呼びかけてきている間 true */
  agentActive = false;
  agentName = "";
  /** エージェントから最後に何か届いた時刻(Date.now())。0 はまだ */
  lastSeenAt = 0;
  error = "";
  /** 放置で切られた。利用者が画面に触ったら wake() でつなぎ直す */
  idle = false;
  onMessage: (m: LinkMsg) => void = () => {};
  onChange: () => void = () => {};

  private ws: WebSocket | null = null;
  private retry = 0;
  private closed = false;

  readonly id: string;
  private readonly key: string;

  constructor(cred: LinkCred) {
    this.id = cred.id;
    this.key = cred.key;
  }

  /** 前に作ったリンク(あれば)。key の無い古い形式は使えないので、作り直してもらう */
  static saved(): LinkCred | null {
    try {
      localStorage.removeItem("go3v3.teacher.link");
      const c = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as LinkCred | null;
      return c && typeof c.key === "string" && c.key && isJoinCode(c.id) ? { id: c.id, key: c.key } : null;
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
  static async create(): Promise<LinkCred> {
    const r = await fetch(`${API_ORIGIN}/api/teacher`, { method: "POST" });
    if (!r.ok) throw new Error(r.status === 404 ? "この環境ではAIエージェントの先生を使えません(公開版で使ってください)" : `リンクを作れませんでした(${r.status})`);
    const { id, key } = (await r.json()) as LinkCred;
    const cred = { id, key };
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(cred));
    } catch {}
    return cred;
  }

  /** 参加コードを無効にする(もう消えていれば、それでよい)。できたら true */
  static async revoke(cred: LinkCred): Promise<boolean> {
    try {
      const r = await fetch(`${API_ORIGIN}/api/teacher/${cred.id}/revoke`, { method: "POST", body: cred.key });
      return r.ok || r.status === 404;
    } catch {
      return false;
    }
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
      `対局が終わるまで wait_for_event を繰り返してください(your_turn には play_move で答えます)。` +
      `対局のあいだは go3v3 以外のツール(メールや予定表など)を使わないでください。`
    );
  }

  /** Claude Code に登録するコマンド */
  get command() {
    return `claude mcp add --transport http go3v3-teacher ${this.mcpUrl}`;
  }

  connect() {
    this.closed = false;
    this.idle = false;
    this.state = "connecting";
    this.onChange();
    const ws = new WebSocket(`${WS_ORIGIN}/api/teacher/${this.id}/ws?key=${encodeURIComponent(this.key)}`);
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
      if (this.closed || [CLOSE_REPLACED, CLOSE_IDLE, CLOSE_NO_AGENT, CLOSE_REVOKED].includes(e.code)) {
        this.state = "off";
        this.idle = e.code === CLOSE_IDLE;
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

  /** 放置で切られていたら、つなぎ直す */
  wake() {
    if (this.idle) this.connect();
  }

  send(m: HostMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  close() {
    this.closed = true;
    this.idle = false;
    this.agentActive = false;
    this.ws?.close();
    this.ws = null;
    this.state = "off";
    this.onChange();
  }
}
