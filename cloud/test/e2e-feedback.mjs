// 感想を保存して、鍵を持つ人だけが CSV で見られること(run-e2e.sh)。
import assert from "node:assert/strict";

const URL_ = `${process.env.BASE ?? "http://127.0.0.1:8788"}/api/feedback`;
const KEY = process.env.FEEDBACK_KEY;
const comment = `=1+1 テスト${Date.now()}`;
const fb = { mode: "cpu", rating: 5, comment, game: { size: 9, moves: 30, outcome: "win", reason: "resign", agent: false }, platform: "web", build: "test" };
const post = async (body) => (await fetch(URL_, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })).status;
const get = (pass) => fetch(URL_, { headers: pass ? { authorization: `Basic ${Buffer.from(`me:${pass}`).toString("base64")}` } : {} });

assert.equal(await post(fb), 200);
assert.equal(await post({ ...fb, rating: 9 }), 400);
assert.equal(await post("x".repeat(20_000)), 413);

const none = await get();
assert.equal(none.status, 401);
assert.match(none.headers.get("www-authenticate"), /Basic/);
assert.equal((await get("wrong")).status, 401);
const r = await get(KEY);
assert.equal(r.status, 200);
assert.ok((await r.text()).includes(`"CPU対戦","5","'${comment}","9","30","勝ち","投了"`));

// 続けて送ると止められる
const codes = [];
for (let i = 0; i < 6; i++) codes.push(await post({ ...fb, rating: 0 }));
assert.ok(codes.includes(429), String(codes));
console.log("feedback: ok");
