// 教育モード: あなた(黒1) + 先生2人(黒2・黒3) 対 CPU3人。ブラウザだけで動く。
// 先生は KataGo のネットで局面を読み、ヒントのピン・一手ごとの講評・自分の手の説明をする。
import { BLACK, Game } from "../shared/game.js";
import { cpuMove } from "../shared/cpu.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import { adviceTalk, areaName, describeMove, explainMove, GRADE_LABEL, gradeMove, intentOf, planTalk, summarize, toneOf, type Grade, type Intent, type MistakeInput } from "../shared/coach.js";
import { Room } from "../shared/room.js";
import type { ServerMsg } from "../shared/protocol.js";
import { AI_LEVELS, loadEvaluator } from "./nn-cpu.js";
import { AGENT_MOVE_WAIT_MS, boardText, parseCoord, stripCoords, toCoord, type AgentCandidate, type LinkMsg } from "../shared/agent.js";
import { AgentLink } from "./agent-link.js";

export type OppLevel = "easy" | "normal" | "strong";
export const OPP_LEVELS: Record<OppLevel, string> = {
  easy: "やさしい",
  normal: "ふつう",
  strong: "つよい",
};

export const STUDENT_SEAT = 0;
export const TEACHER_SEATS = [1, 2];
export const TEACHER_NAMES = ["森先生", "林先生"];

/** 先生の読みの深さ(1手あたり) */
const TEACHER_VISITS = 80;
const TEACHER_MS = 1500;

export interface CoachMsg {
  id: number;
  /** 発言した先生(TEACHER_NAMES の添字)。-1 はシステム、-2 はあなた(先生への質問) */
  teacher: number;
  /** 外部AIエージェントの発言 */
  ai?: boolean;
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
  onUpdate: () => void = () => {};

  private nextId = 1;
  private cache = new Map<string, Promise<Analysis | null>>();
  private teacherEval: Evaluator | null = null;
  /** 先生が打つときの説明。実際に石が置かれたときに出す */
  private pendingTeacherMsg = new Map<number, { teacher: number; text: string; ai?: boolean }>();
  private hintedAt = new Set<number>();
  private hintShownAt = -1;
  private gameNo = 0;
  private reviewTurn = 0;
  /** 外部AIエージェントの先生(つないでいれば) */
  agent: AgentLink | null = null;
  private agentReq = 0;
  private agentWasActive = false;
  private agentTurns = new Map<number, (m: { move: string; comment?: string } | null) => void>();

  constructor(private send: (m: ServerMsg) => void) {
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
    void this.analyze(game);
    if (this.autoHint && this.hintShownAt !== moveCount) void this.hint();
  }

  private newGame() {
    this.gameNo++;
    this.messages = [];
    this.reviews = [];
    this.summary = "";
    this.reviewing = false;
    this.cache.clear();
    this.pendingTeacherMsg.clear();
    this.hintedAt.clear();
    this.hintShownAt = -1;
    this.say(0, "よろしくお願いします。あなたが黒1、私たち2人が黒2・黒3を打ちます。");
    this.say(1, "迷ったら「先生に聞く」で、今どのあたりが大事かをお話しします。打つ場所はあなたが決めてくださいね。ピンを立ててくれたら、私たちの番で参考にします。");
    const g = this.room.gameClone();
    this.toAgent(
      "game_start",
      `${g.size}路、コミ${g.komi}目で対局が始まりました。黒チーム = 生徒「${this.room.snapshot().seats[STUDENT_SEAT]?.name ?? "あなた"}」(黒1) + 森先生(黒2) + 林先生(黒3)。` +
        `白チーム = CPU 3人(強さ: ${OPP_LEVELS[this.oppLevel]})。黒1→白1→黒2→白2→黒3→白3 の順に交代で打ちます。` +
        `相手は持ち時間なし、生徒は自分のペースで打ちます。`,
    );
    this.sendSituation();
  }

  // ---- 外部AIエージェントの先生 ----

  /** エージェントが今つながっていて、先生役をしているか */
  get agentActive(): boolean {
    return !!this.agent?.agentActive;
  }

