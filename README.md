# Tool Delivery (Anti-Truncation) for SillyTavern

モデルに返答全文を `write_reply` 関数の `text` 引数へ書かせ、拡張がその引数を通常のメッセージ本文へ戻す方式のSillyTavern拡張です。履歴にはfunction callを残さず、変換後のテキストだけを残します。モデルがtoolを使わず通常テキストで書いた場合は、そのまま素通しします。

## インストール

SillyTavernの Extensions → Install extension で、このリポジトリのURLを入力してください。

## 前提設定

- AI Response Configuration → Enable function calling: ON
- API Connections → Prompt Post-Processing: None
- 接続先: function calling に対応した Chat Completion の接続先

## 設定項目

- Enable tool delivery: 拡張の有効/無効
- Forced call mode: `Force write_reply`（関数名指定）/ `Force any tool`（required）/ `Auto`（強制しない）。上流が関数名指定を受けない場合は required へ落としてください
- Debug logging: コンソールへ状態だけを出します。本文はログに残しません

## 仕組み

1. ステルスtool `write_reply`（引数は `text` 文字列のみ）を登録します
2. リクエスト確定時に `tool_choice` を設定して呼び出しを強制します
3. レスポンスのtool callを捕捉し、拡張の納品callだけを取り除いてSillyTavernのtool結果再生成ループを止めます
4. 捕捉した `text` をメッセージ本文へ書き戻します。引数JSONが壊れている場合は部分サルベージを試みます

## 既知の制限

- ストリーミング中は本文が逐次表示されず、生成完了時に一括表示されます（tool引数の逐次復元は今後の課題）
- Continuation / impersonation / quiet生成ではtool callが使えないため、通常テキストへフォールバックします
- 上流がtool_choiceの関数名指定を受けるかは経路依存です

## 開発

仕様の正本は `docs/SPEC.md` を参照してください。
