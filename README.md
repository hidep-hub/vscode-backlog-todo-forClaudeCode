# backlog-dashboard

**AIエージェントと協働するための、SQLiteバックログ管理システム。**

![長いチャットで生まれた「やること」をタスク化し、ワークスペース単位のかんばんに集約するイメージ](./images/backlog-hero.png)

## こんなことで困ったことないですか？

- チャットで決めたことや、前回の判断理由を見つけられない
- 同じ依頼でも、AIが前回と違う進め方をして戸惑う
- 一つの長いスレッドに作業が積み重なり、文脈が重くなる
- 「できました」だけが残り、何をどう進めたか追えない

## backlog-dashboardを使うとこうなる

![会話からタスクを抽出し、かんばんで一元管理するフロー](./images/backlog-detail.png)

- やりたいことをAIと整理してタスク化し、**SQLite DBへ一元登録**する
- **1タスク＝1チャットセッション**を基本に、必要な文脈だけを引き継げる
- 実行中のタスクはカードが光り、AIが今何をしているかひと目で分かる
- 途中で生まれた追加要望もすぐに登録でき、アイデアを取りこぼさない
- タスクIDを指定すれば、説明欄と成果物から作業の文脈を復元できる

「できた」で終わる会話から、**何を・なぜ・どうやったかを後から辿れる開発**へ。

## 主な機能

| 機能 | できること |
|---|---|
| かんばんボード | TODO / READY / DO / DONEごとにタスクをリアルタイム表示 |
| 実行中インジケータ | 実行中タスクと担当AIをボード・ステータスバーで表示 |
| Epic（親子タスク） | 大きな作業を子タスクに分解し、進捗を自動集計 |
| 今日やるピン | 今日着手するタスクだけに絞り込み |
| 達成感モード | 今日完了したタスクを表示 |
| 検索・一括操作 | タスク検索、複数選択、移動、削除、GitHub Issue化 |
| ワークスペース連携 | カードからVS Code / Kiroでワークスペースを開く。新規作成も可能 |
| 履歴・成果物 | 操作履歴、説明、担当、日付、成果物をタスクへ記録 |
| テーマ | Dark / Light / System とアクセントカラーを設定 |

### 画面イメージ

![Epicカードを開いたときのミニボード](./images/epic-miniboard.png)

![タスク検索モーダル](./images/task-search.png)

![複数選択したカード](./images/multiselect-card.png)

## GitHub Issueと二重管理にならない

個人の「次やること」とチームのGitHub Issueを別々に持つと、紐付けや完了反映が漏れがちです。backlog-dashboardは次を提供します。

- Open Issueを取り込み、バックログタスクとして管理
- タスクからGitHub Issueを作成（複数選択にも対応）
- 紐づいたタスクを完了すると、Issueへ完了コメントを投稿してclose
- カードからGitHub Issueを直接開く

![GitHub Issueと紐づいたカード](./images/github-card.png)

## Redmine / GitLabのチケットも取り込める

GitHub以外の社内チケット管理（Redmine、GitLab）を使っている場合も、既存チケットをバックログタスクとして取り込めます。

- ワークスペース単位でRedmine／GitLabそれぞれの接続先URLとトークンを設定（トークンはホスト単位で共有）
- Redmineはトラッカーを選んで一覧を取得し、親子関係（最大2階層）を保ったまま取り込み
- GitLabはプロジェクト単位で一覧を取得して取り込み（親子構造の概念が無いため、取り込み後はすべてトップレベルのタスクになります）
- どちらも取り込みは1回につき最大500件、ステータスは常に`todo`で作成（外部側のステータスは引き継ぎません）
- カードから元のRedmine／GitLabのチケットを直接開けます
- 外部システムへの書き込みは行いません（取り込みは読み取り専用です）

## 使い方のイメージ

1. **計画**: 「〇〇をやりたい」とAIへ伝え、タスクに分解して登録する
2. **実行**: 「BT-007やって」とIDを指定する。AIが説明欄・成果物を読み、DOと実行中を記録して始める
3. **可視化**: ダッシュボードで進捗と実行中のAIを確認する
4. **完了**: 成果物・実施結果をタスクに残し、完了へ更新する
5. **追加**: 思いついたことはUIまたはAI経由でその場で登録する

## データと運用

タスク、親子関係、状態、担当、期日、実行状態、成果物、履歴の正本は `backlogDir/backlog.sqlite3` です。UIとAIエージェントはREST APIだけを通じて操作します。SQLite DB、`config.json`、またはタスクデータを直接編集しないでください。

複数ワークスペースを一つのダッシュボードに登録できます。各ワークスペースにはIDプレフィクスを割り当て、タスクの文脈と履歴を分離します。ワークスペース追加は `POST /api/create-workspace` で行います。

