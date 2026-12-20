# 3vs3 囲碁 プロトタイプ

3人対3人のチーム戦で遊ぶ囲碁の、方向性を探るためのプロトタイプです。

## 動かし方

```sh
npm install
npm start
```

表示されたURL(`http://localhost:3000`)をブラウザで開きます。同じWi-Fiのスマホからは、表示される「同じWi-Fi」のURLで参加できます。
部屋を分けたいときは `?room=好きな名前` をURLの末尾に付けます(同じ部屋名の人が同じ盤で対局します)。

一人で試すときは、ブラウザのタブ(またはシークレットウィンドウ)を複数開いて別々の席に座ると、味方へのピンや手番の回り方を確認できます。

## オンラインで遊ぶ(Cloudflare Workers)

Cloudflare Workers + Durable Objects にデプロイしてあり、URLを開くとロビーからクイックマッチ・友達との部屋・CPU練習を選べます。
デプロイ手順や構成は [cloud/README.md](cloud/README.md)。

## スマホでさっと試す(GitHub Pages)

https://tessai9.github.io/3vs3-igo/ を開くと、サーバーなしでブラウザだけで動く「あなた + CPU5人」の対局になります。
main に push すると GitHub Actions で自動デプロイされます。ローカルでも `?local` を付けると同じモードになります。

## スマホアプリ(Android / iOS)

Capacitor で Web 版を包んだアプリを GitHub Actions でビルドしています(署名なしのデバッグ版)。
Actions の実行結果から Android の APK と iOS シミュレータ用の App をダウンロードできます。詳しくは [docs/native-apps.md](docs/native-apps.md)。

## 先生と学ぶ(教育モード・試作)

ロビーの「先生と学ぶ」、または URL に `?learn` を付けると、**あなた(黒1) + 先生2人(黒2・黒3) 対 CPU3人** で対局します。ブラウザだけで動き、時間制限はありません。

- 先生は KataGo のネット(AI 標準 b10)で1局面あたり最大80局面・1.5秒読みます
- 対局中、先生は**打つ場所を盤に出しません**。「中央から右辺にかけて、じっくり地を広げていきます」「少し苦しいので、右辺の相手の石を強気に取りに行きます」のように、エリア・狙い・調子を言葉で話します
- 「💬 先生に聞く」: 今どのあたりで何を考えるとよいか(取れそうな石がある、隅が空いている、など)と形勢を教えてくれます。「毎手、先生が方針を話す」で自動にもできます
- あなたが打つたびに、勝率の下がり具合で 最善 / 好手 / まずまず / 疑問手 / 悪手 を判定して一言講評(良くない手でも場所は言わず、エリアと狙いだけ)
- 先生が自分で打つときは方針を話します。相手の番に盤をタップしてピンを立てると、先生はその手を読んで、悪くなければ(勝率差8%以内)そこに打ちます
- 相手の強さ: やさしい(簡易CPU) / ふつう(AI軽量の直感) / つよい(AI標準で少し読む)
- 終局(投了)後の「振り返り」でだけ、正確な場所を見られます。手ごとの評価・黒の勝率の推移が出て、手を選ぶとその局面(青=あなたの手、緑◎=先生ならここ)を盤に表示します
- 手の狙いの言葉(取る・アタリ・つなぐ・切る・隅…)は `src/shared/coach.ts` の簡単なルールで作っています。AIの読みは軽いので、評価は数%ぶれます

## CPU を KataGo のネットにする(実験)

オフラインモード(GitHub Pages / `?local`)では、ヘッダーの「CPU」で空席CPUの中身を選べます。

| 選択肢 | 中身 | ダウンロード |
| --- | --- | --- |
| 簡易CPU | 従来のルールベース(`src/shared/cpu.ts`) | なし |
| AI 軽量 | KataGo g170 b6c96 + 軽いMCTS(最大64局面/0.7秒) | 約4MB + WASM |
| AI 標準(既定) | KataGo g170e b10c128 + 軽いMCTS(最大64局面/0.9秒) | 約12MB + WASM |

- ネットは [KataGo](https://github.com/lightvector/KataGo) のリポジトリにテスト用として同梱されている g170 世代のもの(MIT ライセンス)
- `tools/katago2onnx.py` で KataGo の `.bin.gz` を ONNX に変換し、[onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) の WASM 版で推論します(Worker 内・シングルスレッド)
- モデルや WASM が読めない・推論に失敗したときは、簡易CPUに自動で戻ります
- 面積計算で死に石を抜かないルールなので、ネットの形勢判断と盤面の数え方が食い違う間はパスしないようにしてあります
- URL に `?ai=b6` / `?ai=b10` / `?ai=simple` を付けても切り替えられます

ローカルで試すとき:

```sh
pip install onnx numpy
npm run models   # KataGo のネットを取ってきて public/models/ に ONNX を作る
npm start        # http://localhost:3000/?local
npm run ai-match -- 6 9   # ネット同士・簡易CPUとの対戦で強さと速さを測る
```

## ルール(プロトタイプ時点)

- 黒チーム3人・白チーム3人。打つ順番は 黒1→白1→黒2→白2→黒3→白3→黒1… のリレー方式
- チーム内の相談は「ピン」だけ。自分の番でないときに盤をタップすると、味方にだけ見えるピンが立ちます(誰かが打つと消える)。自分の番のときは「ピンを置く」ボタンで切り替え。PCでは右クリックでもピン
- 一手30秒。時間切れは自動でパス
- 9路(開始前に13路も選べる)。両チームが続けてパスすると終局、面積計算(コミ7目)で自動判定
- 死に石の判定はしないので、終局前に取り切る必要があります
- 空席はCPUが打ちます。対局中に切断した席もCPUが代わりに打ち、同じ名前で戻ると席に戻れます

## 構成

| 場所 | 内容 |
| --- | --- |
| `src/shared/game.ts` | 対局ロジック(石取り・自殺手・コウ・終局・面積計算)。UIや通信に依存しない |
| `src/shared/cpu.ts` | 空席用の簡易CPU |
| `src/shared/coach.ts` | 教育モード: 手の狙いの言葉・評価の段階 |
| `src/client/learn.ts` `coach-panel.ts` | 教育モードの先生(ヒント・講評・振り返り)と表示 |
| `src/shared/nn.ts` | KataGo ネット用の入力特徴・軽いMCTS(推論ランタイムには依存しない) |
| `src/client/nn-cpu.ts` | onnxruntime-web でネットを動かすCPU(失敗時は簡易CPU) |
| `tools/katago2onnx.py` | KataGo の `.bin.gz` → ONNX 変換 |
| `src/shared/protocol.ts` | クライアント⇔サーバーのメッセージ型 |
| `src/shared/room.ts` | 部屋・席・手番・秒読み・ピンの管理(サーバーとオフラインモードで共用) |
| `src/server/server.ts` | 静的ファイル配信 + WebSocket(`ws`) |
| `src/client/*.ts` | Web Components(`<go-app>` `<go-board>` `<team-panel>`)。フレームワークなし |

- `npm test` でロジックのテスト、`npm run typecheck` で型チェック
- `npm run dev` で変更を監視して自動再ビルド
- 環境変数: `PORT`(既定3000)、`CPU_DELAY_MS`(CPUの考慮時間、既定700)

## オンライン対戦(検討中)

Cloudflare Workers + Durable Objects でのマッチングの設計とスパイクは [docs/online-matchmaking.md](docs/online-matchmaking.md) と [cloud/](cloud/) を参照。