  /** 先生リンクにつなぐ(id が無ければ作る) */
  async linkAgent(create = false) {
    let id = AgentLink.saved();
    if (!id || create) id = await AgentLink.create();
    this.agent?.close();
    const link = new AgentLink(id);
    this.agent = link;
    let wasOpen = false;
    link.onChange = () => {
      // つながったら今の局面を渡しておく
      if (link.state === "open" && !wasOpen) this.sendSituation();
      wasOpen = link.state === "open";
      this.onUpdate();
    };
    link.onMessage = (m) => this.onAgent(m);
    link.connect();
    this.sendSituation();
  }

  unlinkAgent(forget = false) {
    this.agent?.close();
    this.agent = null;
    if (forget) AgentLink.forget();
    for (const r of this.agentTurns.values()) r(null);
    this.agentTurns.clear();
    this.onUpdate();
  }

  private onAgent(m: LinkMsg) {
    if (m.t === "say") {
      const playing = this.room.snapshot().status === "playing";
      this.say(m.teacher === 1 ? 1 : 0, playing ? stripCoords(m.text) : m.text, { ai: true });
    } else if (m.t === "play") {
      const r = this.agentTurns.get(m.req);
      this.agentTurns.delete(m.req);
      r?.({ move: m.move, comment: m.comment });
    } else if (m.t === "agent" && m.active !== this.agentWasActive) {
      this.agentWasActive = m.active;
      this.say(-1, m.active ? `AIエージェント${m.name ? `(${m.name})` : ""}が先生として参加しました。` : "AIエージェントの先生が離れました。いつもの先生に戻ります。");
    }
  }

  /** エージェントに出来事を知らせる(つながっていなければ何もしない) */
  private toAgent(kind: string, text: string) {
    if (this.agent?.state === "open") this.agent.send({ t: "event", kind, text });
  }

  private sendSituation() {
    if (this.agent?.state !== "open") return;
    const g = this.room.gameClone();
    const snap = this.room.snapshot();
    const turn = this.room.turnSeat();
    const who = snap.status !== "playing" ? (snap.status === "ended" ? "終局" : "対局前") : `次は${seatName(turn)}の番`;
    const text = `${g.moves.length}手まで(${who})。アゲハマ 黒${g.captures[1]} 白${g.captures[2]}。X=黒(あなたたち) O=白(相手)\n${boardText(g)}`;
    this.agent.send({ t: "situation", text });
  }

  /** 生徒から先生への質問(エージェントがいるときだけ) */
  ask(text: string) {
    const t = text.trim().slice(0, 200);
    if (!t || !this.agentActive) return;
    this.say(-2, t);
    this.toAgent("question", `生徒からの質問: 「${t}」`);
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
    const intent = intentOf(describeMove(before, best));
    const tone = toneOf(a.winrate);
    if (this.agentActive) {
      this.toAgent(
        "hint_request",
        `生徒が「先生に聞く」を押しました(${moveCount + 1}手目、生徒の番)。KataGo の見立て: 大事なのは${LearnSession.areaOf(before, a)}、` +
          `狙いは「${describeMove(before, best).join("、")}」。黒の勝率${pct(a.winrate)}。打つ場所はピンポイントで言わず、場所と狙いと調子で助言してください。`,
      );
      return;
    }
    this.say(0, adviceTalk(LearnSession.areaOf(before, a), intent));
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
    return this.opponentMove(game);
  }

  private async opponentMove(game: Game): Promise<number | null> {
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
    const studentPin = this.room.teamPins(BLACK).find((p) => !TEACHER_NAMES.includes(p.by));
    let move = best;
    let text: string;
    if (studentPin) {
      let w = LearnSession.winOf(a, studentPin.point);
      if (w === null && game.tryPlay(studentPin.point).ok) {
        // 先生があまり読まなかった場所なら、そこに打った後を読んで確かめる
        const after = game.clone();
        after.play(studentPin.point);
        const b = await this.analyze(after);
        if (b) w = 1 - b.winrate;
      }
      const ok = w !== null && LearnSession.bestWin(a) - w < 0.08;
      if (ok) {
        move = studentPin.point;
        text = `ピンの所、いい提案です! そこに打ちます。`;
      } else {
        text =
          best === null
            ? "ピンありがとう。でも、もう打つ所は無いのでパスします。"
            : `ピンの所も考えましたが、今は${LearnSession.areaOf(game, a)}を優先します。`;
      }
    } else {
      text = planTalk(LearnSession.areaOf(game, a), intentOf(describeMove(game, best)), a.winrate);
    }
    if (this.agentActive) {
      const picked = await this.askAgentMove(game, teacher, a, studentPin?.point ?? null);
      if (picked) {
        this.pendingTeacherMsg.set(game.moves.length, { teacher, text: picked.comment, ai: true });
        return picked.move;
      }
    }
    this.pendingTeacherMsg.set(game.moves.length, { teacher, text });
    return move;
  }

