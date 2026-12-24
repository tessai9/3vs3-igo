#!/bin/sh
# wrangler dev を立ち上げて E2E を流し、途中で再起動して「対局の保存・復元」も確かめる。
# 放置の切断は待ち時間を短くした別のサーバーで、同時に確かめる。
# 使い方: (リポジトリ直下で npm run build 済み) cd cloud && sh test/run-e2e.sh
set -eu
cd "$(dirname "$0")/.."
PORT=${PORT:-8787}
IDLE_PORT=${IDLE_PORT:-8788}
export BASE="http://127.0.0.1:$PORT"
LOG=${LOG:-.wrangler/e2e.log}
mkdir -p .wrangler
PID=
IDLE_PID=

# 前のサーバーが残っていると、古いコードを試してしまう
for p in "$PORT" "$IDLE_PORT"; do
  if curl -fsS "http://127.0.0.1:$p/api/health" >/dev/null 2>&1; then echo "ポート $p が使用中です"; exit 1; fi
done

wait_up() {
  for _ in $(seq 1 60); do
    curl -fsS "$1/api/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "wrangler dev が起動しませんでした"; cat "$LOG"; exit 1
}
start() {
  # npx 越しだと kill が wrangler に届かず、サーバーが残ってしまうので直接動かす
  node_modules/.bin/wrangler dev --var QUEUE_WAIT_MS:3000 --var CPU_DELAY_MS:200 --port "$PORT" --inspector-port 0 >>"$LOG" 2>&1 &
  PID=$!
}
stop() {
  kill "$PID" 2>/dev/null || true
  # workerd の子プロセスも止まるまで待つ
  for _ in $(seq 1 20); do curl -fsS "$BASE/api/health" >/dev/null 2>&1 || return 0; sleep 0.5; done
  echo "サーバーが止まりませんでした(再起動のテストにならない)"; return 1
}
trap 'stop || true; kill $IDLE_PID 2>/dev/null || true' EXIT

start
node_modules/.bin/wrangler dev --var IDLE_MS:1500 --var FEEDBACK_KEY:test-key-0123456789 --port "$IDLE_PORT" --inspector-port 0 --persist-to .wrangler/idle >>"$LOG" 2>&1 &
IDLE_PID=$!
wait_up "$BASE"
wait_up "http://127.0.0.1:$IDLE_PORT"
# 互いに関係しない4本を同時に流す
BASE="http://127.0.0.1:$IDLE_PORT" node test/e2e-idle.mjs & A=$!
node test/e2e-teacher.mjs & B=$!
BASE="http://127.0.0.1:$IDLE_PORT" FEEDBACK_KEY=test-key-0123456789 node test/e2e-feedback.mjs & C=$!
node test/e2e.mjs
wait $A
wait $B
wait $C
OUT=$(node test/e2e-restart.mjs before)
stop
start
wait_up "$BASE"
ROOM=$(echo "$OUT" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).ROOM)') \
TOKEN=$(echo "$OUT" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).TOKEN)') \
  node test/e2e-restart.mjs after
