// 教育モード: あなた(黒1) + 先生2人(黒2・黒3) 対 CPU3人。ブラウザだけで動く。
// 先生は KataGo のネットで局面を読み、ヒント・一手ごとの講評・自分の手の説明をする。
import { BLACK, Game } from "../shared/game.js";
import { cpuMove } from "../shared/cpu.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import { adviceTalk, areaName, consultFacts, describeMove, placeName, explainMove, focusTalk, GRADE_LABEL, gradeMove, intentOf, isSettled, ownershipCells, planTalk, positionNotes, summarize, tendencies, toneOf, type Grade, type Intent, type MistakeInput } from "../shared/coach.js";
import { Room } from "../shared/room.js";
import type { ServerMsg } from "../shared/protocol.js";
import { AI_LEVELS, loadEvaluator } from "./nn-cpu.js";
import { kanjiCoords, stripCoords, toCoord, type LinkMsg } from "../shared/agent.js";
import type { QuestionCtx, StudentNote } from "../shared/agent-events.js";
import { AgentSeats, candidatesOf } from "./agent-seats.js";

/** 終局後、エージェントの反省会を待つ時間。過ぎたらいつもの先生が総評する */
export const REVIEW_WAIT_MS = 60_000;

/** 反省会の担当: agent-wait = エージェントの返事待ち、agent = エージェント担当済み、rule = いつもの先生 */
export type ReviewBy = "" | "agent-wait" | "agent" | "rule";

export type OppLevel = "easy" | "normal" | "strong";
export const OPP_LEVELS: Record<OppLevel, string> = {
  easy: "やさしい",
  normal: "ふつう",
  strong: "つよい",
};

export const STUDENT_SEAT = 0;
export const TEACHER_SEATS = [1, 2];
export const TEACHER_NAMES = ["森先生", "林先生"];
/**
 * AIエージェントが打つ先生(森先生だけ)。2人ぶん打つと番の切り替えのたびに待ちが出てテンポが悪いので、
 * 林先生はいつもの先生(KataGo)が打つ。森先生の番は必ず生徒の手の直後なので、講評も同じやりとりでまとめて頼む
 */
export const AGENT_TEACHER = 0;

/** 先生の読みの深さ(1手あたり) */
const TEACHER_VISITS = 80;
const TEACHER_MS = 1500;

export interface CoachMsg {
  id: number;
  /** 発言した先生(TEACHER_NAMES の添字)。-1 はシステム、-2 はあなた(先生への質問) */
  teacher: number;
  /** 外部AIエージェントの発言 */
  ai?: boolean;
  /** エージェントの返事が無く、KataGo の最善で代わりに打った手の説明 */
  fallback?: boolean;
  text: string;
  grade?: Grade;
  /** 何手目について(振り返りで盤を出すため) */
  moveIndex?: number;
}

export interface ReviewEntry {
  /** 0始まりの手数 */
  moveIndex: number;
  point: number | null;
  best: number | null;
  /** あなたの手を打った後の、黒チームの勝率 */
  winAfter: number;
  /** 最善手と比べて下がった勝率 */
  loss: number;
  grade: Grade;
  reasons: string[];
  bestReasons: string[];
  hinted: boolean;
  /** 反省会での解説 */
  detail?: string;
  /** 相手に許したこと(総評用) */
  problem?: Intent | "self-atari";
  /** 打つ前の局面での、打った点・最善の点の所有の見込み(黒から見た値。傾向の分析用) */
  ownPlayed?: number;
  ownBest?: number;
}

type Analysis = SearchResult;

export class LearnSession {
  readonly room: Room;
  messages: CoachMsg[] = [];
  reviews: ReviewEntry[] = [];
  autoHint = false;
  oppLevel: OppLevel = "easy";
  aiState: "loading" | "ready" | "none" = "loading";
  /** 解析中か(先生が考え中の表示用) */
  thinking = false;
  /** 反省会の解説を書いている途中か */
  reviewing = false;
  /** 反省会の総評 */
  summary = "";
  /** 反省会をだれが担当したか */
  reviewBy: ReviewBy = "";
  /** KataGo の見込みで境界がほぼ決まり、とことんヨセなくても数えて終局できる */
  canFinish = false;
  onUpdate: () => void = () => {};

