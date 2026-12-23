// 外部のAIエージェント(Claude Code など)を教育モードの先生にするための、共通の決まりごと。
// ブラウザ(教育モード) ⇔ Workers の中継(TeacherLinkDO) ⇔ エージェント(MCP) の3者で使う。
//
// 分担: 打つ手の強さは KataGo が持つ。エージェントは KataGo の候補手から方針に合う手を選び、
// 生徒への講評・方針・質問への答えを言葉にする。対局中は座標をチャットに出さない(反省会で出す)。
import type { Analysis, GameEvent, Situation, TurnInfo } from "./agent-events.js";
import type { Cell } from "./game.js";

/** 先生の番で、エージェントの返事を待つ上限。これを過ぎたら KataGo の最善手で打つ */
export const AGENT_MOVE_WAIT_MS = 25_000;
/** your_turn がエージェントに届いてから、最低これだけは待つ(通信が切れて届くのが遅れた分を取り戻す) */
export const AGENT_AFTER_DELIVERY_MS = 20_000;
/** 届くのが遅れたときに延ばせる上限(最初の待ち AGENT_MOVE_WAIT_MS に足す分) */
export const AGENT_EXTEND_MAX_MS = 20_000;
/** 最後の MCP 呼び出しからこの時間を過ぎたら、エージェントはいないものとみなす */
export const AGENT_IDLE_MS = 90_000;
/** エージェントの1発言の最大文字数 */
export const AGENT_SAY_MAX = 300;

// ---- 参加コード(スマホのエージェントに伝える短いコード) ----

/** 紛らわしい文字(I L O 0 1)を除いた31文字 × 8桁。表示は ABCD-EFGH */
export const JOIN_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const isJoinCode = (s: string) => /^[A-HJKMNP-Z2-9]{8}$/.test(s);
/** 入力のゆれ(小文字・ハイフン・空白)をならす */
export const normalizeJoinCode = (s: string) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatJoinCode = (s: string) => (isJoinCode(s) ? `${s.slice(0, 4)}-${s.slice(4)}` : s);

// ---- 座標(列は I を飛ばした A〜T、行は下から 1〜) ----

const COLS = "ABCDEFGHJKLMNOPQRST";

export function toCoord(size: number, point: number | null): string {
  if (point === null) return "pass";
  const x = point % size;
  const y = Math.floor(point / size);
  return `${COLS[x]}${size - y}`;
}

/** "D4" / "pass" を点に直す。読めなければ undefined、パスは null */
export function parseCoord(size: number, s: string): number | null | undefined {
  const t = s.trim().toUpperCase();
  if (t === "PASS" || t === "パス") return null;
  const m = t.match(/^([A-HJ-T])(\d{1,2})$/);
  if (!m) return undefined;
  const x = COLS.indexOf(m[1]);
  const row = Number(m[2]);
  if (x < 0 || x >= size || row < 1 || row > size) return undefined;
  return (size - row) * size + x;
}

const KANJI = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
/** 1〜19 を漢数字にする */
const kanjiNumber = (n: number) => (n >= 10 ? "十" : "") + KANJI[n % 10];

/** 点を日本の棋譜の読み方にする(左から数えた列 の 上から数えた行。9路の C5 は「三の五」) */
export function kanjiPoint(size: number, point: number): string {
  return `${kanjiNumber((point % size) + 1)}の${kanjiNumber(Math.floor(point / size) + 1)}`;
}

/** 文の中の D4 のような座標を「四の六」に直す(エージェントは D4 で話し、画面には漢数字で出す)。盤に無い座標は触らない */
export function kanjiCoords(size: number, text: string): string {
  return text.replace(/(?<![A-Za-z0-9])[A-HJ-T](?:1[0-9]|[1-9])(?![0-9A-Za-z])/g, (m) => {
    const p = parseCoord(size, m);
    return p === undefined || p === null ? m : kanjiPoint(size, p);
  });
}

