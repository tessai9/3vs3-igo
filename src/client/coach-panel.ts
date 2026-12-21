// 教育モードの先生の吹き出しと、終局後の振り返り一覧。
// 操作は "coach" イベント(detail: { t: "hint" } など)で外に知らせる。
import { esc } from "./team-panel.js";
import { GRADE_LABEL } from "../shared/coach.js";
import { TEACHER_NAMES, type CoachMsg, type ReviewEntry } from "./learn.js";

export interface CoachPanelProps {
  status: "waiting" | "playing" | "ended";
  messages: CoachMsg[];
  reviews: ReviewEntry[];
  summary: string;
  reviewing: boolean;
  autoHint: boolean;
  thinking: boolean;
  aiState: "loading" | "ready" | "none";
  /** 振り返りで選んでいる手(moveIndex)。null は今の局面 */
  selected: number | null;
  /** 外部AIエージェントの先生リンク(作っていなければ null) */
  agent: { state: "off" | "connecting" | "open" | "error"; active: boolean; name: string; command: string; error: string } | null;
}

export type CoachEvent =
  | { t: "auto-hint"; on: boolean }
  | { t: "select"; moveIndex: number | null }
  /** 先生リンクにつなぐ(renew なら作り直す) */
  | { t: "agent-link"; renew: boolean }
  | { t: "agent-unlink" }
  | { t: "ask"; text: string };

const AVATAR = ["森", "林"];

export class CoachPanel extends HTMLElement {
  private root = this.attachShadow({ mode: "open" });
  private lastTop = -1;
  private showAgent = false;
  private last: CoachPanelProps | null = null;

  set data(d: CoachPanelProps) {
    this.last = d;
    // 作り直しで質問欄の入力が消えないよう、値とフォーカスを引き継ぐ
    const q = this.root.querySelector<HTMLInputElement>("#q");
    const qValue = q?.value ?? "";
    const qFocus = !!q && this.root.activeElement === q;
    const msgs = d.messages
      .slice()
      .reverse()
      .map((m) => {
        const me = m.teacher === -2;
        const who = m.teacher < 0 ? "" : `<span class="av t${m.teacher}">${AVATAR[m.teacher]}</span>`;
        const name = me ? `<b>あなた</b>` : m.teacher < 0 ? "" : `<b>${TEACHER_NAMES[m.teacher]}${m.ai ? `<span class="ai" title="AIエージェント">AI</span>` : ""}</b>`;
        const grade = m.grade ? `<span class="g ${m.grade}">${GRADE_LABEL[m.grade]}</span>` : "";
        const at = m.moveIndex !== undefined ? `<span class="at">${m.moveIndex + 1}手目</span>` : "";
        const body = m.text ? `<p>${esc(m.text)}</p>` : "";
        return `<li class="${me ? "me" : m.teacher < 0 ? "sys" : ""}">${who}<div class="bubble">${name}${grade}${at}${body}</div></li>`;
      })
      .join("");

    let review = "";
    if (d.status === "ended" && d.reviews.length) {
      const rows = d.reviews
        .map((r) => {
          const sel = d.selected === r.moveIndex ? "sel" : "";
          const loss = r.grade === "best" ? "" : `-${Math.round(r.loss * 100)}%`;
          return `<button class="row ${sel}" data-move="${r.moveIndex}">
            <span class="n">${r.moveIndex + 1}手目</span>
            <span class="g ${r.grade}">${GRADE_LABEL[r.grade]}</span>
            <span class="loss">${loss}</span>
            <span class="wr">黒の勝率 ${Math.round(r.winAfter * 100)}%</span>
            ${r.hinted ? `<span class="hinted">助言あり</span>` : ""}
          </button>`;
        })
        .join("");
      review = `<section class="review">
        <h3>反省会 <small>手を選ぶと、その局面と先生ならどこに打ったか(◎)を盤に出します</small></h3>
        ${d.summary ? `<p class="summary"><b>総評</b>${esc(d.summary)}</p>` : d.reviewing ? `<p class="summary sub">先生たちが振り返りを書いています…</p>` : ""}
        ${graph(d.reviews)}
        ${selDetail(d)}
        <div class="rows">${rows}</div>
        ${d.selected !== null ? `<button class="back" data-move="">最後の局面に戻る</button>` : ""}
      </section>`;
    }

    const state =
      d.aiState === "loading" ? "先生のAIを読み込み中…" : d.reviewing ? "反省会の準備中…" : d.thinking ? "先生が読んでいます…" : d.aiState === "none" ? "AIなし" : "";

    this.root.innerHTML = `
      <style>${CSS}</style>
      <div class="head">
        <h2>先生</h2>
        <span class="state">${state}</span>
        <label><input type="checkbox" id="auto" ${d.autoHint ? "checked" : ""}> 毎手、先生が方針を話す</label>
        <button id="agent-toggle" class="${d.agent?.active ? "on" : ""}">🤖 AIエージェント先生${d.agent?.active ? "(参加中)" : ""}</button>
      </div>
      ${this.showAgent ? agentBox(d) : ""}
      ${review}
      ${d.agent?.active ? `<form id="ask" class="ask"><input id="q" maxlength="200" placeholder="先生に質問する(例: さっきの手はなぜ悪手?)" autocomplete="off"><button>送る</button></form>` : ""}
      <ul class="msgs">${msgs}</ul>`;
    const nq = this.root.querySelector<HTMLInputElement>("#q");
    if (nq) {
      nq.value = qValue;
      if (qFocus) nq.focus();
    }
    this.root.querySelector("#ask")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = this.root.querySelector<HTMLInputElement>("#q")!;
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      this.fire({ t: "ask", text });
    });
    this.root.querySelector("#agent-toggle")!.addEventListener("click", () => {
      this.showAgent = !this.showAgent;
      if (this.last) this.data = this.last;
    });
    this.root.querySelector("#agent-link")?.addEventListener("click", () => this.fire({ t: "agent-link", renew: false }));
    this.root.querySelector("#agent-renew")?.addEventListener("click", () => this.fire({ t: "agent-link", renew: true }));
    this.root.querySelector("#agent-unlink")?.addEventListener("click", () => this.fire({ t: "agent-unlink" }));
    this.root.querySelector("#agent-copy")?.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(d.agent?.command ?? "").then(() => (btn.textContent = "コピーしました"));
    });

    (this.root.querySelector("#auto") as HTMLInputElement).addEventListener("change", (e) =>
      this.fire({ t: "auto-hint", on: (e.target as HTMLInputElement).checked }),
    );
    this.root.querySelectorAll<HTMLButtonElement>("button[data-move]").forEach((b) =>
      b.addEventListener("click", () => this.fire({ t: "select", moveIndex: b.dataset.move ? Number(b.dataset.move) : null })),
    );
    const top = d.messages.at(-1)?.id ?? -1;
    if (top !== this.lastTop) {
      this.lastTop = top;
      const ul = this.root.querySelector(".msgs") as HTMLElement;
      ul.scrollTop = 0;
    }
  }

  private fire(e: CoachEvent) {
    this.dispatchEvent(new CustomEvent("coach", { detail: e, bubbles: true, composed: true }));
  }
}

