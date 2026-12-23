// 外部AIエージェント(MCP)を招く手順の表示。教育モードの先生パネルと、CPU対戦・友達部屋の両方で使う。
// スマホで遊ぶ人が、スマホのエージェント(Claude アプリ・Meta Muse)だけでつなげることを優先する:
//   一度だけ共通の MCP の URL を登録 → 毎回は「参加コード入りの頼み文」をエージェントに送るだけ
import { esc } from "./team-panel.js";

export interface AgentInfo {
  state: "off" | "connecting" | "open" | "error";
  active: boolean;
  name: string;
  /** 参加コード(ABCD-EFGH) */
  code: string;
  /** 共通の MCP の URL */
  sharedUrl: string;
  /** エージェントに送る頼み文(役割ごと) */
  prompt: string;
  /** Claude Code 用のコマンド */
  command: string;
  error: string;
}

export type AgentBoxEvent = { t: "agent-link"; renew: boolean } | { t: "agent-unlink" };

/** Claude で頼み文を入れた新しい会話を開く URL(アプリが入っていればアプリで開く) */
export const claudeUrl = (prompt: string) => `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;

/** role はエージェントの役割(先生 teach か プレイヤー play) */
export function agentBoxHtml(a: AgentInfo | null, intro: string, role: "teach" | "play" = "teach"): string {
  const p = `<p>${esc(intro)}</p>`;
  if (!a || a.state === "off") return `<div class="agent">${p}<button id="agent-link" class="primary">${a ? `前の参加コード(${esc(a.code)})でつなぎ直す` : "参加コードを作る"}</button></div>`;
  const status =
    a.state === "error" ? `<span class="bad">${esc(a.error)}</span>`
    : a.state === "connecting" ? "つないでいます…"
    : a.active ? `<b>参加中</b>${a.name ? `(${esc(a.name)})` : ""}`
    : "エージェントの参加を待っています";
  return `<div class="agent">${p}
    <p class="st">状態: ${status}</p>
    <p class="code">参加コード <b>${esc(a.code)}</b></p>
    <ol>
      <li><b>最初の1回だけ</b>: エージェントに go3v3 を登録
        <code>${esc(a.sharedUrl)}</code><button id="agent-copy-url">URLをコピー</button>
        <span class="note">Claude: claude.ai の「設定 → コネクタ → カスタムコネクタを追加」に、名前 go3v3・この URL・認証なしで登録(スマホのアプリでもそのまま使えます)。Meta Muse など: 登録は不要で、次の頼み文に URL が入っています。</span></li>
      <li>エージェントに頼む
        <span class="btns"><a id="agent-open-claude" class="btn primary" href="${esc(claudeUrl(a.prompt))}" target="_blank" rel="noopener">Claude で開く</a><button id="agent-share">ほかのエージェントに送る</button></span>
        <code class="prompt">${esc(a.prompt)}</code></li>
      <li>参加中になったら、${role === "teach" ? "対局を始めてください" : "待機中に席の「🤖」でエージェントを座らせてから対局を始めてください"}</li>
    </ol>
    <details><summary>パソコンの Claude Code で使う</summary>
      <p>ターミナルで実行してから、Claude Code で <code>/mcp__go3v3-teacher__${role}</code>:</p>
      <code>${esc(a.command)}</code><button id="agent-copy">コピー</button>
    </details>
    <p class="warn">⚠️ <b>エージェントを参加させるときは、十分に気をつけてください。</b>go3v3 でも安全対策をしていますが、すべては防ぎきれません。安全に遊ぶために、ご協力をお願いします。</p>
    <ul class="warn">
      <li>他の人の参加コードに、自分のエージェントを参加させない(相手の書いた指示に従ってしまうことがあります)</li>
      <li>メールや予定表などのツールは、できるだけ外しておく</li>
    </ul>
    <p class="warn">ご自身のエージェントを参加させたことで起きた問題について、go3v3 は責任を負えません。</p>
    <p class="note">参加コードを知っている人はエージェントとしてつなげます。人に見せないでください。見られたときは「コードを作り直す」を押すと、前のコードは使えなくなります。</p>
    <button id="agent-unlink">切断</button> <button id="agent-renew">コードを作り直す</button></div>`;
}

export function wireAgentBox(root: ParentNode, a: AgentInfo | null, fire: (e: AgentBoxEvent) => void) {
  root.querySelector("#agent-link")?.addEventListener("click", () => fire({ t: "agent-link", renew: false }));
  root.querySelector("#agent-renew")?.addEventListener("click", () => fire({ t: "agent-link", renew: true }));
  root.querySelector("#agent-unlink")?.addEventListener("click", () => fire({ t: "agent-unlink" }));
  const copy = (sel: string, text: string) =>
    root.querySelector(sel)?.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(text).then(() => (btn.textContent = "コピーしました"));
    });
  copy("#agent-copy", a?.command ?? "");
  copy("#agent-copy-url", a?.sharedUrl ?? "");
  // スマホでは共有シートで Muse などのアプリに直接送る。共有できなければコピー
  root.querySelector("#agent-share")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const text = a?.prompt ?? "";
    try {
      if (navigator.share) return await navigator.share({ text });
    } catch {
      return;
    }
    await navigator.clipboard?.writeText(text);
    btn.textContent = "頼み文をコピーしました";
  });
}

export const AGENT_BOX_CSS = `
.agent { font-size:12px; margin-top:8px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; }
.agent p { margin:0 0 6px; } .agent ol { margin:4px 0 6px; padding-left:18px; } .agent li { margin-bottom:8px; display:list-item; }
.agent code { display:block; word-break:break-all; background:var(--chip); padding:4px 6px; border-radius:4px; margin:2px 0; font-size:11px; }
.agent .note { display:block; color:var(--sub); font-size:11px; margin-top:2px; } .agent .warn { margin:0; padding:4px 8px; background:var(--chip); } .agent ul.warn { padding-left:26px; } .agent ul.warn li { margin-bottom:2px; } .agent .warn + .note { margin-top:8px; } .agent .bad { color:var(--danger); }
.agent .code { font-size:13px; } .agent .code b { font-size:20px; letter-spacing:2px; margin-left:6px; font-family:ui-monospace,monospace; }
.agent .btns { display:flex; gap:6px; flex-wrap:wrap; margin:4px 0; }
.agent .btn { display:inline-block; font-size:12px; padding:4px 10px; border-radius:6px; text-decoration:none; border:1px solid var(--line); }
.agent .btn.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
.agent details { margin:4px 0 6px; } .agent summary { cursor:pointer; color:var(--sub); }
`;