  private nextId = 1;
  private cache = new Map<string, Promise<Analysis | null>>();
  private teacherEval: Evaluator | null = null;
  /** 先生が打つときの説明。実際に石が置かれたときに出す */
  private pendingTeacherMsg = new Map<number, { teacher: number; text: string; ai?: boolean; fallback?: boolean }>();
  private reviewTimer: ReturnType<typeof setTimeout> | null = null;
  /** 直前の生徒の手の講評(エージェントの森先生の番に、まとめて渡す) */
  private studentReview: Promise<{ note: StudentNote; ruleText: string; teacher: number; idx: number } | null> = Promise.resolve(null);
  private finishOffered = false;
  private reviewTargets: ReviewEntry[] = [];
  private hintedAt = new Set<number>();
  private hintShownAt = -1;
  private gameNo = 0;
  private reviewTurn = 0;
  /** 外部AIエージェントの先生(つないでいれば) */
  private agentWasActive = false;

  /** 外部AIエージェント(先生の席は、つながっていれば常にエージェント。相手の席は選んだものだけ) */
  constructor(
    private send: (m: ServerMsg) => void,
    readonly agent: AgentSeats = new AgentSeats(),
  ) {
    this.room = new Room("learn", {
      moveSeconds: 0,
      cpuDelayMs: 900,
      cpu: (g, seat) => this.cpu(g, seat),
      cpuNames: [undefined, ...TEACHER_NAMES, "CPU", "CPU", "CPU"],
      onMove: (before, seat, point) => this.onMove(before, seat, point),
      keepPinsOnOpponentMove: true,
    });
    this.room.join("me", (m) => {
      this.send(m);
      if (m.t === "state") this.onState(m.room.status, m.room.turnSeat, m.room.moveCount);
    });
  }

  async preload() {
    try {
      this.teacherEval = await loadEvaluator(AI_LEVELS.b10.model!);
      this.aiState = "ready";
    } catch (e) {
      console.warn("先生のAIを読み込めませんでした", e);
      this.aiState = "none";
      this.say(-1, "AIを読み込めなかったので、先生はヒントや講評を出せません(簡易CPUで代打ちします)。");
    }
    this.onUpdate();
  }

  /** 名乗って黒1の席に座る(対局開始は通常どおり start メッセージで) */
  sitDown(name: string) {
    this.room.handle("me", { t: "hello", name });
    this.room.handle("me", { t: "sit", seat: STUDENT_SEAT });
  }

  // ---- 状態の変化 ----

  private lastStatus = "";
  private onState(status: string, turnSeat: number, moveCount: number) {
    if (status === "playing" && this.lastStatus !== "playing") this.newGame();
    if (status === "ended" && this.lastStatus === "playing") void this.finishReview();
    this.lastStatus = status;
    if (status !== "playing" || turnSeat !== STUDENT_SEAT) return;
    // あなたの番になったら先に読んでおく(ヒント・講評をすぐ出すため)
    const game = this.room.gameClone();
    void this.analyze(game).then((a) => this.checkSettled(game, a));
    if (this.autoHint && this.hintShownAt !== moveCount) void this.hint();
  }

  private newGame() {
    this.gameNo++;
    this.messages = [];
    this.reviews = [];
    this.summary = "";
    this.reviewBy = "";
    this.canFinish = false;
    this.finishOffered = false;
    this.studentReview = Promise.resolve(null);
    this.reviewing = false;
    this.clearReviewTimer();
    this.cache.clear();
    this.pendingTeacherMsg.clear();
    this.hintedAt.clear();
    this.hintShownAt = -1;
    this.say(0, "よろしくお願いします。あなたが黒1、私たち2人が黒2・黒3を打ちます。");
    this.say(1, "迷ったら「先生に聞く」で、今どの石が弱いか・どこを攻めたいかをお話しします。打つ場所はあなたが決めてくださいね。");
    const g = this.room.gameClone();
    this.agent.event({
      kind: "game_start",
      mode: "learn",
      size: g.size,
      komi: g.komi,
      student: this.room.snapshot().seats[STUDENT_SEAT]?.name ?? "あなた",
      level: OPP_LEVELS[this.oppLevel],
    });
    this.sendSituation();
  }