/** AIエージェントの先生を招く手順 */
function agentBox(d: CoachPanelProps): string {
  const a = d.agent;
  const intro = `<p>Claude Code など、MCP を使えるAIエージェントが森先生・林先生になります。手の強さは KataGo のまま、エージェントが候補手から選び、講評や質問への答えを話します。費用はエージェント側の契約だけです。</p>`;
  if (!a || a.state === "off") return `<div class="agent">${intro}<button id="agent-link" class="primary">招待リンクを作る</button></div>`;
  const status =
    a.state === "error" ? `<span class="bad">${esc(a.error)}</span>`
    : a.state === "connecting" ? "リンクにつないでいます…"
    : a.active ? `<b>参加中</b>${a.name ? `(${esc(a.name)})` : ""}`
    : "エージェントの参加を待っています";
  return `<div class="agent">${intro}
    <p class="st">状態: ${status}</p>
    <ol>
      <li>パソコンのターミナルで実行(最初の1回だけ):<code>${esc(a.command)}</code><button id="agent-copy">コピー</button></li>
      <li>Claude Code で <code>/mcp__go3v3-teacher__teach</code> と入力(または「go3v3の先生をして」と頼む)</li>
      <li>参加中になったら、対局を始めてください</li>
    </ol>
    <p class="note">このリンクを知っている人は先生として話せます。人に見せないでください。</p>
    <button id="agent-unlink">切断</button> <button id="agent-renew">リンクを作り直す</button></div>`;
}

/** 選んだ手の解説 */
function selDetail(d: CoachPanelProps): string {
  const r = d.reviews.find((e) => e.moveIndex === d.selected);
  if (!r) return "";
  return `<div class="detail"><b>${r.moveIndex + 1}手目</b><span class="g ${r.grade}">${GRADE_LABEL[r.grade]}</span>
    <p>${esc(r.detail ?? "解説を書いています…")}</p>
    <p class="legend">盤の <span class="dot played"></span> があなたの手、<span class="dot best"></span>◎ が先生の最善手です</p></div>`;
}

