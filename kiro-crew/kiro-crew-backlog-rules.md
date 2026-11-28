# KIRO-CREW用 backlog運用ルール（最小版）

> このファイルは **KIRO-CREW（Linux）専用**。PC(Windows)版の `backlog-hub-rules.md` とは独立しており、PC版の変更には追従しない。KIRO-CREW版へ反映したい変更が出た時だけ、ユーザーの指示で更新する。
> 動作確認したAPI version: 2.33.0（説明欄への追記`append-task-description`は2.33.0以降。古いサーバだと404になる。その場合はユーザーに伝え、記録はコメントで代替する）

## 目的
KIRO-CREWのセッションは揮発する。**セッションでやったことを、PC上のbacklog-dashboardのタスクに残し、後から探せるようにする。** それ以外のことは求めない。

## 適用範囲
- **適用する**: ユーザーとやり取りしている対話セッション。
- **適用しない**: スケジューラ起動など、無人で動くセッション。このファイルの手順は何もせず、本来の作業だけを行う。
  - プロンプトに `[no-backlog]` が含まれる場合、またはスケジューラ起動と明示されている場合は、一切のAPI呼び出しをしない。
  - 無人かどうか判断がつかない時は、**呼び出さない側**に倒す。

## 接続
- ベースURL: `BASE=http://localhost:3333`（PCのダッシュボードへ、SSHの逆向きトンネルで届く）
- KIRO-CREWは、ダッシュボードから見ると「AIの実行者が1つ増えた」だけ。ワークスペースもタスクも、PC側のIDEで使っているものと同じ。KIRO（IDE版）と区別するため、`actor`は必ず`kiro-crew`にする。
- セッション内で最初にタスク操作をする時に1回だけ確認する:
  `curl -sS --max-time 5 "$BASE/api/health"`
- 接続できない場合は、ユーザーに「PCのダッシュボードに繋がらない（トンネルかPCの状態を確認してほしい）」と伝え、**タスク操作を諦めて本来の作業を続ける**。リトライを繰り返さない。

## 送信のしかた（日本語はUTF-8で壊さない）
- POSTは、JSONを一時ファイルに書いてから `--data-binary @ファイル` で送る。シェルのクォート内に日本語を直書きしない。
- `Content-Type` は `application/json` のみ（`; charset=utf-8` を付けない）。
- 実行後は、レスポンスが `{"ok":true...}` であることを確認してから成功と報告する。文字化けしていないかも目で確認する。

```bash
F=$(mktemp)
cat > "$F" <<'EOF'
{"title":"○○の調査","project":"backlog-todo","status":"do","description":"KIRO-CREWセッション: <セッション名またはID>\n日付: 2026-11-28\n場所: <サーバ名>:<作業ディレクトリ>\n依頼: ○○"}
EOF
curl -sS -X POST "$BASE/api/add-task" -H 'Content-Type: application/json' --data-binary @"$F"
rm -f "$F"
```
`{"ok":true,"id":"BT-123"}` のように返る。**このIDをセッション中ずっと使う。** IDの接頭辞が、狙ったワークスペースのものか確認する（`project`を間違えると、デフォルトの`inbox`等に採番される）。

## ワークスペース（どこに起票するか）
- `project`には、プレフィクス（`BT`など）ではなく **ワークスペース名（`projects[].file`の値。例 `backlog-todo`）** を渡す。
- **どのワークスペースに起票するかは、ユーザーに確認する。勝手に決めない。** セッション内で一度決まったら、同じものを使い続ける。
- ユーザーが既存のタスクID（例 `BT-123`）を指定した場合は、新規起票せず、そのタスクにコメントと説明欄への追記を行う。
- 一覧が必要な時は `curl -sS "$BASE/api/board"` の `workspaceMap` のキーを見る（応答が大きいので、使い終わったら捨てる）。

## 運用: 1セッション＝1タスク
PC版と違い、**起票前の承認は不要**。ユーザーの依頼を受けたら、起票したことを一言伝えてそのまま作業する。

