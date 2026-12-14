# Tool Delivery

モデルに返答全文を `write_reply` 関数の `text` 引数へ書かせ、拡張がその引数を通常のメッセージ本文へ戻す方式のSillyTavern拡張です。履歴にはfunction callを残さず、変換後のテキストだけを残します。モデルがtoolを使わず通常テキストで書いた場合は、そのまま素通しします。

## インストール

リポジトリ: [Sillytavern-Tool-Delivery](https://github.com/GenesisOmniarch/Sillytavern-Tool-Delivery)

SillyTavernの Extensions → Install extension で、次のURLを入力してください（右上のボタンでコピーできます）。

```text
https://github.com/GenesisOmniarch/Sillytavern-Tool-Delivery
```

旧名 `Sillytavern-tool-delivery-extension` で入れている場合も、そのまま更新できます（GitHubが旧URLを新しい名前へ転送します）。設定も引き継がれます。

## 前提設定

- SillyTavern 1.19.0 以降（1.19.0と1.19.1で、拡張が使う部分が同じであることを確認しています）
- AI Response Configuration → Enable function calling: ON
- API Connections → Prompt Post-Processing: None
- 接続先: function calling に対応した Chat Completion の接続先（Google AI Studio / Vertex AI のGeminiを主な対象にしています）
- Streaming: ON（Geminiでは特に推奨。理由は「Geminiでの動作」を参照）

## 設定項目

設定画面の表示言語は、SillyTavernの言語設定が日本語なら日本語になります。

- Tool Deliveryを有効にする（Enable Tool Delivery）: 拡張の有効/無効
- 呼び出しの強制（Forced call mode）: `write_replyを強制`（関数名指定）/ `いずれかのtoolを強制`（required、既定）/ `自動`（強制しない）
  - Geminiでは、required は `functionCallingConfig: { mode: ANY }` に、関数名指定は `functionCallingConfig: { mode: ANY, allowedFunctionNames: [write_reply] }` に変換されます
  - Claude（接続先がClaude）では、どちらの強制モードでも `any` を送ります（SillyTavernのClaude経路は関数名指定を渡せないため）。拡張思考が有効になるリクエストでは、Anthropicが強制を受け付けないので強制しません
- 途中で切れた返答を救済する（Salvage cut-off replies）: 引数が途中で切れた場合や、Geminiの呼び出しが失敗した場合に、取り出せた分の本文を書き戻します
- ストリーミング中に本文を表示する（Show the reply while streaming）: 引数が少しずつ届く接続先で、生成中の本文を表示します
- 呼び出しが返らなければ送り直す（Resend when no call comes back）: 既定でオン。強制したのに `write_reply` の呼び出しが返ってこなかったとき、画面に出す前に自動で送り直します（下の「確認・やり直し」を参照）
- 送り直す上限回数（Max resends）: 1〜10回（既定3回）。最初の1回とは別に数えます
- デバッグログ（Debug logging）: 拡張の動きを、設定欄の中の「デバッグログ」欄に記録します（下が新しい、最新300行）。開発者ツールのないスマホでも見られます。同じ内容はブラウザのコンソールにも `[ToolDelivery]` 付きで出ます
  - 記録するもの: 拡張とSillyTavernのバージョン、この拡張の設定、差し替えの成否、生成ごとの番号（`#1` など）と種類、接続先・モデル名・ストリーミングの有無・リクエストに含まれるtool名、`tool_choice` とそう決めた理由、`write_reply` の開始、他のtoolの呼び出し、終了理由（`STOP` / `MAX_TOKENS` / `MALFORMED_FUNCTION_CALL` など）、書き戻し・救済・後処理の前後の文字数、Auto-swipeの判定
  - 記録しないもの: 本文（返答・ユーザー発言・プロンプト・Geminiの `finishMessage`）、プリセットの名前や値（温度、Min P、最大トークン、Reasoning Effortなど）。エラーメッセージは本文を含みうるので、短い英数字だけのもの以外は種類だけを記録します
  - 生成ごとに `==` で始まる要約を1行出します。結果は次のどれかです: 書き戻した（`delivered`）／救済して書き戻した（`salvaged`）／toolを使わず通常テキストで返したので素通しした（`passed through`）／空だった（`empty`）
  - 「要約と問題だけ表示」に切り替えると、要約・警告（`[!]`）・エラー（`[x]`）だけに絞れます
  - 「コピー」は、先頭に環境情報（バージョン・この拡張の設定・最後のリクエストの接続先とモデル）を付けてコピーします。不具合の報告にそのまま使えます
  - 警告とエラーは、デバッグログがOFFでも記録し、ログ欄を表示します
  - 起動時の記録は読み込み時にしか出ないので、ONにすると環境情報をその場でもう一度記録します

## 仕組み

1. ステルスtool `write_reply`（引数は `text` 文字列のみ）を登録します
2. リクエスト確定時に `tool_choice` を設定して呼び出しを強制します（リクエストに `write_reply` が含まれる場合だけ）。値は接続先に合わせます（Claudeは `any`、思考ありのClaudeは強制なし）
3. 納品callを、SillyTavernのtool処理より手前で捕捉して取り除きます（ストリーミングは `parseToolCalls`、非ストリーミングは `hasToolCalls` の段階）。SillyTavernは納品callを見ないので、空の返答メッセージの削除もtool結果の再生成ループも起きません
4. 捕捉した `text` に、SillyTavernが通常の返答に掛けるのと同じ後処理（`cleanUpMessage`）を掛けます。「AI Output」に適用されるRegex、停止文字列、名前の接頭辞の除去、前後空白の除去などが、通常の返答と同じように効きます
5. 後処理したテキストを、生成開始時またはMESSAGE_RECEIVEDで記録した返答メッセージへ書き戻します（`mes` と `swipes[swipe_id]` の両方）。書き込み先がユーザーの発言だった場合は上書きせず、新しいAIメッセージを追加します
6. 引数JSONが途中で切れている場合は、切断位置までの本文を救済します（不完全なエスケープは推測せず捨てます）
7. 同じ返答で他のtoolも呼ばれた場合は、SillyTavernがそれらのtoolを実行した直後に書き戻します。空の返答メッセージが削除されていれば新しいAIメッセージとして追加するので、tool結果を受けた再生成で本文が消えることはありません
8. MESSAGE_RECEIVEDの最初のリスナーとして書き戻すので、ストリーミング時は翻訳・TTSなど他の拡張も書き戻し後の本文を受け取ります
9. Auto-swipeを有効にしている場合は、書き戻した本文に対して同じ判定（最小文字数・禁止語）をやり直し、当てはまればSillyTavernと同じようにスワイプします（Stopで止めた生成は除く）

## 確認・やり直し（強制が効かない接続先向け）

中継サービスの中には、強制の指定（`tool_choice` / `toolConfig`）を上流に渡さないものがあります（例: Kie.ai。サポートが不具合として確認済み）。この場合、モデルが `write_reply` を使うかどうかは毎回モデル任せになり、呼び出しを使わなかった返答だけが安全フィルターで止まる、といったことが起きます。パラメータ側に回避策がないため、拡張機能の側で「呼び出しが返ってきたか確かめ、返ってこなければ送り直す」ようにしています。

- 対象: `write_reply` を付けたリクエストだけです（チャットの返答と、SceneVault などの他の拡張機能からのリクエスト）。「呼び出しの強制」が `自動` のときと、Continue / Impersonate など `write_reply` が付かない生成は対象外です
- 確かめ方: 応答がSillyTavernに渡る前に、拡張機能が中身を確かめます
  - 呼び出しが来た → そのまま渡します
  - 普通の文章が来た／空だった（フィルターで止まった場合を含む）／エラーが返った → その応答は捨てて、同じリクエストを送り直します。捨てた応答は画面に出ず、スワイプにも残りません
- ストリーミングでは、最初に「呼び出し」か「普通の文章」が届いた時点で判断します。普通の文章なら、その時点で受信を打ち切って送り直すので、最後まで生成させるより使うクレジットが少なく済みます
- 推論（思考）は判断に使いません。そのため、呼び出しか普通の文章が届くまでは、推論も画面に表示されません（判断のあとにまとめて表示されます）
- 上限回数まで送り直しても呼び出しが返らなければ、最後の応答をそのまま渡します（普通の文章ならそのまま表示、止められていれば今までどおり空やエラーになります）
- **接続先のエラー**（Kie.ai の `{"code": 500, "msg": "Network error..."}` のように、何も生成される前に返るエラー）は、上の上限回数とは別に、最大4回まで送り直します。すぐには送らず、2秒・4秒・6秒・8秒と待ってから送ります（一時的な障害のため）。送り直しでも `tool_choice`（強制）はそのまま付けます（0.5.3 では2回目のエラーから外していましたが、0.5.5 でやめました）。Kie.ai はこのエラーにクレジットを付けていないため、送り直しても料金はかからないと考えられます
- HTTP エラー（キーの誤り、利用制限、サーバーの不調など）は、呼び出しとは関係がないので送り直さず、そのまま渡します。Kie.ai のように HTTP 200 でエラー内容を返す接続先では、そのエラーは「呼び出しが返らなかった」とみなして送り直します
- 送り直すたびに、画面の右上に「送り直しています（1/3）」のような通知が出ます。デバッグログにも理由と回数を記録します（本文は記録しません）
- デバッグログには、送り直した応答ごとに「何が返ってきたか」も記録します: 受け取ったイベント数、終了理由（`content_filter`・`PROHIBITED_CONTENT` など）、ブロック理由、思考の文字数、出力トークン数、Kie.ai が報告した消費クレジット（`credits`）、エラーコード、届いた項目の名前（値は記録しません）。デバッグログがオンのときは、最後にそのまま渡した応答についても同じ内容を記録します
- 送り直した分のクレジットがかかります。強制が効いている接続先では、最初の1回で呼び出しが返るので、送り直しは起きません
- 呼び出しの前に普通の文章を書いてから呼び出すモデルでは、その文章の時点で送り直しになります。その場合は、この設定をオフにしてください

## 他の拡張機能との連携（SceneVault など）

SceneVault の推敲のように、拡張機能がチャットの外で送るリクエストにも、`write_reply` 方式を使えます。SillyTavern はこうしたリクエストにtoolを付けないので、何もしなければモデルは通常テキストで返します。

- 対応している拡張機能（SceneVault 1.9.0 以降）は、リクエストに目印を付けて送ります。この拡張がそれを見て `write_reply` と `tool_choice` を付け、返ってきた呼び出しから本文を取り出して、通常テキストとしてその拡張機能に返します
- 設定はチャットと共通です（有効/無効・呼び出しの強制・救済）。「Enable function calling」がOFFの接続や、この拡張を無効にしているときは、目印を外して普通に送ります（素通し）。素通しにしたときは、その理由をデバッグログに `sent without write_reply (理由)` として記録します
- 接続プロファイル経由のリクエストにも `write_reply` を付けます。0.5.3 以前は、プロファイルの「Prompt Post-Processing: None」が `none` という値で保存されるのを SillyTavern の判定が None と認めないため、プロファイル経由のリクエストを素通しにしていました（ログに `function calling is off or not supported for this connection`）。0.5.4 から直っています。また、tools なしの種類（Strict・Merge など）でも、リクエストに過去のtool呼び出しがなければ付けます（この設定が変えるのは会話の中の過去のtool呼び出しだけのため）
- 呼び出しを強制しているとき（既定）は、リクエストの最後のユーザーメッセージの末尾に、呼び出しを言葉で求める指示（`Your entire response must be a single write_reply call. …`）を足します。Kie.ai のように `tool_choice` を無視する接続先では、呼び出すかどうかがモデル次第になるためです（Kie.ai の案内も「プロンプトでの指示＋確認・やり直し」です）。通常チャットではプリセットに書いた指示が届きますが、SceneVault などの依頼は拡張機能が自分のプロンプトで送るので、この拡張が足します（0.5.6 から）
- 取り出した本文はチャットには書き込まず、後処理（Regex・トリム）も掛けません。呼び出し元の拡張機能がそのまま受け取ります
- デバッグログには `request from SceneVault #1: delivered (...)` のように、呼び出し元と結果だけを記録します（本文は記録しません）
- 対応している接続先の形式はチャットと同じです（OpenAI互換・Claude・Gemini・Cohere。Cohereはストリーミングにも対応）。Geminiの `MALFORMED_FUNCTION_CALL` からの救済もストリーミング時に効きます
- 呼び出しを強制しているとき（既定）、ストリーミング中は `write_reply` の本文だけを渡し、呼び出しの前にモデルが書いた通常テキストは渡しません（呼び出し元の表示で2つが混ざらないようにするため）。最後まで呼び出しが来なかったときだけ、終わりに通常テキストを渡します
- 呼び出し元には結果の情報（`toolDelivery`／`tool_delivery`）も渡します。応答が途中で切れて本文を取り出せなかったときなどに、呼び出し元が正しい理由を表示できます

拡張機能の開発者向け: `globalThis.ToolDelivery`（`apiVersion: 1`）の `acceptsRequests()` が `true` のとき、`ChatCompletionService.sendRequest` に渡すリクエスト（接続プロファイル経由なら `ConnectionManagerRequestService.sendRequest` の `overridePayload`）に `tool_delivery: { caller: '拡張機能名' }` を入れてください。戻り値の形は `ChatCompletionService.sendRequest` と同じです。`lastRequest('拡張機能名')` で、その拡張の直近のリクエストに `write_reply` を付けたかどうかと、付けなかった理由（`{ id, writeReply, reason, retry }`）が分かります（0.5.4 から）。確認・やり直しが上限で諦めたとき（ストリーミング）は、`retry` と、ストリームの `toolDelivery.retry` に、各回の終了理由（`content_filter` など）・エラー・トークン数が入ります（0.5.5 から）。詳しくは `docs/SPEC.md` の14章を参照してください。

## Geminiでの動作

- Geminiは関数の引数を、少しずつではなく完成した形でまとめて送ってきます。このため:
  - 引数が途中で切れた状態で届くことはなく、引数からの救済は起きません
  - ストリーミング中の逐次表示も効きません（本文は呼び出しが届いた時点でまとめて表示されます）
- 長い文字列を引数に書かせると、Geminiは呼び出しの生成に失敗することがあります（終了理由 `MALFORMED_FUNCTION_CALL`）。このとき返答は空になりますが、Geminiは書こうとした呼び出しを `finishMessage` に入れて返すので、拡張はそこから本文を救済します。`print(default_api.write_reply(text="..."))` のようなPython風の書き方や、`<ctrl46>` で囲む書き方に対応しています
- この救済は、接続先がGoogle AI Studio / Vertex AI（Geminiの元の形式）のときに効きます。NanoGPTやOpenRouterなどOpenAI互換の中継を通す場合、中継が `finishMessage` を渡すかは中継次第で、確認できていません。デバッグログの終了理由（`finish reason`）で、中継が何を返しているかを確認できます
- この救済はストリーミング時だけ効きます。非ストリーミングでは、SillyTavernのサーバーが失敗した応答をエラー（Candidate text empty）に変えて `finishMessage` を捨てるため、拡張からは取り出せません
- 呼び出しと一緒に通常のテキストも返ってきた場合は、呼び出しの本文で置き換えます

## 既知の制限

- Continuation / impersonation / quiet生成ではtool callが使えないため、通常テキストへフォールバックします
- 上流がtool_choiceの関数名指定を受けるかは経路依存です。既定は「いずれかのtoolを強制」（required）です。関数名指定に切り替えて拒否される場合は、required に戻してください
- 非ストリーミングでは、SillyTavernが返答メッセージを保存してMESSAGE_RECEIVEDを発火した後でしか納品callを捕捉できません。このため、MESSAGE_RECEIVEDやCHARACTER_MESSAGE_RENDEREDに反応する他の拡張は空テキストを受け取ります（ストリーミングでは起きません）
- 後処理とAuto-swipeの判定には、SillyTavern本体のモジュール（`script.js` の `cleanUpMessage`、`power-user.js` の `generatedTextFiltered`）を読み込んで使います。読み込めない版では、その処理を飛ばしてそのまま書き戻します（コンソールに警告が出ます）
- 1回の返答で `write_reply` が複数回呼ばれた場合は、空行で連結して1つの返答にします
- 引数断片は増分形（連結してよい形）を前提にしています。累積スナップショット形で届く上流では本文が重複します
- ToolManagerの差し替えが効かない版では、最終手段としてtoolのactionで受け取り、新しいAIメッセージとして書き戻します。この経路では切断時の救済は効きません

## 開発

仕様の正本は `docs/SPEC.md` を参照してください。

変換ロジックの確認（SillyTavern 1.19.1の生成フローを模擬したもの。実SillyTavernではありません）。OpenAI互換・Gemini・Claude・Cohereの応答形式を再現しています。GitHub Actionsでもpushのたびに同じものを実行します:

```bash
node --check index.js
node tools/mock-test.mjs
```
