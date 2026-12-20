// 教育モード: あなた(黒1) + 先生2人(黒2・黒3) 対 CPU3人。ブラウザだけで動く。
// 先生は KataGo のネットで局面を読み、ヒントのピン・一手ごとの講評・自分の手の説明をする。
import { BLACK, Game } from "../shared/game.js";
import { cpuMove } from "../shared/cpu.js";
import { search, type Evaluator, type SearchResult } from "../shared/nn.js";
import { describeMove, gradeMove, placeName, type Grade } from "../shared/coach.js";
import { Room } from "../shared/room.js";
import type { ServerMsg } from "../shared/protocol.js";
import { AI_LEVELS, loadEvaluator } from "./nn-cpu.js";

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
  /** 発言した先生(TEACHER_NAMES の添字)。-1 はシステム */
  teacher: number;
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
}

export interface Mark {
  point: number;
  label: string;
  kind: "best" | "played";
}

type Analysis = SearchResult;

export class LearnSession {
  readonly room: Room;
  messages: CoachMsg[] = [];
  reviews: ReviewEntry[] = [];
  /** 対局中の盤に出す印(直前のあなたの手に対する「こっちが良かった」) */
  marks: Mark[] = [];
  autoHint = false;
  oppLevel: OppLevel = "easy";
  aiState: "loading" | "ready" | "none" = "loading";
  /** 解析中か(先生が考え中の表示用) */
  thinking = false;
  onUpdate: () => void = () => {};

  private nextId = 1;
  private cache = new Map<string, Promise<Analysis | null>>();
  private teacherEval: Evaluator | null = null;
  /** 先生が打つときの説明。実際に石が置かれたときに出す */
  private pendingTeacherMsg = new Map<number, { teacher: number; text: string }>();
  private hintedAt = new Set<number>();
  private hintShownAt = -1;
  private gameNo = 0;
  private reviewTurn = 0;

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
    this.marks = [];
    this.cache.clear();
    this.pendingTeacherMsg.clear();
    this.hintedAt.clear();
    this.hintShownAt = -1;
    this.say(0, "よろしくお願いします。あなたが黒1、私たち2人が黒2・黒3を打ちます。");
    this.say(1, "迷ったら「先生に聞く」を押してください。打った手には一言ずつ感想を言いますね。ピンを立ててくれたら、私たちの番で参考にします。");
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

  /** 「先生に聞く」: 先生がおすすめの場所にピンを立てる */
  async hint() {
    const before = this.room.gameClone();
    const moveCount = before.moves.length;
    if (this.room.turnSeat() !== STUDENT_SEAT) return;
    if (!this.teacherEval) return this.say(-1, "AIが使えないので、ヒントは出せません。");
    this.hintedAt.add(moveCount);
    this.hintShownAt = moveCount;
    const a = await this.analyze(before);
    // 待っている間に打たれていたら出さない
    if (!a || this.room.gameClone().moves.length !== moveCount) return;
    const [first, second] = a.candidates;
    if (!first) return;
    if (first.move === null) {
      this.say(0, "もう打つ所はなさそうです。パスして終局しましょう。");
      return;
    }
    this.room.cpuPin(TEACHER_SEATS[0], first.move);
    this.say(0, `${placeName(before.size, first.move)}の「森」のピンがおすすめです。${join(describeMove(before, first.move))}。`);
    const bw = LearnSession.bestWin(a);
    if (second && second.move !== null && second.visits >= first.visits / 4 && second.winrate !== null && bw - second.winrate < 0.06) {
      this.room.cpuPin(TEACHER_SEATS[1], second.move);
      this.say(1, `「林」のピンも良い手です。${join(describeMove(before, second.move))}。`);
    } else {
      this.say(1, `ここは森先生の所が一番大事そうです。`);
    }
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
        text = `ピンの所、いい提案です! そこに打ちます。${join(describeMove(game, move))}。`;
      } else {
        text =
          best === null
            ? "ピンありがとう。でも、もう打つ所は無いのでパスします。"
            : `ピンの所も考えましたが、今は${placeName(game.size, best)}の方が大事です。${join(describeMove(game, best))}。`;
      }
    } else {
      text = best === null ? "打つ所が無いのでパスします。" : `${placeName(game.size, best)}に打ちます。${join(describeMove(game, best))}。`;
    }
    this.pendingTeacherMsg.set(game.moves.length, { teacher, text });
    return move;
  }

  // ---- 講評 ----

  private onMove(before: Game, seat: number, point: number | null) {
    const idx = before.moves.length;
    if (TEACHER_SEATS.includes(seat)) {
      this.marks = [];
      const m = this.pendingTeacherMsg.get(idx);
      this.pendingTeacherMsg.delete(idx);
      if (m) this.say(m.teacher, m.text, { moveIndex: idx });
      return;
    }
    if (seat !== STUDENT_SEAT) return;
    this.marks = [];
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
    const where = best === null ? "パス" : `${placeName(before.size, best)}の◎`;
    const pass = point === null;
    let text: string;
    switch (grade) {
      case "best":
        text = pass ? "パスで正解です。" : `ぴったりです! 先生も同じ所を考えていました。${join(reasons)}。`;
        break;
      case "good":
        text = `いい手です。${pass ? "" : join(reasons) + "。"}`;
        break;
      case "ok":
        text = `まずまずです。${where}も考えてみてください(${join(bestReasons)})。`;
        break;
      case "dubious":
        text = `少し疑問です。${where}の方が良かったかもしれません。${join(bestReasons)}。`;
        break;
      default:
        text = `ここは${where}が大事でした。${join(bestReasons)}。${reasons.includes("ただし打った石がアタリになる") ? "打った石がアタリになっている点にも注意しましょう。" : ""}`;
    }
    if (grade !== "best" && grade !== "good" && best !== null) {
      // 次の手が打たれるまで、盤に「こっちが良かった」印を出す
      if (this.room.gameClone().moves.length <= idx + 2) this.marks = [{ point: best, label: "◎", kind: "best" }];
    }
    this.say(teacher, text, { grade, moveIndex: idx });
  }

  private async finishReview() {
    const gameNo = this.gameNo;
    // 終局直前の講評がまだ読み中なら少し待つ
    await Promise.all(this.cache.values());
    await new Promise((r) => setTimeout(r, 50));
    if (gameNo !== this.gameNo || this.reviews.length === 0) return;
    const count = (g: Grade) => this.reviews.filter((r) => r.grade === g).length;
    const good = count("best") + count("good");
    const worst = this.reviews.filter((r) => r.grade === "dubious" || r.grade === "bad").sort((a, b) => b.loss - a.loss)[0];
    this.say(0, `おつかれさまでした。あなたの${this.reviews.length}手のうち、${good}手が最善か好手でした。`);
    if (worst) this.say(1, `いちばん惜しかったのは${worst.moveIndex + 1}手目です。下の振り返りから盤面を見直してみましょう。`, { moveIndex: worst.moveIndex });
    else this.say(1, "大きなミスはありませんでした。すばらしい!");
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
