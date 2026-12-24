import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMENT_MAX, feedbackCsv, parseFeedback, type Feedback } from "../src/shared/feedback.ts";

const ok: Feedback = {
  mode: "learn",
  rating: 4,
  comment: "楽しい",
  game: { size: 9, moves: 40, outcome: "win", reason: "pass", agent: false },
  platform: "web",
  build: "abc1234",
};
const parse = (o: object) => parseFeedback(JSON.stringify({ ...ok, ...o }));

test("正しい感想は通り、知らない項目は捨てる", () => {
  assert.deepEqual(parse({ name: "太郎", ip: "1.2.3.4" }), ok);
  assert.equal(parse({ mode: "lobby", game: null })?.game, null);
  assert.equal(parse({ comment: "" })?.comment, "");
  assert.ok(parse({ comment: "\n".repeat(COMMENT_MAX) }));
});

test("形のおかしい感想は断る", () => {
  for (const bad of [
    { rating: 0 }, { rating: 6 }, { rating: 4.5 }, { rating: "5" },
    { mode: "x" }, { mode: "toString" },
    { comment: 1 }, { comment: "あ".repeat(COMMENT_MAX + 1) },
    { platform: "pc" }, { build: "<b>" },
    { game: { ...ok.game, size: 1e9 } }, { game: { ...ok.game, outcome: "?" } }, { game: "x" },
  ])
    assert.equal(parse(bad), null, JSON.stringify(bad));
  assert.equal(parseFeedback("{"), null);
  assert.equal(parseFeedback("null"), null);
});

test("制御文字と文字の向きを変える文字を取り除き、改行は残す", () => {
  assert.equal(parse({ comment: " a\u0000b\r\nc\u202ed " })?.comment, "a b\nc d");
});

test("CSV: 数式として実行される文と、引用符・改行を無害にする", () => {
  const row = (comment: string) => feedbackCsv([{ ...ok, comment, id: 1, at: 0 }]);
  assert.match(row('=HYPERLINK("http://x")'), /"'=HYPERLINK\(""http:\/\/x""\)"/);
  for (const c of ["+1", "-1", "@a", " =1"]) assert.ok(row(c).includes(`"'${c}"`), c);
  assert.ok(row('a","b\nc').includes('"a"",""b\nc"'));
  assert.ok(row("x").includes('"1970-01-01 09:00:00","先生と学ぶ","4","x","9","40","勝ち","終局","なし","web","abc1234"'));
});
