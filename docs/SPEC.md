# Tool Delivery 仕様

## 1. 方式の要点

モデルに本文を通常テキストで書かせず、関数 `write_reply` の `text` 引数の中に返答全文を書かせる。拡張がtool引数を通常テキストへ戻し、SillyTavernの返答メッセージに書き込む。履歴にはfunction callを残さず、変換後のテキストだけを残す。

上流によっては、長い出力がストリーミングの途中で切れることがある。tool引数として受け取れば、切れた場合も途中までの本文を救済できる。

## 2. 構成

- **ST拡張方式（このリポジトリ）**: STのfunction callingでステルスtool `write_reply` を登録する。納品callは、STのtool処理より手前（parse段階）で捕捉して配列から取り除き、引数のtextを返答メッセージへ書き戻す。STは納品callを見ないので、空メッセージの削除やtool結果の再生成ループは起きない。捕捉点の詳細は10章。
- 別方式として、接続先とSTの間に変換ゲートウェイを置く方法もあるが、このリポジトリの対象外。
- STの後処理とAuto-swipe判定は、拡張から `../../../../script.js`（`cleanUpMessage`）と `../../../power-user.js`（`generatedTextFiltered`）を動的importして使う。サードパーティ拡張は `/scripts/extensions/third-party/<name>/` に置かれるため。
- ST側で他拡張もtoolを登録している場合、関数名指定の強制（`tool_choice` で `write_reply` を指定）はそれらのtoolを呼べなくする。併用するなら強制モードを「Force any tool」か「Auto」に落とす。
- 同じ返答で他のtoolと `write_reply` が両方呼ばれた場合、納品callだけを取り除き、他のtoolはSTに通常どおり実行させる。本文はSTがtoolを実行した直後に書き戻す（10章）。

## 3. リクエスト側

1. `tools` に `write_reply` を1件登録する（STのfunction calling経由）。
   - description: 返答全文をtext引数へ書くための納品用関数である旨。文脈を関数のdescriptionへ移す方式（context wrapping）は使わない。キャッシュ可能なプレフィックスが壊れるため。
   - parameters: `{ "type": "object", "properties": { "scene_state": { "type": "string", "enum": ["continuing"] }, "continuity": { "type": "string" }, "text": { "type": "string" } }, "required": ["scene_state", "continuity", "text"] }`（0.5.9 以降）。
   - 欄の順番は意図したもの。先頭の scene_state を "continuing" に固定し、continuity に現在の場面を1行書かせてから text を書かせることで、呼び出しを始めた時点で「場面の続き」を既定にする（prefill の代わり）。
   - 読むのは text だけ。scene_state と continuity は表示も保存もしない。欠けていても text があれば受け取る。
2. 強制呼び出しを設定する。既定は `tool_choice: "required"`（Force any tool）。設定で関数名指定 `tool_choice: {"type":"function","function":{"name":"write_reply"}}` に切り替えられる（上流が受けない場合は required に戻す）。
   - 接続先がClaude（`chat_completion_source: "claude"`）の場合、STのサーバーは `tool_choice` を `{ type: <値> }` に包んでAnthropicへ送る。オブジェクトや `"required"` は不正な形になるため、どちらの強制モードでも文字列 `"any"` を送る（関数名指定はこの経路では表現できない）。
   - Gemini（`makersuite` / `vertexai`）では、STのサーバーが関数名指定を `functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["write_reply"] }` に、`"required"` を `mode: "ANY"` に変換する。拡張は既定の形のまま送る。
   - Claudeで拡張思考が有効になるリクエストでは強制しない（Anthropicは思考中の強制tool呼び出しを拒否する）。判定はST 1.19.1のサーバーに合わせる: 思考対応モデル（`claude-3-7` / `opus-4` / `sonnet-4` / `haiku-4-5` 系）は `reasoning_effort` が `auto` 以外なら思考あり、Fable / Claude 5（`opus-5` / `sonnet-5`）は常に思考あり。
3. それ以外のパラメータと本文には触らない。

## 4. レスポンス側

