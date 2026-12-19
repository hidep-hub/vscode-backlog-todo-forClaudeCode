---
name: backlog-hub-api
description: backlog-dashboard のタスクを整理する（カテゴリ・タグ・親子/EPIC・ワークスペース移動・並べ替え・担当や期日の更新）。外部チケット（GitHub / GitLab / Redmine）との紐づけと解除、取り込みもここ。「タグを付けて」「EPICにまとめて」「別のワークスペースへ移して」「GitLab の issue と紐づけて」という依頼で使う。タスクの起票・コメント・追記・DONE は核のルール（steering の kiro-crew-backlog-rules.md）に従い、このスキルは使わない。
triggers: backlog, タスク整理, タグ, カテゴリ, EPIC, 親子, 並べ替え, ワークスペース移動, 期日, 担当, GitHub Issue, GitLab issue, Redmine, 紐づけ, 外部連携, 取り込み
---

# backlog-dashboard の整理と外部連携（KIRO-CREW 用）

KIRO-CREW（Linux 上）から、PC の backlog-dashboard のタスクを整理する手順。
本家（PC 側の IDE 用ルール）から、整理・外部連携の部分だけを移した。PowerShell や、文字化け対策のための外だしファイルは要らない。Linux は UTF-8 なので、日本語は直書きでよい。

## 先に読むこと
- 核のルール `/home/username/.kiro/steering/kiro-crew-backlog-rules.md`（`BASE`、`actor`、送信のしかた、起票、DONE の決まり）。ここには書き直さない。
- 無人のセッション（定期ジョブなど）では、何も呼ばない。核のルールの「適用範囲」に従う。
- 対応する API 版: 2.40.0（2026-12-19 に `/api/health` で確認。2.37.0 からの変更は、このスキルの手順に影響しないことを確認済み）。

## 共通の作法
- `BASE=http://localhost:3333`。POST は `curl -sS -X POST "$BASE/api/..." -H 'Content-Type: application/json' --data-raw '{...}'`。本文の中に `'` を入れない。
- ファイルを本文にする形（`--data-binary` / `-d` に `@ファイル`）は使わない。安全ポリシーで止まる。
- すべての POST に `"actor":"kiro-crew"` を付ける。ただし `update-task` は `actor` を受け取らず、更新者が `user` になる。
- 実行後は `{"ok":true...}` を確認してから成功と報告する。変更したタスクは `GET $BASE/api/task/<ID>` で読み直して確かめる。
- **ユーザーが頼んだ範囲だけ整理する。** 自己判断で、まとめてタグ付け・まとめて移動をしない。対象が複数なら、一覧を見せて承認を得てから実行する。
- 使わないもの: 削除（`delete-task`、`delete-tasks`、`delete-*`）、バックアップ、ワークスペース作成、週報、CSV、`rules-status`、設定 API（`its-settings`）。必要ならユーザーに頼む。

## 1. カテゴリとタグ
- カテゴリは、システム全体で共通のマスタ。タグは、ワークスペースごと。**どちらも、既存のものだけ付ける。**
- 先に一覧を読む。
  - `GET $BASE/api/categories`
  - `GET $BASE/api/tags?workspace=<projects[].file>`
- カテゴリを付ける: 起票時の `add-task` か、`update-task` に `"category":"<マスタの名前>"` を渡す。マスタにない名前は 400 `unknown_category`。
- タグを付ける・外す（冪等）:
  ```bash
  curl -sS -X POST "$BASE/api/update-task-tags" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-123","add":[17],"remove":[],"actor":"kiro-crew"}'
  ```
  `add` と `remove` は、タグの `id`（数字）の配列。
- **新しいタグ・カテゴリは、自己判断で作らない。** 似た名前が既にないか確認し、ユーザーに聞いてから `create-tag` / `create-category` を使う。`create-tag` が 409 `duplicate_tag` / `similar_tags` を返したら、既存のタグを使う。`confirmSimilar:true` を自分で付けない。

## 2. 親子（EPIC）
- 親子は 2 階層まで。EPIC の状態と期日は、子から決まる。
- 子を作る: `add-task` に `"parentId":"<親のID>"` を渡す。
- 既存タスクを親へ付ける・外す:
  ```bash
  curl -sS -X POST "$BASE/api/attach-to-parent" -H 'Content-Type: application/json' --data-raw '{"taskIds":["BM-124","BM-125"],"parentId":"BM-123"}'
  curl -sS -X POST "$BASE/api/detach-from-parent" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-124"}'
  ```
- 子を持つタスクを、別の子にはできない（3 階層目）。

## 3. 担当・期日・題名の更新
- `POST /api/update-task {taskId, title?, assignee?, startDate?, dueDate?, category?, completedAt?}`。渡した項目だけ更新される。
- **`description` は渡さない。** 全文置換になり、他の更新を消す。説明欄は `append-task-description`（核のルール）で追記する。
- 日付は `YYYY-MM-DD`。`completedAt` は、状態が `done` のタスクだけ。オフセット付き ISO 8601（例 `2026-12-04T10:30:00+09:00`）。

## 4. ワークスペース移動と並べ替え
- 移動: `POST /api/move-task {taskId, targetFile}`。`targetFile` は `projects[].file` の値。タグは、ワークスペース単位なので外れる。ユーザーが指定した時だけ行い、移した後に `GET $BASE/api/task/<ID>` で確かめる。移動後の ID が変わる時は、新しい ID をユーザーに伝え、説明欄に追記する。
- 並べ替え: `POST /api/reorder {orderedIds:[...]}`（2 件以上）。同じ親の子同士、または同じ状態同士だけ。違うと 400。

## 5. 外部連携
外部チケットとの紐づけ・解除・取り込みは、長いので別ファイルにある。**外部連携の依頼では、先に次を読む。**
`/home/username/.kiro/crew/skills/backlog-hub-api/references/external-link.md`
