// アプリ全体。WebSocketでサーバーとつなぎ、受け取った状態を子コンポーネントに配る。
import { sgfFileName, toSgf } from "../shared/sgf.js";
import "./go-board.js";
import "./team-panel.js";
import "./go-lobby.js";
import { hasOnlineApi, isInviteCode, type GoLobby, type OnlineConn } from "./go-lobby.js";
import { esc, type TeamPanel } from "./team-panel.js";
import type { GoBoard } from "./go-board.js";
import type { ClientMsg, RoomView, ServerMsg } from "../shared/protocol.js";
import { Room } from "../shared/room.js";
import { IS_NATIVE, WS_ORIGIN, inviteUrl } from "./config.js";
import { AI_LEVELS, NnCpu, type AiLevel, type AiStatus } from "./nn-cpu.js";
import "./coach-panel.js";
import { sourceBadge, type CoachEvent, type CoachPanel } from "./coach-panel.js";
import { LearnSession, OPP_LEVELS, TEACHER_NAMES, type OppLevel } from "./learn.js";
import { GRADE_LABEL } from "../shared/coach.js";
import { AgentLink } from "./agent-link.js";
import { AgentSeats } from "./agent-seats.js";
import { AgentProxy, gameFromView, seatTag } from "./agent-proxy.js";
import { AGENT_BOX_CSS, agentBoxHtml, wireAgentBox, type AgentBoxEvent, type AgentInfo } from "./agent-box.js";
import { CLOSE_IDLE, kanjiCoords, stripCoords, toCoord, type LinkMsg } from "../shared/agent.js";
import { loadEvaluator } from "./nn-cpu.js";
import { runAnalysis } from "./agent-analysis.js";
import type { Analysis } from "../shared/agent-events.js";
import { FinishOffer } from "./finish-offer.js";
import { feedbackDone, type FeedbackCard } from "./feedback-card.js";
import "./feedback-card.js";
import type { Game } from "../shared/game.js";
import type { SeatName, TurnInfo } from "../shared/agent-events.js";

/** サーバーなし(GitHub Pages など)ではブラウザ内で部屋を動かし、CPUと対局する */
const params = new URLSearchParams(location.search);
/** 教育モード: あなた + 先生2人 対 CPU3人(オフライン) */
const LEARN_MODE = params.has("learn");
const LOCAL_MODE = LEARN_MODE || params.has("local") || location.protocol === "file:" || location.hostname.endsWith("github.io");

const seatLabel = (room: RoomView, seat: number, agentSeats?: Set<number>) => {
  const s = room.seats[seat];
  return `${s.color === 1 ? "黒" : "白"}${s.index + 1} ${agentSeats?.has(seat) ? "🤖 AIエージェント" : esc(s.name)}`;
};

function loadName(): string {
  try {
    const n = localStorage.getItem("go3v3.name");
    if (n) return n;
  } catch {}
  return `ゲスト${Math.floor(Math.random() * 90 + 10)}`;
}

function loadAiLevel(): AiLevel {
  const q = params.get("ai");
  if (q && q in AI_LEVELS) return q as AiLevel;
  try {
    const v = localStorage.getItem("go3v3.ai");
    if (v && v in AI_LEVELS) return v as AiLevel;
  } catch {}
  return "b10";
}

export class GoApp extends HTMLElement {
  private root = this.attachShadow({ mode: "open" });
  private ws: WebSocket | null = null;
  private localRoom: Room | null = null;
  private room: RoomView | null = null;
  private clockOffset = 0;
  private pinMode = false;
  /** 教育モード: 次のタップは打たずに「この手どう?」と先生に相談する */
  private askMoveMode = false;
  private name = loadName();
  /** オンライン時の接続先。null はロビー表示中 */
  private conn: OnlineConn | null = null;
  /** 開いてから一度もつながらずに失敗した回数(部屋が無いときにロビーへ戻すため) */
  private failures = 0;
  /** 続けて切断された回数(再接続の間隔を延ばすため) */
  private retries = 0;
  /** 放置で切られた(画面に触るまでつなぎ直さない) */
  private idleClosed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private size = 9;
  private lastTurnSeat = -1;
  private ai: NnCpu | null = null;
  private learn: LearnSession | null = null;
  /** CPU対戦で、境界が決まったら数えて終局できるようにする(教育モードは LearnSession が持つ) */
  private finishOffer: FinishOffer | null = null;
  /** 教育モードの振り返りで盤に出している手(何手目)。null は今の局面 */
  private reviewSel: number | null = null;
  /** 外部AIエージェント(MCP)。教育モードの先生、CPU対戦・友達部屋の空席に座らせられる */
  private agent = new AgentSeats();
  /** 友達部屋で、エージェントの代わりにつないでいる席 */
  private proxies = new Map<number, AgentProxy>();
  private showAgentBox = false;
  private agentWasActive = false;
  private boxAgentWasActive = false;
  private narrated = { status: "", moveCount: 0 };

