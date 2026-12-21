// 棋譜を SGF (FF[4]) にする。クライアントだけで作り、サーバーには何も保存しない。
import type { RoomView, SeatView } from "./protocol.js";

export interface SgfInput {
  size: number;
  komi: number;
  /** 着手の座標(パスは null)。黒から交互 */
  moves: (number | null)[];
  seats: SeatView[];
  result: RoomView["result"];
  /** 対局日(省略時は今日) */
  date?: Date;
}

/** SGF のテキスト値のエスケープ(] と \ ) */
const esc = (s: string) => s.replace(/[\\\]]/g, (c) => `\\${c}`);

const coord = (point: number | null, size: number) => {
  if (point === null) return "";
  const a = "abcdefghijklmnopqrs";
  return a[point % size] + a[Math.floor(point / size)];
};

/** moveIndex 手目を打つ席(黒1→白1→黒2→白2→黒3→白3 の順) */
export const seatOfMove = (moveIndex: number) => (moveIndex % 2 === 0 ? 0 : 3) + (Math.floor(moveIndex / 2) % 3);

const teamName = (seats: SeatView[], color: 1 | 2) =>
  seats
    .filter((s) => s.color === color)
    .map((s) => s.name)
    .join("・");

/** 結果を SGF の RE 形式に(例: B+R, W+3) */
export function sgfResult(result: RoomView["result"]): string | null {
  if (!result) return null;
  const w = result.winner === 1 ? "B" : "W";
  if (result.reason === "resign") return `${w}+R`;
  const diff = Math.abs(result.black - (result.white + result.komi));
  return diff === 0 ? "0" : `${w}+${diff}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function toSgf(input: SgfInput): string {
  const { size, komi, moves, seats } = input;
  const d = input.date ?? new Date();
  const props: [string, string][] = [
    ["GM", "1"],
    ["FF", "4"],
    ["CA", "UTF-8"],
    ["AP", "go3v3"],
    ["SZ", String(size)],
    ["KM", String(komi)],
    ["RU", "Chinese"],
    ["DT", `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`],
    ["GN", "3vs3 リレー碁"],
    ["PB", teamName(seats, 1)],
    ["PW", teamName(seats, 2)],
  ];
  const re = sgfResult(input.result);
  if (re) props.push(["RE", re]);
  const order = [0, 3, 1, 4, 2, 5].filter((i) => seats[i]);
  props.push(["GC", `打つ順: ${order.map((i) => label(seats[i])).join(" → ")}`]);

  let sgf = "(;" + props.map(([k, v]) => `${k}[${esc(v)}]`).join("");
  moves.forEach((p, i) => {
    const s = seats[seatOfMove(i)];
    sgf += `\n;${i % 2 === 0 ? "B" : "W"}[${coord(p, size)}]`;
    if (s) sgf += `C[${esc(label(s))}]`;
  });
  return sgf + ")\n";
}

const label = (s: SeatView) => `${s.color === 1 ? "黒" : "白"}${s.index + 1} ${s.name}`;

/** ダウンロード用のファイル名 */
export function sgfFileName(date = new Date()): string {
  return `go3v3-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}.sgf`;
}