1. 納品callの引数JSONから `text` を取り出し、返答メッセージの本文にする。
2. モデルがtoolを使わず通常テキストで書いた場合は、そのまま素通しする（フォールバック必須）。
3. 引数JSONが壊れている／途中で切れている場合は、切断位置までの本文を救済する。不完全なエスケープは推測せず捨てる。救済できない場合は何も書き込まない。未完成のtool callを「実行」扱いにしない。
4. 書き戻す前に、STが通常の返答に掛ける後処理 `cleanUpMessage`（`script.js` からimport）を同じ引数で掛ける（`isImpersonate: false`, `isContinue: false`, `displayIncompleteSentences: false`）。これで「AI Output」のRegex、停止文字列、名前の接頭辞、行末空白、文末トリム、前後空白の除去が通常の返答と同じになる。importできない場合は後処理なしで書き戻す。
5. Auto-swipeが有効なら、後処理後の本文に `generatedTextFiltered`（`power-user.js` からimport）を掛け、当てはまればSTと同じ引数でスワイプする（`swipe(null, 'right', { source: 'auto_swipe', repeated: true, forceMesId })`）。STの判定は空テキストに対して行われ、空テキストは判定対象外になるため。Stop（GENERATION_STOPPED）で止めた生成ではスワイプしない（STと同じ）。スワイプは書き戻しの直後ではなく、次のタスクで、返答がまだ最後のメッセージで本文が変わっていない場合だけ行う。

## 5. ストリーミング

- Streaming ONで受ける。引数の断片を蓄積し、生成完了時（切断時を含む）に本文を確定する。
- 逐次表示: `parseToolCalls` のたびに、途中までの引数から救済処理で本文を取り出し、後処理（`displayIncompleteSentences: true`）を掛けて、最後のメッセージの `.mes_text` に表示する（100msごとに間引く）。STは毎tickで空の本文を描画し直すので、MutationObserverで上書きを検知して表示を戻す。メッセージのデータには触らない（確定は書き戻し時）。書き戻し・MESSAGE_RECEIVED・生成開始・チャット切り替えで止める。
- Geminiは引数を完成した形でまとめて送るため、逐次表示は効かない（11章）。
- 断片は増分形（連結してよい形）を前提にする。STの `parseToolCalls` は常に連結するため、累積スナップショット形で届く上流では本文が重複する。

## 6. 履歴の扱い

- 変換後のテキストだけを履歴に残す。次ターン以降、履歴にfunction callは現れない。
- 過去ターンのassistantメッセージをtool call形式へ変換し直す必要はない。

## 7. SillyTavern側の設定

- AI Response Configuration → Enable function calling: ON（必須。OFFだとtoolが登録されず、モデルは通常テキストで返す＝素通し）。
- API Connections → Prompt Post-Processing: None。
- Streaming: ON（Geminiでは必須に近い。失敗した呼び出しからの救済はストリーミング時だけ効く。11章）。
- SillyTavern 1.19.0以降（manifestの `minimum_client_version`）。拡張が依存する本体のファイル（`tool-calling.js`、`script.js`、`openai.js`、`st-context.js`、`power-user.js`、`eventemitter.js`、`extensions.js`、サーバーの `chat-completions.js`）は1.19.0と1.19.1で同一。

## 8. 失敗モードと対処

| 症状 | 原因の当たり | 対処 |
|---|---|---|
| モデルがtoolを使わず本文で書く | tool_choice強制が効いていない | 素通しで生成は成立する。強制指定の形式を上流の受け付けに合わせる |
| 引数JSONが途中で切れる | 出力上限・上流の切断 | 切断位置までを救済して表示。必要なら再生成 |
| 表示が二重になる | スナップショット形の断片を連結した | 5章の前提を確認 |
| 400エラー | tools形式・tool_choice形式の不整合 | 強制モードを「Force any tool」へ落とす。Claudeは接続先に合わせて自動変換する（3章） |
| 他のtoolと同時に呼ばれた返答が消える | tool結果を受けた再生成で状態が捨てられた | STがtoolを実行した直後に書き戻す（10章）。起きたら不具合として報告 |
| 返答が来ない（無言） | 納品callがSTのtool処理に届いた（捕捉の取りこぼし） | デバッグログで「parseToolCalls override installed」を確認。最終手段のtool actionは新規メッセージとして書き戻す |
| Geminiで返答が空になる | 呼び出しの生成に失敗した（`MALFORMED_FUNCTION_CALL`） | ストリーミングなら `finishMessage` から救済する（11章）。非ストリーミングではSTがエラーにするので、ストリーミングに切り替えるか再生成 |
| Regexが効かない | 後処理用の `cleanUpMessage` を読み込めなかった | コンソールの警告「cleanUpMessage is not available」を確認。SillyTavernのバージョンを確認 |
| ユーザーの発言が書き換わる | 書き込み先の取り違え | 拡張は記録したメッセージにしか書かず、ユーザー発言なら上書きせず新規メッセージを足す。起きたら不具合として報告 |