  connectedCallback() {
    this.root.innerHTML = `
      <style>${CSS}</style>
      <header>
        <h1><a id="home" href="${location.pathname}" title="トップへ戻る">3vs3 囲碁 <small>プロトタイプ</small></a></h1>
        <span id="roominfo"></span>
        <label>名前 <input id="name" maxlength="16" value="${esc(this.name)}"></label>
        ${
          LEARN_MODE
            ? `<span class="tag">教育モード</span><a href="?local">通常のCPU対戦へ</a>`
            : LOCAL_MODE
            ? `<a href="?learn">先生と学ぶ</a><label>CPU <select id="ai">${Object.entries(AI_LEVELS)
                .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
                .join("")}</select></label><span id="aistat" class="conn ok"></span>`
            : ""
        }
        <button id="agent-btn" class="small" hidden>🤖 エージェント ▾</button>
        <span id="conn" class="conn">接続中…</span>
      </header>
      <go-lobby id="lobby" hidden></go-lobby>
      <div id="lobby-fb" hidden><button id="fb-open" class="small">💬 感想を送る</button></div>
      <div id="game" hidden>
      <section id="status"><div id="msg"></div><div class="timer"><i id="bar"></i></div><ol id="order"></ol></section>
      <main>
        <team-panel id="black"></team-panel>
        <div class="center">
          <go-board id="board"></go-board>
          <div id="agentstat" hidden></div>
          <div id="latest" hidden></div>
          <div id="controls"></div>
          <div id="agentbox" hidden></div>
          <feedback-card id="feedback" hidden></feedback-card>
          <coach-panel id="coach" hidden></coach-panel>
        </div>
        <team-panel id="white"></team-panel>
      </main>
      <section id="log"></section>
      </div>
      <div id="toast"></div>`;

    const nameInput = this.$("#name") as HTMLInputElement;
    nameInput.addEventListener("change", () => {
      this.name = nameInput.value.trim() || this.name;
      try {
        localStorage.setItem("go3v3.name", this.name);
      } catch {}
      this.send({ t: "hello", name: this.name });
    });
    this.root.addEventListener("send", (e) => this.send((e as CustomEvent).detail));
    this.root.addEventListener("board-tap", (e) => this.onTap((e as CustomEvent).detail));
    this.root.addEventListener("coach", (e) => this.onCoach((e as CustomEvent<CoachEvent>).detail));
    (this.$("#home") as HTMLAnchorElement).addEventListener("click", (e) => this.goHome(e));
    this.root.addEventListener("agent-seat", (e) => this.onAgentSeat((e as CustomEvent<{ seat: number; on: boolean }>).detail));
    (this.$("#agent-btn") as HTMLElement).addEventListener("click", () => {
      this.showAgentBox = !this.showAgentBox;
      this.renderAgentBox();
    });
    (this.$("#fb-open") as HTMLElement).addEventListener("click", () => this.feedback.open("lobby", null));
    const lobby = this.$("#lobby") as GoLobby;
    lobby.getName = () => this.name;
    lobby.addEventListener("enter", (e) => this.enter((e as CustomEvent<OnlineConn>).detail));
    void this.boot();
    setInterval(() => this.tickTimer(), 200);
    // エージェントの「最終応答◯秒前」「考え中◯秒」を数え直す(この1行だけ書き換える)
    setInterval(() => this.renderAgentStat(), 1000);
    this.agent.onStatus = () => this.renderAgentStat();
    // アプリが前面に戻った・電波が戻ったら、待たずにつなぎ直す
    const wake = () => {
      if (document.visibilityState !== "visible" || !this.conn || this.ws) return;
      this.retries = 0;
      this.connect();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    // 放置で切られたあと、画面に触ったらつなぎ直す
    window.addEventListener("pointerdown", () => {
      if (this.idleClosed) wake();
      this.agent.link?.wake();
    });
  }

  private $(sel: string) {
    return this.root.querySelector(sel)!;
  }

  private get feedback() {
    return this.$("#feedback") as FeedbackCard;
  }

  /** 対局が終わったら感想カードを出し、次の対局に移ったらしまう */
  private async offerFeedback(prev: RoomView | null, r: RoomView) {
    if (r.status !== "ended") return this.feedback.dismiss();
    if (prev?.status !== "playing" || r.you.seat === null || !r.result) return;
    const kind = this.conn?.kind;
    const mode = this.learn ? "learn" : this.localRoom ? "cpu" : kind === "match" || kind === "friend" ? kind : null;
    if (!mode || feedbackDone(mode)) return;
    const game = {
      size: r.size,
      moves: r.moveCount,
      outcome: r.seats[r.you.seat].color === r.result.winner ? ("win" as const) : ("lose" as const),
      reason: r.result.reason,
      agent: this.agent.active && (!!this.learn || this.agent.seats.size > 0),
    };
    // 送り先が無い所(GitHub Pages・ローカルの Node サーバー・通信できないとき)では出さない
    if ((await hasOnlineApi()) && this.room?.status === "ended") this.feedback.open(mode, game);
  }

  /** URLから、ロビーを出すか・どの部屋に入るかを決める */
  private async boot() {
    if (LOCAL_MODE) {
      (this.$("#game") as HTMLElement).hidden = false;
      return LEARN_MODE ? this.startLearn() : this.startLocal();
    }
    const room = params.get("room");
    const match = params.get("match");
    if (match) {
      let token: string | null = null;
      try {
        token = sessionStorage.getItem(`go3v3.match.${match}`);
      } catch {}
      if (token) return this.enter({ kind: "match", roomId: match, token });
      if (await hasOnlineApi()) return this.showLobby("この対局には入れません(終了したか、別の端末で開かれています)");
    }
    if (room) {
      const online = await hasOnlineApi();
      if (online && isInviteCode(room.toUpperCase())) return this.enter({ kind: "friend", code: room.toUpperCase() });
      // オンライン版には自由な名前の部屋は無い(ローカルの Node サーバーだけ)
      if (online || IS_NATIVE) return this.showLobby("招待コードが正しくありません");
      return this.enter({ kind: "legacy", room });
    }
    // ローカルの Node サーバー(npm start)にはロビーが無いので、従来どおり lobby 部屋に入る
    if (await hasOnlineApi()) this.showLobby();
    // アプリではサーバーに届かなくてもロビーを出す(CPU練習は通信なしで遊べる)
    else if (IS_NATIVE) this.showLobby("サーバーにつながりません。通信できる場所でもう一度開くか、CPUと練習してください");
    else this.enter({ kind: "legacy", room: "lobby" });
  }

  /** タイトルを押したらトップ(オンラインはロビー、それ以外はURLの引数なし)へ戻る */
  private goHome(e: Event) {
    const r = this.room;
    if (r?.status === "playing" && r.you.seat !== null && !confirm("対局中です。抜けてトップへ戻りますか?")) {
      return e.preventDefault();
    }
    // ロビーがある(オンライン版・アプリ)ときは再読み込みせずにロビーを出す
    if (!LOCAL_MODE && this.conn?.kind !== "legacy" && (this.conn || !(this.$("#lobby") as HTMLElement).hidden)) {
      e.preventDefault();
      this.showLobby();
    }
  }

  private showLobby(error = "") {
    this.closeWs();
    this.conn = null;
    this.room = null;
    history.replaceState(null, "", location.pathname);
    (this.$("#game") as HTMLElement).hidden = true;
    const lobby = this.$("#lobby") as GoLobby;
    lobby.hidden = false;
    lobby.showMenu(error);
    this.feedback.dismiss();
    (this.$("#lobby-fb") as HTMLElement).hidden = false;
    this.$("#lobby-fb").append(this.feedback);
    this.$("#roominfo").innerHTML = "";
    this.$("#conn").textContent = "";
  }

  private enter(conn: OnlineConn) {
    this.closeWs();
    this.conn = conn;
    this.room = null;
    this.failures = 0;
    this.retries = 0;
    const q = conn.kind === "match" ? `?match=${conn.roomId}` : `?room=${encodeURIComponent(conn.kind === "friend" ? conn.code : conn.room)}`;
    history.replaceState(null, "", location.pathname + q);
    (this.$("#lobby") as HTMLElement).hidden = true;
    this.feedback.dismiss();
    (this.$("#lobby-fb") as HTMLElement).hidden = true;
    this.$("#coach").before(this.feedback);
    (this.$("#game") as HTMLElement).hidden = false;
    this.renderRoomInfo();
    this.connect();
  }

  private renderRoomInfo() {
    const c = this.conn;
    const el = this.$("#roominfo");
    if (!c) return void (el.innerHTML = "");
    if (c.kind === "legacy") el.innerHTML = `<label>部屋 <b>${esc(c.room)}</b></label>`;
    else if (c.kind === "match") el.innerHTML = `<b>クイックマッチ</b>`;
    else {
      el.innerHTML = `<label>招待コード <b class="code">${c.code}</b></label> <button id="invite" class="small">招待リンクを送る</button>`;
      (el.querySelector("#invite") as HTMLElement).onclick = () => this.invite(c.code);
    }
  }

  private async invite(code: string) {
    const url = inviteUrl(code);
    const data = { title: "3vs3 囲碁", text: `3vs3 囲碁で遊ぼう(招待コード ${code})`, url };
    try {
      if (navigator.share) return await navigator.share(data);
    } catch {
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      this.toast("招待リンクをコピーしました");
    } catch {
      prompt("このリンクを送ってください", url);
    }
  }

  private closeWs() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  private wsUrl(c: OnlineConn) {
    const base = WS_ORIGIN;
    const name = encodeURIComponent(this.name);
    if (c.kind === "legacy") return `${base}/ws?room=${encodeURIComponent(c.room)}`;
    if (c.kind === "match") return `${base}/api/rooms/${c.roomId}/ws?token=${encodeURIComponent(c.token)}`;
    let token = "";
    try {
      token = localStorage.getItem(`go3v3.friend.${c.code}`) ?? "";
    } catch {}
    return `${base}/api/rooms/${c.code}/ws?name=${name}&token=${encodeURIComponent(token)}`;
  }

  private connect() {
    const conn = this.conn;
    if (!conn) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.idleClosed = false;
    const ws = new WebSocket(this.wsUrl(conn));
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.failures = 0;
      this.retries = 0;
      this.$("#conn").textContent = "接続済み";
      this.$("#conn").className = "conn ok";
      this.send({ t: "hello", name: this.name });
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (ev.code === 4000) {
        this.$("#conn").textContent = "別のタブで開かれたので切断しました";
        this.$("#conn").className = "conn";
        return;
      }
      if (ev.code === CLOSE_IDLE) {
        this.idleClosed = true;
        this.$("#conn").textContent = "しばらく操作が無かったので切断しました。画面を押すと戻ります";
        this.$("#conn").className = "conn";
        return;
      }
      // 部屋が無い・合言葉が違うときは何度やっても入れないので、ロビーに戻す
      if (!opened && ++this.failures >= 4 && conn.kind !== "legacy") return this.showLobby("部屋が見つかりませんでした");
      this.$("#conn").textContent = "切断(再接続中…)";
      this.$("#conn").className = "conn";
      // 1.5秒から倍々に延ばして最大30秒(サーバーが落ちているときに叩き続けない)
      const delay = Math.min(30_000, 1500 * 2 ** this.retries++);
      this.retryTimer = setTimeout(() => {
        if (this.conn === conn && !this.ws) this.connect();
      }, delay);
    };
    ws.onmessage = (ev) => {
      try {
        this.receive(JSON.parse(ev.data));
      } catch (e) {
        console.error("bad message", e);
      }
    };
  }