/** 盤を文字で表す(X=黒 O=白 .=空き、最後の手は ( ) で囲む) */
export function boardText(game: { size: number; board: Cell[]; moves: { point: number | null }[] }): string {
  const n = game.size;
  const last = game.moves.at(-1)?.point ?? -1;
  const head = "  " + [...COLS.slice(0, n)].map((c) => " " + c).join("");
  const rows: string[] = [head];
  for (let y = 0; y < n; y++) {
    // 各マスの前の1文字は区切り。最後の手だけ ( ) で囲む
    const sep = Array.from({ length: n + 1 }, () => " ");
    const cells: string[] = [];
    for (let x = 0; x < n; x++) {
      const p = y * n + x;
      cells.push(game.board[p] === 1 ? "X" : game.board[p] === 2 ? "O" : ".");
      if (p === last) {
        sep[x] = "(";
        sep[x + 1] = ")";
      }
    }
    let line = String(n - y).padStart(2);
    for (let x = 0; x < n; x++) line += sep[x] + cells[x];
    rows.push((line + sep[n]).trimEnd());
  }
  rows.push(head);
  return rows.join("\n");
}

/** 対局中のチャットから座標らしいものを消す(場所は反省会で見せる約束のため) */
export function stripCoords(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9])[A-HJ-Ta-hj-t](?:1[0-9]|[1-9])(?![0-9A-Za-z])/g, "ここ")
    .replace(/(?<![0-9])\d{1,2}\s*[-－の]\s*\d{1,2}(?![0-9])/g, "ここ")
    // 「三の五」「3の五」。「唯一の一手」「第一の三子」のような数え方は座標ではない
    .replace(/(?<![0-9一二三四五六七八九十第唯])(?:\d{1,2}|十?[一二三四五六七八九]|十)の(?:十[一二三四五六七八九]?|[一二三四五六七八九])(?![一二三四五六七八九十手子目つ団番段度路線本局回])/g, "ここ");
}

// ---- 中継とブラウザのあいだのメッセージ ----

/** 先生の番に、エージェントへ渡す候補手 */
export interface AgentCandidate {
  move: string;
  /** 打った後の黒チームの勝率(0〜1) */
  winrate: number;
  /** 狙いの言葉(coach.ts の describeMove) */
  why?: string[];
}

/** 中継がブラウザを切るときの WebSocket の終了コード */
export const CLOSE_REPLACED = 4000;
/** しばらく操作が無いので切った(部屋・中継とも)。利用者が戻ってくるまで、つなぎ直さない */
export const CLOSE_IDLE = 4001;
/** エージェントがずっと来ないので切った */
export const CLOSE_NO_AGENT = 4002;
/** 参加コードが作り直されて無効になった */
export const CLOSE_REVOKED = 4003;

/** ブラウザ → 中継。文は送らず項目だけを送る(文は中継が agent-events.ts で組み立てる) */
export type HostMsg =
  | { t: "event"; ev: GameEvent }
  /** 先生の番。req で答えを対応づける */
  | { t: "turn"; req: number; teacher: number; turn: TurnInfo; candidates: AgentCandidate[] }
  /** 今の局面(エージェントが get_situation で読む) */
  | { t: "situation"; s: Situation }
  /** 待ちきれず KataGo で打った(この番への play_move は「期限切れ」と答える) */
  | { t: "turn_expired"; req: number }
  /** analyze の答え(KataGo の読みの項目。文は中継が agent-events.ts の analysisText で組み立てる) */
  | { t: "analysis"; req: number; a: Analysis };

/** 中継 → ブラウザ */
export type LinkMsg =
  | { t: "agent"; active: boolean; name?: string }
  /** エージェントが MCP を呼んだ(最終応答の時刻を画面に出すため。数秒に1回まで) */
  | { t: "seen" }
  | { t: "say"; teacher: number; text: string }
  | { t: "play"; req: number; move: string; comment?: string }
  /** your_turn がエージェントに初めて渡った(ブラウザはここから期限を数え直せる) */
  | { t: "delivered"; req: number }
  /** エージェントが KataGo に聞きたい(今の局面から moves を打った局面を読む) */
  | { t: "analyze"; req: number; moves: string[] };