## 9. 切り戻し

拡張の「Enable Tool Delivery」をOFFにすれば、toolを登録せず何も変換しない状態に戻る。

## 10. 拡張の捕捉点（SillyTavern 1.19.0 / 1.19.1で確認）

- **ストリーミング**: `ToolManager.parseToolCalls(toolCalls, parsed)` は戻り値を返さず、チャンクごとに `toolCalls` 配列を直接書き換えて断片を連結する（OpenAI互換経路ではここでJSON解釈はしない）。断片はindexで既存エントリへマージされ、関数名は最初の断片にしか来ない。そのため拡張は、本来の処理を影配列に対して走らせ、STの配列には納品call以外だけを載せ直す。STの配列から直接削除すると、次の断片で名前なしのcallが作り直されるため。
- **Gemini（ストリーミング）**: 同じ `parseToolCalls` で、`MALFORMED_FUNCTION_CALL` で終わるチャンクの `finishMessage` も見る（11章）。
- **Cohere（非ストリーミング）**: `data.message.tool_calls`（配列または単体）から納品callを取り除く。
- **非ストリーミング**: 応答のtool call判定は `ToolManager.hasToolCalls(data)` が最初。ここで `data` から納品callを取り除く。この時点で返答メッセージは作成済みで、MESSAGE_RECEIVEDが記録済み。納品call以外のtool callが残っていなければ、ここで書き戻す。残っている場合、STは続けて空の返答メッセージを削除しうるので、ここでは書き戻さない。
- **他のtoolとの同時呼び出し**: `ToolManager.invokeFunctionTools` の実行後に書き戻す。STはこの後tool結果を保存して再生成を始め、その開始時に拡張の状態がリセットされるため、それより前でなければならない。返答メッセージが残っていればそこへ（ストリーミングでは削除されなかった場合だけMESSAGE_RECEIVEDで記録済み）、削除されていれば新しいAIメッセージとして追加する。
- **イベントの順序**: MESSAGE_RECEIVEDのリスナーは `eventSource.makeFirst` で先頭に登録する。ストリーミングでは、他の拡張のリスナーが書き戻し後の本文を受け取る。非ストリーミングではMESSAGE_RECEIVEDが納品callの捕捉より前に発火するため、他の拡張は空テキストを受け取る（既知の制限）。
- **チャットの切り替え**: CHAT_CHANGEDで状態をリセットする。前のチャットで捕捉した本文を、開いたチャットへ書き込んだり追加したりしない。
- **JSON解釈の失敗点**: `invokeFunctionTool` 内の `#parseParameters`（`JSON.parse`）。上の2点で捕捉した生の引数文字列は、ここへ届く前に救済処理へ渡る。
- **書き込み先**: 生成開始時（スワイプなら既存メッセージ）かMESSAGE_RECEIVEDで、IDとオブジェクト参照を記録したメッセージだけ。削除・差し替え済みなら書かない。ユーザー／システム発言なら上書きせず、新しいAIメッセージを追加する。`mes` と `swipes[swipe_id]` を両方更新する。
- **最終手段**: ToolManagerの差し替えが効かない版では、ステルスtoolのactionで受け取る。STは空メッセージを削除済みなので、新しいAIメッセージとして書き戻す。この経路ではSTのJSON解釈が先に走るため、切断時の救済は効かない。

## 11. Gemini