  /** 1人 + CPU5人で、ブラウザだけで対局する */
  private startLocal() {
    const ai = new NnCpu(loadAiLevel());
    this.ai = ai;
    const sel = this.$("#ai") as HTMLSelectElement;
    sel.value = ai.level;
    sel.addEventListener("change", () => {
      ai.level = sel.value as AiLevel;
      try {
        localStorage.setItem("go3v3.ai", ai.level);
      } catch {}
      ai.preload();
    });
    ai.onStatus = (st) => this.showAiStatus(st);
    ai.preload();
    const room = new Room("local", { cpu: (g, seat) => this.localCpu(g, seat), cpuDelayMs: 500 });
    this.localRoom = room;
    // 簡易CPUを選んでいても、判定には軽いネットを使う
    this.finishOffer = new FinishOffer(room, async (g) => (await loadEvaluator(AI_LEVELS[ai.level].model ?? AI_LEVELS.b6.model!))(g));
    this.finishOffer.onUpdate = () => this.room && this.render();
    this.finishOffer.onOffer = () => this.toast("もう境界はほぼ決まりました。「終局して数える」で、最後までヨセなくても終われます");
    room.join("me", (m) => this.receive(m));
    this.$("#conn").textContent = "オフライン(CPU対戦)";
    this.$("#conn").className = "conn ok";
    room.handle("me", { t: "hello", name: this.name });
    room.handle("me", { t: "sit", seat: 0 });
    if (AgentLink.saved()) void this.linkAgent(false).catch(() => {});
  }

  /** CPU対戦の CPU 席。エージェントに任せた席は、選んだ強さのネットの候補からエージェントが選ぶ */
  private async localCpu(g: Game, seat: number): Promise<number | null> {
    const ai = this.ai!;
    if (this.agent.plays(seat)) {
      try {
        const model = AI_LEVELS[ai.level].model ?? AI_LEVELS.b6.model!;
        const r = await this.agent.pick(g, await loadEvaluator(model), this.agentRole(seat), { who: this.room ? seatTag(this.room, seat) : "" });
        if (r) return r.move;
      } catch {}
    }
    return ai.move(g);
  }

