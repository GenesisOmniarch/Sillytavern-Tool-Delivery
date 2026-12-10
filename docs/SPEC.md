# Sillytavern-tool-delivery-extension 仕様

## 1. 方式の要点

モデルに本文を通常テキストで書かせず、関数 `write_reply` の `text` 引数の中に返答全文を書かせる。拡張がtool引数を通常テキストへ戻し、SillyTavernの返答メッセージに書き込む。履歴にはfunction callを残さず、変換後のテキストだけを残す。

上流によっては、長い出力がストリーミングの途中で切れることがある。tool引数として受け取れば、切れた場合も途中までの本文を救済できる。

## 2. 構成

- **ST拡張方式（このリポジトリ）**: STのfunction callingでステルスtool `write_reply` を登録する。納品callは、STのtool処理より手前（parse段階）で捕捉して配列から取り除き、引数のtextを返答メッセージへ書き戻す。STは納品callを見ないので、空メッセージの削除やtool結果の再生成ループは起きない。捕捉点の詳細は10章。
- 別方式として、接続先とSTの間に変換ゲートウェイを置く方法もあるが、このリポジトリの対象外。
- ST側で他拡張もtoolを登録している場合、関数名指定の強制（`tool_choice` で `write_reply` を指定）はそれらのtoolを呼べなくする。併用するなら強制モードを「Force any tool」か「Auto」に落とす。
- 同じ返答で他のtoolと `write_reply` が両方呼ばれた場合、納品callだけを取り除き、他のtoolはSTに通常どおり実行させる。本文はSTがtoolを実行した直後に書き戻す（10章）。

## 3. リクエスト側

1. `tools` に `write_reply` を1件登録する（STのfunction calling経由）。
   - description: 返答全文をtext引数へ書くための納品用関数である旨。文脈を関数のdescriptionへ移す方式（context wrapping）は使わない。キャッシュ可能なプレフィックスが壊れるため。
   - parameters: `{ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }`。フィールドはtext単独に絞る。
2. 強制呼び出しを設定する。既定は `tool_choice: {"type":"function","function":{"name":"write_reply"}}`。上流が関数名指定を受けない場合は `tool_choice: "required"`（Force any tool）へ落とす。
   - 接続先がClaude（`chat_completion_source: "claude"`）の場合、STのサーバーは `tool_choice` を `{ type: <値> }` に包んでAnthropicへ送る。オブジェクトや `"required"` は不正な形になるため、どちらの強制モードでも文字列 `"any"` を送る（関数名指定はこの経路では表現できない）。
   - Claudeで拡張思考が有効になるリクエストでは強制しない（Anthropicは思考中の強制tool呼び出しを拒否する）。判定はST 1.19.1のサーバーに合わせる: 思考対応モデル（`claude-3-7` / `opus-4` / `sonnet-4` / `haiku-4-5` 系）は `reasoning_effort` が `auto` 以外なら思考あり、Fable / Claude 5（`opus-5` / `sonnet-5`）は常に思考あり。
3. それ以外のパラメータと本文には触らない。

## 4. レスポンス側

1. 納品callの引数JSONから `text` を取り出し、返答メッセージの本文にする。
2. モデルがtoolを使わず通常テキストで書いた場合は、そのまま素通しする（フォールバック必須）。
3. 引数JSONが壊れている／途中で切れている場合は、切断位置までの本文を救済する。不完全なエスケープは推測せず捨てる。救済できない場合は何も書き込まない。未完成のtool callを「実行」扱いにしない。

## 5. ストリーミング

- Streaming ONで受ける。引数の断片を蓄積し、生成完了時（切断時を含む）に本文を確定する。
- 逐次表示は未実装。生成完了時に一括表示する（既知の制限）。
- 断片は増分形（連結してよい形）を前提にする。STの `parseToolCalls` は常に連結するため、累積スナップショット形で届く上流では本文が重複する。

## 6. 履歴の扱い

- 変換後のテキストだけを履歴に残す。次ターン以降、履歴にfunction callは現れない。
- 過去ターンのassistantメッセージをtool call形式へ変換し直す必要はない。

## 7. SillyTavern側の設定

- AI Response Configuration → Enable function calling: ON（必須。OFFだとtoolが登録されず、モデルは通常テキストで返す＝素通し）。
- API Connections → Prompt Post-Processing: None。
- Streaming: ON。

## 8. 失敗モードと対処