- **引数の形**: Geminiの `functionCall.args` は完成したオブジェクトで、文字列の断片としては届かない。ストリーミングでも、呼び出しは1つのチャンクにまとまって届く（STは `candidates[].content.parts[].functionCall` ごとに新しいエントリを足す）。このため引数が途中で切れた状態にはならず、引数からの救済（4章3）は起きない。逐次表示も効かない。
- **呼び出しの失敗**: 長い文字列引数では、Geminiが呼び出しの生成に失敗し、終了理由 `MALFORMED_FUNCTION_CALL` で返すことがある（開発者からの報告多数）。このとき `content.parts` は空で、`finishMessage` に `Malformed function call: ...` に続けて、モデルが書こうとした呼び出しが入る。
  - ストリーミング: STはこのチャンクを本文なし・tool callなしとして扱い、空の返答で生成を終える。拡張は `parseToolCalls` で同じチャンクを見て、`finishMessage` に `write_reply` が含まれていれば救済元として保持し、通常どおりMESSAGE_RECEIVEDで書き戻す。
  - 対応する書き方: `print(default_api.write_reply(text="..."))`（`"` / `'` / 三重引用符、Python風のエスケープ）、`{"text": "..."}`（JSON風）、`call:default_api:write_reply{text:<ctrl46>...<ctrl46>}`。閉じる引用符がなければ、そこまでを途中までの本文として扱う。
  - 救済はSalvage設定がONのときだけ行う。`write_reply` 以外の呼び出しの失敗は無視する。
  - 非ストリーミング: STのサーバーは、本文も呼び出しもない候補を `{ error: { message: "... Candidate text empty" } }` に変えて返し、`finishMessage` は捨てられる。クライアントはエラーとして扱い、メッセージは作られない。拡張からは救済できない。
- **呼び出しと通常テキストの混在**: 呼び出しと一緒に通常のテキストも返ってきた場合は、呼び出しの本文で置き換える。
- **thoughtSignature**: 納品callは履歴に残さないので、呼び出しの署名を保持する必要はない。

## 12. デバッグログ

- 設定欄のログ欄とブラウザのコンソールに、同じ行を出す。最新300行。レベルは info（デバッグON時）、summary（デバッグON時、生成ごとの要約）、warn と error（常に記録し、ログ欄を表示する）。
- 記録してよいのは、状態・判断とその理由・文字数・接続先（`chat_completion_source`）・モデル名・ストリーミングの有無・tool名・終了理由・バージョン・この拡張の設定だけ。
- 本文（返答、ユーザー発言、プロンプト、`finishMessage`）とプリセットの名前・値（サンプラー値、最大トークン、Reasoning Effortなど）は記録しない。エラーメッセージは、1行160字以内のASCIIで、引用部分が識別子（`'mes'` など）だけのときに限り残し、それ以外は種類だけにする。テストで、本文とプリセット値がログに出ないことを確かめる。
- 生成ごとの要約は、最後の関連イベント（MESSAGE_RECEIVED、書き戻し、`hasToolCalls`、GENERATION_ENDED）から1.5秒後、または次の生成開始・チャット切り替えの時点で出す。
- コピー時は先頭に環境情報（拡張とSillyTavernのバージョン、この拡張の設定、差し替えの成否、後処理モジュールの有無、最後のリクエストの接続先・モデル・ストリーミング）を付ける。

## 13. 未確認事項

- 上流がtool_choiceの関数名指定を受けるか（経路依存）。
- Geminiの `finishMessage` の書き方は公式に文書化されていない（開発者の報告に基づく）。モデルの更新で変わりうる。
- NanoGPT・OpenRouterなどOpenAI互換の中継経由のGeminiで、呼び出しに失敗したときに中継が何を返すか（`finishMessage` を渡すか、終了理由をどう表すか）。
- Gemini 3系・Vertex AIの引数ストリーミング（`partialArgs`）。STのサーバーは有効にしないため、現状は対象外。
- Claudeの思考判定はST 1.19.1のサーバー実装を写したもの。STがモデルの判定を変えると、強制するかどうかの判断がずれる（ずれた場合は400エラーか、強制されないだけ）。
- tool引数での納品で、出力途中の切断が実際に消えるか（方式の前提。実運用で確認する）。

## 14. 他の拡張機能からのリクエスト

拡張機能がチャットの外で送るChat Completionリクエスト（SceneVaultの推敲など）は `ChatCompletionService.sendRequest` を通る。STはこれらを `quiet` 扱いで組み立て、toolを付けない（`ToolManager.canPerformToolCalls` が `quiet` を除外する）。応答も `ToolManager.parseToolCalls` / `hasToolCalls` を通らないので、10章の捕捉点は使えない。そこで、呼び出し元が目印を付けたリクエストだけを、この拡張が `ChatCompletionService.sendRequest` の段階で引き受ける。