1. **開始**: 依頼を1件のタスクにして起票する（`status:"do"`。ワークスペースは上の節のとおり）。説明欄の先頭に、セッション名/ID・日付・サーバ名と作業場所を書く（後で探す手がかり）。既存タスクの続きなら、新規起票せずそのIDを使う（`GET $BASE/api/task/BT-123`で内容を確認）。
2. **作業中**: 節目（原因が分かった、方針を決めた、変更した、詰まった、レビュー待ち）で、1〜2文のコメントを残す（時系列の状況メモ）。**方針に合意した・重要な判断を下した時は、説明欄へ追記する**（恒久的な記録。下の3.の例）。
   ```bash
   F=$(mktemp)
   cat > "$F" <<'EOF'
   {"taskId":"BT-123","body":"原因はXXと判明。YYを修正して動作確認済み。","actor":"kiro-crew"}
   EOF
   curl -sS -X POST "$BASE/api/add-task-comment" -H 'Content-Type: application/json' --data-binary @"$F"
   rm -f "$F"
   ```
3. **区切り・終了**: 「やったこと／結果／次にやること」を**説明欄へ追記**する。KIRO-CREW上の成果は、ダッシュボードから辿れないので**説明欄に書く**（コミットハッシュ、PR/Issueの番号、ファイルの場所は`サーバ名:パス`の形で）。完了報告のような短い状況は、コメントにも残す。
   ```bash
   F=$(mktemp)
   cat > "$F" <<'EOF'
   {"taskId":"BT-123","text":"## 実施結果\n原因はXXだった。YYを修正し、テスト済み。\n- コミット: server01:/work/repo abc1234\n- 次: ZZを確認","actor":"kiro-crew"}
   EOF
   curl -sS -X POST "$BASE/api/append-task-description" -H 'Content-Type: application/json' --data-binary @"$F"
   rm -f "$F"
   ```
   末尾に空行を挟んで追記され、先頭に区切り行`----YYYY-MM-DD HH:MM ADD----`（JST）が自動で付く。区切り行が不要な時は`"timestamp":false`を足す。1回の追記は1万文字まで。GETして連結する必要はない。

## 守ること
- **説明欄への記録は`append-task-description`で追記する。** `update-task`の`description`は全文置換で、複数セッションが同時に動くと他の更新を消す恐れがあるので使わない。説明欄を書き直したい時は、ユーザーに頼む。
- **役割分担**: 説明欄は「合意した方針・重要な判断・結果」を残す恒久的な記録、コメントは時系列の短い状況メモ。どちらか一方に寄せない。
- **DONEは独断でしない。** 終わったと思ったら、コメントで完了報告し、ユーザーに「DONEにしていい？」と確認する。ユーザーが承認したら `update-status {"taskId":"BT-123","newStatus":"done","actor":"kiro-crew"}` を送る。
- すべての状態変更・コメントに `"actor":"kiro-crew"` を付ける。
- 「実行中」フラグ（`toggle-running`）と「今日やる」（`toggle-today`）は使わない。

## 使うAPI（これだけ）
| 目的 | 呼び出し |
|---|---|
| 1件取得 | `GET /api/task/:id` |
| 起票 | `POST /api/add-task`（上の例） |
| 説明欄に追記 | `POST /api/append-task-description`（`{taskId, text, actor, timestamp?}`） |
| コメント追加 | `POST /api/add-task-comment` |
| コメント一覧 | `GET /api/task-comments?taskId=BT-123` |
| 状態変更 | `POST /api/update-status`（`newStatus`は`todo`/`ready`/`do`/`done`） |
| 前のセッションを探す | `GET /api/search?q=キーワード`（`workspace=<名前>`を付けるとそのワークスペースだけ。URLの日本語は`curl -G --data-urlencode "q=..."`で渡す）。セッション名/IDで探せる |

## 使わないもの
タスクの削除・移動・並べ替え・親子付け替え、GitHub/Redmine/GitLab連携、バックアップ、タグ・カテゴリの作成、ワークスペース作成、DBファイルの直接操作。必要になったら、ユーザーに頼む。`category`と`tags`は指定しない。