  // ---- 外部AIエージェントの先生 ----

  /** エージェントが今つながっていて、先生役をしているか */
  get agentActive(): boolean {
    return this.agent.active;
  }

  /** 中継からのメッセージ(着手の答えは AgentSeats が受ける) */
  onAgent(m: LinkMsg) {
    if (m.t === "say") {
      const { status, size } = this.room.snapshot();
      this.say(m.teacher === 1 ? 1 : 0, status === "playing" ? stripCoords(m.text) : kanjiCoords(size, m.text), { ai: true });
      // 終局後にエージェントが話したら、反省会はエージェントが担当したことにする
      if (this.reviewBy === "agent-wait") {
        this.reviewBy = "agent";
        this.clearReviewTimer();
        this.onUpdate();
      }
    } else if (m.t === "agent" && m.active !== this.agentWasActive) {
      this.agentWasActive = m.active;
      this.say(-1, m.active ? `AIエージェント${m.name ? `(${m.name})` : ""}が先生として参加しました。` : "AIエージェントの先生が離れました。いつもの先生に戻ります。");
      if (!m.active && this.reviewBy === "agent-wait") {
        this.clearReviewTimer();
        this.ruleReview();
      }
    }
  }

  sendSituation() {
    this.agent.situation(this.room.gameClone(), { learn: true, status: this.room.snapshot().status, turnSeat: this.room.turnSeat() });
  }

  /** 生徒から先生への質問(エージェントがいるときだけ) */
  ask(text: string) {
    const t = text.trim().slice(0, 200);
    if (!t) return;
    this.say(-2, t);
    if (this.agentActive) void this.sendQuestion(t);
    else void this.ruleAnswer(t);
  }

  /** エージェントがいないとき: よくある相談(踏み込んでいい?・一段落?・どこが危ない?)に、KataGo の見立てで答える */
  private async ruleAnswer(t: string) {
    const game = this.room.gameClone();
    if (this.room.snapshot().status !== "playing" || game.toPlay !== BLACK) return this.say(0, "あなたの番のときに聞いてくださいね。");
    const a = await this.analyze(game);
    if (!a) return this.say(-1, "AIが使えないので、先生は答えられません。");
    const facts = consultFacts(game, a.ownership, a.winrate, a.candidates);
    const pick = (head: string) => facts.find((f) => f.head === head)?.text ?? "";
    if (/踏み込|強気|入って|攻め/.test(t)) return this.say(0, `${pick("形勢")}。${pick("踏み込み")}。`);
    if (/一段落|区切|終わ|手を抜/.test(t)) return this.say(0, `${pick("戦いの区切り")}。`);
    const notes = positionNotes(game, a.ownership);
    this.say(0, notes.length ? `${notes.slice(0, 2).join("。")}。` : `大きな弱点はありません。${pick("形勢")}。`);
  }

  /**
   * 質問に今の局面の見立てを付けてエージェントに渡す(踏み込んだ答えのため)。
   * 送るのは項目だけで、文は中継が組み立てる。それまでの会話は中継が覚えていて添える
   */
  private async sendQuestion(t: string) {
    const game = this.room.gameClone();
    const playing = this.room.snapshot().status === "playing";
    const a = playing ? await this.analyze(game) : null;
    const last = this.reviews.at(-1);
    const black = game.toPlay === BLACK;
    const ctx: QuestionCtx | undefined = a
      ? {
          no: game.moves.length,
          turnSeat: this.room.turnSeat(),
          win: black ? a.winrate : 1 - a.winrate,
          ...(black ? { notes: positionNotes(game, a.ownership).slice(0, 3), facts: consultFacts(game, a.ownership, a.winrate, a.candidates) } : {}),
          ...(last ? { last: { no: last.moveIndex + 1, move: toCoord(game.size, last.point), grade: last.grade, loss: last.loss } } : {}),
        }
      : undefined;
    this.agent.event({ kind: "question", text: t, ctx });
  }

