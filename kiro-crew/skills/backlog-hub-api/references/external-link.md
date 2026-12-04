# 外部連携（GitHub / GitLab / Redmine）

タスクと、外部のチケットを結ぶ手順。本家（API 2.37.0）の記述から、KIRO-CREW で使う分を移した。
**こちら側の紐づけを付け外しするだけで、外部のチケットは書き換えない**のが基本。例外は、下の「外に書く操作」の 2 つ。

## 守ること
- **ユーザーが指定したタスクとチケット番号の組だけ**を紐づける。番号を推測で選ばない。
- `source` は `"redmine"` か `"gitlab"`。GitHub は別の API を使う。
- **接続のトークンは、AIは扱わない。** `its-settings` は、読むのも書くのも呼ばない。未設定で 400 が返ったら、ユーザーに「PC の画面で、そのワークスペースの接続設定をしてほしい」と伝える。
- 取り込みは、タスクをたくさん作る。必ず、先にプレビューを見せて承認を得る。

## 外に書く操作（毎回、ユーザーに聞く）
| 操作 | 外で起きること |
|---|---|
| `github-create-issue {taskId}` | GitHub に Issue を新しく作る |
| `update-status` で `done` にする（GitHub の Issue が紐づいているタスク） | 完了のコメントが Issue に付く。同じ Issue に紐づく全タスクが done になると、Issue が close される |

後者は、DONE の確認をする時に、「このタスクは GitHub の Issue #NN に紐づいている。DONE にすると Issue にコメントが付く」と一言添える。

## 紐づける
```bash
curl -sS -X POST "$BASE/api/its-link-issue" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-123","source":"gitlab","issueKey":"12","actor":"kiro-crew"}'
curl -sS -X POST "$BASE/api/github-link-issue" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-123","issueNumber":12,"actor":"kiro-crew"}'
```
- `issueKey` は、チケット番号の数字（`#123` の `#` は付けても取られる）。GitLab は、issue の `iid`（URL の `/-/issues/12` の `12`）。
- 応答は `{ok, source, issueKey, issueUrl, sharedWith}`。結果は `GET $BASE/api/task/<ID>` の `externalLinks` に出る（GitHub は `githubIssueNumber` / `githubIssueUrl`）。
- **上書きになる時**（同じ `source` が既に付いている）: 先に `GET $BASE/api/task/<ID>` で今の `externalLinks` を見て、ユーザーに伝えてから実行する。
- **409 `already_linked` が返った時**: 同じチケットが、他のタスクにも紐づいている。応答の `linkedTaskIds` をユーザーに見せて、「共有してよいか」を聞く。承認を得てから、`"allowShared":true` を付けて、もう一度送る。**自己判断で `allowShared` を付けない。**
- 存在しないチケットは 404。外部の側が失敗した時は 502。

## 解除する
```bash
curl -sS -X POST "$BASE/api/its-unlink-issue" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-123","source":"gitlab","actor":"kiro-crew"}'
curl -sS -X POST "$BASE/api/github-unlink-issue" -H 'Content-Type: application/json' --data-raw '{"taskId":"BM-123","actor":"kiro-crew"}'
```
- こちらの紐づけが消えるだけ。外のチケットは、そのまま残る。
- 紐づけと解除は、履歴（`/api/activity`）に残る。`actor` を必ず渡す。

## 取り込む（外のチケットから、新しいタスクを作る）
1. プレビューを読む。
   - Redmine / GitLab: `GET $BASE/api/its-preview?prefix=<プレフィクス>&source=redmine|gitlab&status=open|all&offset=0`（1 回で最大 500 件。`nextOffset` が `null` でなければ続きがある。`alreadyImported` が `true` のものは取込済み）。Redmine は、トラッカーで絞れる（`trackerId`、一覧は `its-meta`。**Redmine 専用**。GitLab で呼ぶと 400）。
   - GitHub: `GET $BASE/api/github-preview-issues?prefix=<プレフィクス>`
2. 対象の一覧をユーザーに見せて、承認を得る。
3. 取り込む。
   ```bash
   curl -sS -X POST "$BASE/api/its-import" -H 'Content-Type: application/json' --data-raw '{"prefix":"BM","source":"gitlab","keys":["12","15"]}'
   ```
   応答は `{ok, added, skipped, errors}`。取込済みは `skipped`。取り込んだ分は、状態が `todo`。GitLab は、全部トップレベルのタスクになる（親子にならない）。GitHub は `POST /api/github-fetch-issues {prefix, issueNumbers?}`。
4. 取り込み後に、`added` と `skipped` と `errors` の数を報告する。作られたタスクは、`GET $BASE/api/search?q=<チケットの件名>` で見つけて、ユーザーに示す（`/api/board` は応答が大きいので使わない）。

## 取り込みと紐づけの違い
| 目的 | 使う API |
|---|---|
| 外のチケットを、新しいタスクにしたい | `its-import`、`github-fetch-issues` |
| 今あるタスクに、外のチケットを結びたい | `its-link-issue`、`github-link-issue` |
