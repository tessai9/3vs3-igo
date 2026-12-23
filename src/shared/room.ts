// 1つの対局部屋。通信手段には依存せず、send 関数を受け取るだけにしてある。
import { BLACK, WHITE, Game, type Cell, type Color } from "./game.js";
import { cpuMove } from "./cpu.js";
import { cleanName } from "./names.js";
import { MOVE_SECONDS, TEAM_SIZE, type ClientMsg, type Pin, type RoomView, type ServerMsg } from "./protocol.js";

interface Player {
  id: string;
  /** 再接続で同じ席に戻るための合言葉(サーバーが発行した token)。無ければ名前で戻す */
  key: string | null;
  name: string;
  seat: number | null;
  send: (m: ServerMsg) => void;
}

interface Seat {
  playerId: string | null;
  name: string;
  /** 座った人の key。対局中に切断した席に戻れるのは同じ key の人だけ */
  key: string | null;
  /** 切断した時刻(つながっていれば null) */
  leftAt: number | null;
}

/** 切断した味方も、この時間は投了の賛成に必要な人数に数える(一瞬の切断のすきに1人で投了できないように) */
export const RESIGN_GRACE_MS = 60_000;

/** 部屋の状態を保存・復元するための形(ピンと秒読みは保存しない) */
export interface RoomSnapshot {
  v: 1;
  size: number;
  /** null はパス */
  moves: (number | null)[];
  status: RoomView["status"];
  result: RoomView["result"];
  log: string[];
  seats: { name: string; key: string | null }[];
}

/** 空席のCPU。null はパス。非同期でもよい(ブラウザのAIなど)。seat はどの席の代わりに打つか */
export type CpuPlayer = (game: Game, seat: number) => number | null | Promise<number | null>;

export interface RoomOptions {
  /** 一手の持ち時間。0 なら無制限(教育モード) */
  moveSeconds?: number;
  /** CPUが打つまでの最低待ち時間 */
  cpuDelayMs?: number;
  cpu?: CpuPlayer;
  /** 盤面・席・状態が変わるたびに呼ばれる(保存用) */
  onChange?: () => void;
  /** CPU席に出す名前(席の添字ごと。教育モードの「先生」など)。無ければ "CPU" */
  cpuNames?: (string | undefined)[];
  /** 打ち手が決まった直後に呼ばれる(打つ前の局面・席・手)。教育モードの講評用 */
  onMove?: (before: Game, seat: number, point: number | null) => void;
  /** 相手チームが打ってもピンを消さない(教育モード: 相手の番に立てたピンを先生が見られるように) */
  keepPinsOnOpponentMove?: boolean;
  /** 投了に、味方の人(CPU は除く)の過半数の賛成が要る(知らない人どうしのクイックマッチ用) */
  resignVote?: boolean;
}

const SEAT_COUNT = TEAM_SIZE * 2;
const emptySeat = (): Seat => ({ playerId: null, name: "", key: null, leftAt: null });
const seatColor = (seat: number): Color => (seat < TEAM_SIZE ? BLACK : WHITE);
const colorName = (c: Color) => (c === BLACK ? "黒" : "白");

export class Room {
  readonly id: string;
  private players = new Map<string, Player>();
  private seats: Seat[] = Array.from({ length: SEAT_COUNT }, () => emptySeat());
  private game = new Game(9);
  private status: RoomView["status"] = "waiting";
  private deadline: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cpuTimer: ReturnType<typeof setTimeout> | null = null;
  private pins: Record<Color, Map<string, Pin>> = { 1: new Map(), 2: new Map() };
  private result: RoomView["result"] = null;
  private log: string[] = [];
  private readonly moveMs: number;
  private readonly cpuDelayMs: number;
  private readonly cpu: CpuPlayer;
  private readonly onChange: (() => void) | undefined;
  private readonly cpuNames: (string | undefined)[];
  private readonly onMove: RoomOptions["onMove"];
  private readonly keepPins: boolean;
  private readonly resignVote: boolean;
  /** 投了に賛成している席 */
  private resignVotes = new Set<number>();