- **目印**: リクエストデータの `tool_delivery: { caller: '<拡張機能名>' }`。`globalThis.ToolDelivery`（`apiVersion: 1`, `requestFlag: 'tool_delivery'`, `acceptsRequests()`）で、受け付け可能かを確認してから付ける。接続プロファイル経由（`ConnectionManagerRequestService.sendRequest`）では `overridePayload` に入れる。プロファイルの経路も最後は `ChatCompletionService.processRequest` → `this.sendRequest` を通るので、同じ差し替えで引き受けられる。
- **目印のないリクエスト**: 何も変えずに本来の `sendRequest` へ渡す。通常のチャット生成は `sendOpenAIRequest` を通り、ここは通らない。
- **送らない条件**（目印を外して本来の `sendRequest` へ渡す＝素通し）: 拡張が無効／`chat_completion_source` がない／`json_schema` 付き／ストリーミングでSTの読み取り部品（`sse-stream.js`、`openai.js` の `getStreamingReply`・`tryParseStreamingError`）を読み込めない／「Enable function calling」がオフ／`ToolManager.isToolCallingSupported`（接続先をリクエストの `chat_completion_source` と `custom_prompt_post_processing` に置き換えて判定）が偽。接続プロファイルは「None」を `none` で保存し（`/prompt-post-processing` の戻り値）、STの判定はそれを None と認めないので、`none`（と `null`）は `''` として判定する。また `custom_prompt_post_processing` が tools なしの種類（`merge`・`semi`・`strict`・`single` など）でも、`messages` に過去のtool呼び出し（`tool_calls` 付きのassistant、`role: tool`）がなければ None として判定する（サーバーの後処理が変えるのは過去のtool呼び出しだけで、`tools` 自体は変えないため。0.5.4）。素通しの理由はデバッグログに具体的に残す（どの条件か、後処理の種類、接続先・モデル）。同じ理由を `globalThis.ToolDelivery.lastRequest(caller)`（`{ id, writeReply, reason }`、なければ `null`）で呼び出し元にも渡す。
- **リクエスト**: 目印を外し、`tools` に `write_reply`（3章と同じ定義）を加え、`tool_choice` を3章の規則で決める。強制しない場合（Auto、思考ありのClaude）は `'auto'` を送る（STのサーバーはClaudeに常に `{ type: tool_choice }` を送るため、値が必要）。
- **非ストリーミング**: 本来の `sendRequest` を `extractData = false` で呼んで生の応答を受け、納品callを取り除いて（10章と同じ形式: OpenAI互換・Gemini・Cohere・Claude）、本文を `extractMessageFromData` が読む位置に置く（Claudeは `text` ブロック、それ以外は `choices[0].message.content`、Cohereは `message.content`）。応答には `tool_delivery: { delivered, kind, seen, forced }` を付ける（`delivered`: 本文を納品callから取り出した／`kind`: `complete`・`truncated`・`malformed`、取り出せなければ `null`／`seen`: 納品callが来た〔使える本文がなかった場合も含む〕／`forced`: `tool_choice` で強制した）。呼び出し元が `extractData = true` なら `{ content, reasoning, tool_delivery }` を返す。
- **ストリーミング**: 本来の `sendRequest`（ST 1.19.1）と同じ手順で送って読み、各チャンクで `{ text, swipes: [], state, toolDelivery }` をyieldする。`text` は納品callから取り出した本文（途中までの引数は救済処理で読む）、callがなければ通常テキスト。`toolDelivery` は非ストリーミングの `tool_delivery` と同じ形。呼び出しを強制したリクエストでは、通常テキストを途中で流さない（`text` は納品callの本文が取り出せるまで空）。呼び出し元は受け取った本文を後ろに足していくため、通常テキストから納品callの本文に切り替わると両者が混ざるからである。最後まで納品callが来なかったときだけ、終わりに通常テキストを1回渡す。toolの断片はSTの `ToolManager.parseToolCalls` を使わず自前で集める（チャットの捕捉状態や、STのfunction calling判定に影響されないため）。形式はOpenAI互換の増分、Cohereの `tool-call-start`／`tool-call-delta`、Claudeの `input_json_delta`、Geminiの `functionCall` と `MALFORMED_FUNCTION_CALL` の `finishMessage`。
- **チャットへの影響なし**: 書き戻し・後処理（`cleanUpMessage`）・Auto-swipe・逐次表示・チャットの捕捉状態（`delivery`）には一切触れない。
- **救済**: Salvage設定に従う（OFFなら切れた引数・失敗したGeminiの呼び出しから本文を取り出さない）。
- **ログ**: `request from <caller> #<番号>` で、接続先・モデル・ストリーミングの有無・`tool_choice` と、結果（delivered／passed through など）と文字数だけを記録する。