  /** エージェントに伝える「どの席を打つか」 */
  private agentRole(seat: number): TurnInfo["role"] {
    const r = this.room;
    if (!r) return { k: "seat", seat, allies: [], foes: [] };
    const mine = r.seats[seat].color;
    const side = (own: boolean) => this.seatNames(r).filter((s) => (r.seats[s.seat].color === mine) === own);
    return { k: "seat", seat, allies: side(true), foes: side(false) };
  }

  /** 席と名前の一覧(エージェントに伝える形) */
  private seatNames(r: RoomView): SeatName[] {
    return r.seats.map((s, seat) => ({ seat, name: s.name, cpu: s.kind === "cpu", you: this.agent.seats.has(seat) }));
  }

  // ---- 外部AIエージェント ----

  private agentInfo(): AgentInfo | null {
    const l = this.agent.link;
    if (!l) return null;
    return {
      state: l.state,
      active: l.agentActive,
      name: l.agentName,
      code: l.code,
      sharedUrl: AgentLink.sharedUrl,
      prompt: l.prompt(this.learn ? "teach" : "play"),
      command: l.command,
      error: l.error,
    };
  }

  /** エージェントのリンクにつなぐ(前に作ったものがあれば使う。renew なら作り直す) */
  private async linkAgent(renew: boolean) {
    const old = AgentLink.saved();
    const cred = old && !renew ? old : await AgentLink.create();
    this.agent.link?.close();
    if (old && renew) void AgentLink.revoke(old).then((ok) => ok || this.toast("前の参加コードを無効にできませんでした。時間をおいて、もう一度作り直してください"));
    const link = new AgentLink(cred);
    this.agent.link = link;
    let wasOpen = false;
    link.onChange = () => {
      if (link.state === "open" && !wasOpen) {
        this.learn?.sendSituation();
        this.narrated = { status: "", moveCount: 0 };
        if (this.room) this.narrate(this.room);
      }
      wasOpen = link.state === "open";
      if (this.room) this.render();
    };
    link.onMessage = (m) => this.onAgentMsg(m);
    link.connect();
  }

  private unlinkAgent() {
    this.agent.link?.close();
    this.agent.link = null;
    this.agent.cancelAll();
    for (const p of this.proxies.values()) p.close();
    this.proxies.clear();
    if (!this.learn) this.agent.seats.clear();
    if (this.room) this.render();
  }

  private onAgentBox(e: AgentBoxEvent) {
    if (e.t === "agent-link") this.linkAgent(e.renew).catch((err) => this.toast(err instanceof Error ? err.message : String(err)));
    else this.unlinkAgent();
  }

  private onAgentMsg(m: LinkMsg) {
    if (this.agent.onLinkMsg(m)) return;
    if (m.t === "analyze") return void this.answerAnalyze(m.req, m.moves);
    if (this.learn) return this.learn.onAgent(m);
    if (m.t === "say") {
      const r = this.room;
      this.toast(`🤖 ${!r ? m.text : r.status === "playing" ? stripCoords(m.text) : kanjiCoords(r.size, m.text)}`);
    } else if (m.t === "agent" && m.active !== this.agentWasActive) {
      this.agentWasActive = m.active;
      this.toast(m.active ? "AIエージェントがつながりました。待機中に席の🤖で座らせられます" : "AIエージェントが離れました(その席はCPUが打ちます)");
    }
  }

  /** エージェントの analyze: この端末の KataGo で読んで、項目で返す(文は中継が組み立てる) */
  private async answerAnalyze(req: number, moves: string[]) {
    const link = this.agent.link;
    const game = this.learn ? this.learn.room.gameClone() : this.room ? gameFromView(this.room) : null;
    let a: Analysis;
    try {
      a = game ? await runAnalysis(game, await loadEvaluator(AI_LEVELS.b10.model!), Array.isArray(moves) ? moves : []) : { error: "nogame" };
    } catch (e) {
      console.warn("analyze", e);
      a = { error: "failed" };
    }
    link?.send({ t: "analysis", req, a });
  }

  /** 席にエージェントを座らせる / 外す */
  private onAgentSeat({ seat, on }: { seat: number; on: boolean }) {
    const c = this.conn;
    if (this.localRoom) {
      if (on) this.agent.seats.add(seat);
      else this.agent.seats.delete(seat);
    } else if (c?.kind === "friend") {
      if (on) {
        if (this.proxies.size >= 1) return this.toast("友達部屋では、エージェントは1席まで座れます");
        const p = new AgentProxy(c.code, seat, this.agent);
        p.onGone = () => {
          this.proxies.delete(seat);
          this.agent.seats.delete(seat);
          if (this.room) this.render();
        };
        this.proxies.set(seat, p);
        this.agent.seats.add(seat);
      } else {
        this.proxies.get(seat)?.close();
        this.proxies.delete(seat);
        this.agent.seats.delete(seat);
      }
    }
    if (this.room) this.render();
  }

  /** どの席にエージェントを座らせられるか */
  private agentCanSeat(r: RoomView): number[] {
    if (!this.agent.active) return [];
    if (this.learn) return [3, 4, 5];
    if (this.localRoom) return [0, 1, 2, 3, 4, 5].filter((i) => i !== r.you.seat);
    if (this.conn?.kind === "friend") return [0, 1, 2, 3, 4, 5].filter((i) => this.proxies.has(i) || r.seats[i].kind === "cpu");
    return [];
  }

  /** 教育モード: 先生のいちばん新しい言葉を盤のすぐ下に出す(打つたびにチャットまでスクロールしなくて済むように) */
  private renderLatest(learn: LearnSession) {
    const el = this.$("#latest") as HTMLElement;
    const ms = [...learn.messages].reverse().filter((x) => x.teacher >= 0);
    // 評価の札(いちばん新しいもの)と、言葉(いちばん新しいもの)を並べる。エージェントの言葉は札より少し遅れて届く
    const g = ms.find((x) => x.grade);
    const t = ms.find((x) => x.text);
    el.hidden = !g && !t;
    if (el.hidden) return;
    const grade = g ? `<span class="g ${g.grade}">${GRADE_LABEL[g.grade!]}</span><span class="at">${g.moveIndex! + 1}手目</span>` : "";
    const text = t ? `<span class="tx"><b class="t${t.teacher}">${TEACHER_NAMES[t.teacher]}${sourceBadge(t, !!this.agent.link)}</b> ${esc(t.text)}</span>` : "";
    el.innerHTML = grade + text;
  }