  constructor(id: string, opts: RoomOptions = {}) {
    this.id = id;
    this.moveMs = (opts.moveSeconds ?? MOVE_SECONDS) * 1000;
    this.cpuDelayMs = opts.cpuDelayMs ?? 700;
    this.cpu = opts.cpu ?? ((g) => cpuMove(g));
    this.onChange = opts.onChange;
    this.cpuNames = opts.cpuNames ?? [];
    this.onMove = opts.onMove;
    this.keepPins = !!opts.keepPinsOnOpponentMove;
    this.resignVote = !!opts.resignVote;
  }

  /** 今の局面のコピー(教育モードの解析用) */
  gameClone(): Game {
    return this.game.clone();
  }

  /** そのチームに今立っているピン */
  teamPins(color: Color): Pin[] {
    return [...this.pins[color].values()];
  }


  get playerCount() {
    return this.players.size;
  }

  /** 何手目かから、打つ席を決める(黒1→白1→黒2→白2→黒3→白3→…) */
  turnSeat(moveIndex = this.game.moves.length): number {
    const color: Color = moveIndex % 2 === 0 ? BLACK : WHITE;
    const order = Math.floor(moveIndex / 2) % TEAM_SIZE;
    return (color === BLACK ? 0 : TEAM_SIZE) + order;
  }

  join(id: string, send: (m: ServerMsg) => void, key: string | null = null) {
    this.players.set(id, { id, key, name: "ゲスト", seat: null, send });
  }

