---
name: install-backlog-hub
description: Use when a user asks to use backlog-dashboard in a new workspace, add a workspace to the shared dashboard, or set up the Kiro rules. Operate the SQLite-backed shared backlog through its localhost REST API only.
---

# install-backlog-hub（Kiro）

常時の運用ルールはグローバル版 `~/.kiro/steering/backlog-hub-rules.md` を読むこと。共通のAPI仕様・安全作法・タスクライフサイクルは `AGENTS.md.sample` と同じである。

## 新規インストール

1. 正本リポジトリを利用者が指定した親ディレクトリへcloneする。
   ```powershell
   git clone https://github.com/hidep-hub/vscode-backlog-todo-forClaudeCode.git
   ```
2. clone先の `backlog-dashboard/` で `config.json.example` を `config.json` へコピーし、`port`、`backlogDir`、`defaultWorkspaceParent`、`projects[]` を利用環境向けに設定する。
3. `backlog-dashboard/` で `npm install` の後に `node server.js` を起動し、`GET /api/health` の200応答を確認する。
4. 必要に応じて `backlog-dashboard/scripts/register-startup-task.ps1` で自動起動を登録する。

## 既存ダッシュボードへのワークスペース追加

1. `GET http://localhost:<port>/api/health` で稼働中のダッシュボードを確認する。
2. 利用者と `file`、未使用の`prefix`、`name`、`workspace`を確認する。
3. `POST /api/create-workspace {file, prefix, name?, workspace?}` をUTF-8 JSONで呼ぶ。`config.json`、SQLite、旧Markdownを直接編集しない。
4. `GET /api/workspace-overview` の`workspaceMap`と、テストタスクの採番を確認する。テストタスクはAPIで論理削除する。

## Kiroルールの配置・更新

リポジトリの `scripts/install-kiro-backlog.ps1` を実行する。このスクリプトは、リポジトリ内の `.kiro/skills/install-backlog-hub/assets/backlog-hub-rules.md`（配布元の中間ファイル。正本`AGENTS.md.sample`と`install-agent-rules.ps1`で同期）を元に、既存の `~/.kiro/steering/backlog-hub-rules.md` と `~/.kiro/skills/install-backlog-hub` を上書きして更新する。**`.bak`は作らない**（Kiroは`~/.kiro/skills/`配下のフォルダを全て走査するため、`.bak-日時`のフォルダがあると同名スキルとして増えて見える。配布物の原本はGit管理）。旧`~/.kiro/skills/backlog-dashboard`が残っている場合は、`~/.kiro/backups/backlog-hub/`へ移す。
