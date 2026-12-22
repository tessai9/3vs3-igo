// 教育モードの先生の吹き出しと、終局後の振り返り一覧。
// 操作は "coach" イベント(detail: { t: "hint" } など)で外に知らせる。
import { esc } from "./team-panel.js";
import { AGENT_BOX_CSS, agentBoxHtml, wireAgentBox, type AgentInfo } from "./agent-box.js";

const TEACHER_INTRO = "スマホの Claude アプリや Meta Muse など、MCP を使えるAIエージェントが森先生・林先生になります。手の強さは KataGo のまま、エージェントが候補手から選び、講評や質問への答えを話します。相手チームの席にも座らせられます(待機中に相手の席の🤖)。費用はエージェント側の契約だけです。";
import { GRADE_LABEL } from "../shared/coach.js";
import { REVIEW_WAIT_MS, TEACHER_NAMES, type CoachMsg, type ReviewBy, type ReviewEntry } from "./learn.js";

export interface CoachPanelProps {
  status: "waiting" | "playing" | "ended";
  messages: CoachMsg[];
  reviews: ReviewEntry[];
  summary: string;
  reviewing: boolean;
  /** 反省会をだれが担当したか */
  reviewBy: ReviewBy;
  autoHint: boolean;
  thinking: boolean;
  aiState: "loading" | "ready" | "none";
  /** 振り返りで選んでいる手(moveIndex)。null は今の局面 */
  selected: number | null;
  /** 外部AIエージェントの先生リンク(作っていなければ null) */
  agent: AgentInfo | null;
}

export type CoachEvent =
  | { t: "auto-hint"; on: boolean }
  | { t: "select"; moveIndex: number | null }
  /** 先生リンクにつなぐ(renew なら作り直す) */
  | { t: "agent-link"; renew: boolean }
  | { t: "agent-unlink" }
  | { t: "ask"; text: string };

const AVATAR = ["森", "林"];
/** ワンタップで聞ける相談(エージェントがいなくても、KataGo の見立てで先生が答える) */
const QUICK = ["強気に踏み込んでもいい?", "この戦いは一段落した?", "今どこが危ない?"];

export class CoachPanel extends HTMLElement {
  private root = this.attachShadow({ mode: "open" });
  private lastTop = -1;
  private showAgent = false;
  private agentWasActive = false;
  private last: CoachPanelProps | null = null;

  set data(d: CoachPanelProps) {
    this.last = d;
    // エージェントが参加したら手順の表示はたたむ(チャットが下に押し出されないように)
    const active = !!d.agent?.active;
    if (active && !this.agentWasActive) this.showAgent = false;
    this.agentWasActive = active;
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
        const name = me ? `<b>あなた</b>` : m.teacher < 0 ? "" : `<b>${TEACHER_NAMES[m.teacher]}${sourceBadge(m, !!d.agent)}</b>`;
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
        ${reviewByLine(d.reviewBy)}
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
        <button id="agent-toggle" class="${d.agent?.active ? "on" : ""}">🤖 AIエージェント先生${d.agent?.active ? "(参加中)" : ""} ${this.showAgent ? "▴ たたむ" : "▾"}</button>
      </div>
      ${this.showAgent ? agentBoxHtml(d.agent, TEACHER_INTRO) : ""}
      ${review}
      ${d.status === "playing" ? `<div class="quick">${QUICK.map((q) => `<button class="qk" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</div>` : ""}
      ${d.agent?.active ? `<form id="ask" class="ask"><input id="q" maxlength="200" placeholder="先生に相談する(例: ここで強気に踏み込んでもいい?)" autocomplete="off"><button>送る</button></form>` : ""}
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
    this.root.querySelectorAll<HTMLButtonElement>(".qk").forEach((b) => b.addEventListener("click", () => this.fire({ t: "ask", text: b.dataset.q! })));
    this.root.querySelector("#agent-toggle")!.addEventListener("click", () => {
      this.showAgent = !this.showAgent;
      if (this.last) this.data = this.last;
    });
    wireAgentBox(this.root, d.agent, (e) => this.fire(e));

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

/** 先生の言葉の出どころ(エージェントをつないでいるときは、いつもの先生の言葉にも印を付けて見分けられるようにする) */
export function sourceBadge(m: CoachMsg, agentLinked: boolean): string {
  if (m.ai) return `<span class="src ai" title="AIエージェントの言葉">🤖 AI</span>`;
  if (m.fallback) return `<span class="src kg" title="エージェントの返事が無かったので、KataGo の最善手で代わりに打ちました">KataGo代打ち</span>`;
  if (agentLinked && m.text) return `<span class="src rule" title="アプリに入っている決まった言葉の先生">ルール先生</span>`;
  return "";
}

/** 反省会をだれが担当したか */
function reviewByLine(by: ReviewBy): string {
  if (by === "agent") return `<p class="by done">反省会: 🤖 AIエージェントが担当しました(下のチャットに書いています)</p>`;
  if (by === "agent-wait") return `<p class="by">反省会: 🤖 AIエージェントの返事を待っています(${REVIEW_WAIT_MS / 1000}秒たっても返事が無ければ、ルール先生が総評します)</p>`;
  if (by === "rule") return `<p class="by">反省会: ルール先生が担当しました</p>`;
  return "";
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

const CSS = `${AGENT_BOX_CSS}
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
.src { font-size:10px; font-weight:normal; margin-left:4px; padding:0 4px; border-radius:3px; background:#333; color:#fff; white-space:nowrap; }
.src.rule { background:var(--chip); color:var(--sub); } .src.kg { background:#8a6d1f; }
.by { font-size:12px; margin:0 0 6px; color:var(--sub); } .by.done { color:var(--fg); font-weight:bold; }
#agent-toggle.on { border-color:var(--accent); }
.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
.quick { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; } .qk { border-radius:14px; }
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