  /**
   * 「この手どう?」: 生徒が考えた手を、打たずに先生に相談する。
   * KataGo でその手の評価と、相手の応手を読んで、先生が理由つきで答える(もっと良い手の場所は言わない)
   */
  async askMove(point: number) {
    if (this.room.turnSeat() !== STUDENT_SEAT || this.room.snapshot().status !== "playing") return;
    const before = this.room.gameClone();
    if (!before.tryPlay(point).ok) return this.say(-1, "そこには打てません。");
    const idx = before.moves.length;
    this.say(-2, `${placeName(before.size, point)}のこの点に打ったらどうですか?`);
    const a = await this.analyze(before);
    const after = before.clone();
    after.play(point);
    const b = await this.analyze(after);
    if (!a || !b || this.room.gameClone().moves.length !== idx) return;
    const best = LearnSession.bestMove(a);
    const played = LearnSession.winOf(a, point) ?? 1 - b.winrate;
    const loss = Math.max(0, LearnSession.bestWin(a) - played);
    const grade = gradeMove(loss, point === best);
    const reasons = describeMove(before, point);
    const reply = LearnSession.bestMove(b);
    const replyReasons = describeMove(after, reply);
    const threat = reply !== null ? REPLY_TALK[intentOf(replyReasons)]?.(areaName(before.size, [reply])) ?? "" : "";
    const focus = focusTalk(before, a.ownership, best, describeMove(before, best));
    if (this.agentActive) {
      this.agent.event({ kind: "move_question", no: idx + 1, move: toCoord(before.size, point), reasons, grade, loss, win: played, reply: toCoord(before.size, reply), replyReasons, focus });
      return;
    }
    const good = grade === "best" || grade === "good";
    this.say(
      0,
      good
        ? `いい手だと思います。${reasons.length ? `${join(reasons)}、という狙いが良いですね。` : ""}${threat ? `打ったあとは、${threat.replace(/^この手だと、/, "")}` : ""}`
        : `${GRADE_LABEL[grade]}くらいです。${threat}それより今は、${focus}を考えたいですね。`,
    );
  }

  // ---- 解析 ----

  private key(game: Game) {
    return `${this.gameNo}:${game.size}:${game.moves.map((m) => m.point ?? "p").join(",")}`;
  }

  /** 局面を読む(同じ局面は1回だけ)。AIが無ければ null */
  analyze(game: Game): Promise<Analysis | null> {
    const ev = this.teacherEval;
    if (!ev || game.ended) return Promise.resolve(null);
    const k = this.key(game);
    let p = this.cache.get(k);
    if (!p) {
      this.thinking = true;
      this.onUpdate();
      p = search(game.clone(), ev, { maxVisits: TEACHER_VISITS, timeMs: TEACHER_MS, rand: () => 0.5 })
        .catch((e) => {
          console.warn("解析に失敗しました", e);
          return null;
        })
        .finally(() => {
          this.thinking = false;
          this.onUpdate();
        });
      this.cache.set(k, p);
    }
    return p;
  }

  /** 候補手のうち、読みが入っていて勝率が分かるもの */
  private static winOf(a: Analysis, move: number | null): number | null {
    const c = a.candidates.find((c) => c.move === move);
    return c && c.visits >= 3 && c.winrate !== null ? c.winrate : null;
  }

  /** いちばん読みが入った手(null はパス) */
  private static bestMove(a: Analysis): number | null {
    return a.candidates.length ? a.candidates[0].move : a.move;
  }

  /** 基準にする勝率。読みの少ない候補手1つの値はぶれるので、ルートの平均(≒最善を打ったときの見込み)を使う */
  private static bestWin(a: Analysis): number {
    return a.winrate;
  }

  // ---- ヒント ----