| 症状 | 原因の当たり | 対処 |
|---|---|---|
| モデルがtoolを使わず本文で書く | tool_choice強制が効いていない | 素通しで生成は成立する。強制指定の形式を上流の受け付けに合わせる |
| 引数JSONが途中で切れる | 出力上限・上流の切断 | 切断位置までを救済して表示。必要なら再生成 |
| 表示が二重になる | スナップショット形の断片を連結した | 5章の前提を確認 |
| 400エラー | tools形式・tool_choice形式の不整合 | 強制モードを「Force any tool」へ落とす。Claudeは接続先に合わせて自動変換する（3章） |
| 他のtoolと同時に呼ばれた返答が消える | tool結果を受けた再生成で状態が捨てられた | STがtoolを実行した直後に書き戻す（10章）。起きたら不具合として報告 |
| 返答が来ない（無言） | 納品callがSTのtool処理に届いた（捕捉の取りこぼし） | デバッグログで「parseToolCalls override installed」を確認。最終手段のtool actionは新規メッセージとして書き戻す |
| ユーザーの発言が書き換わる | 書き込み先の取り違え | 拡張は記録したメッセージにしか書かず、ユーザー発言なら上書きせず新規メッセージを足す。起きたら不具合として報告 |

## 9. 切り戻し

拡張の「Enable tool delivery」をOFFにすれば、toolを登録せず何も変換しない状態に戻る。

## 10. 拡張の捕捉点（SillyTavern 1.19.1で確認）

- **ストリーミング**: `ToolManager.parseToolCalls(toolCalls, parsed)` は戻り値を返さず、チャンクごとに `toolCalls` 配列を直接書き換えて断片を連結する（OpenAI互換経路ではここでJSON解釈はしない）。断片はindexで既存エントリへマージされ、関数名は最初の断片にしか来ない。そのため拡張は、本来の処理を影配列に対して走らせ、STの配列には納品call以外だけを載せ直す。STの配列から直接削除すると、次の断片で名前なしのcallが作り直されるため。
- **非ストリーミング**: 応答のtool call判定は `ToolManager.hasToolCalls(data)` が最初。ここで `data` から納品callを取り除く。この時点で返答メッセージは作成済みで、MESSAGE_RECEIVEDが記録済み。納品call以外のtool callが残っていなければ、ここで書き戻す。残っている場合、STは続けて空の返答メッセージを削除しうるので、ここでは書き戻さない。
- **他のtoolとの同時呼び出し**: `ToolManager.invokeFunctionTools` の実行後に書き戻す。STはこの後tool結果を保存して再生成を始め、その開始時に拡張の状態がリセットされるため、それより前でなければならない。返答メッセージが残っていればそこへ（ストリーミングでは削除されなかった場合だけMESSAGE_RECEIVEDで記録済み）、削除されていれば新しいAIメッセージとして追加する。
- **イベントの順序**: MESSAGE_RECEIVEDのリスナーは `eventSource.makeFirst` で先頭に登録する。ストリーミングでは、他の拡張のリスナーが書き戻し後の本文を受け取る。非ストリーミングではMESSAGE_RECEIVEDが納品callの捕捉より前に発火するため、他の拡張は空テキストを受け取る（既知の制限）。
- **チャットの切り替え**: CHAT_CHANGEDで状態をリセットする。前のチャットで捕捉した本文を、開いたチャットへ書き込んだり追加したりしない。
- **JSON解釈の失敗点**: `invokeFunctionTool` 内の `#parseParameters`（`JSON.parse`）。上の2点で捕捉した生の引数文字列は、ここへ届く前に救済処理へ渡る。
- **書き込み先**: 生成開始時（スワイプなら既存メッセージ）かMESSAGE_RECEIVEDで、IDとオブジェクト参照を記録したメッセージだけ。削除・差し替え済みなら書かない。ユーザー／システム発言なら上書きせず、新しいAIメッセージを追加する。`mes` と `swipes[swipe_id]` を両方更新する。
- **最終手段**: ToolManagerの差し替えが効かない版では、ステルスtoolのactionで受け取る。STは空メッセージを削除済みなので、新しいAIメッセージとして書き戻す。この経路ではSTのJSON解釈が先に走るため、切断時の救済は効かない。

## 11. 未確認事項

- 上流がtool_choiceの関数名指定を受けるか（経路依存）。
- Claudeの思考判定はST 1.19.1のサーバー実装を写したもの。STがモデルの判定を変えると、強制するかどうかの判断がずれる（ずれた場合は400エラーか、強制されないだけ）。
- tool引数での納品で、出力途中の切断が実際に消えるか（方式の前提。実運用で確認する）。
