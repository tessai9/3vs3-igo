import { test } from "node:test";
import assert from "node:assert/strict";
import { accessEntry, netOf, route, signOf } from "../src/access-log.ts";

const req = (path: string, init: RequestInit = {}, cf: object = { country: "US", asn: 16509, asOrganization: "Amazon" }) =>
  Object.assign(new Request(`https://x.test${path}`, init), { cf }) as unknown as Request;
const sign = (path: string, status: number, note = {}) => signOf(route(path).kind, path, status, note);

test("コード・合言葉・名前は記録に残らない", () => {
  for (const p of ["/api/rooms/ABC234/ws?name=たろう&token=SECRET", "/api/teacher/ABCDEFGH/ws?key=SECRET", "/api/teacher/ABCDEFGH/mcp", "/api/rooms/ABC234", "/api/teacher/ABCDEFGH/xyz"]) {
    const s = JSON.stringify(accessEntry(req(p), 404, 1, {}));
    assert.doesNotMatch(s, /ABC234|ABCDEFGH|SECRET|name=|たろう/);
  }
});

test("IPアドレスは範囲までに丸める", () => {
  assert.equal(netOf("203.0.113.45"), "203.0.113.0/24");
  assert.equal(netOf("::ffff:203.0.113.45"), "203.0.113.0/24");
  assert.equal(netOf("2001:db8:0012:3::1"), "2001:db8:12::/48");
  assert.equal(netOf("2001:db8::1"), "2001:db8:0::/48");
  assert.equal(netOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1::/48");
  assert.equal(netOf(null), "");
});

test("攻撃の下見と、普通に来る無いページを分ける", () => {
  for (const p of ["/wp-login.php", "/.env", "/.git/config", "/api/.env.local", "/vendor/phpunit/x", "/backup.sql"]) assert.equal(sign(p, 404), "scan", p);
  for (const p of ["/favicon.ico", "/robots.txt", "/.well-known/oauth-protected-resource", "/models/x.onnx", "/register", "/apple-touch-icon.png"]) assert.equal(sign(p, 404), "notfound", p);
});

test("遊び・エージェントの通信は none、断ったものは理由が付く", () => {
  assert.equal(sign("/api/health", 200), "none");
  assert.equal(sign("/api/queue", 101), "none");
  assert.equal(sign("/mcp", 200), "none");
  assert.equal(sign("/mcp", 405), "none");
  assert.equal(sign("/mcp", 200, { guess: true }), "guess");
  assert.equal(sign("/api/rooms/ABC234/ws", 404), "guess");
  assert.equal(sign("/api/rooms/ABC234/ws", 429), "none"); // 満室
  assert.equal(sign("/mcp", 429, { limited: true }), "limited");
  assert.equal(sign("/api/rooms", 503), "error");
});

test("感想は、届いたときの相手の情報を残さない", () => {
  const init = { method: "POST", headers: { "cf-connecting-ip": "203.0.113.45", "user-agent": "UA" } };
  const e = accessEntry(req("/api/feedback", init), 200, 1, {});
  assert.deepEqual([e.net, e.ua, e.org, e.asn], ["", "", "", 0]);
  assert.equal(accessEntry(req("/api/feedback", init), 429, 1, { limited: true }).net, "203.0.113.0/24");
});