  /** 「先生に聞く」: 打つ場所は言わず、どのあたりで何を考えるとよいかを話す */
  async hint() {
    const before = this.room.gameClone();
    const moveCount = before.moves.length;
    if (this.room.turnSeat() !== STUDENT_SEAT) return;
    if (!this.teacherEval) return this.say(-1, "AIが使えないので、先生は助言できません。");
    this.hintedAt.add(moveCount);
    this.hintShownAt = moveCount;
    const a = await this.analyze(before);
    // 待っている間に打たれていたら出さない
    if (!a || this.room.gameClone().moves.length !== moveCount) return;
    const best = LearnSession.bestMove(a);
    const tone = toneOf(a.winrate);
    const focus = focusTalk(before, a.ownership, best, describeMove(before, best));
    const notes = positionNotes(before, a.ownership);
    if (this.agentActive) {
      this.agent.event({ kind: "hint_request", no: moveCount + 1, focus, notes, win: a.winrate });
      return;
    }
    this.say(0, `今いちばん大事なのは、${focus}です。${notes.slice(0, 2).map((n) => n + "。").join("")}`);
    this.say(
      1,
      tone === "steady"
        ? "今はこちらがリードしています。無理せず、じっくりいきましょう。"
        : tone === "bold"
          ? "少し苦しい形勢です。多少強気にいってもいいですよ。"
          : "形勢は互角くらいです。",
    );
  }

  /** 先生が考えている候補手の広がりを、エリアの言葉にする */
  private static areaOf(game: Game, a: Analysis): string {
    const cs = a.candidates.filter((c) => c.move !== null);
    const top = cs[0]?.visits ?? 0;
    const pts = cs.filter((c, i) => i === 0 || c.visits >= Math.max(2, top / 3)).slice(0, 3).map((c) => c.move!);
    return areaName(game.size, pts);
  }

  // ---- CPU(先生と相手) ----

  private async cpu(game: Game, seat: number): Promise<number | null> {
    if (TEACHER_SEATS.includes(seat)) return this.teacherMove(game, seat);
    return this.opponentMove(game, seat);
  }

  private async opponentMove(game: Game, seat: number): Promise<number | null> {
    if (this.agent.plays(seat)) {
      // エージェントが相手の席: 強さの設定に合わせたネットの候補から選ぶ
      try {
        const ev = await loadEvaluator((this.oppLevel === "strong" ? AI_LEVELS.b10 : AI_LEVELS.b6).model!);
        const r = await this.agent.pick(game, ev, { k: "opponent", seat }, {
          visits: this.oppLevel === "easy" ? 8 : this.oppLevel === "normal" ? 32 : 80,
          who: `白${seat - 2}`,
        });
        if (r) return r.move;
      } catch {}
    }
    if (this.oppLevel === "easy") return cpuMove(game);
    const level = this.oppLevel === "normal" ? AI_LEVELS.b6 : AI_LEVELS.b10;
    try {
      const ev = await loadEvaluator(level.model!);
      // ふつう = 軽いネットの直感だけ、つよい = 標準のネットで少し読む
      const r = await search(game, ev, this.oppLevel === "normal" ? { maxVisits: 1 } : { maxVisits: 32, timeMs: 700 });
      return r.move;
    } catch {
      return cpuMove(game);
    }
  }

  private async teacherMove(game: Game, seat: number): Promise<number | null> {
    const teacher = TEACHER_SEATS.indexOf(seat);
    const a = await this.analyze(game);
    if (!a) return cpuMove(game);
    const best = LearnSession.bestMove(a);
    const text = planTalk(LearnSession.areaOf(game, a), intentOf(describeMove(game, best)), a.winrate);
    let fallback = false;
    if (teacher === AGENT_TEACHER) {
      // エージェントがいるときの生徒の手の講評(言葉はまだ出していない)
      const sr = await this.studentReview;
      this.studentReview = Promise.resolve(null);
      if (this.agentActive) {
        // 講評もこの番でまとめて頼む(エージェントとのやりとりを1手1回にする)
        const picked = await this.askAgentMove(game, teacher, a, sr?.note);
        if (picked) {
          this.pendingTeacherMsg.set(game.moves.length, { teacher, text: picked.comment, ai: true });
          return picked.move;
        }
        fallback = true;
      }
      // 返事が無かった・エージェントが離れた: 生徒の手の講評はいつもの先生が出し、KataGo の最善で打つ
      if (sr) this.say(sr.teacher, sr.ruleText, { moveIndex: sr.idx });
    }
    this.pendingTeacherMsg.set(game.moves.length, { teacher, text, fallback });
    return best;
  }