  /** エージェントの今の様子(接続中・最終応答・考え中・KataGo代打ち)を盤のすぐ下に1行で出す */
  private renderAgentStat() {
    const el = this.root.querySelector("#agentstat") as HTMLElement | null;
    if (!el) return;
    const text = this.room ? this.agent.statusText() : "";
    el.hidden = !text;
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle("warn", /代打ち|離れて|つながりません/.test(text) && !text.includes("過ぎたら"));
  }

  private renderAgentBox() {
    const box = this.$("#agentbox") as HTMLElement;
    const usable = !this.learn && (!!this.localRoom || this.conn?.kind === "friend");
    (this.$("#agent-btn") as HTMLElement).hidden = !usable;
    (this.$("#agent-btn") as HTMLElement).classList.toggle("live", this.agent.active);
    // エージェントが参加したら手順の表示はたたむ
    if (this.agent.active && !this.boxAgentWasActive) this.showAgentBox = false;
    this.boxAgentWasActive = this.agent.active;
    box.hidden = !usable || !this.showAgentBox;
    (this.$("#agent-btn") as HTMLElement).textContent = `🤖 エージェント${this.agent.active ? "(参加中)" : ""} ${this.showAgentBox ? "▴" : "▾"}`;
    if (box.hidden) return;
    const info = this.agentInfo();
    box.innerHTML = `<style>${AGENT_BOX_CSS}</style>${agentBoxHtml(
      info,
      "スマホの Claude アプリや Meta Muse など、MCP を使えるAIエージェントを、相手や味方の席に座らせられます。手は KataGo の候補からエージェントが選びます(時間内に選ばなければ KataGo の最善手)。友達部屋では、あなたのブラウザがエージェントの代わりにつなぎます(1席まで)。",
      "play",
    )}`;
    wireAgentBox(box, info, (e) => this.onAgentBox(e));
  }

  /** エージェントが席に座っているとき、対局の流れを知らせる(教育モードは LearnSession が知らせる) */
  private narrate(r: RoomView) {
    if (this.learn || !this.agent.active || this.agent.seats.size === 0) {
      this.narrated = { status: r.status, moveCount: r.moveCount };
      return;
    }
    const prev = this.narrated;
    if (r.status === "playing" && prev.status !== "playing") {
      this.agent.event({ kind: "game_start", mode: "play", size: r.size, timed: !this.localRoom, seats: this.seatNames(r) });
    }
    if (r.status === "playing" && r.moveCount > prev.moveCount && r.lastMove) {
      const lm = r.lastMove;
      this.agent.event({ kind: "move", no: r.moveCount, seat: this.seatNames(r)[lm.seat], move: toCoord(r.size, lm.point) });
    }
    if (r.status === "ended" && prev.status === "playing" && r.result) {
      const res = r.result;
      this.agent.event({ kind: "game_end", moves: r.moveCount, result: { reason: res.reason, winner: res.winner, black: res.black, white: res.white, komi: res.komi } });
    }
    if (r.moveCount !== prev.moveCount || r.status !== prev.status) {
      this.agent.situation(gameFromView(r), { learn: false, status: r.status, turnSeat: r.turnSeat });
    }
    this.narrated = { status: r.status, moveCount: r.moveCount };
  }

  /** 教育モード: あなた(黒1) + 先生2人 対 CPU3人 */
  private startLearn() {
    const learn = new LearnSession((m) => this.receive(m), this.agent);
    this.learn = learn;
    this.localRoom = learn.room;
    try {
      const v = localStorage.getItem("go3v3.learn.opp");
      if (v && v in OPP_LEVELS) learn.oppLevel = v as OppLevel;
      learn.autoHint = localStorage.getItem("go3v3.learn.autohint") === "1";
    } catch {}
    learn.onUpdate = () => this.room && this.render();
    (this.$("#coach") as HTMLElement).hidden = false;
    this.$("#conn").textContent = "オフライン(教育モード)";
    this.$("#conn").className = "conn ok";
    learn.sitDown(this.name);
    void learn.preload();
    // 前に先生リンクを作っていれば、つなぎ直しておく(エージェントの登録は1回でよいように)
    if (AgentLink.saved()) void this.linkAgent(false).catch(() => {});
  }

  private onCoach(e: CoachEvent) {
    const learn = this.learn;
    if (!learn) return;
    if (e.t === "auto-hint") {
      learn.autoHint = e.on;
      try {
        localStorage.setItem("go3v3.learn.autohint", e.on ? "1" : "0");
      } catch {}
      if (e.on && this.myTurn()) void learn.hint();
    } else if (e.t === "select") {
      this.reviewSel = e.moveIndex;
    } else if (e.t === "agent-link" || e.t === "agent-unlink") {
      this.onAgentBox(e);
    } else if (e.t === "ask") {
      learn.ask(e.text);
    }
    this.render();
  }

  private showAiStatus(st: AiStatus) {
    const el = this.$("#aistat") as HTMLElement;
    const last = this.ai?.last;
    el.className = st.state === "fallback" ? "conn" : "conn ok";
    el.textContent =
      st.state === "loading"
        ? "AIを読み込み中…"
        : st.state === "fallback"
          ? "AIを使えないので簡易CPUで代打ち中"
          : st.level !== "simple" && last
            ? `AI読み ${last.visits}局面 / ${(last.ms / 1000).toFixed(1)}秒 / 黒の勝率 ${Math.round(last.blackWinrate * 100)}%`
            : "";
  }

  private receive(m: ServerMsg | { t: "session"; token: string }) {
    if (this.ai) this.showAiStatus(this.ai.status);
    if (m.t === "session") {
      // フレンド部屋の合言葉。再接続やリロードで同じ席に戻るために覚えておく
      if (this.conn?.kind === "friend") {
        try {
          localStorage.setItem(`go3v3.friend.${this.conn.code}`, m.token);
        } catch {}
      }
      return;
    }
    if (m.t === "error") this.toast(m.message);
    else {
      this.clockOffset = m.room.serverNow - Date.now();
      const prev = this.room;
      this.room = m.room;
      this.narrate(m.room);
      void this.offerFeedback(prev, m.room);
      this.finishOffer?.update(m.room);
      this.render();
    }
  }