  /** エージェントに、KataGo の候補手から選んでもらう。時間内に答えが無ければ null */
  private async askAgentMove(game: Game, teacher: number, a: Analysis, pin: number | null): Promise<{ move: number | null; comment: string } | null> {
    const bestWin = LearnSession.bestWin(a);
    const best = LearnSession.bestMove(a);
    // 最善から勝率8%以内の手だけ渡す(先生の強さは KataGo のまま)
    const cands: AgentCandidate[] = [];
    for (const c of a.candidates) {
      const w = c.move === best ? bestWin : LearnSession.winOf(a, c.move);
      if (w === null || bestWin - w >= 0.08) continue;
      cands.push({ move: toCoord(game.size, c.move), winrate: w });
      if (cands.length >= 5) break;
    }
    if (!cands.length) cands.push({ move: toCoord(game.size, best), winrate: bestWin });
    const req = ++this.agentReq;
    const lines = cands.map((c) => {
      const p = parseCoord(game.size, c.move);
      const why = p === undefined ? "" : describeMove(game, p).join("、");
      return `- ${c.move}: 黒の勝率${pct(c.winrate)}${why ? `(${why})` : ""}`;
    });
    const pinText = pin !== null ? `\n生徒がピンで ${toCoord(game.size, pin)} を提案しています${cands.some((c) => c.move === toCoord(game.size, pin)) ? "(候補に入っています)" : "(候補外なので打てません。理由をやさしく伝えてください)"}。` : "";
    const text = `${TEACHER_NAMES[teacher]}(黒${teacher + 2})の番です(${game.moves.length + 1}手目)。KataGo の候補手(上から読みの多い順):\n${lines.join("\n")}${pinText}\n${Math.round(AGENT_MOVE_WAIT_MS / 1000)}秒以内に play_move で1つ選んでください。`;
    const answer = new Promise<{ move: string; comment?: string } | null>((resolve) => {
      this.agentTurns.set(req, resolve);
      setTimeout(() => {
        if (this.agentTurns.delete(req)) resolve(null);
      }, AGENT_MOVE_WAIT_MS);
    });
    this.agent!.send({ t: "turn", req, teacher, text, candidates: cands });
    const r = await answer;
    if (!r) return null;
    const move = parseCoord(game.size, r.move);
    if (move === undefined || (move !== null && !game.tryPlay(move).ok)) return null;
    return { move, comment: stripCoords(r.comment ?? "") };
  }

  // ---- 講評 ----

  private onMove(before: Game, seat: number, point: number | null) {
    const idx = before.moves.length;
    this.sendSituation();
    if (seat !== STUDENT_SEAT) {
      const by = seatName(seat);
      const why = describeMove(before, point).join("、");
      this.toAgent(TEACHER_SEATS.includes(seat) ? "teacher_move" : "opponent_move", `${idx + 1}手目 ${by}: ${toCoord(before.size, point)}${why ? `(${why})` : ""}`);
    }
    if (TEACHER_SEATS.includes(seat)) {
      const m = this.pendingTeacherMsg.get(idx);
      this.pendingTeacherMsg.delete(idx);
      if (m?.text) this.say(m.teacher, m.text, { moveIndex: idx, ai: m.ai });
      return;
    }
    if (seat !== STUDENT_SEAT) return;
    void this.review(before, point);
  }