  /** エージェントに、KataGo の候補手から選んでもらう。時間内に答えが無ければ null */
  private async askAgentMove(game: Game, teacher: number, a: Analysis, student?: StudentNote): Promise<{ move: number | null; comment: string } | null> {
    const cands = candidatesOf(game, a);
    const r = await this.agent.request(game, { role: { k: "teacher" }, notes: positionNotes(game, a.ownership), student }, cands, undefined, teacher, TEACHER_NAMES[teacher]);
    return r ? { move: r.move, comment: stripCoords(r.comment) } : null;
  }

  /** 境界がほぼ決まったら、終局して数えられるようにする */
  private checkSettled(game: Game, a: Analysis | null) {
    if (!a || this.room.snapshot().status !== "playing" || this.room.gameClone().moves.length !== game.moves.length) return;
    const settled = isSettled(game, a.ownership);
    if (settled !== this.canFinish) {
      this.canFinish = settled;
      this.onUpdate();
    }
    if (settled && !this.finishOffered) {
      this.finishOffered = true;
      this.say(1, "もう境界はほぼ決まりました。最後までヨセなくても、「終局して数える」で KataGo の判定で数えて終われますよ。");
    }
  }

  /** とことんヨセずに、KataGo の所有の見込み(死に石の判定込み)で数えて終局する。生徒の番だけ */
  async finishNow() {
    if (!this.canFinish || this.room.turnSeat() !== STUDENT_SEAT) return;
    const game = this.room.gameClone();
    const a = await this.analyze(game);
    if (!a || this.room.gameClone().moves.length !== game.moves.length) return;
    // 生徒(黒)の番なので、所有はそのまま黒から見た値
    this.room.finishByOwnership(ownershipCells(a.ownership), "KataGo の判定で数えました");
  }

  // ---- 講評 ----

  private onMove(before: Game, seat: number, point: number | null) {
    const idx = before.moves.length;
    this.sendSituation();
    if (seat !== STUDENT_SEAT) {
      this.agent.event({ kind: TEACHER_SEATS.includes(seat) ? "teacher_move" : "opponent_move", no: idx + 1, seat, move: toCoord(before.size, point), reasons: describeMove(before, point) });
    }
    if (TEACHER_SEATS.includes(seat)) {
      const m = this.pendingTeacherMsg.get(idx);
      this.pendingTeacherMsg.delete(idx);
      if (m?.text) this.say(m.teacher, m.text, { moveIndex: idx, ai: m.ai, fallback: m.fallback });
      return;
    }
    if (seat !== STUDENT_SEAT) return;
    this.studentReview = this.review(before, point);
  }