/** あなたの手ごとの黒チームの勝率の推移(簡単な折れ線) */
function graph(rs: ReviewEntry[]): string {
  if (rs.length < 2) return "";
  const w = 300;
  const h = 60;
  const pts = rs.map((r, i) => `${((i / (rs.length - 1)) * w).toFixed(1)},${((1 - r.winAfter) * h).toFixed(1)}`).join(" ");
  const bad = rs
    .map((r, i) =>
      r.grade === "bad" || r.grade === "dubious"
        ? `<circle cx="${((i / (rs.length - 1)) * w).toFixed(1)}" cy="${((1 - r.winAfter) * h).toFixed(1)}" r="3" fill="${r.grade === "bad" ? "#c0392b" : "#d68910"}"/>`
        : "",
    )
    .join("");
  return `<svg class="graph" viewBox="-4 -4 ${w + 8} ${h + 8}" preserveAspectRatio="none" aria-label="黒の勝率の推移">
    <line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="currentColor" stroke-opacity=".25" stroke-dasharray="4 4"/>
    <polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2"/>${bad}</svg>`;
}

const CSS = `
:host { display:block; width:100%; max-width:640px; background:var(--panel); border-radius:10px; padding:10px 12px; box-sizing:border-box; }
.head { display:flex; align-items:center; gap:8px 12px; flex-wrap:wrap; }
h2 { font-size:15px; margin:0; }
.state { font-size:12px; color:var(--sub); margin-right:auto; }
label { font-size:12px; display:flex; align-items:center; gap:4px; }
.msgs { list-style:none; margin:8px 0 0; padding:0; display:grid; gap:8px; max-height:260px; overflow:auto; }
li { display:flex; gap:8px; align-items:flex-start; }
li.sys .bubble { background:var(--chip); }
.av { flex:none; width:28px; height:28px; border-radius:50%; display:grid; place-items:center; color:#fff; font-weight:bold; font-size:13px; }
.av.t0 { background:#e8463c; } .av.t1 { background:#7a5af5; }
li.me { flex-direction:row-reverse; } li.me .bubble { background:var(--chip); flex:0 1 auto; }
.ai { font-size:10px; font-weight:normal; margin-left:4px; padding:0 4px; border-radius:3px; background:#333; color:#fff; }
#agent-toggle.on { border-color:var(--accent); }
.agent { font-size:12px; margin-top:8px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; }
.agent p { margin:0 0 6px; } .agent ol { margin:4px 0 6px; padding-left:18px; } .agent li { margin-bottom:4px; display:list-item; }
.agent code { display:block; word-break:break-all; background:var(--chip); padding:4px 6px; border-radius:4px; margin:2px 0; font-size:11px; }
.agent .note { color:var(--sub); font-size:11px; } .agent .bad { color:var(--danger); }
.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
.ask { display:flex; gap:6px; margin-top:8px; } .ask input { flex:1; font:inherit; font-size:13px; padding:4px 8px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--fg); }
.bubble { background:var(--accent-bg); border-radius:10px; padding:6px 10px; font-size:13px; flex:1; }
.bubble b { font-size:12px; margin-right:6px; }
.bubble p { margin:2px 0 0; }
.at { font-size:11px; color:var(--sub); margin-left:6px; }
.g { font-size:11px; padding:1px 6px; border-radius:4px; color:#fff; background:#888; }
.g.best { background:#1f9d63; } .g.good { background:#3a8fd6; } .g.ok { background:#8a8a8a; }
.g.dubious { background:#d68910; } .g.bad { background:#c0392b; }
.review { margin-top:8px; border-top:1px solid var(--line); padding-top:8px; }
h3 { font-size:14px; margin:0 0 6px; } h3 small { font-weight:normal; font-size:11px; color:var(--sub); }
.graph { width:100%; height:70px; display:block; color:var(--fg); margin-bottom:6px; }
.rows { display:grid; gap:4px; max-height:220px; overflow:auto; }
button { font:inherit; font-size:12px; border:1px solid var(--line); background:var(--bg); color:var(--fg); border-radius:6px; padding:4px 8px; cursor:pointer; }
.row { display:flex; gap:8px; align-items:center; text-align:left; }
.row.sel { outline:2px solid var(--accent); }
.row .n { width:4em; } .row .loss { width:3.5em; color:var(--danger); } .row .wr { color:var(--sub); margin-right:auto; }
.hinted { font-size:11px; color:var(--sub); }
.back { margin-top:6px; }
.summary { font-size:13px; margin:0 0 8px; background:var(--accent-bg); border-radius:8px; padding:8px 10px; }
.summary b { margin-right:8px; }
.detail { font-size:13px; border:2px solid var(--accent); border-radius:8px; padding:8px 10px; margin-bottom:8px; }
.detail b { margin-right:6px; } .detail p { margin:4px 0 0; }
.legend { font-size:11px; color:var(--sub); }
.dot { display:inline-block; width:10px; height:10px; border-radius:50%; vertical-align:middle; }
.dot.played { background:#2d6cdf; } .dot.best { background:#1f9d63; }
.sub { color:var(--sub); }
`;

customElements.define("coach-panel", CoachPanel);
