// 遊んだあとの感想(星と短い文)。送る側と受け取る側で同じ型と検査を使う。
// だれでも送れる入口なので、受け取る側は parseFeedback を通ったものだけを保存する。

export const COMMENT_MAX = 500;
/** 送信の本文の上限(文字)。感想が全部エスケープされても収まる大きさ */
export const BODY_MAX = 4096;

export const FEEDBACK_MODES = {
  match: "クイックマッチ",
  friend: "友達と遊ぶ",
  cpu: "CPU対戦",
  learn: "先生と学ぶ",
  /** ロビーの「感想を送る」から。対局の情報は付かない */
  lobby: "アプリ全体",
} as const;
export type FeedbackMode = keyof typeof FEEDBACK_MODES;

const OUTCOMES = { win: "勝ち", lose: "負け" } as const;
const REASONS = { pass: "終局", resign: "投了" } as const;
const PLATFORMS = ["web", "android", "ios"] as const;

/** 感想と一緒に送る対局の情報。名前や部屋の番号は入れない */
export interface GameInfo {
  size: number;
  moves: number;
  outcome: keyof typeof OUTCOMES;
  reason: keyof typeof REASONS;
  /** エージェント(MCP)が参加していたか */
  agent: boolean;
}

export interface Feedback {
  mode: FeedbackMode;
  /** 星 1〜5 */
  rating: number;
  comment: string;
  game: GameInfo | null;
  platform: (typeof PLATFORMS)[number];
  /** ビルドしたコミット */
  build: string;
}

const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isKey = <T extends object>(o: T, k: unknown): k is keyof T => typeof k === "string" && Object.hasOwn(o, k);

/** 改行以外の制御文字と、文字の向きを変えて見た目をごまかす文字を取り除く */
const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();

/** 届いた JSON を検査する。知らない項目は捨て、形がおかしければ null */
export function parseFeedback(text: string): Feedback | null {
  if (text.length > BODY_MAX) return null;
  let v: any;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  if (!isKey(FEEDBACK_MODES, v.mode) || !isInt(v.rating, 1, 5)) return null;
  if (typeof v.comment !== "string" || v.comment.length > COMMENT_MAX) return null;
  if (!PLATFORMS.includes(v.platform) || typeof v.build !== "string" || !/^[\w.-]{1,20}$/.test(v.build)) return null;
  let game: GameInfo | null = null;
  if (v.game) {
    const g = v.game;
    if (!isInt(g.size, 5, 19) || !isInt(g.moves, 0, 9999) || typeof g.agent !== "boolean") return null;
    if (!isKey(OUTCOMES, g.outcome) || !isKey(REASONS, g.reason)) return null;
    game = { size: g.size, moves: g.moves, outcome: g.outcome, reason: g.reason, agent: g.agent };
  }
  return { mode: v.mode, rating: v.rating, comment: clean(v.comment), game, platform: v.platform, build: v.build };
}

/** CSV の1マス。= や + で始まる文は表計算ソフトが数式として実行してしまうので、' を付けてただの文にする */
function cell(v: string | number): string {
  const s = String(v);
  return `"${(/^\s*[=+\-@＝＋－＠]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
}

const jst = (at: number) => new Date(at + 9 * 3600_000).toISOString().slice(0, 19).replace("T", " ");

/** Excel でも文字化けしないように、先頭に BOM を付ける */
export function feedbackCsv(rows: (Feedback & { id: number; at: number })[]): string {
  const head = ["番号", "日時(日本時間)", "モード", "星", "感想", "路盤", "手数", "勝敗", "終わり方", "エージェント", "環境", "版"];
  const body = rows.map((r) => {
    const g = r.game;
    const game = g ? [g.size, g.moves, OUTCOMES[g.outcome], REASONS[g.reason], g.agent ? "あり" : "なし"] : ["", "", "", "", ""];
    return [r.id, jst(r.at), FEEDBACK_MODES[r.mode], r.rating, r.comment, ...game, r.platform, r.build];
  });
  return "\ufeff" + [head, ...body].map((r) => r.map(cell).join(",") + "\r\n").join("");
}