  /** 生徒の手の講評。エージェントがいるときは札だけすぐ出し、言葉は森先生の番にエージェントへまとめて頼む */
  private async review(before: Game, point: number | null): Promise<{ note: StudentNote; ruleText: string; teacher: number; idx: number } | null> {
    const gameNo = this.gameNo;
    const idx = before.moves.length;
    const a = await this.analyze(before);
    if (!a || gameNo !== this.gameNo) return null;
    const best = LearnSession.bestMove(a);
    const bestWin = LearnSession.bestWin(a);
    let played = LearnSession.winOf(a, point);
    const after = before.clone();
    if (point === null) after.pass();
    else after.play(point);
    const isBest = point === best;
    // 悪かった手は、相手が次にどこで何をしたいかも読む(「この手だと右辺の黒石を攻められる」と言うため)
    const needAfter = played === null || (!isBest && bestWin - played >= 0.1);
    const b = needAfter ? await this.analyze(after) : null;
    if (gameNo !== this.gameNo) return null;
    if (played === null) played = b ? 1 - b.winrate : bestWin;
    const loss = Math.max(0, bestWin - played);
    const grade = gradeMove(loss, isBest);
    const reasons = describeMove(before, point);
    const bestReasons = describeMove(before, best);
    const reply = b && (grade === "dubious" || grade === "bad") ? LearnSession.bestMove(b) : null;
    const replyIntent = reply !== null ? intentOf(describeMove(after, reply)) : null;
    const entry: ReviewEntry = {
      moveIndex: idx,
      point,
      best,
      winAfter: played,
      loss,
      grade,
      reasons,
      bestReasons,
      hinted: this.hintedAt.has(idx),
      ownPlayed: point !== null ? a.ownership[point] : undefined,
      ownBest: best !== null ? a.ownership[best] : undefined,
    };
    this.reviews.push(entry);

    // 対局中は正解の場所を盤に出さない。「どの石を守る・どの石を攻める」を言葉で伝える(正確な場所は終局後の振り返りで)
    const focus = focusTalk(before, a.ownership, best, bestReasons);
    const threat = reply !== null && replyIntent ? REPLY_TALK[replyIntent]?.(areaName(before.size, [reply])) ?? "" : "";
    const pass = point === null;
    let ruleText: string;
    switch (grade) {
      case "best":
        ruleText = pass ? "パスで正解です。" : `ぴったりです! 先生も同じことを考えていました。`;
        break;
      case "good":
        ruleText = `いい手です。${pass ? "" : join(reasons) + "、という狙いが良いですね。"}`;
        break;
      case "ok":
        ruleText = `まずまずです。ただ、${focus}も考えたかったですね。`;
        break;
      case "dubious":
        ruleText = `少し疑問です。${threat}今は${focus}が大事でした。`;
        break;
      default:
        ruleText = `もっと急ぐ所がありました。${threat}今は${focus}が大事でした。${reasons.includes("ただし打った石がアタリになる") ? "打った石がアタリになっている点にも注意しましょう。" : ""}`;
    }

    const teacher = this.reviewTurn++ % 2;
    if (this.agentActive) {
      // 評価はすぐ札で出し、言葉はエージェントに任せる(正解の座標は渡さない)
      this.say(teacher, "", { grade, moveIndex: idx });
      const note: StudentNote = { no: idx + 1, move: toCoord(before.size, point), reasons, grade, loss, win: played, focus, threat, hinted: this.hintedAt.has(idx) };
      return { note, ruleText, teacher, idx };
    }
    this.say(teacher, ruleText, { grade, moveIndex: idx });
    return null;
  }

  /** 反省会: 終局後に、良くなかった手を読み直して解説を付け、総評を書く */
  private async finishReview() {
    const gameNo = this.gameNo;
    // 終局直前の講評がまだ読み中なら待つ
    await Promise.all(this.cache.values());
    await new Promise((r) => setTimeout(r, 50));
    if (gameNo !== this.gameNo || this.reviews.length === 0) return;
    this.reviewing = true;
    this.say(0, "おつかれさまでした。反省会をしましょう。先生たちで振り返りを書いています…");
    const total = this.room.snapshot().moves.length;
    // 損の大きい順に、詳しい解説を付ける(読み直しは時間がかかるので最大6手)
    const targets = this.reviews.filter((r) => r.grade === "ok" || r.grade === "dubious" || r.grade === "bad").sort((a, b) => b.loss - a.loss).slice(0, 6);
    for (const r of this.reviews) if (!targets.includes(r)) r.detail = explainMove(this.mistakeInput(r, null, null, null));
    for (const r of targets) {
      const before = this.positionAt(r.moveIndex);
      const afterPlayed = before.clone();
      if (r.point === null) afterPlayed.pass();
      else afterPlayed.play(r.point);
      const ap = await this.analyze(afterPlayed);
      let ab: Analysis | null = null;
      if (r.best !== null && r.best !== r.point) {
        const afterBest = before.clone();
        afterBest.play(r.best);
        ab = await this.analyze(afterBest);
      }
      if (gameNo !== this.gameNo) return;
      const reply = ap ? LearnSession.bestMove(ap) : null;
      const replyInfo = reply !== null ? { point: reply, reasons: describeMove(afterPlayed, reply) } : null;
      r.problem = r.reasons.includes("ただし打った石がアタリになる") ? "self-atari" : replyInfo ? intentOf(replyInfo.reasons) : undefined;
      r.detail = explainMove(this.mistakeInput(r, replyInfo, ap, ab));
      this.onUpdate();
    }
    this.reviewing = false;
    const tend = tendencies(this.reviews);
    this.summary = summarize(this.reviews, total) + (tend[0] && tend[0].count >= 2 ? `くせとして、${tend[0].text}場面が${tend[0].count}回ありました。${tend[0].advice}` : "");
    this.reviewTargets = targets;
    if (this.agentActive) {
      const size = this.room.snapshot().size;
      const res = this.room.snapshot().result;
      this.agent.event({
        kind: "game_end",
        moves: total,
        result: res && { reason: res.reason, winner: res.winner, black: res.black, white: res.white, komi: res.komi },
        review: {
          summary: this.summary,
          count: this.reviews.length,
          mistakes: targets.map((r) => ({ no: r.moveIndex + 1, move: toCoord(size, r.point), grade: r.grade, loss: r.loss, best: toCoord(size, r.best), detail: r.detail ?? "" })),
          habits: tend.map((t) => ({ count: t.count, text: t.text, advice: t.advice })),
        },
      });
      this.sendSituation();
      // エージェントの反省会を待つ。しばらく何も言わなければ、いつもの先生が総評する
      this.reviewBy = "agent-wait";
      this.clearReviewTimer();
      this.reviewTimer = setTimeout(() => {
        this.reviewTimer = null;
        if (gameNo !== this.gameNo || this.reviewBy !== "agent-wait") return;
        this.say(-1, "AIエージェントから反省会の返事が無いので、いつもの先生が総評します。");
        this.ruleReview();
      }, REVIEW_WAIT_MS);
      this.onUpdate();
      return;
    }
    this.ruleReview();
  }