  private async review(before: Game, point: number | null) {
    const gameNo = this.gameNo;
    const idx = before.moves.length;
    const a = await this.analyze(before);
    if (!a || gameNo !== this.gameNo) return;
    const best = LearnSession.bestMove(a);
    const bestWin = LearnSession.bestWin(a);
    let played = LearnSession.winOf(a, point);
    if (played === null) {
      // 先生が深く読まなかった手は、打った後の局面を読んで確かめる
      const after = before.clone();
      if (point === null) after.pass();
      else after.play(point);
      const b = await this.analyze(after);
      if (gameNo !== this.gameNo) return;
      played = b ? 1 - b.winrate : bestWin;
    }
    const loss = Math.max(0, bestWin - played);
    const isBest = point === best;
    const grade = gradeMove(loss, isBest);
    const reasons = describeMove(before, point);
    const bestReasons = describeMove(before, best);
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
    };
    this.reviews.push(entry);

    const teacher = this.reviewTurn++ % 2;
    if (this.agentActive) {
      // 評価はすぐ札で出し、言葉はエージェントに任せる(正解の座標は渡さない)
      this.say(teacher, "", { grade, moveIndex: idx });
      this.toAgent(
        "student_move",
        `${idx + 1}手目 生徒(黒1): ${toCoord(before.size, point)}(${reasons.join("、") || "特になし"})。KataGo の判定: ${GRADE_LABEL[grade]}` +
          `(最善と比べて勝率-${pct(loss)}、打った後の黒の勝率${pct(played)})。` +
          (isBest ? "" : `KataGo の最善は${LearnSession.areaOf(before, a)}で「${bestReasons.join("、")}」狙い。`) +
          `${this.hintedAt.has(idx) ? "生徒は助言を聞いてから打ちました。" : ""}`,
      );
      return;
    }
    // 対局中は正解の場所を盤に出さない。エリアと狙いだけ言葉で伝える(正確な場所は終局後の振り返りで)
    const area = LearnSession.areaOf(before, a);
    const advice = adviceTalk(area, intentOf(bestReasons));
    const pass = point === null;
    let text: string;
    switch (grade) {
      case "best":
        text = pass ? "パスで正解です。" : `ぴったりです! 先生も同じことを考えていました。`;
        break;
      case "good":
        text = `いい手です。${pass ? "" : join(reasons) + "、という狙いが良いですね。"}`;
        break;
      case "ok":
        text = `まずまずです。ただ、${area}も気にしてみてください。`;
        break;
      case "dubious":
        text = `少し疑問です。${advice}`;
        break;
      default:
        text = `もっと急ぐ所がありました。${advice}${reasons.includes("ただし打った石がアタリになる") ? "打った石がアタリになっている点にも注意しましょう。" : ""}`;
    }
    this.say(teacher, text, { grade, moveIndex: idx });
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
    this.summary = summarize(this.reviews, total);
    if (this.agentActive) {
      const size = this.room.snapshot().size;
      const res = this.room.snapshot().result;
      const resText = !res ? "" : res.reason === "resign" ? `${res.winner === BLACK ? "黒" : "白"}の中押し勝ち` : `黒${res.black} 白${res.white}+コミ${res.komi} で${res.winner === BLACK ? "黒" : "白"}の勝ち`;
      const ms = targets.map((r) => `- ${r.moveIndex + 1}手目 ${toCoord(size, r.point)}(${GRADE_LABEL[r.grade]}、勝率-${pct(r.loss)})→ 最善 ${toCoord(size, r.best)}: ${r.detail ?? ""}`);
      this.toAgent(
        "game_end",
        `終局しました: ${resText}(${total}手)。ここからは座標を使って反省会をしてかまいません。\nKataGo による総評: ${this.summary}\n` +
          `生徒の手で損が大きかったもの:\n${ms.join("\n") || "(大きな悪手はありませんでした)"}\n生徒の手は全部で${this.reviews.length}手。`,
      );
      this.sendSituation();
      return;
    }
    this.say(1, `総評: ${this.summary}`);
    const worst = targets.filter((r) => r.grade === "dubious" || r.grade === "bad")[0];
    if (worst) this.say(0, `いちばん惜しかったのは${worst.moveIndex + 1}手目です。${worst.detail ?? ""}`, { moveIndex: worst.moveIndex, grade: worst.grade });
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
const pct = (v: number) => `${Math.round(v * 100)}%`;
const seatName = (seat: number) => (seat === STUDENT_SEAT ? "生徒(黒1)" : TEACHER_SEATS.includes(seat) ? `${TEACHER_NAMES[TEACHER_SEATS.indexOf(seat)]}(黒${seat + 1})` : `相手CPU(白${seat - 2})`);