  leave(id: string) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    if (p.seat !== null) {
      const seat = this.seats[p.seat];
      seat.playerId = null;
      seat.leftAt = Date.now();
      this.resignVotes.delete(p.seat);
      if (this.status === "waiting") this.seats[p.seat] = emptySeat();
      else this.addLog(`${seat.name} さんが切断しました(CPUが代打ちします)`);
    }
    this.afterChange();
  }

  handle(id: string, msg: ClientMsg) {
    const p = this.players.get(id);
    if (!p) return;
    const err = (message: string) => p.send({ t: "error", message });

    switch (msg.t) {
      case "hello": {
        p.name = cleanName(msg.name);
        // 対局中に切断した人が戻ってきたら席に戻す。key があれば key で、無ければ(ローカル版)名前で照合する
        if (this.status !== "waiting" && p.seat === null) {
          const i = this.seats.findIndex((s) => s.playerId === null && !!s.name && (p.key ? s.key === p.key : s.key === null && s.name === p.name));
          if (i >= 0) {
            this.seats[i].playerId = id;
            this.seats[i].leftAt = null;
            p.seat = i;
            this.addLog(`${this.seats[i].name} さんが戻りました`);
          }
        }
        break;
      }
      case "sit": {
        if (this.status !== "waiting") return err("対局中は席を移れません");
        if (!(Number.isInteger(msg.seat) && msg.seat >= 0 && msg.seat < SEAT_COUNT)) return err("その席はありません");
        if (this.seats[msg.seat].playerId) return err("その席は埋まっています");
        this.vacate(p);
        this.seats[msg.seat] = { playerId: id, name: p.name, key: p.key, leftAt: null };
        p.seat = msg.seat;
        break;
      }
      case "stand": {
        if (this.status !== "waiting") return err("対局中は席を立てません");
        this.vacate(p);
        break;
      }
      case "start": {
        if (this.status === "playing") return err("すでに対局中です");
        if (p.seat === null) return err("席に座ってから開始してください");
        this.startGame(msg.size === 13 ? 13 : 9);
        break;
      }
      case "move":
      case "pass": {
        if (this.status !== "playing") return err("対局中ではありません");
        if (p.seat !== this.turnSeat()) return err("あなたの手番ではありません");
        if (msg.t === "pass") this.doPass(p.seat, false);
        else {
          if (!this.onBoard(msg.point)) return err("盤の外です");
          const r = this.doMove(p.seat, msg.point);
          if (r) return err(r);
        }
        break;
      }
      case "resign": {
        if (this.status !== "playing" || p.seat === null) return;
        const c = seatColor(p.seat);
        if (this.resignVote) {
          // もう一度押したら取り消し。賛成が過半数になったときだけ投了する
          if (!this.resignVotes.delete(p.seat)) this.resignVotes.add(p.seat);
          const { votes, needed } = this.resignState(c);
          if (votes < needed) break;
        }
        this.addLog(`${p.name} さんが投了しました`);
        this.finish("resign", c === BLACK ? WHITE : BLACK);
        break;
      }
      case "pin": {
        if (p.seat === null) return err("席に座るとピンを置けます");
        if (this.status !== "playing" || !this.onBoard(msg.point)) return;
        const team = this.pins[seatColor(p.seat)];
        const mine = team.get(id);
        if (mine && mine.point === msg.point) team.delete(id);
        else team.set(id, { point: msg.point, by: p.name });
        break;
      }
      case "reset": {
        // 対局中に、観戦者や負けそうな人が盤を消せないようにする
        if (this.status !== "ended") return err("対局が終わってからリセットできます");
        // 席の人が全員いなくなっていたら、残った人が次の対局を始められるようにする
        if (p.seat === null && this.seats.some((s) => s.playerId)) return err("リセットできるのは席に座っている人だけです");
        this.stopTimers();
        this.status = "waiting";
        this.result = null;
        this.deadline = null;
        this.game = new Game(this.game.size);
        this.clearPins();
        // 切断済みの席は空ける
        this.seats = this.seats.map((s) => (s.playerId ? s : emptySeat()));
        this.addLog(`${p.name} さんが部屋をリセットしました`);
        break;
      }
    }
    this.afterChange();
  }

  private onBoard(point: unknown): point is number {
    return Number.isInteger(point) && (point as number) >= 0 && (point as number) < this.game.board.length;
  }

  /** そのチームの、投了の賛成の数と必要な数(人の過半数。CPU と、切断してしばらくたった人は数えない) */
  private resignState(color: Color): { votes: number; needed: number } {
    const base = color === BLACK ? 0 : TEAM_SIZE;
    let votes = 0;
    let humans = 0;
    for (let i = base; i < base + TEAM_SIZE; i++) {
      const s = this.seats[i];
      if (s.playerId || (s.name && s.leftAt !== null && Date.now() - s.leftAt < RESIGN_GRACE_MS)) humans++;
      if (this.resignVotes.has(i)) votes++;
    }
    return { votes, needed: Math.floor(humans / 2) + 1 };
  }

  private vacate(p: Player) {
    if (p.seat !== null) this.seats[p.seat] = emptySeat();
    p.seat = null;
  }

  private startGame(size: number) {
    this.stopTimers();
    this.game = new Game(size);
    this.status = "playing";
    this.result = null;
    this.resignVotes.clear();
    this.clearPins();
    this.log = [];
    this.addLog(`${size}路で対局開始(コミ${this.game.komi}目、${this.moveMs > 0 ? `一手${this.moveMs / 1000}秒` : "時間無制限"})`);
  }

  private seatName(seat: number) {
    return this.seats[seat].name || this.cpuNames[seat] || `CPU`;
  }

  /** エラーがあれば文言を返す */
  private doMove(seat: number, point: number): string | null {
    const before = this.onMove ? this.game.clone() : null;
    const r = this.game.play(point);
    if (!r.ok) {
      return { occupied: "そこには石があります", suicide: "自殺手は打てません", ko: "コウなのですぐには取り返せません", out_of_range: "盤の外です", ended: "終局しています" }[r.reason];
    }
    this.clearPinsAfterMove(seat);
    if (before) this.onMove!(before, seat, point);
    if (r.move.captured.length) this.addLog(`${this.seatName(seat)}(${colorName(seatColor(seat))})が${r.move.captured.length}子取りました`);
    return null;
  }

  private doPass(seat: number, timeout: boolean) {
    const before = this.onMove ? this.game.clone() : null;
    this.game.pass();
    if (before) this.onMove!(before, seat, null);
    this.clearPinsAfterMove(seat);
    this.addLog(`${this.seatName(seat)}(${colorName(seatColor(seat))})が${timeout ? "時間切れで" : ""}パス`);
    if (this.game.ended) this.finish("pass");
  }

  /**
   * KataGo の所有の見込み(死活の判定込み)で数えて終局する。教育モードで、とことんヨセずに終わるため。
   * ownership は各点の持ち主(0 はどちらでもない)
   */
  finishByOwnership(ownership: Cell[], note: string) {
    if (this.status !== "playing") return;
    const black = ownership.filter((c) => c === BLACK).length;
    const white = ownership.filter((c) => c === WHITE).length;
    const komi = this.game.komi;
    this.game.ended = true;
    this.status = "ended";
    this.result = { black, white, komi, winner: black > white + komi ? BLACK : WHITE, ownership, reason: "pass" };
    this.addLog(`終局(${note}): 黒${black} / 白${white}+${komi} で${colorName(this.result.winner)}チームの勝ち`);
    this.stopTimers();
    this.deadline = null;
    this.afterChange();
  }

  private finish(reason: "pass" | "resign", winner?: Color) {
    const s = this.game.score();
    this.game.ended = true;
    this.status = "ended";
    this.result = { black: s.black, white: s.white, komi: s.komi, winner: winner ?? s.winner, ownership: s.ownership, reason };
    const w = colorName(this.result.winner);
    this.addLog(reason === "pass" ? `終局: 黒${s.black} / 白${s.white}+${s.komi} で${w}チームの勝ち` : `${w}チームの中押し勝ち`);
    this.stopTimers();
    this.deadline = null;
  }

  /** 状態が変わるたびに呼ぶ: タイマー・CPUを進めて全員に配信 */
  private afterChange() {
    if (this.status === "playing") {
      if (this.players.size > 0) this.scheduleTurn();
      else {
        // 誰も見ていない部屋でCPU同士が打ち続けないよう止めておく(誰かが戻ったら再開)
        this.stopTimers();
        this.lastScheduled = "";
        this.deadline = null;
      }
    }
    this.broadcast();
    this.onChange?.();
  }

  /** 保存用の状態。DO が入れ替わっても対局を続けられるようにする */
  snapshot(): RoomSnapshot {
    return {
      v: 1,
      size: this.game.size,
      moves: this.game.moves.map((m) => m.point),
      status: this.status,
      result: this.result,
      log: this.log.slice(),
      seats: this.seats.map((s) => ({ name: s.name, key: s.key })),
    };
  }

  /** snapshot() から復元する。誰も接続していない状態に戻るので、人の席は戻ってくるまでCPUが打つ */
  restore(snap: RoomSnapshot) {
    if (snap.v !== 1) return;
    this.stopTimers();
    const game = new Game(snap.size === 13 ? 13 : 9);
    for (const pt of snap.moves) {
      const r = pt === null ? game.pass() : game.play(pt);
      if (!r.ok) break;
    }
    this.game = game;
    this.status = snap.status;
    this.result = snap.result;
    if (snap.status === "ended") game.ended = true;
    this.log = snap.log.slice(-50);
    this.seats = Array.from({ length: SEAT_COUNT }, (_, i) => ({ playerId: null, name: snap.seats[i]?.name ?? "", key: snap.seats[i]?.key ?? null, leftAt: Date.now() }));
    // 待機中は席を空けておく(戻ってきた人が座り直す)
    if (this.status === "waiting") this.seats = this.seats.map(() => emptySeat());
    for (const p of this.players.values()) p.seat = null;
    this.clearPins();
    this.deadline = null;
    this.lastScheduled = "";
  }

  private lastScheduled = "";

  private scheduleTurn() {
    const moveIndex = this.game.moves.length;
    const seat = this.turnSeat();
    const human = !!this.seats[seat].playerId;
    // 同じ手番を二重に予約しない(打ち手が人⇔CPUで入れ替わったときは予約し直す)
    const key = `${moveIndex}:${human}`;
    if (this.lastScheduled === key) return;
    this.lastScheduled = key;
    this.stopTimers();
    if (human && this.moveMs <= 0) {
      this.deadline = null;
    } else if (human) {
      this.deadline = Date.now() + this.moveMs;
      this.timer = setTimeout(() => {
        if (this.status !== "playing" || this.game.moves.length !== moveIndex) return;
        this.doPass(seat, true);
        this.afterChange();
      }, this.moveMs);
    } else {
      this.deadline = null;
      const game = this.game;
      const stillMyTurn = () =>
        this.status === "playing" && this.game === game && game.moves.length === moveIndex && !this.seats[seat].playerId;
      // 考え始めるのはすぐ。打つのは最低 cpuDelayMs 待ってから(速すぎると人が追えないので)
      const started = Date.now();
      this.cpuTimer = setTimeout(async () => {
        if (!stillMyTurn()) return;
        let p: number | null;
        try {
          p = await this.cpu(game.clone(), seat);
        } catch {
          p = cpuMove(game);
        }
        const rest = this.cpuDelayMs - (Date.now() - started);
        if (rest > 0) await new Promise((r) => setTimeout(r, rest));
        // 考えている間に状況が変わっていたら捨てる
        if (!stillMyTurn()) return;
        if (p !== null && !game.tryPlay(p).ok) p = cpuMove(game);
        if (p === null) this.doPass(seat, false);
        else this.doMove(seat, p);
        this.afterChange();
      }, 0);
    }
  }

  private stopTimers() {
    if (this.timer) clearTimeout(this.timer);
    if (this.cpuTimer) clearTimeout(this.cpuTimer);
    this.timer = this.cpuTimer = null;
    if (this.status !== "playing") this.lastScheduled = "";
  }

  /** 部屋を閉じるときに呼ぶ */
  dispose() {
    this.status = "waiting";
    this.stopTimers();
  }

  private clearPinsAfterMove(seat: number) {
    if (this.keepPins) this.pins[seatColor(seat)].clear();
    else this.clearPins();
  }

  private clearPins() {
    this.pins[BLACK].clear();
    this.pins[WHITE].clear();
  }

  private addLog(s: string) {
    this.log.push(s);
    if (this.log.length > 50) this.log.shift();
  }

  view(forId: string): RoomView {
    const p = this.players.get(forId);
    const seat = p?.seat ?? null;
    const last = this.game.moves.at(-1);
    return {
      roomId: this.id,
      status: this.status,
      size: this.game.size,
      board: this.game.board.slice(),
      seats: this.seats.map((s, i) => ({
        color: seatColor(i),
        index: i % TEAM_SIZE,
        name: s.name || this.cpuNames[i] || "CPU",
        kind: s.name ? "human" : "cpu",
        online: !!s.playerId,
      })),
      turnSeat: this.turnSeat(),
      deadline: this.deadline,
      serverNow: Date.now(),
      lastMove: last ? { point: last.point, color: last.color, seat: this.turnSeat(this.game.moves.length - 1) } : null,
      moveCount: this.game.moves.length,
      captures: { black: this.game.captures[BLACK], white: this.game.captures[WHITE] },
      pins: seat === null ? [] : [...this.pins[seatColor(seat)].values()],
      you: { name: p?.name ?? "", seat },
      result: this.result,
      resign: this.resignVote && this.status === "playing" && seat !== null ? { ...this.resignState(seatColor(seat)), mine: this.resignVotes.has(seat) } : null,
      log: this.log.slice(-12),
      moves: this.status === "ended" ? this.game.moves.map((m) => m.point) : [],
    };
  }

  private broadcast() {
    for (const p of this.players.values()) p.send({ t: "state", room: this.view(p.id) });
  }
}
