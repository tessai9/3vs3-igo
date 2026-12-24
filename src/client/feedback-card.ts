// 遊んだあとの感想カード(星と短い文)。終局後の盤の下と、ロビーで使う。
// go-app は1枚だけ作って置き場所を移す。画面が切り替わっても、書きかけの感想を残すため。
import { BODY_MAX, COMMENT_MAX, FEEDBACK_MODES, type Feedback, type FeedbackMode, type GameInfo } from "../shared/feedback.js";
import { API_ORIGIN, IS_NATIVE } from "./config.js";

declare const __GO3V3_BUILD__: string | undefined;
const BUILD = (typeof __GO3V3_BUILD__ === "string" && __GO3V3_BUILD__) || "dev";

const doneKey = (mode: FeedbackMode) => `go3v3.feedback.${mode}`;

/** 対局のあとに自分から出すのは、モードごとに答えるか閉じるまで */
export function feedbackDone(mode: FeedbackMode): boolean {
  try {
    return localStorage.getItem(doneKey(mode)) !== null;
  } catch {
    return false;
  }
}

function platform(): Feedback["platform"] {
  const p = IS_NATIVE ? (globalThis as any).Capacitor?.getPlatform?.() : "web";
  return p === "android" || p === "ios" ? p : "web";
}

export class FeedbackCard extends HTMLElement {
  private root = this.attachShadow({ mode: "open" });
  private mode: FeedbackMode = "lobby";
  private game: GameInfo | null = null;
  private rating = 0;
  private sending = false;

  constructor() {
    super();
    this.root.innerHTML = `
      <style>${CSS}</style>
      <form>
        <div class="head"><b id="title"></b><button type="button" id="close" aria-label="閉じる">✕</button></div>
        <fieldset id="stars"><legend>星の数</legend>${[1, 2, 3, 4, 5]
          .map((n) => `<label><input type="radio" name="star" value="${n}" aria-label="星${n}つ"><span aria-hidden="true">★</span></label>`)
          .join("")}</fieldset>
        <textarea id="comment" maxlength="${COMMENT_MAX}" rows="3" aria-label="感想(任意)" placeholder="感想があればどうぞ(任意)。良かった所・困った所など"></textarea>
        <div class="foot"><small>開発の参考にします。名前や連絡先などの個人情報は書かないでください。</small><button id="submit" class="primary" disabled>送る</button></div>
        <p id="err" role="alert" hidden></p>
      </form>
      <p id="thanks" role="status" hidden>ありがとうございました!</p>`;
    this.$("#close").addEventListener("click", () => this.close());
    this.$("#stars").addEventListener("change", (e) => this.rate(Number((e.target as HTMLInputElement).value)));
    this.$("form").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.submit();
    });
  }

  /** 書きかけか(送信中も含む) */
  get hasDraft(): boolean {
    return !this.hidden && (this.sending || this.rating > 0 || this.comment.value.trim() !== "");
  }

  /** カードを出す。書きかけがあればそのまま残す */
  open(mode: FeedbackMode, game: GameInfo | null) {
    if (this.hasDraft) return;
    this.mode = mode;
    this.game = game;
    this.rate(0);
    this.comment.value = "";
    this.$("#title").textContent = mode === "lobby" ? "3vs3 囲碁はいかがですか?" : `「${FEEDBACK_MODES[mode]}」はどうでしたか?`;
    this.$("#err").hidden = true;
    this.$("form").hidden = false;
    this.$("#thanks").hidden = true;
    this.hidden = false;
  }

  /** 次の対局や別の画面に移るとき。書きかけでなければしまう */
  dismiss() {
    if (!this.hasDraft) this.hidden = true;
  }

  private close() {
    this.done();
    this.hidden = true;
  }

  private done() {
    try {
      localStorage.setItem(doneKey(this.mode), "1");
    } catch {}
  }

  private rate(n: number) {
    this.rating = n;
    this.root.querySelectorAll<HTMLInputElement>("#stars input").forEach((i) => {
      i.checked = Number(i.value) === n;
      i.parentElement!.classList.toggle("on", Number(i.value) <= n);
    });
    this.update();
  }

  private update() {
    const b = this.$("#submit") as HTMLButtonElement;
    b.disabled = this.sending || !this.rating;
    b.textContent = this.sending ? "送信中…" : "送る";
  }

  private async submit() {
    if (this.sending || !this.rating) return;
    const err = this.$("#err");
    const data: Feedback = { mode: this.mode, rating: this.rating, comment: this.comment.value.trim(), game: this.game, platform: platform(), build: BUILD };
    const body = JSON.stringify(data);
    if (body.length > BODY_MAX) {
      err.textContent = "感想が長すぎます。短くして送ってください";
      return void (err.hidden = false);
    }
    this.sending = true;
    err.hidden = true;
    this.update();
    let status = 0;
    try {
      // 文字列のまま送る(text/plain)。アプリ(別オリジン)からでも事前確認の通信が要らない
      status = (await fetch(`${API_ORIGIN}/api/feedback`, { method: "POST", body, signal: AbortSignal.timeout(15_000) })).status;
    } catch {}
    this.sending = false;
    this.update();
    if (status === 200) {
      this.done();
      this.rate(0);
      this.comment.value = "";
      this.$("form").hidden = true;
      this.$("#thanks").hidden = false;
      return;
    }
    err.textContent =
      status === 429 ? "続けて送りすぎです。1分ほど待ってから送ってください" : status === 503 ? "いまは受け付けられません。また明日お試しください" : "送れませんでした。通信できる場所でもう一度「送る」を押してください";
    err.hidden = false;
  }

  private get comment() {
    return this.$("#comment") as HTMLTextAreaElement;
  }

  private $(sel: string) {
    return this.root.querySelector(sel) as HTMLElement;
  }
}

const CSS = `
:host { display:block; width:100%; max-width:640px; box-sizing:border-box; background:var(--panel); border-radius:10px; padding:10px 12px; }
:host([hidden]), [hidden] { display:none !important; }
form { display:flex; flex-direction:column; gap:8px; }
.head, .foot { display:flex; align-items:center; justify-content:space-between; gap:12px; }
fieldset { border:0; margin:0; padding:0; display:flex; }
legend { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
label { position:relative; cursor:pointer; font-size:32px; line-height:44px; width:44px; text-align:center; color:var(--line); }
label.on { color:#e0a100; }
label input { position:absolute; inset:0; margin:0; width:100%; height:100%; opacity:0; cursor:pointer; }
label:has(:focus-visible) { outline:2px solid var(--accent); border-radius:8px; }
/* 16px 未満だと iPhone が入力のときに画面を拡大してしまう */
textarea { font:inherit; font-size:16px; width:100%; box-sizing:border-box; resize:vertical; padding:8px; border-radius:8px;
           border:1px solid var(--line); background:var(--bg); color:var(--fg); }
small { color:var(--sub); font-size:12px; }
button { font:inherit; padding:8px 16px; border-radius:8px; border:1px solid var(--line); background:var(--panel); color:var(--fg); cursor:pointer; white-space:nowrap; }
button:disabled { opacity:.4; cursor:default; }
.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
#close { border:0; padding:8px 12px; color:var(--sub); }
p { margin:0; } #err { color:var(--danger); font-size:13px; } #thanks { text-align:center; }
`;

customElements.define("feedback-card", FeedbackCard);
