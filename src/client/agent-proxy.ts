// 友達部屋(オンライン)で、エージェントを空席に座らせる。
// サーバーには手を加えず、招いた人のブラウザがエージェントの代わりにもう1本 WebSocket でつなぎ、
// その席の番が来たら KataGo で読んでエージェントに選んでもらい、手を送る。
import { BLACK, Game, WHITE } from "../shared/game.js";
import type { RoomView, ServerMsg } from "../shared/protocol.js";
import { MOVE_SECONDS } from "../shared/protocol.js";
import { AGENT_MOVE_WAIT_MS, CLOSE_IDLE, CLOSE_REPLACED, toCoord } from "../shared/agent.js";
import type { AgentSeats } from "./agent-seats.js";
import { AI_LEVELS, loadEvaluator } from "./nn-cpu.js";
import { WS_ORIGIN } from "./config.js";
import { cpuMove } from "../shared/cpu.js";

export const AGENT_PLAYER_NAME = "AIエージェント";

/** 部屋の表示から、読みに使う局面を作る(手順は分からないので、盤と手数だけ合わせる) */
export function gameFromView(v: RoomView): Game {
  const g = new Game(v.size);
  g.board = v.board.slice();
  g.toPlay = v.moveCount % 2 === 0 ? BLACK : WHITE;
  g.captures = { 1: v.captures.black, 2: v.captures.white };
  g.moves = Array.from({ length: v.moveCount }, (_, i) => ({ color: i % 2 === 0 ? BLACK : WHITE, point: null, captured: [] }));
  if (v.lastMove && g.moves.length) g.moves[g.moves.length - 1] = { color: v.lastMove.color, point: v.lastMove.point, captured: [] };
  return g;
}

/** 席の呼び名(黒2 など) */
export const seatTag = (v: RoomView, seat: number) => `${v.seats[seat].color === BLACK ? "黒" : "白"}${v.seats[seat].index + 1}`;

export class AgentProxy {
  private ws: WebSocket | null = null;
  private view: RoomView | null = null;
  private thinkingAt = -1;
  private closed = false;
  private retry = 0;
  private token = "";
  onGone: () => void = () => {};

  constructor(
    readonly code: string,
    readonly seat: number,
    private agent: AgentSeats,
  ) {
    this.connect();
  }

  private connect() {
    const ws = new WebSocket(`${WS_ORIGIN}/api/rooms/${this.code}/ws?name=${encodeURIComponent(AGENT_PLAYER_NAME)}&token=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ t: "hello", name: AGENT_PLAYER_NAME }));
      if (!this.view || this.view.status === "waiting") ws.send(JSON.stringify({ t: "sit", seat: this.seat }));
    };
    ws.onmessage = (e) => {
      let m: ServerMsg | { t: "session"; token: string };
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.t === "session") this.token = m.token;
      if (m.t === "state") this.onState(m.room);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws || this.closed) return;
      this.ws = null;
      // 放置で切られたら、つなぎ直さない(部屋を起こし続けないように)
      if (this.retry > 5 || e.code === CLOSE_IDLE || e.code === CLOSE_REPLACED) return this.onGone();
      setTimeout(() => !this.closed && this.connect(), Math.min(10_000, 1000 * 2 ** this.retry++));
    };
  }

  private onState(v: RoomView) {
    this.view = v;
    // 待機中に席を取られた・立たされたら、この代理はおしまい
    if (v.status === "waiting" && v.you.seat !== this.seat && v.seats[this.seat].kind === "human" && v.seats[this.seat].name !== AGENT_PLAYER_NAME) {
      this.close();
      return this.onGone();
    }
    if (v.status !== "playing" || v.turnSeat !== this.seat || v.you.seat !== this.seat) return;
    if (this.thinkingAt === v.moveCount) return;
    this.thinkingAt = v.moveCount;
    void this.think(v);
  }

  private async think(v: RoomView) {
    const game = gameFromView(v);
    const left = v.deadline ? v.deadline - v.serverNow : MOVE_SECONDS * 1000;
    // 送るまでの余裕を見て、持ち時間より5秒早く決める
    const waitMs = Math.min(AGENT_MOVE_WAIT_MS, left - 5000);
    const mine = v.seats[this.seat].color;
    const pins = v.pins.map((p) => ({ point: toCoord(v.size, p.point), by: p.by }));
    const allies = v.seats.map((s, seat) => ({ seat, name: s.name, color: s.color, you: seat === this.seat })).filter((s) => s.color === mine);
    let point: number | null | undefined;
    try {
      const ev = await loadEvaluator(AI_LEVELS.b10.model!);
      const r = await this.agent.pick(game, ev, { k: "seat", seat: this.seat, allies, foes: [] }, {
        waitMs,
        // 届くのが遅れても、持ち時間の5秒前を超えては待たない
        maxWaitMs: left - 5000,
        pins,
        who: seatTag(v, this.seat),
      });
      if (r) point = r.move;
    } catch {}
    if (point === undefined) point = cpuMove(game);
    // 考えている間に手番が変わっていたら(時間切れなど)送らない
    if (this.view?.turnSeat !== this.seat || this.view.moveCount !== v.moveCount) return;
    this.ws?.send(JSON.stringify(point === null ? { t: "pass" } : { t: "move", point }));
  }

  close() {
    this.closed = true;
    try {
      this.ws?.send(JSON.stringify({ t: "stand" }));
    } catch {}
    this.ws?.close();
    this.ws = null;
  }
}
