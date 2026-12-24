// 遊んだあとの感想をためておく Durable Object(全体で1つ)。
//   POST /add   検査済みの感想を1件保存する(Worker から)
//   GET  /csv   全件を CSV で返す(鍵の確認は Worker が済ませている)
// 名前・IPアドレスは受け取らず、保存もしない。
import { DurableObject } from "cloudflare:workers";
import { feedbackCsv, type Feedback } from "../../src/shared/feedback.js";
import type { Env } from "./worker.js";

/** 1日に受け取る件数と、全部で残す件数。いたずらで大量に送られても、無料枠と置き場所を使い切らないため */
const DAY_MAX = 1000;
const TOTAL_MAX = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const dayOf = (at: number) => Math.floor(at / DAY_MS);

export class FeedbackDO extends DurableObject<Env> {
  private day = dayOf(Date.now());
  /** その日に受け取った件数と、これまでの件数。毎回数えると読み取りの無料枠を使うので覚えておく */
  private today = 0;
  private total = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, body TEXT NOT NULL)");
    const n = sql.exec<{ total: number; today: number }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(at >= ?), 0) AS today FROM feedback",
      this.day * DAY_MS,
    ).one();
    this.total = n.total;
    this.today = n.today;
  }

  async fetch(req: Request): Promise<Response> {
    const sql = this.ctx.storage.sql;
    if (new URL(req.url).pathname === "/csv") {
      const rows = sql
        .exec<{ id: number; at: number; body: string }>("SELECT id, at, body FROM feedback ORDER BY id DESC")
        .toArray()
        .map((r) => ({ ...(JSON.parse(r.body) as Feedback), id: r.id, at: r.at }));
      return new Response(feedbackCsv(rows));
    }
    const body = await req.text();
    const now = Date.now();
    if (dayOf(now) !== this.day) {
      this.day = dayOf(now);
      this.today = 0;
    }
    if (this.today >= DAY_MAX || this.total >= TOTAL_MAX) return new Response("full", { status: 503 });
    sql.exec("INSERT INTO feedback (at, body) VALUES (?, ?)", now, body);
    this.today++;
    this.total++;
    return new Response("ok");
  }
}
