# AIエージェントを先生にする

教育モード(先生と学ぶ)の森先生・林先生を、Claude Code などの外部AIエージェントに任せる仕組みです。

## 分担

- **手の強さは KataGo**: 先生の番では、KataGo の候補手のうち最善から勝率8%以内のもの(最大5手)だけをエージェントに渡します。エージェントはその中から方針に合う手を選びます。25秒以内に答えがなければ、KataGo の最善手で打ちます
- **言葉はエージェント**: 生徒の手への講評、「先生に聞く」への助言、生徒の質問への答え、終局後の反省会を話します。手の良し悪し(好手・悪手などの札)は KataGo の判定をすぐに出し、言葉はあとからエージェントが足します
- **対局中は場所を教えすぎない**: 対局中、エージェントには KataGo の最善手の座標を渡しません(場所の言葉と狙いだけ)。エージェントの発言に座標が入っていたら「(ここ)」に置き換えます。座標を使ってよいのは終局後の反省会だけです
- エージェントが離れると(90秒呼ばれないと)、いつものルールで話す先生に戻ります

## つなぎ方(Claude Code の場合)

1. 公開版(https://go3v3.shimeji9.workers.dev/?learn)の先生パネルで「🤖 AIエージェント先生」→「招待リンクを作る」
2. 表示されたコマンドをパソコンのターミナルで実行(最初の1回だけ。リンクは端末に覚えておくので、次からは不要)
   ```sh
   claude mcp add --transport http go3v3-teacher https://go3v3.shimeji9.workers.dev/api/teacher/<id>/mcp
   ```
3. Claude Code で `/mcp__go3v3-teacher__teach` と入力(または「go3v3の先生をして」と頼む)
4. 先生パネルが「参加中」になったら対局開始

費用はエージェント側の契約だけで、サーバーは Workers の無料枠の中で動きます。リンクの URL を知っている人は先生として話せるので、人に見せないでください。

## しくみ

```
ブラウザ(教育モード) ──WebSocket── TeacherLinkDO(Workers) ──MCP(Streamable HTTP)── エージェント
```

- `src/shared/agent.ts`: 座標・盤の文字表示・座標の伏せ字・メッセージの型
- `src/client/agent-link.ts` / `src/client/learn.ts`: ブラウザ側。出来事を送り、発言と着手を受け取る
- `cloud/src/teacher-hub.ts`: 出来事の受け渡し(Node でテストできる部分)
- `cloud/src/mcp.ts`: MCP サーバー(セッションなし、JSON で返す最小限の実装)
- `cloud/src/teacher-do.ts`: リンク1本 = Durable Object 1つ。盤面や会話は保存せず、30日使われなければ消える

MCP のツール:

| ツール | 内容 |
| --- | --- |
| `wait_for_event` | 出来事(game_start / student_move / your_turn / opponent_move / teacher_move / hint_request / question / game_end)を最大25秒待って受け取る。今の盤面も付く |
| `get_situation` | 今の盤面と、先生の番なら候補手 |
| `say` | 森先生か林先生として話す(300文字まで) |
| `play_move` | 先生の番に候補手から1つ打つ |

プロンプト `teach` に、先生としての進め方が入っています。
