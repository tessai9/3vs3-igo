// クライアント⇔サーバーのメッセージ定義
import type { Cell, Color } from "./game.js";

export const TEAM_SIZE = 3;
export const MOVE_SECONDS = 30;

export interface SeatView {
  color: Color;
  index: number; // チーム内の順番 0..2
  name: string;
  kind: "human" | "cpu";
  online: boolean;
}

export interface Pin {
  point: number;
  by: string;
}

export interface RoomView {
  roomId: string;
  status: "waiting" | "playing" | "ended";
  size: number;
  board: Cell[];
  seats: SeatView[]; // 黒0,黒1,黒2,白0,白1,白2
  /** 次に打つ席 (seats の添字) */
  turnSeat: number;
  /** 秒読みの締切(サーバー時刻ms) */
  deadline: number | null;
  serverNow: number;
  lastMove: { point: number | null; color: Color; seat: number } | null;
  moveCount: number;
  captures: { black: number; white: number };
  /** 自分のチームのピンだけが届く */
  pins: Pin[];
  you: { name: string; seat: number | null };
  result: null | {
    black: number;
    white: number;
    komi: number;
    winner: Color;
    ownership: Cell[];
    reason: "pass" | "resign";
  };
  /** 投了に味方の賛成が要る部屋(クイックマッチ)で、自分のチームの賛成の数。それ以外は null */
  resign: null | { votes: number; needed: number; mine: boolean };
  log: string[];
  /** 終局後だけ全手順が入る(棋譜の保存用、パスは null)。対局中は空 */
  moves?: (number | null)[];
}

export type ClientMsg =
  | { t: "hello"; name: string }
  | { t: "sit"; seat: number }
  | { t: "stand" }
  | { t: "start"; size: number }
  | { t: "move"; point: number }
  | { t: "pass" }
  /** 投了する。味方の賛成が要る部屋では、賛成する・取り消すの切り替え */
  | { t: "resign" }
  | { t: "pin"; point: number }
  | { t: "reset" };

export type ServerMsg = { t: "state"; room: RoomView } | { t: "error"; message: string };