  private send(m: ClientMsg) {
    if (this.localRoom) this.localRoom.handle("me", m);
    else if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private myTurn() {
    const r = this.room;
    return !!r && r.status === "playing" && r.you.seat !== null && r.turnSeat === r.you.seat;
  }

  private onTap({ point, pin }: { point: number; pin: boolean }) {
    const r = this.room;
    if (!r || r.status !== "playing" || r.you.seat === null) return;
    // 自分の番でなければ、タップはピン(相談)になる。教育モードではピンを使わない(先生の番はすぐ来るので置く暇が無い)
    if (pin || this.pinMode || !this.myTurn()) {
      if (!this.learn) this.send({ t: "pin", point });
    } else if (this.learn && this.askMoveMode) {
      // 打たずに先生に相談する
      this.askMoveMode = false;
      this.render();
      void this.learn.askMove(point);
    } else this.send({ t: "move", point });
  }

  /** 終局後の棋譜を SGF ファイルにして保存する(端末内で作るだけで、サーバーには送らない) */
  private async saveSgf() {
    const r = this.room;
    if (!r?.moves?.length) return;
    const now = new Date();
    const text = toSgf({ size: r.size, komi: r.result?.komi ?? 7, moves: r.moves, seats: r.seats, result: r.result, date: now });
    const name = sgfFileName(now);
    const file = new File([text], name, { type: "application/x-go-sgf" });
    // スマホ(共有シートが使える環境)は共有、それ以外はダウンロード
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (e) {
        if ((e as DOMException)?.name === "AbortError") return;
      }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    this.toast(`${name} を保存しました`);
  }

  private toast(text: string) {
    const t = this.$("#toast") as HTMLElement;
    t.textContent = text;
    t.classList.add("show");
    clearTimeout((t as any)._h);
    (t as any)._h = setTimeout(() => t.classList.remove("show"), 2200);
  }

  private tickTimer() {
    const r = this.room;
    const bar = this.$("#bar") as HTMLElement;
    const active = !!r && !!r.deadline && r.status === "playing";
    (bar.parentElement as HTMLElement).style.visibility = active ? "visible" : "hidden";
    if (!active) return;
    const left = Math.max(0, r!.deadline! - (Date.now() + this.clockOffset));
    bar.style.width = `${(left / 30000) * 100}%`;
    bar.classList.toggle("hurry", left < 10000);
    bar.textContent = `${Math.ceil(left / 1000)}秒`;
  }

  private render() {
    const r = this.room!;
    const mine = this.myTurn();
    if (mine && this.lastTurnSeat !== r.moveCount) navigator.vibrate?.(80);
    this.lastTurnSeat = r.moveCount;
    if (!mine) this.pinMode = this.askMoveMode = false;

    const learn = this.learn;
    if (r.status !== "ended") this.reviewSel = null;

    // 状況メッセージ
    let msg = "";
    if (learn && r.status === "waiting") {
      msg = "あなたは黒1、黒2・黒3は先生(森先生・林先生)です。相手の強さと碁盤を選んで始めましょう。時間制限はありません。";
    } else if (learn && r.status === "playing" && !mine) {
      msg = `${seatLabel(r, r.turnSeat, this.agent.seats)} の番`;
    } else if (learn && r.status === "playing" && mine && this.askMoveMode) {
      msg = `相談したい場所をタップしてください<span class="hint">まだ打ちません。先生がその手の良い所・気をつける所を答えます</span>`;
    } else if (r.status === "waiting") {
      msg =
        this.conn?.kind === "match"
          ? "みんなの接続を待っています。15秒たつと、そろっていなくても始まります。"
          : r.you.seat === null
            ? "好きな席に座ってください。空席はCPUが打ちます。"
            : "全員そろったら「対局開始」を押してください(空席はCPU)。";
    } else if (r.status === "playing") {
      msg = mine
        ? `<b class="you">あなたの番です</b>`
        : `${seatLabel(r, r.turnSeat, this.agent.seats)} の番` + (r.you.seat !== null ? `<span class="hint">盤をタップすると味方にピンで合図できます</span>` : "");
      if (r.resign?.votes) msg += `<span class="hint">🏳 投了に賛成 ${r.resign.votes}/${r.resign.needed}人${r.resign.mine ? "(あなたも賛成中)" : "。賛成なら「投了に賛成」を押してください"}</span>`;
    } else if (r.result) {
      const w = r.result.winner === 1 ? "黒" : "白";
      msg =
        r.result.reason === "resign"
          ? `<b>${w}チームの中押し勝ち</b>`
          : `<b>${w}チームの勝ち</b> 黒 ${r.result.black} / 白 ${r.result.white}+${r.result.komi}`;
    }
    this.$("#msg").innerHTML = msg;

    // この先の打つ順番
    const order: string[] = [];
    if (r.status === "playing") {
      for (let k = 0; k < 6; k++) {
        const idx = r.moveCount + k;
        const color = idx % 2 === 0 ? 0 : 3;
        const seat = color + (Math.floor(idx / 2) % 3);
        order.push(`<li class="${seat === r.you.seat ? "me" : ""} c${color ? 2 : 1}">${seatLabel(r, seat, this.agent.seats)}</li>`);
      }
    }
    this.$("#order").innerHTML = order.join("");

    const locked = this.conn?.kind === "match" || !!learn;
    const agent = { canSeat: this.agentCanSeat(r), seats: [...this.agent.seats] };
    (this.$("#black") as TeamPanel).data = { room: r, color: 1, locked, agent };
    (this.$("#white") as TeamPanel).data = { room: r, color: 2, locked, agent };
    this.renderAgentBox();
    this.renderAgentStat();
    const myColor = r.you.seat === null ? null : r.seats[r.you.seat].color;
    const review = learn && this.reviewSel !== null ? learn.reviews.find((e) => e.moveIndex === this.reviewSel) : undefined;
    if (learn && review) {
      // 振り返り: その手を打つ前の局面に、あなたの手(青)と先生のおすすめ(◎)を出す
      const g = learn.positionAt(review.moveIndex);
      const marks: { point: number; label: string; kind: "best" | "played" }[] = [];
      if (review.point !== null) marks.push({ point: review.point, label: "あ", kind: "played" });
      if (review.best !== null && review.best !== review.point) marks.push({ point: review.best, label: "◎", kind: "best" });
      (this.$("#board") as GoBoard).data = {
        size: g.size,
        board: g.board.slice(),
        lastPoint: g.moves.at(-1)?.point ?? null,
        pins: [],
        ownership: null,
        hoverColor: null,
        pinHover: false,
        marks,
      };
    } else
    (this.$("#board") as GoBoard).data = {
      size: r.size,
      board: r.board,
      lastPoint: r.lastMove?.point ?? null,
      pins: r.pins,
      ownership: r.result?.reason === "pass" ? r.result.ownership : null,
      hoverColor: mine && !this.pinMode ? myColor : null,
      pinHover: !learn && r.status === "playing" && r.you.seat !== null && (!mine || this.pinMode),
    };
    if (learn) {
      this.renderLatest(learn);
      (this.$("#coach") as CoachPanel).data = {
        status: r.status,
        messages: learn.messages,
        reviews: learn.reviews,
        summary: learn.summary,
        reviewing: learn.reviewing,
        reviewBy: learn.reviewBy,
        autoHint: learn.autoHint,
        thinking: learn.thinking,
        aiState: learn.aiState,
        selected: this.reviewSel,
        agent: this.agentInfo(),
      };
    }

    // 操作ボタン
    const c = this.$("#controls");
    const online = !!this.conn && this.conn.kind !== "legacy";
    const leave = online ? `<button id="leave">ロビーへ</button>` : "";
    const sgfBtn = r.status === "ended" && r.moves?.length ? `<button id="sgf">📄 棋譜を保存</button>` : "";
    if (r.status === "waiting" && this.conn?.kind === "match") {
      c.innerHTML = leave;
    } else if (r.status === "waiting" && learn) {
      c.innerHTML = `
        <select id="size"><option value="9">9路</option><option value="13">13路</option></select>
        <label class="sub">相手 <select id="opp">${Object.entries(OPP_LEVELS)
          .map(([k, v]) => `<option value="${k}">${v}</option>`)
          .join("")}</select></label>
        <button id="start" class="primary">対局開始</button>`;
      const sel = c.querySelector("#size") as HTMLSelectElement;
      sel.value = String(this.size);
      sel.onchange = () => (this.size = Number(sel.value));
      const opp = c.querySelector("#opp") as HTMLSelectElement;
      opp.value = learn.oppLevel;
      opp.onchange = () => {
        learn.oppLevel = opp.value as OppLevel;
        try {
          localStorage.setItem("go3v3.learn.opp", learn.oppLevel);
        } catch {}
      };
      (c.querySelector("#start") as HTMLElement).onclick = () => this.send({ t: "start", size: this.size });
    } else if (r.status === "waiting") {
      c.innerHTML = `${leave}
        <select id="size"><option value="9">9路</option><option value="13">13路</option></select>
        <button id="start" class="primary" ${r.you.seat === null ? "disabled" : ""}>対局開始</button>`;
      const sel = c.querySelector("#size") as HTMLSelectElement;
      sel.value = String(this.size);
      sel.onchange = () => (this.size = Number(sel.value));
      (c.querySelector("#start") as HTMLElement).onclick = () => this.send({ t: "start", size: this.size });
    } else if (r.status === "playing" && r.you.seat !== null) {
      c.innerHTML = `
        <button id="pass" ${mine ? "" : "disabled"}>パス</button>
        ${learn ? "" : `<button id="pin" class="${this.pinMode ? "on" : ""}" ${mine ? "" : "disabled"}>📍 ピンを置く</button>`}
        ${learn ? `<button id="ask" ${mine && learn.aiState === "ready" ? "" : "disabled"}>💬 先生に聞く</button>` : ""}
        ${learn ? `<button id="askmove" class="${this.askMoveMode ? "on" : ""}" ${mine && learn.aiState === "ready" ? "" : "disabled"}>🤔 この手どう?</button>` : ""}
        ${learn?.canFinish || this.finishOffer?.canFinish ? `<button id="finish" class="primary" ${mine && (learn || this.finishOffer?.ready) ? "" : "disabled"} title="KataGo の判定(死に石の判定込み)で数えて終局します">🏁 終局して数える</button>` : ""}
        <button id="resign" class="danger">${r.resign?.mine ? "投了の賛成を取り消す" : r.resign?.votes ? "投了に賛成" : r.resign && r.resign.needed > 1 ? "投了を提案" : "投了"}</button>`;
      const ask = c.querySelector("#ask") as HTMLElement | null;
      if (ask && learn) ask.onclick = () => void learn.hint();
      (c.querySelector("#pass") as HTMLElement).onclick = () => this.send({ t: "pass" });
      const pinBtn = c.querySelector("#pin") as HTMLElement | null;
      if (pinBtn)
        pinBtn.onclick = () => {
          this.pinMode = !this.pinMode;
          this.render();
        };
      const am = c.querySelector("#askmove") as HTMLElement | null;
      if (am)
        am.onclick = () => {
          this.askMoveMode = !this.askMoveMode;
          this.render();
        };
      const fin = c.querySelector("#finish") as HTMLElement | null;
      if (fin) fin.onclick = () => (learn ? void learn.finishNow() : this.finishOffer?.finish());
      (c.querySelector("#resign") as HTMLElement).onclick = () => {
        const b = c.querySelector("#resign") as HTMLElement;
        if (b.dataset.armed || r.resign?.mine) this.send({ t: "resign" });
        else {
          b.dataset.armed = "1";
          b.textContent = "本当に投了?";
        }
      };
    } else if (r.status === "playing") {
      c.innerHTML = `<span class="sub">観戦中です。対局が終わると席に座れます。</span>${leave}`;
    } else if (this.conn?.kind === "match") {
      c.innerHTML = `${leave}${sgfBtn}<button id="again" class="primary">もう一度クイックマッチ</button>`;
      (c.querySelector("#again") as HTMLElement).onclick = () => {
        this.showLobby();
        (this.$("#lobby") as GoLobby).quickMatch();
      };
    } else if (r.you.seat === null && r.seats.some((s) => s.online)) {
      c.innerHTML = `<span class="sub">席の人が「もう一局」を押すと、席に座れるようになります。</span>${leave}${sgfBtn}`;
    } else {
      c.innerHTML = `${leave}${sgfBtn}<button id="again" class="primary">${learn ? "もう一局" : "もう一局(席を選び直す)"}</button>`;
      (c.querySelector("#again") as HTMLElement).onclick = () => this.send({ t: "reset" });
    }
    const sb = c.querySelector("#sgf") as HTMLElement | null;
    if (sb) sb.onclick = () => void this.saveSgf();
    const lb = c.querySelector("#leave") as HTMLElement | null;
    if (lb) lb.onclick = () => this.showLobby();

    this.$("#log").innerHTML = r.log.slice().reverse().map((l) => `<div>${esc(l)}</div>`).join("");
  }
}

const CSS = `
:host { --bg:#f6f3ec; --fg:#222; --sub:#777; --panel:#fff; --line:#d8d2c4; --chip:#eee8db;
        --accent:#2f7d5b; --accent-bg:#e5f3ec; --danger:#c0392b;
        display:block; max-width:1100px; margin:0 auto; padding:12px 16px 40px; color:var(--fg);
        font: 14px/1.5 system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
@media (prefers-color-scheme: dark) {
  :host { --bg:#1d1c1a; --fg:#eee; --sub:#9a968c; --panel:#2a2926; --line:#444; --chip:#3a3833;
          --accent:#4fb488; --accent-bg:#24382e; }
}
header { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; margin-bottom:10px; }
h1 { font-size:18px; margin:0; margin-right:auto; }
h1 a { color:inherit; text-decoration:none; }
h1 a:hover { opacity:.75; }
h1 small { font-size:11px; color:var(--sub); font-weight:normal; }
input, select { font:inherit; padding:4px 8px; border-radius:6px; border:1px solid var(--line); background:var(--panel); color:var(--fg); width:9em; }
select { width:auto; }
.conn { font-size:12px; color:var(--danger); } .conn.ok { color:var(--accent); }
#status { background:var(--panel); border-radius:10px; padding:10px 12px; margin-bottom:12px; }
#msg { min-height:22px; display:flex; flex-wrap:wrap; gap:4px 12px; align-items:baseline; }
#msg .you { color:var(--accent); font-size:17px; }
.hint { font-size:12px; color:var(--sub); }
.timer { height:16px; background:var(--chip); border-radius:8px; margin:8px 0; overflow:hidden; }
#bar { display:block; height:100%; background:var(--accent); color:#fff; font-size:11px; font-style:normal;
       text-align:right; padding-right:6px; box-sizing:border-box; transition:width .2s linear; white-space:nowrap; }
#bar.hurry { background:var(--danger); }
#order { list-style:none; display:flex; flex-wrap:wrap; gap:4px; margin:0; padding:0; font-size:12px; }
#order li { padding:2px 8px; border-radius:10px; background:var(--chip); }
#order li:first-child { outline:2px solid var(--accent); }
#order li.me { background:var(--accent); color:#fff; }
#order li + li::before { content:""; }
main { display:grid; grid-template-columns: 220px 1fr 220px; gap:14px; align-items:start; }
.center { display:flex; flex-direction:column; align-items:center; gap:12px; }
#controls { display:flex; gap:8px; flex-wrap:wrap; justify-content:center; }
button { font:inherit; padding:8px 16px; border-radius:8px; border:1px solid var(--line); background:var(--panel);
         color:var(--fg); cursor:pointer; }
button:disabled { opacity:.4; cursor:default; }
button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
button.on { background:#e8463c; border-color:#e8463c; color:#fff; }
button.danger { color:var(--danger); }
.sub { color:var(--sub); }
button.small { padding:4px 10px; font-size:12px; }
#agent-btn.live { border-color:var(--accent); color:var(--accent); }
#agentstat { width:100%; max-width:640px; box-sizing:border-box; font-size:12px; color:var(--sub); padding:2px 10px; }
#agentstat.warn { color:#8a6d1f; font-weight:bold; }
#latest .src { font-size:10px; font-weight:normal; margin-left:4px; padding:0 4px; border-radius:3px; background:#333; color:#fff; }
#latest .src.rule { background:var(--chip); color:var(--sub); } #latest .src.kg { background:#8a6d1f; }
#latest { width:100%; max-width:640px; box-sizing:border-box; background:var(--accent-bg); border-radius:10px; padding:6px 10px;
  font-size:13px; display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; min-height:34px; }
#latest b { font-size:12px; margin-right:4px; } #latest b.t0 { color:#e8463c; } #latest b.t1 { color:#7a5af5; }
#latest .at { font-size:11px; color:var(--sub); } #latest .tx { flex-basis:100%; }
#latest .g { font-size:11px; padding:1px 6px; border-radius:4px; color:#fff; background:#888; }
#latest .g.best { background:#1f9d63; } #latest .g.good { background:#3a8fd6; } #latest .g.ok { background:#8a8a8a; }
#latest .g.dubious { background:#d68910; } #latest .g.bad { background:#c0392b; }
#latest .tx:empty { display:none; }
#agentbox { width:100%; max-width:640px; background:var(--panel); border-radius:10px; padding:2px 12px 10px; box-sizing:border-box; }
#lobby-fb { margin-top:14px; display:flex; flex-direction:column; align-items:center; gap:10px; }
.code { letter-spacing:.12em; font-family:ui-monospace, monospace; }
.tag { font-size:12px; background:var(--accent); color:#fff; border-radius:4px; padding:2px 8px; }
header a { color:var(--accent); font-size:13px; }
#roominfo { display:flex; align-items:center; gap:8px; }
[hidden] { display:none !important; }
#log { margin-top:14px; font-size:12px; color:var(--sub); max-height:160px; overflow:auto; }
#toast { position:fixed; left:50%; bottom:24px; transform:translateX(-50%) translateY(80px); background:#333; color:#fff;
         padding:8px 16px; border-radius:8px; opacity:0; transition:.2s; pointer-events:none; }
#toast.show { opacity:1; transform:translateX(-50%); }
@media (max-width: 760px) {
  :host { padding:8px 10px 30px; }
  main { grid-template-columns: 1fr 1fr; }
  .center { grid-column: 1 / -1; order:-1; }
}
`;

customElements.define("go-app", GoApp);