  /** いつもの先生(ルールで書く)の総評 */
  private ruleReview() {
    this.reviewBy = "rule";
    this.say(1, `総評: ${this.summary}`);
    const worst = this.reviewTargets.filter((r) => r.grade === "dubious" || r.grade === "bad")[0];
    if (worst) this.say(0, `いちばん惜しかったのは${worst.moveIndex + 1}手目です。${worst.detail ?? ""}`, { moveIndex: worst.moveIndex, grade: worst.grade });
  }

  private clearReviewTimer() {
    if (this.reviewTimer) clearTimeout(this.reviewTimer);
    this.reviewTimer = null;
  }

  private mistakeInput(r: ReviewEntry, reply: MistakeInput["reply"], ap: Analysis | null, ab: Analysis | null): MistakeInput {
    // 打った後はどちらも白番なので、所有を黒(あなた)から見た値に直す
    const black = (a: Analysis | null) => (a ? Array.from(a.ownership, (v) => -v) : undefined);
    return {
      size: this.room.snapshot().size,
      grade: r.grade,
      played: r.point,
      playedReasons: r.reasons,
      best: r.best,
      bestReasons: r.bestReasons,
      reply,
      ownPlayed: black(ap),
      ownBest: black(ab),
    };
  }

  private say(teacher: number, text: string, extra: Partial<CoachMsg> = {}) {
    this.messages.push({ id: this.nextId++, teacher, text, ...extra });
    if (this.messages.length > 80) this.messages.shift();
    this.onUpdate();
  }

  /** 振り返り用: n手目を打つ前の局面 */
  positionAt(n: number): Game {
    const snap = this.room.snapshot();
    const g = new Game(snap.size);
    for (const p of snap.moves.slice(0, n)) {
      if (p === null) g.pass();
      else g.play(p);
    }
    return g;
  }
}

const join = (rs: string[]) => rs.join("、");
/** 悪かった手のあと、相手がしたいこと */
const REPLY_TALK: Partial<Record<Intent, (area: string) => string>> = {
  capture: (a) => `この手だと、相手に${a}の石を取られやすくなります。`,
  attack: (a) => `この手だと、相手に${a}の石を切られたり攻められたりしやすくなります。`,
  reduce: (a) => `この手だと、相手に${a}へ踏み込まれます。`,
  territory: (a) => `この手だと、相手に${a}を広げられます。`,
  corner: (a) => `この手だと、相手に${a}を先に押さえられます。`,
  save: (a) => `この手だと、相手に${a}の弱い石を助ける余裕を与えます。`,
  endgame: (a) => `この手だと、相手に${a}の境界を先に決められます。`,
};
