// 外部AIエージェント(MCP)を招く手順の表示。教育モードの先生パネルと、CPU対戦・友達部屋の両方で使う。
import { esc } from "./team-panel.js";

export interface AgentInfo {
  state: "off" | "connecting" | "open" | "error";
  active: boolean;
  name: string;
  command: string;
  error: string;
}

export type AgentBoxEvent = { t: "agent-link"; renew: boolean } | { t: "agent-unlink" };

/** prompt はエージェントに入力してもらうプロンプト名(teach か play) */
export function agentBoxHtml(a: AgentInfo | null, intro: string, prompt: "teach" | "play" = "teach"): string {
  const p = `<p>${esc(intro)}</p>`;
  if (!a || a.state === "off") return `<div class="agent">${p}<button id="agent-link" class="primary">招待リンクを作る</button></div>`;
  const status =
    a.state === "error" ? `<span class="bad">${esc(a.error)}</span>`
    : a.state === "connecting" ? "リンクにつないでいます…"
    : a.active ? `<b>参加中</b>${a.name ? `(${esc(a.name)})` : ""}`
    : "エージェントの参加を待っています";
  const ask = prompt === "teach" ? "go3v3の先生をして" : "go3v3で一緒に打って";
  return `<div class="agent">${p}
    <p class="st">状態: ${status}</p>
    <ol>
      <li>パソコンのターミナルで実行(最初の1回だけ):<code>${esc(a.command)}</code><button id="agent-copy">コピー</button></li>
      <li>Claude Code で <code>/mcp__go3v3-teacher__${prompt}</code> と入力(または「${ask}」と頼む)</li>
      <li>参加中になったら、${prompt === "teach" ? "対局を始めてください" : "待機中に席の「🤖」でエージェントを座らせてから対局を始めてください"}</li>
    </ol>
    <p class="note">このリンクを知っている人はエージェントとしてつなげます。人に見せないでください。</p>
    <button id="agent-unlink">切断</button> <button id="agent-renew">リンクを作り直す</button></div>`;
}

export function wireAgentBox(root: ParentNode, a: AgentInfo | null, fire: (e: AgentBoxEvent) => void) {
  root.querySelector("#agent-link")?.addEventListener("click", () => fire({ t: "agent-link", renew: false }));
  root.querySelector("#agent-renew")?.addEventListener("click", () => fire({ t: "agent-link", renew: true }));
  root.querySelector("#agent-unlink")?.addEventListener("click", () => fire({ t: "agent-unlink" }));
  root.querySelector("#agent-copy")?.addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    void navigator.clipboard?.writeText(a?.command ?? "").then(() => (btn.textContent = "コピーしました"));
  });
}

export const AGENT_BOX_CSS = `
.agent { font-size:12px; margin-top:8px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; }
.agent p { margin:0 0 6px; } .agent ol { margin:4px 0 6px; padding-left:18px; } .agent li { margin-bottom:4px; display:list-item; }
.agent code { display:block; word-break:break-all; background:var(--chip); padding:4px 6px; border-radius:4px; margin:2px 0; font-size:11px; }
.agent .note { color:var(--sub); font-size:11px; } .agent .bad { color:var(--danger); }
`;