## インストール

### 前提条件

- Node.js 22.5以上
- localhostで利用できるポート（既定値: 3333）
- Claude Code、Codex、Kiroなど、運用ルールを読み込めるAIエージェント環境

### 起動

```powershell
cd backlog-dashboard
npm install
npm start
```

`config.json` の `backlogDir` にSQLite DBの格納先、`projects[]` に表示するワークスペースを設定します。起動後、`GET /api/health` が `{"status":"ok"}` を返せば利用できます。

### 新規環境への導入

アプリケーションの正本は、このリポジトリ直下の `backlog-dashboard/` です。AIエージェント用スキル配下のassetsからアプリをコピーせず、正本リポジトリをcloneして導入します。

利用者が行う操作は次のとおりです。

1. リポジトリをcloneし、設定ファイルを作成します。

   ```powershell
   git clone https://github.com/hidep-hub/vscode-backlog-todo-forClaudeCode.git
   cd vscode-backlog-todo-forClaudeCode
   Copy-Item .\backlog-dashboard\config.json.example .\backlog-dashboard\config.json
   # config.json の port、backlogDir、defaultWorkspaceParent、projects[] を利用環境向けに設定する
   ```

2. `config.json` の `backlogDir` と同じディレクトリを作成します。既定値のままなら次のコマンドです。`backlogDir` を変更した場合は、その変更先を指定してください。

   ```powershell
   New-Item -ItemType Directory -Force -Path "$HOME\.backlog"
   ```

3. 利用するAIエージェントの運用ルールを配備します。リポジトリのルートで、使うエージェントのスクリプトだけを実行してください。

   ```powershell
   # Claude Code
   .\scripts\install-claude-backlog.ps1

   # Codex
   .\scripts\install-codex-backlog.ps1

   # Kiro
   .\scripts\install-kiro-backlog.ps1
   ```

   複数のエージェントを使うPCでは、まとめて同期できます。

   ```powershell
   .\scripts\install-agent-rules.ps1
   ```

4. ダッシュボードを起動します。

   ```powershell
   cd .\backlog-dashboard
   npm install
   npm start
   ```

起動後に `GET /api/health` が200を返すことを確認してください。Claude Code / Codexの導入スクリプトは、既存の設定をタイムスタンプ付き`.bak`へ退避してから更新します。Kiroの導入スクリプトは、`~/.kiro/skills/`配下に`.bak`フォルダがあるとスキルが重複して表示されるため、`.bak`を作らずに上書きします。既存のダッシュボードへワークスペースを追加する場合は、`POST /api/create-workspace` を使います。

### 更新時のルール同期

`git pull` はリポジトリ内のルール正本を更新しますが、ホームディレクトリにあるClaude Code / Codex / Kiroのグローバル設定は更新しません。APIの追加・変更・廃止を含む運用ルールを取り込むには、pull後に次を実行してください。

```powershell
.\scripts\install-agent-rules.ps1
```

このスクリプトはversionだけを更新するものではなく、正本のルール全文とエージェント用スキルを配備します（Claude Code / Codexは`.bak`付き、Kiroは`.bak`なし）。API実装の変更履歴は `git log -p -- backlog-dashboard/server.js` で確認できます。

### Windows起動時の自動起動

任意で `backlog-dashboard/scripts/register-startup-task.ps1` を実行すると、ログオン時にダッシュボードを非表示で起動できます。解除には `unregister-startup-task.ps1` を使います。

更新後の再起動は、VS Code のPowerShellターミナルまたはWindows Terminalから次を実行します。スクリプトは起動元の端末とは独立したタスクスケジューラ経由でダッシュボードを起動するため、完了後はターミナルを閉じてもダッシュボードは継続します。

```powershell
.\backlog-dashboard\scripts\restart-startup-task.ps1
```

このスクリプトはポート3333のプロセスとヘルスエンドポイントを確認し、対象の `node server.js` だけを停止します。再起動後は `package.json` と同じAPIバージョンになったことを確認して終了します。ポートを握るプロセスはTCPの待ち受け状態（LISTEN）ではなくソケットの所有者で特定するため、起動から時間が経ってLISTEN行が見えなくなった環境でも停止できます。結果は `backlog-dashboard/logs/restart.log` に1行ずつ残り、画面の再起動で「完了を確認できませんでした」と出た時はここに原因が書かれています。

## APIと仕様

主要APIは、ボード取得、タスク追加・更新、状態変更、実行中切替、ワークスペース登録、履歴取得を提供します。書き込みはUTF-8の `application/json` を使い、AIエージェントは操作時に `actor` を指定します。

詳細は [現行仕様書](design-docs/backlog-dashboard-spec.md) を参照してください。
