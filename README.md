# 3vs3 囲碁

3人対3人のチーム戦で気軽に遊べるオンライン囲碁です(プロトタイプ)。

## 遊び方

- 黒チーム3人・白チーム3人が 黒1→白1→黒2→白2→黒3→白3… の順に交代で打つリレー碁
- 味方との相談は盤上の「ピン」だけ。自分の番でないときに盤をタップすると、味方にだけ見えるピンが立つ
- 一手30秒(切れたら自動パス)。9路(13路も選べる)、両チームが続けてパスで終局、面積計算・コミ7目で自動判定
- 死に石は判定しないので、取り切ってから終局する。CPU対戦と「先生と学ぶ」では、境界がほぼ決まると「終局して数える」が出て、KataGo の判定(死に石込み)で数えて終われる
- 空席や切断した席はCPUが代わりに打つ
- 「先生と学ぶ」を選ぶと、先生役のAI2人と組んで、ヒントや講評をもらいながら対局できる(試作)
- Claude Code など MCP を使えるAIエージェントを、先生・対局相手・味方として席に座らせられる([docs/ai-teacher.md](docs/ai-teacher.md))

## どこで遊べるか

**https://go3v3.shimeji9.workers.dev**

ロビーからクイックマッチ・友達との部屋(招待コード)・CPUと練習・先生と学ぶを選べます。
Android / iOS アプリは署名なしのデバッグ版を GitHub Actions でビルドしています([docs/native-apps.md](docs/native-apps.md))。

## 開発

TypeScript + Web Components(フレームワークなし)。サーバーは Cloudflare Workers + Durable Objects。

```sh
npm install
npm start           # ローカルの Node サーバー http://localhost:3000(?local でCPU対局)
npm test            # 対局ロジックのテスト
npm run typecheck
```

| 場所 | 内容 |
| --- | --- |
| `src/shared/` | 対局ロジック・部屋の管理・CPU など、UIや通信に依存しない部分 |
| `src/client/` | Web Components の画面 |
| `cloud/` | 本番の Workers サーバー。開発・テスト・デプロイは [cloud/README.md](cloud/README.md) |
| `android/` `ios/` | Capacitor のアプリ |

main にマージすると本番(Workers)へ自動デプロイされます。
AI の CPU(KataGo のネット)を手元で使うには `pip install onnx numpy && npm run models` が必要です。
