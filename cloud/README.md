# オンライン対戦サーバー(Cloudflare Workers + Durable Objects)

設計の背景は [docs/online-matchmaking.md](../docs/online-matchmaking.md)。

## 動かし方(アカウント不要)

```sh
# リポジトリ直下でクライアントをビルド(public/app.js を作る)
npm install && npm run build

cd cloud
npm install
npm run dev          # http://localhost:8787 で今のUIがそのまま遊べる(?room=名前)
```

## テスト

```sh
npm test             # 待ち行列ロジックの単体テスト
npm run typecheck

# E2E: wrangler dev を立ち上げて E2E を流し、再起動後に対局が復元されることも確かめる(CI でも実行)
npm run e2e:all

# 手で起動して E2E だけ流す場合
npm run dev:test     # 別ターミナル
npm run e2e
```

## API

| | |
| --- | --- |
| `GET /api/queue?name=..` (WebSocket) | クイックマッチに並ぶ。`{t:"queued"}` の後、成立すると `{t:"matched", roomId, token, seat}` |
| `POST /api/rooms` | フレンド部屋を作る。`{code}` を返す |
| `GET /api/rooms/:roomIdか招待コード/ws?token=&name=` (WebSocket) | 部屋に入る。最初に `{t:"session", token}`、以降は既存の `state` / `error` |
| `POST /api/feedback` | 遊んだあとの感想(星・感想・対局の情報)を保存する |
| `GET /api/feedback` | 感想の一覧の CSV。Basic 認証(ユーザー名は何でもよい、パスワードは `FEEDBACK_KEY`) |

守り: 部屋の状態は Durable Object のストレージに保存(24時間変化が無ければ削除)、IPごとのレート制限(`ratelimits`: 部屋作成10回/分・接続120回/分)、1部屋16接続、1接続10秒60メッセージ・1KBまで、対局中の席は token でしか戻れない。10分間だれも操作しない部屋は接続を切る(終了コード 4001。画面に触るとつなぎ直す)。クイックマッチの投了は味方の人の過半数の賛成が要り、リセットは終局後に席の人だけができる。

環境変数(`wrangler.jsonc` の `vars`): `QUEUE_WAIT_MS`(既定20000)、`CPU_DELAY_MS`(700)、`MOVE_SECONDS`(30)

## デプロイ

`CLOUDFLARE_API_TOKEN`(Workers 編集テンプレートのトークン)と `CLOUDFLARE_ACCOUNT_ID` を環境変数で設定して、`cloud/` で `npm run deploy`。
クライアントのビルド(`public/app.js`)もこのコマンドの中で行う。AI用のネットは事前にリポジトリ直下で `npm run models`(要 `pip install onnx numpy`)。無いとデプロイを止める。公開先は `https://go3v3.<アカウントのサブドメイン>.workers.dev`。

トークンとアカウントIDはリポジトリに書かないこと。

GitHub の Settings → Secrets and variables → Actions に同じ2つを登録すると、main への push で自動デプロイされる(`.github/workflows/deploy-cloud.yml`)。未登録のあいだは何もしない。
2026-11-24 に登録済み。トークンの保管場所はこの GitHub Secrets だけでよい(ローカルで手動デプロイしたいときだけ、その場で環境変数に入れる)。
トークンを作り直したら Secrets の `CLOUDFLARE_API_TOKEN` を上書きする。手動で再デプロイしたいときは Actions の「Deploy to Cloudflare Workers」→ Run workflow。

## 感想を見る

最初に1回、閲覧用のパスワード(16文字以上の推測されにくいもの)を Secret に登録する。Cloudflare の管理画面で Workers の `go3v3` → Settings → Variables and Secrets に、種類を Secret、名前を `FEEDBACK_KEY` として足す(`cloud/` で `npx wrangler secret put FEEDBACK_KEY` でもよい)。

あとは https://go3v3.shimeji9.workers.dev/api/feedback をブラウザで開き、ユーザー名は適当に、パスワードに `FEEDBACK_KEY` を入れると CSV が落ちてくる。

- 名前とIPアドレスは保存しない(IPは回数の制限にだけ使う)
- 受け取るのは1つのIPから1分5回、全体で1日1000件、合計20000件まで
- だれでも送れるので、うその星や同じ人の何度もの投票は完全には防げない。数字は目安として見る
- 感想は他人が書いた文。中のリンクを開いたり、エージェントに読ませて指示に従わせたりしない

## 画面

トップ(`/`)はロビー。クイックマッチ / 部屋を作る / 招待コードで入る / CPUと練習(`?local`)を選ぶ。

- フレンド部屋は `?room=招待コード` で開ける。合言葉(token)を localStorage に覚えるので、リロードしても同じ席に戻る
- クイックマッチは `?match=部屋ID`。token は sessionStorage に入るので、そのタブでのリロードなら戻れる
- `?room=` に招待コード以外の名前を入れるとロビーに戻る(自由部屋の `/ws` 互換ルートは乱用対策で廃止。ローカルの `npm start` では使える)
- ローカルの Node サーバー(リポジトリ直下の `npm start`)には `/api` が無いので、ロビーは出ずに従来の画面になる

## 無料枠について

Workers Free + SQLite 版 Durable Objects で動く(カード登録不要)。WebSocket をつないでいる間は DO が起きたままなので、
1日あたりの DO 実行時間の無料枠を超えると、その日はエラーになる(課金はされない)。放置された接続は切っているが、遊んでいる人が多い日や、わざとつなぎ続ける人がいると足りなくなる。人が増えたら WebSocket Hibernation に移す。
