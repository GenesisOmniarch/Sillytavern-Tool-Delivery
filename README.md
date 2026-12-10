# Sillytavern-tool-delivery-extension

モデルに返答全文を `write_reply` 関数の `text` 引数へ書かせ、拡張がその引数を通常のメッセージ本文へ戻す方式のSillyTavern拡張です。履歴にはfunction callを残さず、変換後のテキストだけを残します。モデルがtoolを使わず通常テキストで書いた場合は、そのまま素通しします。

## インストール

リポジトリ: [Sillytavern-tool-delivery-extension](https://github.com/GenesisOmniarch/Sillytavern-tool-delivery-extension)

SillyTavernの Extensions → Install extension で、次のURLを入力してください（右上のボタンでコピーできます）。

```text
https://github.com/GenesisOmniarch/Sillytavern-tool-delivery-extension
```

## 前提設定

- AI Response Configuration → Enable function calling: ON
- API Connections → Prompt Post-Processing: None
- 接続先: function calling に対応した Chat Completion の接続先

## 設定項目

- Enable tool delivery: 拡張の有効/無効
- Forced call mode: `Force write_reply`（関数名指定）/ `Force any tool`（required）/ `Auto`（強制しない）。上流が関数名指定を受けない場合は required へ落としてください
  - Claude（接続先がClaude）では、どちらの強制モードでも `any` を送ります（SillyTavernのClaude経路は関数名指定を渡せないため）。拡張思考が有効になるリクエストでは、Anthropicが強制を受け付けないので強制しません
- Debug logging: コンソールへ状態だけを出します。本文はログに残しません

## 仕組み

1. ステルスtool `write_reply`（引数は `text` 文字列のみ）を登録します
2. リクエスト確定時に `tool_choice` を設定して呼び出しを強制します（リクエストに `write_reply` が含まれる場合だけ）。値は接続先に合わせます（Claudeは `any`、思考ありのClaudeは強制なし）
3. 納品callを、SillyTavernのtool処理より手前で捕捉して取り除きます（ストリーミングは `parseToolCalls`、非ストリーミングは `hasToolCalls` の段階）。SillyTavernは納品callを見ないので、空の返答メッセージの削除もtool結果の再生成ループも起きません
4. 捕捉した `text` を、生成開始時またはMESSAGE_RECEIVEDで記録した返答メッセージへ書き戻します（`mes` と `swipes[swipe_id]` の両方）。書き込み先がユーザーの発言だった場合は上書きせず、新しいAIメッセージを追加します
5. 引数JSONが途中で切れている場合は、切断位置までの本文を救済します（不完全なエスケープは推測せず捨てます）
6. 同じ返答で他のtoolも呼ばれた場合は、SillyTavernがそれらのtoolを実行した直後に書き戻します。空の返答メッセージが削除されていれば新しいAIメッセージとして追加するので、tool結果を受けた再生成で本文が消えることはありません
7. MESSAGE_RECEIVEDの最初のリスナーとして書き戻すので、ストリーミング時は翻訳・TTSなど他の拡張も書き戻し後の本文を受け取ります

## 既知の制限

- ストリーミング中は本文が逐次表示されず、生成完了時に一括表示されます（tool引数の逐次復元は今後の課題）
- Continuation / impersonation / quiet生成ではtool callが使えないため、通常テキストへフォールバックします
- 上流がtool_choiceの関数名指定を受けるかは経路依存です。拒否される場合は「Force any tool」へ落としてください
- 書き戻すテキストには、SillyTavernが通常の返答に行う後処理（「AI Output」に適用され、表示専用でもプロンプト専用でもないRegex、前後空白の除去など）が掛かりません。表示専用Regexとプロンプト専用Regexは従来どおり効きます
- Auto-swipe を有効にしている場合、その判定は書き戻し前の空テキストに対して行われます
- 非ストリーミングでは、SillyTavernが返答メッセージを保存してMESSAGE_RECEIVEDを発火した後でしか納品callを捕捉できません。このため、MESSAGE_RECEIVEDやCHARACTER_MESSAGE_RENDEREDに反応する他の拡張は空テキストを受け取ります（ストリーミングでは起きません）
- 1回の返答で `write_reply` が複数回呼ばれた場合は、空行で連結して1つの返答にします
- 引数断片は増分形（連結してよい形）を前提にしています。累積スナップショット形で届く上流では本文が重複します
- ToolManagerの差し替えが効かない版では、最終手段としてtoolのactionで受け取り、新しいAIメッセージとして書き戻します。この経路では切断時の救済は効きません

## 開発

仕様の正本は `docs/SPEC.md` を参照してください。

変換ロジックの確認（SillyTavern 1.19.1の生成フローを模擬したもの。実SillyTavernではありません）:

```bash
node --check index.js
node tools/mock-test.mjs
```