## 15. 確認・やり直し

一部の中継サービス（Kie.aiのGemini。OpenAI形式・Gemini形式の窓口とも）は、`tool_choice` / `toolConfig` を上流に渡さない（Kie.aiのサポートが不具合として確認、パラメータ側の回避策なし）。toolは渡るため、呼び出すかどうかはモデル任せになる。そこでアプリケーション層で確認とやり直しを行う。

- **捕捉点**: グローバルの `fetch` を差し替える。`POST /api/backends/chat-completions/generate` で、本文（JSON文字列）の `tools` に `write_reply` があるものだけが対象。チャットの返答（`sendOpenAIRequest`）、`ChatCompletionService.sendRequest`、14章の自前ストリーミングは、いずれもこのURLへ `fetch` で送るため、1か所で全部を扱える。対象外のリクエストは何も変えずに元の `fetch` へ渡す。
- **条件**: 拡張が有効、`retry` がON、強制モードが `auto` 以外。
- **非ストリーミング**: 応答を全部読み、`stripDeliveryCalls`（コピーに対して実行）で呼び出しの有無を見る。呼び出しがあれば、読んだ本文で `Response` を作り直して返す。
- **ストリーミング**: SSEを読みながらイベントを保留し、最初に判断がつくイベントで決める。
  - 呼び出し（OpenAI互換の `delta.tool_calls`、Claudeの `tool_use` ブロック、Cohereの `tool-call-start`、Geminiの `functionCall` パート、`write_reply` を含む `MALFORMED_FUNCTION_CALL`）→ 保留したバイト列を先に流し、残りを元のストリームから流す `Response` を返す。
  - 見える本文（OpenAI互換の `delta.content`、Claudeの `text_delta`、Cohereの `content-delta`、Geminiの `thought` でない `text`）、エラーイベント、呼び出しなしの終了 → その試行を中断（`AbortController`）して送り直す。
  - 推論（`reasoning_content`、Geminiの `thought` パート）、空の本文、使用量などは判断に使わない。
- **上限**: 呼び出しが来なかった試行は `retryMax`（1〜10、既定3）回まで送り直す。上限に達したら、その試行の応答をそのまま返す（ストリームは保留したバイト列から再生する）。
- **接続先のエラー**: 何も生成される前のエラー（HTTP 200のエラー本文〔Kie.aiの `{"code", "msg"}`〕、エラーイベント、読めない本文、読み取り中の切断。思考・出力トークン・`credits_consumed` がどれもないもの）は、別枠で4回まで送り直す。送る前に2・4・6・8秒待つ（Stopで中断できる）。本文は変えない（`tool_choice` も外さない。0.5.5）。生成のあとのエラーは「呼び出しなし」として `retryMax` の枠で数える。
- **HTTPエラー**: ステータスが4xx・5xxの応答はそのまま返す（送り直さない）。呼び出しの有無とは関係がなく、呼び出し元が扱うため（SceneVaultは502/503を自分で再試行する）。HTTP 200で返るエラー本文（Kie.aiの `{"code", "msg"}`）は「呼び出しなし」として送り直す。読み取り中の接続エラーも送り直す。
- **中断**: 呼び出し元の `signal` を各試行の `AbortController` につなぐ。Stopで中断されたら送り直さずに中断を伝える。
- **ログ**: 試行ごとに理由（`plain text instead of a call`、`no call (empty or blocked)` など）と回数、呼び出しが届いた試行の番号を記録する。送り直した試行には、イベント数・JSON本文（ストリームでない）か・終了理由・ブロック理由・思考の文字数・出力トークン数（うち思考）・Kie.aiの `credits_consumed` の合計・エラーコードとメッセージ（120文字まで）・届いた項目のパス（値なし、16個まで）を添える。本文・思考の中身は記録しない。最後の試行は確認せずに渡すが、デバッグログがオンなら `tee` した複製を裏で読んで同じ内容を記録する。送り直すたびに `toastr.info` で通知する。

