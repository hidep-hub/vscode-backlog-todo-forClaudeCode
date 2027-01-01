'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const { spawn, execFileSync, execFile } = require('child_process');
const githubClient = require('./github-client');
const { getDb } = require('./db/connection');
const { buildBoardFromDb, buildDoneItemsPage, doneSinceDate, buildTaskDetail, buildSearchResults, buildWorkspaceCounts } = require('./db/board');
const { buildActivity } = require('./db/activity');
const { buildWorkspaceOverview } = require('./db/overview');
const { buildWorkspaceActivity } = require('./db/workspace-activity');
const tasksRepo = require('./db/tasks-repo');
const { shortenAiHeaders } = require('./db/ai-header');
const categoriesRepo = require('./db/categories-repo');
const { createBackupManager } = require('./db/backup');
const { buildTaskCsv } = require('./db/csv-export');
const weeklyReport = require('./db/weekly-report');
const { createTagsApi } = require('./tags-api');
const { createCommentsApi } = require('./comments-api');
const { createAttachmentsApi } = require('./attachments-api');
const { createAvatarsApi } = require('./avatars-api');
const { createCategoriesApi } = require('./categories-api');
const { createItsSettingsApi } = require('./its-settings-api');
const { createItsImportApi } = require('./its-import-api');
const importStatus = require('./db/import-status');
// GitHub Issue⇔Backlogタスクの紐付けを示す固定ラベル(BT-143)
const { BACKLOG_LINK_LABEL } = importStatus;
const { createItsLinkApi } = require('./its-link-api');
const { createExternalCloseApi } = require('./external-close-api');
const { createRulesApi } = require('./rules-sync-api');
const { createRecentCommitsApi } = require('./recent-commits-api');
const { buildWorkspaceRepoMap, normalizeRepoOriginUrl } = require('./workspace-repo');
const itsCredentials = require('./its-credentials');
const { version: API_VERSION } = require('./package.json');

// --- Config ---
const CONFIG_PATH = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PORT = config.port || 3333;
const BACKLOG_DIR = config.backlogDir.replace(/^~/, os.homedir());
const GITHUB_CREDENTIALS_PATH = path.join(__dirname, 'github-credentials.json');
const ITS_CREDENTIALS_PATH = path.join(__dirname, 'its-credentials.json');
// 画像添付の保存先(BT-513)。backlogDir配下でリポジトリの外。初回アップロード時に作られる。
const ATTACHMENTS_DIR = path.join(BACKLOG_DIR, 'attachments');
// BT-548: 差し替えたアバター画像の置き場所
const AVATARS_DIR = path.join(BACKLOG_DIR, 'avatars');

// バックアップ(BT-370)。DBに加え、git管理外の環境ファイルもまとめて取得する。
// 存在しないものは失敗にせずmanifestのskippedに記録される。
const backupManager = createBackupManager({
  getDb: () => getDb(BACKLOG_DIR),
  backlogDir: BACKLOG_DIR,
  apiVersion: () => API_VERSION,
  sources: [
    { rel: 'backlog-dashboard/config.json', abs: CONFIG_PATH },
    { rel: 'backlog-dashboard/github-credentials.json', abs: GITHUB_CREDENTIALS_PATH },
    { rel: 'backlog-dashboard/its-credentials.json', abs: ITS_CREDENTIALS_PATH },
    { rel: 'docs', abs: path.join(__dirname, '..', 'docs') },
    // 画像添付の実体(BT-513)。DBにはメタ情報しか無いため、画像もバックアップに含める。
    { rel: 'attachments', abs: ATTACHMENTS_DIR },
    { rel: 'avatars', abs: AVATARS_DIR }, // BT-548
  ],
});

/**
 * このプロダクト(backlog-dashboard)自体のソースリポジトリURLを、
 * cloneしてきた .git/config の remote origin から取得する（BT-162）。
 * ユーザーごとに異なるgithub-credentials.json（Issue連携先の設定）とは無関係に、
 * 誰の環境でも「最新版を見に行けるリンク」として同じ値になるようにするための実装。
 * gitが使えない/originが無い環境では空文字を返し、呼び出し元でリンクを無効化する。
 */
function resolveRepoOriginUrl() {
  try {
    const output = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
    }).trim();
    if (!output) return '';
    return normalizeRepoOriginUrl(output);
  } catch (e) {
    console.error('[repo-origin-url] Failed to resolve:', e.message);
    return '';
  }
}
const REPO_ORIGIN_URL = resolveRepoOriginUrl();
const REPO_ROOT = path.join(__dirname, '..');

// --- UIからの再起動 (BT-386) ---
let restartInProgress = false;
const RESTART_GUARD_MS = 60 * 1000;

// --- 稼働中コミット情報 (BT-405) ---
// 画面ロゴ下の「v2.3.0 (26a3aad)」表示用。サーバー起動時に1回だけ取得して固定する
// (リクエストのたびに取ると、pullだけして再起動していない状態で実際に動いているコードと食い違うため)。
// 追跡ファイルに未コミットの変更があればdirty=true。git管理外・取得失敗時はnull(画面側はハッシュを出さない)。
function resolveRunningCommit() {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h%x1f%cI%x1f%s'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [shortHash, date, subject] = out.trim().split('\u001f');
    if (!shortHash) return null;
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { shortHash, date, subject, dirty: status.trim().length > 0 };
  } catch {
    return null;
  }
}
const RUNNING_COMMIT = resolveRunningCommit();

// --- Update check (BM-063) ---
// GitHub上のorigin/main(リリース原本)に対し、ローカルがどれだけ遅れているかを
// バックグラウンドで定期監視する。git fetchはネットワークI/Oを伴うため、
// 既存のexecFileSync(同期)ではなく非同期のexecFileを使い、イベントループを
// 長時間ブロックしないようにする。
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30分
let updateCheckState = { updateAvailable: false, aheadBy: 0, checkedAt: null, latestCommit: null, latestVersion: null, commits: [] };

/**
 * origin/mainの最新コミット1件を「短縮ハッシュ|コミット日時|件名」の形式(区切り文字は
 * 0x1Fユニット区切り。コミット件名に"|"が含まれるケースを安全に避けるため)で取得する。
 * @returns {Promise<{shortHash: string, date: string, subject: string}|null>}
 */
function getLatestOriginMainCommit() {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['log', 'origin/main', '-1', '--format=%h%x1f%cI%x1f%s'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          console.error('[update-check] git log (latest commit) failed:', err.message);
          resolve(null);
          return;
        }
        const [shortHash, date, subject] = stdout.trim().split('\u001f');
        if (!shortHash) {
          resolve(null);
          return;
        }
        resolve({ shortHash, date, subject });
      }
    );
  });
}

/**
 * origin/mainのbacklog-dashboard/package.jsonからバージョンを取得する(BT-444)。
 * 取得できない場合(ファイル無し・JSON不正等)はnullを返し、画面側はハッシュだけ表示する。
 * @returns {Promise<string|null>}
 */
function getLatestOriginMainVersion() {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['show', 'origin/main:backlog-dashboard/package.json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          console.error('[update-check] git show (latest version) failed:', err.message);
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(stdout).version || null);
        } catch (e) {
          console.error('[update-check] latest package.json parse failed:', e.message);
          resolve(null);
        }
      }
    );
  });
}

/**
 * 更新確認結果に、起動中のバージョン・コミット(current)を添えて返す(BT-444)。
 * 起動後にgit pullされても、実際に動いているのは起動時点のコードなので、
 * currentは起動時に確定したAPI_VERSION/RUNNING_COMMITを使う。
 */
function withCurrent(state) {
  return {
    ...state,
    current: { version: API_VERSION, shortHash: RUNNING_COMMIT ? RUNNING_COMMIT.shortHash : null },
  };
}

/**
 * ローカルHEADに未適用のコミット(HEAD..origin/main)を新しい順に全件取得する(BT-405)。
 * 何が適用されるかを漏れなく見せるため件数の上限は設けない。PRのマージコミットは
 * 件名が「Merge pull request…」だけで中身が分からないため除外し、本体コミットのみ返す。
 * @returns {Promise<Array<{shortHash: string, date: string, subject: string}>>}
 */
function getPendingCommits() {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['log', 'HEAD..origin/main', '--no-merges', '--format=%h%x1f%cI%x1f%s%x1f%b%x1e'],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          console.error('[update-check] git log (pending commits) failed:', err.message);
          resolve([]);
          return;
        }
        resolve(
          stdout.split('\u001e').map((r) => r.replace(/^\n+/, '')).filter(Boolean).map((rec) => {
            const [shortHash, date, subject, body = ''] = rec.split('\u001f');
            return { shortHash, date, subject, body: body.trim() };
          })
        );
      }
    );
  });
}

/**
 * origin/mainをfetchし、ローカルHEADからの遅れコミット数(aheadBy)を調べて
 * updateCheckStateを更新する。作業ツリーには影響しない読み取り専用操作
 * (git fetchはリモート追跡ブランチ(origin/main)だけを更新し、ローカルの
 * HEAD/ブランチ/作業ツリーは変更しない)。
 * 更新がある場合は、origin/mainの最新コミット(ハッシュ・日時・件名)も併せて取得する。
 * オフライン等の通信異常時はupdateCheckStateを変更せず直前の状態を維持する
 * (サーバーのコンソールログにのみ記録し、画面には出さない。30分おきの
 * 自動チェックでオフラインの度に「繋がりません」が表示されるのを避けるため)。
 * @returns {Promise<typeof updateCheckState>}
 */
function refreshUpdateCheck() {
  return new Promise((resolve) => {
    execFile('git', ['fetch', 'origin', 'main', '--quiet'], { cwd: REPO_ROOT }, (fetchErr) => {
      if (fetchErr) {
        console.error('[update-check] git fetch failed (オフライン等の可能性。直前の状態を維持):', fetchErr.message);
        resolve(updateCheckState);
        return;
      }
      execFile('git', ['rev-list', '--count', 'HEAD..origin/main'], { cwd: REPO_ROOT, encoding: 'utf8' }, async (countErr, stdout) => {
        if (countErr) {
          console.error('[update-check] git rev-list failed (直前の状態を維持):', countErr.message);
          resolve(updateCheckState);
          return;
        }
        const aheadBy = parseInt(stdout.trim(), 10) || 0;
        const latestCommit = aheadBy > 0 ? await getLatestOriginMainCommit() : null;
        const commits = aheadBy > 0 ? await getPendingCommits() : [];
        const latestVersion = aheadBy > 0 ? await getLatestOriginMainVersion() : null;
        updateCheckState = {
          updateAvailable: aheadBy > 0,
          aheadBy,
          checkedAt: new Date().toISOString(),
          latestCommit,
          latestVersion,
          commits,
        };
        resolve(updateCheckState);
      });
    });
  });
}

// --- Projects / Prefix helper ---
function getPrefixMap() {
  // { file: prefix } マッピングを返す
  const map = {};
  for (const p of config.projects || []) {
    map[p.file] = p.prefix;
  }
  return map;
}

function getAllPrefixes() {
  return (config.projects || []).map(p => p.prefix);
}

// ============================================================
// Config Hot Reload (BT-050)
// ============================================================
// projects[] への追記（新規ワークスペース登録）をサーバー再起動なしで反映するため、
// config.json をファイル監視し、変更検知時に既存の config オブジェクトへ in-place で
// 上書きする（config は複数モジュールスコープの関数から同じ参照を見ているため、
// プロパティを差し替えるだけで全箇所に伝播する）。
// PORT / BACKLOG_DIR はリッスンポートやデータ格納場所という起動時にしか
// 意味を成さない値なので、意図的にリロード対象から外している。
let configReloadTimer = null;

function reloadConfig() {
  let newConfig;
  try {
    newConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    console.error('[config] Reload failed, keeping previous config:', e.message);
    return;
  }

  for (const key of Object.keys(config)) delete config[key];
  Object.assign(config, newConfig);

  console.log('[config] Reloaded config.json (projects:', (config.projects || []).map(p => p.file).join(', '), ')');
}

try {
  // config.json を直接 fs.watch すると、エディタのアトミック保存（rename経由の
  // 置き換え）で 'change' イベントが飛ばず検知漏れすることがあるため、
  // ディレクトリを監視してファイル名でフィルタする（BACKLOG_DIR監視と同じ方式）。
  // eventType は 'change' 'rename' のどちらでも変更ありとみなす。
  fs.watch(__dirname, { persistent: true }, (eventType, filename) => {
    if (filename !== 'config.json') return;
    // 保存時に短時間で複数イベントが発火することがあるためデバウンス
    if (configReloadTimer) clearTimeout(configReloadTimer);
    configReloadTimer = setTimeout(reloadConfig, 300);
  });
} catch (e) {
  console.error('[config] Failed to watch config.json:', e.message);
}

// ============================================================
// Workspace API (BT-049)
// ============================================================

/**
 * タスクが属するプロジェクトのワークスペースをエディタで開く（BM-007）
 * @param {string} taskId
 * @param {string} [editor] - 'code'（VS Code）または 'kiro'（Kiro）。既定は 'code'
 * @returns {{ success: boolean, workspace?: string, error?: string }}
 */
// Windowsの`code`/`kiro`はPATH上の.cmdシムのため shell:true でしか解決できない。
// shell:true は引数をエスケープせず連結するため、config.json由来とはいえ
// シェルメタ文字を含むパスは事前に弾いておく（多層防御）。
const SAFE_WORKSPACE_PATH = /^[A-Za-z0-9 _.:/\\-]+$/;

// サポートするエディタCLIコマンド（BM-007）。ここに無い値はopenWorkspaceで拒否する。
const SUPPORTED_EDITORS = ['code', 'kiro'];

function spawnEditor(editorCommand, workspacePath) {
  try {
    const child = spawn(editorCommand, [workspacePath], { detached: true, shell: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch (e) {
    console.error(`[workspace] Failed to spawn ${editorCommand} for ${workspacePath}:`, e.message);
    return false;
  }
}

// BT-193: DB版。タスクのworkspace(DB)からプロジェクトを解決する(旧findProjectEntryForTaskはmd検索のため使わない)
function openWorkspace(taskId, editor) {
  const editorCommand = editor || 'code';
  if (!SUPPORTED_EDITORS.includes(editorCommand)) {
    return { success: false, error: `Unsupported editor: ${editorCommand}` };
  }
  const db = getDb(BACKLOG_DIR);
  const task = tasksRepo.getByDisplayId(db, taskId);
  if (!task) {
    return { success: false, error: `Task ${taskId} not found` };
  }
  const project = (config.projects || []).find(p => p.file === task.workspace);
  if (!project) {
    return { success: false, error: `Project not found for workspace "${task.workspace}"` };
  }
  if (!project.workspace) {
    return { success: false, error: `Project "${project.name}" has no workspace path configured` };
  }
  if (!SAFE_WORKSPACE_PATH.test(project.workspace)) {
    return { success: false, error: `Workspace path contains unsupported characters: ${project.workspace}` };
  }
  if (!fs.existsSync(project.workspace)) {
    return { success: false, error: `Workspace path does not exist: ${project.workspace}` };
  }

  spawnEditor(editorCommand, project.workspace);
  return { success: true, workspace: project.workspace };
}

// BM-096: かんばんのワークスペース別レーン表示(BM-049)のヘッダーから、特定タスクを介さず
// プロジェクト名(item.project、config.projects[].name)で直接ワークスペースを開く。
// openWorkspace()と検証ロジックを共有し、taskId解決の部分だけプロジェクト名検索に替える。
function openWorkspaceByProject(projectName, editor) {
  const editorCommand = editor || 'code';
  if (!SUPPORTED_EDITORS.includes(editorCommand)) {
    return { success: false, error: `Unsupported editor: ${editorCommand}` };
  }
  const project = (config.projects || []).find(p => p.name === projectName);
  if (!project) {
    return { success: false, error: `Project not found: "${projectName}"` };
  }
  if (!project.workspace) {
    return { success: false, error: `Project "${project.name}" has no workspace path configured` };
  }
  if (!SAFE_WORKSPACE_PATH.test(project.workspace)) {
    return { success: false, error: `Workspace path contains unsupported characters: ${project.workspace}` };
  }
  if (!fs.existsSync(project.workspace)) {
    return { success: false, error: `Workspace path does not exist: ${project.workspace}` };
  }

  spawnEditor(editorCommand, project.workspace);
  return { success: true, workspace: project.workspace };
}

// ============================================================
// Workspace Creation API (BT-051)
// ============================================================

const FILE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const PREFIX_RE = /^[A-Z]{2}$/;

/**
 * 新規プロジェクト（ワークスペース）を作成する
 * - workspaceフォルダが存在しなければ作成（「作って開く」の"作って"部分）
 * - ワークスペース用ディレクトリを必要に応じて作成
 * - config.projects[] に追記して永続化
 *   （fs.watchによるホットリロード(BT-050)でも自動反映されるが、直後のリクエストが
 *   古いconfigを見ないよう in-memory も同時に更新する）
 * @param {{file:string, prefix:string, name?:string, workspace?:string}} params
 * @returns {{ success: boolean, file?: string, prefix?: string, name?: string, workspace?: string, error?: string }}
 */
// DBのcountersテーブルへ採番用の行を登録する。
function createWorkspaceProject({ file, prefix, name, workspace }) {
  if (!file || !FILE_NAME_RE.test(file)) {
    return { success: false, error: 'file must match /^[A-Za-z0-9_-]+$/' };
  }
  if (!prefix || !PREFIX_RE.test(prefix)) {
    return { success: false, error: 'prefix must be 2 uppercase letters (A-Z)' };
  }

  const existingByFile = (config.projects || []).find(p => p.file.toLowerCase() === file.toLowerCase());
  if (existingByFile) {
    return { success: false, error: `Project file "${file}" is already registered` };
  }
  const existingByPrefix = (config.projects || []).find(p => p.prefix === prefix);
  if (existingByPrefix) {
    return { success: false, error: `Prefix "${prefix}" is already used by project "${existingByPrefix.file}"` };
  }
  const db = getDb(BACKLOG_DIR);
  const existingCounter = db.prepare('SELECT workspace, prefix FROM counters WHERE workspace = ? OR prefix = ?').get(file, prefix);
  if (existingCounter) {
    return { success: false, error: `Prefix "${prefix}" or workspace "${file}" already exists in counters (past project residue)` };
  }

  if (workspace) {
    if (!SAFE_WORKSPACE_PATH.test(workspace)) {
      return { success: false, error: `Workspace path contains unsupported characters: ${workspace}` };
    }
    if (!fs.existsSync(workspace)) {
      fs.mkdirSync(workspace, { recursive: true });
      console.log(`[api] Created workspace directory: ${workspace}`);
    }
  }

  const displayName = name || file;
  db.prepare('INSERT INTO counters (workspace, prefix, next_seq) VALUES (?, ?, 1)').run(file, prefix);
  console.log(`[api] Registered counters row for workspace "${file}" (prefix: ${prefix})`);

  const newEntry = { file, prefix, name: displayName, workspace: workspace || '', summary: '' };
  const previousProjects = config.projects;
  config.projects = [...(config.projects || []), newEntry];
  try {
    fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  } catch (e) {
    // config.json に書けなかった場合、countersだけ残ると次回以降「過去残骸」扱いで作成できなくなるため巻き戻す
    config.projects = previousProjects;
    db.prepare('DELETE FROM counters WHERE workspace = ?').run(file);
    return { success: false, error: `Failed to write config.json: ${e.message}` };
  }
  console.log(`[api] Registered project "${file}" (prefix: ${prefix}) in config.json`);

  // BM-007: 作成直後の自動起動は廃止。エディタはユーザーがカードのボタンから選ぶ。
  return { success: true, file, prefix, name: displayName, workspace: workspace || '' };
}

function updateWorkspaceSummary(projectName, summary) {
  if (typeof projectName !== 'string' || typeof summary !== 'string') {
    return { success: false, error: 'project and summary must be strings' };
  }
  const project = (config.projects || []).find(p => p.name === projectName || p.file === projectName);
  if (!project) return { success: false, error: `Project not found: ${projectName}` };
  fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
  project.summary = summary.trim();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return { success: true, project: project.name, summary: project.summary };
}

// メインボードの列の並び順 (BT-428)。config.columns[]の順番がそのままボードの列順になる。
// 列の追加・削除・match変更は対象外で、idの集合が現行と完全一致する並べ替えだけを受け付ける。
function updateColumnOrder(orderedIds) {
  const current = config.columns || [];
  if (!Array.isArray(orderedIds) || orderedIds.some(id => typeof id !== 'string')) {
    return { success: false, error: 'orderedIds must be an array of strings' };
  }
  const currentIds = current.map(c => c.id);
  const sameSet = orderedIds.length === currentIds.length
    && new Set(orderedIds).size === orderedIds.length
    && orderedIds.every(id => currentIds.includes(id));
  if (!sameSet) {
    return { success: false, error: 'orderedIds must contain exactly the current column ids without duplicates' };
  }
  fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
  config.columns = orderedIds.map(id => current.find(c => c.id === id));
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return { success: true, columns: orderedIds };
}

// ホーム画面のピン留めワークスペース (BT-498)。config.pinnedWorkspaces[](projects[].file)の順がピン行の並び順。
// valueを省略すると反転する。登録済みのワークスペースだけ受け付ける。
function setWorkspacePin(file, value) {
  if (typeof file !== 'string' || !(config.projects || []).some(p => p.file === file)) {
    return { success: false, error: 'unknown_workspace' };
  }
  if (value !== undefined && typeof value !== 'boolean') {
    return { success: false, error: 'value must be boolean' };
  }
  const current = Array.isArray(config.pinnedWorkspaces) ? config.pinnedWorkspaces : [];
  const pinned = current.includes(file);
  const next = value === undefined ? !pinned : value;
  if (next !== pinned) {
    fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    config.pinnedWorkspaces = next ? [...current, file] : current.filter(f => f !== file);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }
  return { success: true, file, pinned: next, pinnedWorkspaces: config.pinnedWorkspaces || [] };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ボディなし(空)のPOSTも許容するバージョン。空ボディは{}として扱う。
function readOptionalJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ============================================================
// GitHub Credentials Management (BT-074)
// ============================================================
// config.json とは別ファイルで管理する。config.json は fs.watch でホット
// リロードされる仕組みがあり、そこにトークンを混在させたくないため分離した。

function readGithubCredentials() {
  if (!fs.existsSync(GITHUB_CREDENTIALS_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(GITHUB_CREDENTIALS_PATH, 'utf8'));
  } catch (e) {
    console.error('[github-credentials] Failed to read:', e.message);
    return {};
  }
}

function writeGithubCredentials(creds) {
  fs.writeFileSync(GITHUB_CREDENTIALS_PATH, JSON.stringify(creds, null, 2) + '\n', 'utf8');
}

/**
 * prefix に対応する GitHub 連携設定を保存する。
 * token が省略された場合は既存トークンを保持し、空文字が渡された場合は削除する。
 * @returns {{success: boolean, error?: string}}
 */
function saveGithubSettings(prefix, repoUrl, token) {
  if (!getAllPrefixes().includes(prefix)) {
    return { success: false, error: `Unknown prefix: "${prefix}"` };
  }
  const creds = readGithubCredentials();
  const existing = creds[prefix] || {};
  const entry = { repoUrl: repoUrl || existing.repoUrl || '' };
  if (token === undefined) {
    if (existing.token) entry.token = existing.token;
  } else if (token !== '') {
    entry.token = token;
  }
  creds[prefix] = entry;
  writeGithubCredentials(creds);
  return { success: true };
}

/**
 * prefix に対応する GitHub 連携設定を取得する。トークンの値自体は返さず、
 * 設定済みかどうかのフラグ(hasToken)のみ返す。
 */
function getGithubSettings(prefix) {
  const creds = readGithubCredentials();
  const entry = creds[prefix] || {};
  return { prefix, repoUrl: entry.repoUrl || '', hasToken: !!entry.token };
}

// ============================================================
// Task Completion -> GitHub Sync (BT-119相当、DB版はBT-179で移植)
// ============================================================
// タスクが完了したとき、コミットメッセージ末尾の「(taskId)」表記
// （このリポジトリのコミットメッセージ規約）を目印にコミットハッシュを
// 機械的に検索する。AIの都度判断ではなく決定的なパターンマッチで拾う。

/**
 * workspace配下のgit履歴から、コミットメッセージに taskId を含むコミットの
 * ハッシュ一覧を取得する（新しい順）。gitリポジトリでない/コマンド失敗時は
 * 空配列を返す（呼び出し元でエラー扱いしない）。
 * @param {string} workspace - リポジトリのルートディレクトリ
 * @param {string} taskId
 * @returns {string[]}
 */
function getCommitHashesForTask(workspace, taskId) {
  if (!workspace) return [];
  try {
    const output = execFileSync(
      'git',
      ['log', '--all', `--grep=(${taskId})`, '--fixed-strings', '--format=%H'],
      { cwd: workspace, encoding: 'utf8' }
    );
    return output.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (e) {
    console.error(`[github-sync] git log failed for ${taskId} in ${workspace}:`, e.message);
    return [];
  }
}

/**
 * タスク完了時、GitHub Issueに完了コメントを投稿してcloseする（BT-119相当）。
 * 失敗してもタスク完了自体は既に成功済みのため、ログ出力のみで握り潰す
 * （fire-and-forget。APIレスポンスをGitHub側の成否で待たせない）。
 * BM-158: 同じissueが複数タスクで共有されている場合、コメントは各タスクの完了時に投稿し、
 * issueのcloseは紐づく全タスクがdoneになった時だけ行う(plan.close。tasksRepo.planGithubCompletionSync)。
 * 紐づくタスクが1つだけの場合は従来どおり(コメント文面もcloseも変えない)。
 * @param {string} prefix
 * @param {{display_id: string, description?: string, github_issue_number: number}} task
 * @param {string[]} commitHashes
 * @param {{shared: boolean, close: boolean, pendingTaskIds: string[]}} plan
 */
function syncCompletionToGithub(prefix, task, commitHashes, plan = { shared: false, close: true, pendingTaskIds: [] }) {
  const creds = readGithubCredentials()[prefix];
  if (!creds || !creds.repoUrl || !creds.token) return;

  // 共有時は、どのタスクの完了コメントか分かるようにタスクIDを入れる
  const headline = plan.shared ? `タスク ${task.display_id} が完了しました。` : 'タスクが完了しました。';
  const bodyLines = [headline, '', shortenAiHeaders(task.description) || '(説明なし)'];
  if (commitHashes.length > 0) {
    bodyLines.push('', `コミット: ${commitHashes.join(', ')}`);
  }
  if (plan.shared && !plan.close) {
    bodyLines.push('', `このIssueに紐づく未完了のタスクがあるため、Issueはcloseしていません: ${plan.pendingTaskIds.join(', ')}`);
  }

  const commented = githubClient.issues.createComment(creds.repoUrl, creds.token, task.github_issue_number, bodyLines.join('\n'));
  const finished = plan.close
    ? commented.then(() => githubClient.issues.update(creds.repoUrl, creds.token, task.github_issue_number, { state: 'closed' }))
    : commented;
  finished.catch(e => console.error(`[github-sync] Failed to sync completion for ${task.display_id}:`, e.message));
}

/** BT-502: Issueがclose済みなら何もしない。確認できない時は従来どおり同期する。 */
function syncUnlessClosed(prefix, task, sync) {
  const creds = readGithubCredentials()[prefix];
  if (!creds || !creds.repoUrl || !creds.token) return;
  githubClient.issues.get(creds.repoUrl, creds.token, task.github_issue_number)
    .then((issue) => { if (!issue || issue.state !== 'closed') sync(); })
    .catch((e) => {
      console.error(`[github-sync] Failed to check issue state for ${task.display_id}:`, e.message);
      sync();
    });
}

const BACKLOG_FOOTER_SEPARATOR = '---';

/**
 * GitHub Issue側でBacklogタスクIDが一目で分かるよう件名にprefixを付与する(BT-143)
 */
function buildBacklogLinkedTitle(taskId, title) {
  return `[${taskId}] ${title}`;
}

/**
 * GitHub Issue本文の末尾にBacklogタスクIDを示すフッターを追記する(BT-143)
 */
function appendBacklogFooter(body, taskId) {
  const base = (body || '').trim();
  const footer = `${BACKLOG_FOOTER_SEPARATOR}\nBacklog: ${taskId}`;
  return base ? `${base}\n\n${footer}` : footer;
}

/**
 * 取り込んだGitHub Issue側に、確定したBacklogタスクIDを書き戻す(BT-143)。
 * labelsはPATCHで渡すと既存ラベルが上書きされるため、既存ラベル名に合成してから渡す。
 * 失敗してもタスク自体の取り込みは既に成功しているため、警告文を返すだけにする(BT-542)。成功ならnull。
 */
async function writeBacklogLinkToGithubIssue(creds, issue, taskId) {
  const existingLabels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean);
  const labels = existingLabels.includes(BACKLOG_LINK_LABEL) ? existingLabels : [...existingLabels, BACKLOG_LINK_LABEL];
  try {
    await githubClient.issues.update(creds.repoUrl, creds.token, issue.number, {
      title: buildBacklogLinkedTitle(taskId, issue.title),
      body: appendBacklogFooter(issue.body, taskId),
      labels,
    });
    return null;
  } catch (e) {
    console.error(`[github-fetch-issues] Failed to write backlog link back to issue #${issue.number}:`, e.message);
    return importStatus.labelWarning('GitHub', issue.number, e.message);
  }
}

// --- MIME Types ---
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

// BT-188: DB版のboard構築(BT-194で全APIのDB化完了)。db/board.jsのbuildBoardFromDb()に
// タスクデータの組み立てを委譲し、config.projectsのみに依存する既存ヘルパー(workspaceMap等)
// をここでマージする。
// BM-065: workspace(config.projects[].file)を指定すると、そのワークスペース分のみに絞った
// board(description列を含まない軽量版)を返す。省略時は従来通り全ワークスペース分(All Projects)。
// WebSocketのbroadcastUpdate()は常に全量配信のまま(ワークスペース別配信は今回スコープ外、
// BM-065説明欄の方針Aに従う)なので、ここでのworkspace絞り込みはGET /api/boardの
// クエリパラメータ経由の呼び出しでのみ使われる。
// BT-499: options.doneDays(1以上の整数)を渡すと、完了列は直近doneDays日(今日を含むJST)に完了したものだけを載せる。
// 画面(WebSocket)用。省略時は従来どおり全件(GET /api/boardの互換)。
// workspaceCountsはワークスペース別のDO/READY/TODO/DONE件数(親EPICは実効ステータスで1件)。
// 完了列を間引いてもバッジ等の件数が変わらないよう、itemの数え上げではなくこの値を使う。
/**
 * doneDaysクエリ値を解釈する(BT-499)。未指定はnull(間引かない)、不正値はfalse、正常なら整数。
 */
function parseDoneDays(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : false;
}

function buildBoard(workspace = null, options = {}) {
  const db = getDb(BACKLOG_DIR);
  const doneSince = options.doneDays ? doneSinceDate(options.doneDays) : null;
  const dbBoard = buildBoardFromDb(db, config, workspace, { doneSince });
  return {
    ...dbBoard,
    workspaceCounts: buildWorkspaceCounts(db, config),
    workspaceMap: getWorkspaceMap(),
    workspaceRepoMap: getWorkspaceRepoMap(),
    workspaceSummaryMap: getWorkspaceSummaryMap(),
    workspaceFilterMap: getWorkspaceFilterMap(),
    projectFileMap: getProjectFileMap(),
    projectPrefixMap: getProjectPrefixMap(),
  };
}

// 画面(WebSocket)へ配信するboard。完了列は直近BOARD_DONE_DAYS日分だけ載せる(BT-499)。
const BOARD_DONE_DAYS = 2; // 昨日と今日
function buildBoardForClients() {
  return buildBoard(null, { doneDays: BOARD_DONE_DAYS });
}

// BT-498: ホーム画面(ワークスペースカード)・ヘッダのバッジ・実行中ストリップ用の軽量な概要。
// boardのitem組み立てはせず、集計SQLだけで作る。画面が使う各種マップ(workspaceMap等)も同梱し、
// boardを受け取る前(ホーム表示中)でもヘッダや各種ダイアログが動くようにする。
function buildOverview() {
  const db = getDb(BACKLOG_DIR);
  return {
    type: 'overview',
    ...buildWorkspaceOverview(db, config, { repoMap: getWorkspaceRepoMap() }),
    avatars: avatarsApi.list(), // BT-548
    projects: [...new Set((config.projects || []).map(p => p.name).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'ja', { sensitivity: 'base' })),
    workspaceMap: getWorkspaceMap(),
    workspaceRepoMap: getWorkspaceRepoMap(),
    workspaceSummaryMap: getWorkspaceSummaryMap(),
    workspaceFilterMap: getWorkspaceFilterMap(),
    projectFileMap: getProjectFileMap(),
    projectPrefixMap: getProjectPrefixMap(),
    defaultWorkspaceParent: config.defaultWorkspaceParent || '',
  };
}

// 購読範囲(scope)の正規化。null=board不要(ホーム表示)、'*'=全ワークスペース、それ以外は登録済みのprojects[].file。
// 不正な値はundefined。
function normalizeScope(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw === '*') return '*';
  if (typeof raw === 'string' && (config.projects || []).some(p => p.file === raw)) return raw;
  return undefined;
}

function buildBoardMessage(scope) {
  return { ...buildBoard(scope === '*' ? null : scope, { doneDays: BOARD_DONE_DAYS }), type: 'board', scope };
}

// プロジェクト表示名 → ワークスペースパスのマッピングを返す
function getWorkspaceSummaryMap() {
  const map = {};
  for (const p of config.projects || []) {
    if (p.name) map[p.name] = typeof p.summary === 'string' ? p.summary : '';
  }
  return map;
}

function getWorkspaceMap() {
  const map = {};
  for (const p of config.projects) {
    if (p.workspace) {
      map[p.name] = p.workspace;
    }
  }
  return map;
}

let workspaceRepoMapCacheKey = '';
let workspaceRepoMapCache = {};

function getItsCredentialsMtime() {
  try {
    return fs.statSync(ITS_CREDENTIALS_PATH).mtimeMs;
  } catch {
    return 0;
  }
}

function getWorkspaceRepoMap() {
  const projects = config.projects || [];
  const cacheKey = JSON.stringify({
    projects: projects.map(p => ({ name: p.name || '', file: p.file || '', workspace: p.workspace || '' })),
    itsCredentialsMtime: getItsCredentialsMtime(),
  });
  if (cacheKey !== workspaceRepoMapCacheKey) {
    workspaceRepoMapCache = buildWorkspaceRepoMap(
      projects,
      undefined,
      project => itsCredentials.getSettings(ITS_CREDENTIALS_PATH, project.file, 'gitlab').projectUrl,
    );
    workspaceRepoMapCacheKey = cacheKey;
  }
  return workspaceRepoMapCache;
}

// ワークスペース識別子 → プロジェクト表示名のマッピングを返す
// URLパラメータ ?workspace=xxx で使う。file名、name、パス末尾ディレクトリ名でマッチ可能
function getWorkspaceFilterMap() {
  const map = {};
  for (const p of config.projects) {
    // file名でマッチ (e.g. "kiro-todo")
    if (p.file) map[p.file.toLowerCase()] = p.name;
    // name でマッチ (e.g. "kiro-todo")
    if (p.name) map[p.name.toLowerCase()] = p.name;
    // workspace パスの末尾ディレクトリ名でマッチ
    if (p.workspace) {
      const dirName = p.workspace.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
      if (dirName) map[dirName.toLowerCase()] = p.name;
    }
  }
  return map;
}

// プロジェクト表示名 → file名 のマッピングを返す（BT-063: 移管先ピッカーが
// /api/move-task に渡すfile名を、フロントの表示名からも解決できるようにする）
function getProjectFileMap() {
  const map = {};
  for (const p of config.projects) {
    if (p.name && p.file) map[p.name] = p.file;
  }
  return map;
}

// プロジェクト表示名 → prefix のマッピングを返す(BT-077: GitHub連携設定UIが
// プロジェクト選択からprefixを解決するために使う)
function getProjectPrefixMap() {
  const map = {};
  for (const p of config.projects) {
    if (p.name && p.prefix) map[p.name] = p.prefix;
  }
  return map;
}

// ============================================================
// HTTP Server + Static Files
// ============================================================

const publicDir = path.join(__dirname, 'public');

// タグAPI(BT-393)。タグ操作はboardのtags表示に影響するため、変更のたびにboardをbroadcastする。
const handleTagsApi = createTagsApi({
  getDb: () => getDb(BACKLOG_DIR),
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// タスクコメントAPI(BM-136)。コメントの追加・削除はカードの1行表示(boardのlatestComment)に
// 影響するため、tagsと同様に変更のたびにboardをbroadcastする。
const handleCommentsApi = createCommentsApi({
  getDb: () => getDb(BACKLOG_DIR),
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// 画像添付API(BT-513)。添付の追加・削除はカードの件数表示(boardのattachmentCount)に影響するため、
// コメントと同様に変更のたびにboardをbroadcastする。
const handleAttachmentsApi = createAttachmentsApi({
  getDb: () => getDb(BACKLOG_DIR),
  attachmentsDir: ATTACHMENTS_DIR,
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// アバター画像API(BT-548)。差し替えは実行中ストリップ・カードの表示に影響するためbroadcastする。
const avatarsApi = createAvatarsApi({
  avatarsDir: AVATARS_DIR,
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// カテゴリAPI(BM-105)。カテゴリ操作(改名/削除/統合)はtasks.categoryを書き換えboard表示に
// 影響するため、tagsと同様に変更のたびにboardをbroadcastする。
const handleCategoriesApi = createCategoriesApi({
  getDb: () => getDb(BACKLOG_DIR),
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// 外部ITS(Redmine/GitLab)連携の設定API(BM-071)。GitHubの設定済み判定は既存のgetGithubSettings()
// (repoUrl+token両方が揃っているか)に委譲する。
const handleItsSettingsApi = createItsSettingsApi({
  config,
  credentialsPath: ITS_CREDENTIALS_PATH,
  readRequestBody,
  getGithubStatus: (prefix) => {
    const settings = getGithubSettings(prefix);
    return { configured: !!(settings.repoUrl && settings.hasToken) };
  },
  onChange: () => broadcastUpdate(),
});

// エージェント運用ルールの同期状況の確認・同期API(BT-439。画面専用)。
const handleRulesApi = createRulesApi({ repoRoot: REPO_ROOT, apiVersion: API_VERSION });

// ロゴメニューの「直近の更新コミット」(BT-446。保存せず都度git logを読む)。
const handleRecentCommitsApi = createRecentCommitsApi({ repoRoot: REPO_ROOT });

// 外部ITS(現時点ではRedmineのみ)の取り込みAPI(BM-072)。
const handleItsImportApi = createItsImportApi({
  config,
  credentialsPath: ITS_CREDENTIALS_PATH,
  getDb: () => getDb(BACKLOG_DIR),
  tasksRepo,
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// 外部ITS(現時点ではRedmineのみ)の個別タスクへの紐づけAPI(BM-126)。GitHubのgithub-link-issue相当。
const handleItsLinkApi = createItsLinkApi({
  config,
  credentialsPath: ITS_CREDENTIALS_PATH,
  getDb: () => getDb(BACKLOG_DIR),
  tasksRepo,
  readRequestBody,
  onChange: () => broadcastUpdate(),
});

// BT-502: 外部でclose済みのタスクの確認(ワークスペースごとに有効化)
const handleExternalCloseApi = createExternalCloseApi({
  config,
  credentialsPath: ITS_CREDENTIALS_PATH,
  getDb: () => getDb(BACKLOG_DIR),
  tasksRepo,
  readRequestBody,
  readGithubCredentials,
  saveEnabled: (project, enabled) => {
    fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    project.externalCloseCheck = enabled;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  },
});

function serveStatic(req, res) {
  console.log(`[http] ${req.method} ${req.url}`);

  // バックアップ実行中は書き込み系(POST)を拒否する(取得時点の内容を一貫させるため、BT-370)。
  // バックアップ系API自身(二重起動は個別に409を返す)は通す。
  if (req.method === 'POST' && backupManager.isRunning() && !req.url.startsWith('/api/backup')
      && req.url !== '/api/delete-backup') {
    res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'backup_in_progress' }));
    return;
  }

  // API: GET /api/backups / GET /api/backup-status / POST /api/backup / POST /api/delete-backup (BT-370)
  if (req.url === '/api/backups' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ backupsDir: backupManager.backupsDir, backups: backupManager.list() }));
    return;
  }
  if (req.url === '/api/backup-status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(backupManager.status()));
    return;
  }
  if (req.url === '/api/backup' && req.method === 'POST') {
    readOptionalJsonBody(req).then(({ actor }) => backupManager.run({ actor: actor || 'user' })).then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      const conflict = e.code === 'backup_in_progress' || e.code === 'backup_exists';
      res.writeHead(conflict ? 409 : 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: e.code || e.message }));
    });
    return;
  }
  if (req.url === '/api/delete-backup' && req.method === 'POST') {
    readRequestBody(req).then(({ file, actor }) => {
      try {
        backupManager.remove(file, { actor: actor || 'user' });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        const statusCode = { invalid_name: 400, not_found: 404, latest_protected: 409 }[e.code] || 500;
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.code || e.message }));
      }
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: 週報 (BT-291)。履歴(task_events)と期日(tasks)から期間内の作業をMarkdown表にする。
  //   GET  /api/weekly-report-template        保存済みの書式・列・プレースホルダー説明
  //   POST /api/weekly-report-template        {template, columns} を保存 / {reset:true} で既定に戻す
  //   POST /api/weekly-report-preview         編集中の書式でプレビュー(読み取りのみ。書式は保存しない)
  //   GET  /api/weekly-report-counts?range=this|last|from=&to=  ワークスペース別のステータス別件数(画面専用)
  //   GET  /api/weekly-report?range=this|last|from=&to=&workspaces=a,b&statuses=done,do&format=md|json
  //                           &groupBy=workspace|category(BM-138。省略時workspace。categoryはカテゴリ＞表)
  //                           &showCounts=1|0(BM-155。省略時1。0で件数情報={{statusCounts}}と{{summary}}を出さない。
  //                                           POST /api/weekly-report-previewのボディにもshowCounts(boolean)を渡せる)
  //                           &excludeTaskIds=XX-001,XX-002(BT-488。週報から外すタスク。EPICのIDは配下の子をまとめて外す。
  //                                           POST /api/weekly-report-preview・GET /api/weekly-report-countsも同じ)
  //                                           保存済みの書式で生成(format=mdはダウンロード)
  //                           to(BT-555)は省略可。省略・空は終了日の指定なし(上限なし)で、応答のtoは空文字
  const weeklyPath = req.url.split('?')[0];
  if (weeklyPath === '/api/weekly-report-template' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ...weeklyReport.loadTemplate(BACKLOG_DIR),
      defaults: { template: weeklyReport.DEFAULT_TEMPLATE, columns: weeklyReport.DEFAULT_COLUMNS },
      placeholders: weeklyReport.PLACEHOLDERS,
      columnDefs: weeklyReport.COLUMN_DEFS,
      workspaces: (config.projects || []).map(p => ({ file: p.file, prefix: p.prefix || '', name: p.name || p.file })),
      categories: categoriesRepo.listCategories(getDb(BACKLOG_DIR)).map(c => ({ name: c.name, color: c.color })),
    }));
    return;
  }
  if (weeklyPath === '/api/weekly-report-template' && req.method === 'POST') {
    readRequestBody(req).then(body => {
      const result = body.reset ? weeklyReport.resetTemplate(BACKLOG_DIR) : weeklyReport.saveTemplate(BACKLOG_DIR, body);
      res.writeHead(result.error ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }
  if (weeklyPath === '/api/weekly-report-preview' && req.method === 'POST') {
    readRequestBody(req).then(body => {
      const saved = weeklyReport.loadTemplate(BACKLOG_DIR);
      const result = weeklyReport.buildWeeklyReport(getDb(BACKLOG_DIR), config, body, {
        template: typeof body.template === 'string' ? body.template : saved.template,
        columns: body.columns || saved.columns,
      });
      res.writeHead(result.error ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }
  // 画面の対象ワークスペース横に出す、期間内のステータス別件数(BT-438。画面専用)
  if (weeklyPath === '/api/weekly-report-counts' && req.method === 'GET') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const list = name => (q.get(name) ? q.get(name).split(',').filter(Boolean) : undefined);
    try {
      const result = weeklyReport.buildWeeklyCounts(getDb(BACKLOG_DIR), config, {
        range: q.get('range'), from: q.get('from'), to: q.get('to'), workspaces: list('workspaces'), statuses: list('statuses'),
        excludeTaskIds: q.has('excludeTaskIds') ? list('excludeTaskIds') || [] : undefined,
      });
      res.writeHead(result.error ? 400 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'internal_error', message: e.message }));
    }
    return;
  }
  if (weeklyPath === '/api/weekly-report' && req.method === 'GET') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const list = name => (q.get(name) ? q.get(name).split(',').filter(Boolean) : undefined);
    try {
      const saved = weeklyReport.loadTemplate(BACKLOG_DIR);
      const result = weeklyReport.buildWeeklyReport(getDb(BACKLOG_DIR), config, {
        range: q.get('range'), from: q.get('from'), to: q.get('to'), workspaces: list('workspaces'), statuses: list('statuses'),
        groupBy: q.get('groupBy'), groupByCategory: q.get('groupByCategory'), showCounts: q.get('showCounts'),
        categories: q.has('categories') ? list('categories') || [] : undefined,
        excludeTaskIds: q.has('excludeTaskIds') ? list('excludeTaskIds') || [] : undefined,
      }, saved);
      if (result.error) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }
      if (q.get('format') === 'md') {
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="weekly-report-${result.from}_${result.to || 'open'}.md"`,
          'Cache-Control': 'no-store',
        });
        res.end(result.markdown);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'internal_error', message: e.message }));
    }
    return;
  }

  // API: GET /api/export-csv?workspace=<projects[].file> (BT-412)
  // タスク一覧のCSVをダウンロード形式で返す(読み取りのみ。workspace省略は全ワークスペース)。
  if (req.method === 'GET' && (req.url === '/api/export-csv' || req.url.startsWith('/api/export-csv?'))) {
    const workspace = new URL(req.url, 'http://localhost').searchParams.get('workspace') || null;
    if (workspace && !(config.projects || []).some(p => p.file === workspace)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unknown_workspace', message: `未登録のワークスペースです: ${workspace}` }));
      return;
    }
    try {
      const { csv, rowCount, truncatedCount } = buildTaskCsv(getDb(BACKLOG_DIR), { workspace });
      const d = new Date();
      const pad = n => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      const label = workspace ? (workspace.replace(/[^A-Za-z0-9_-]/g, '_') || 'workspace') : 'all';
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="backlog-${label}-${stamp}.csv"`,
        'X-Export-Row-Count': String(rowCount),
        'X-Export-Truncated-Count': String(truncatedCount),
        'Cache-Control': 'no-store',
      });
      res.end(csv);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'internal_error', message: e.message }));
    }
    return;
  }

  // API: タグ機能(BT-393)
  if (handleTagsApi(req, res)) return;

  // API: タスクコメント機能(BM-136)
  if (handleCommentsApi(req, res)) return;

  // API: 画像添付機能(BT-513)
  if (avatarsApi.handle(req, res)) return;
  if (handleAttachmentsApi(req, res)) return;

  // API: カテゴリ機能(BM-105)
  if (handleCategoriesApi(req, res)) return;

  // API: 外部ITS(Redmine/GitLab)連携の設定(BM-071)
  if (handleItsSettingsApi(req, res)) return;

  // API: 外部ITS(現時点ではRedmineのみ)の取り込み(BM-072)
  if (handleItsImportApi(req, res)) return;

  // API: 外部ITS(現時点ではRedmineのみ)の個別タスクへの紐づけ(BM-126)
  if (handleItsLinkApi(req, res)) return;
  if (handleExternalCloseApi(req, res)) return;

  // API: エージェント運用ルールの同期状況の確認・同期(BT-439)
  if (handleRulesApi(req, res)) return;
  if (handleRecentCommitsApi(req, res)) return;

  // API: GET /api/health
  if (req.url === '/api/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    // devInstanceLabelはDB化(BT-169)の並行運用中、本番と見分けるための開発用バッジ表示に使う（BT-185）。
    // 本番のconfig.jsonにはこのキー自体が存在しないため、バッジは複製先(開発用)にのみ出る。
    // commitは画面のロゴ下表示用(BT-405)。AI向けルールが参照するのはstatus/apiVersionのみ。
    res.end(JSON.stringify({ status: 'ok', uptime: process.uptime(), apiVersion: API_VERSION, devInstanceLabel: config.devInstanceLabel || null, commit: RUNNING_COMMIT }));
    return;
  }

  // API: GET /api/repo-origin-url（BT-162: ヘッダーロゴクリックで開くこのプロダクト自体のGitHubリンク）
  if (req.url === '/api/repo-origin-url' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ repoUrl: REPO_ORIGIN_URL }));
    return;
  }

  // API: GET /api/update-check (BM-063: バックグラウンドでキャッシュした最新の監視結果を返すだけ。
  // git fetchはここでは実行しない軽量な参照系)
  if (req.url === '/api/update-check' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(withCurrent(updateCheckState)));
    return;
  }

  // API: POST /api/update-check/refresh (BM-063: 「今すぐ確認」用。即座にgit fetchを実行し、
  // 最新状態をキャッシュへ反映してから返す)
  if (req.url === '/api/update-check/refresh' && req.method === 'POST') {
    refreshUpdateCheck().then((state) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(withCurrent(state)));
    });
    return;
  }

  // API: GET /api/update-status (BM-064: update-and-sync.ps1が書き出す進行状況ファイルを読む。
  // 画面側はこれをポーリングし、state==='running'(実作業=git pull以降)の間だけボードをロックする。
  // 'checking'(ブランチ/ローカル変更の確認中)はまだ何も変更していないためロック対象外。
  // スクリプトが異常終了してファイル更新が止まった場合に無限ロックしないよう、
  // 'running'のままUPDATE_STATUS_STALE_MSを超えて更新がなければ'stale'として返す
  // (画面側はstaleもロック解除対象として扱う)。
  if (req.url === '/api/update-status' && req.method === 'GET') {
    const statusPath = path.join(__dirname, 'logs', 'update-status.json');
    const UPDATE_STATUS_STALE_MS = 3 * 60 * 1000; // 3分
    let result = { state: 'idle', message: '', updatedAt: null };
    try {
      const raw = fs.readFileSync(statusPath, 'utf8');
      const parsed = JSON.parse(raw);
      const updatedAtMs = Date.parse(parsed.updatedAt);
      const isStale = parsed.state === 'running' && Number.isFinite(updatedAtMs) &&
        (Date.now() - updatedAtMs > UPDATE_STATUS_STALE_MS);
      result = { ...parsed, state: isStale ? 'stale' : parsed.state };
    } catch (e) {
      // ファイルが無い(一度も実行していない)場合はidleのまま返す。読み込み自体の失敗もidle扱い。
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // API: POST /api/run-update (BM-064: 画面の「今すぐ更新する」ボタン用。
  // scripts/update-and-sync.ps1 -NonInteractive を、サーバーの再起動に巻き込まれず
  // 独立して生き続けるプロセスとして起動する。
  //
  // 【実機検証で判明した問題と対策】
  // spawn(..., { detached: true })は、タスクスケジューラ経由で起動した本番のNode.js
  // プロセスから呼んだ場合、Windows上で子プロセス(powershell.exe)が実際には何も
  // 実行せず(スクリプトの内容が一切実行されない)即座にexit code=0で終了してしまう
  // ことを確認した(開発中の対話的セッションからの起動では問題が起きず、気づけなかった)。
  // detached:falseにすると正常に実行されるが、update-and-sync.ps1の最終ステップで
  // このサーバー自身をStop-Processするため、素朴にdetached:falseだけにすると
  // 子プロセスが親(サーバー)の終了に巻き込まれて一緒に死ぬリスクがある。
  // 対策として、PowerShellのStart-Process(-WindowStyle Hidden)経由で間接的に起動する。
  // ここでspawnするpowershell.exeは「Start-Processを呼んで即終了するだけの起動元」であり、
  // detached:falseで構わない(すぐ終わるので再起動時に巻き込まれる心配がない)。
  // 本体(update-and-sync.ps1)はStart-Processが作る独立プロセスとして、起動元や
  // このNode.jsプロセス自身とは無関係に生き続ける(start-hidden.ps1と同じ考え方)。
  //
  // ログはスクリプト自身がStart-Transcriptでlogs/run-update.logへ書く(詳細は
  // update-and-sync.ps1のコメント参照)。
  if (req.url === '/api/run-update' && req.method === 'POST') {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'update-and-sync.ps1');
    try {
      const launchCommand = `Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath}','-NonInteractive' -WindowStyle Hidden`;
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launchCommand],
        { cwd: REPO_ROOT, detached: false, stdio: 'ignore' }
      );
      child.on('error', (e) => {
        console.error('[run-update] Launcher process error:', e.message);
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, started: true }));
    } catch (e) {
      console.error('[run-update] Failed to spawn update-and-sync.ps1:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: POST /api/restart (BT-386: ロゴメニューの「サーバーを再起動する」用。
  // scripts/restart-startup-task.ps1 を、このサーバー自身が止まっても巻き込まれない独立プロセスとして
  // 起動する。起動方法は/api/run-updateと同じ(Start-Process経由。detached:trueだと本番のタスク
  // スケジューラ起動下で子プロセスが何も実行しない問題の対策は、そちらのコメント参照)。
  // スクリプト側が「ポートの持ち主が正常なnode server.jsか」を確認してから停止・再起動する。
  // 連打で再起動スクリプトが並走しないよう、一定時間は2回目以降を409で拒否する
  // (正常ならこのプロセス自体が停止して状態ごと消えるため、解除用タイマーは異常時の保険)。
  if (req.url === '/api/restart' && req.method === 'POST') {
    if (restartInProgress) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'restart_in_progress' }));
      return;
    }
    const scriptPath = path.join(__dirname, 'scripts', 'restart-startup-task.ps1');
    try {
      const launchCommand = `Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath}' -WindowStyle Hidden`;
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launchCommand],
        // windowsHide: 起動元PowerShellのコンソールウィンドウが一瞬表示されるのを防ぐ
        { cwd: REPO_ROOT, detached: false, stdio: 'ignore', windowsHide: true }
      );
      child.on('error', (e) => {
        console.error('[restart] Launcher process error:', e.message);
      });
      restartInProgress = true;
      setTimeout(() => { restartInProgress = false; }, RESTART_GUARD_MS).unref();
      console.log('[restart] Restart requested from UI');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, started: true }));
    } catch (e) {
      console.error('[restart] Failed to spawn restart-startup-task.ps1:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: GET /api/board?workspace=xxx (BM-065: workspace指定時はそのワークスペース分のみに
  // 絞った軽量board(description列を含まない)を返す。省略時は従来通り全ワークスペース分)
  if (req.url && req.url.split('?')[0] === '/api/board' && req.method === 'GET') {
    const boardParams = new URL(req.url, 'http://localhost').searchParams;
    const workspaceParam = boardParams.get('workspace');
    // BT-499: doneDays=N(1以上の整数)で完了列を直近N日分に間引く。省略時は従来どおり全件。
    const doneDays = parseDoneDays(boardParams.get('doneDays'));
    if (doneDays === false) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'invalid_done_days', message: 'doneDaysは1以上3650以下の整数で指定してください' }));
      return;
    }
    const board = buildBoard(workspaceParam || null, { doneDays });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(board));
    return;
  }

  // API: GET /api/done-items?doneDays=2&workspace=<file>&offset=0&limit=100 (BT-499)
  // boardから間引いた過去の完了item(直近doneDays日より前に完了したもの)を、新しい順にページ単位で返す。
  // doneDaysは省略時BOARD_DONE_DAYS。limitは1〜500(省略時100)。
  if (req.url && req.url.split('?')[0] === '/api/done-items' && req.method === 'GET') {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const parsedDoneDays = parseDoneDays(params.get('doneDays'));
    const doneDays = parsedDoneDays === null ? BOARD_DONE_DAYS : parsedDoneDays;
    const workspace = params.get('workspace') || null;
    const offset = params.has('offset') ? Number(params.get('offset')) : 0;
    const limit = params.has('limit') ? Number(params.get('limit')) : 100;
    if (doneDays === false || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'invalid_request', message: 'doneDays/offset/limitの指定が不正です' }));
      return;
    }
    if (workspace && !(config.projects || []).some(p => p.file === workspace)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unknown_workspace', message: `未登録のワークスペースです: ${workspace}` }));
      return;
    }
    const db = getDb(BACKLOG_DIR);
    const page = buildDoneItemsPage(db, config, workspace, { doneSince: doneSinceDate(doneDays), offset, limit });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(page));
    return;
  }

  // API: GET /api/workspace-activity?days=30&workspace=<projects[].file> (BM-184)
  // 日別の作成数・完了数だけを返す。board itemや履歴一覧は組み立てず、呼び出し時に必要列のみ集計する。
  if (req.url && req.url.split('?')[0] === '/api/workspace-activity' && req.method === 'GET') {
    const searchParams = new URL(req.url, 'http://localhost').searchParams;
    const result = buildWorkspaceActivity(getDb(BACKLOG_DIR), config, {
      days: searchParams.get('days'),
      workspace: searchParams.has('workspace') ? searchParams.get('workspace') : undefined,
    });
    if (result.error) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: result.error }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // API: GET /api/workspace-counts (BM-065: ワークスペースセレクタ/バッジ用の軽量集計。
  // セレクタを開いた操作をトリガーに呼ばれる想定で、リアルタイム更新(WebSocket配信)は行わない
  // ユーザー合意の設計。SELECTはタスクのstatus/workspace/parent_idのみに絞り、description等は
  // 読まない(集計専用の軽いクエリ)。
  if (req.url === '/api/workspace-counts' && req.method === 'GET') {
    const db = getDb(BACKLOG_DIR);
    const counts = buildWorkspaceCounts(db, config);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(counts));
    return;
  }

  // API: GET /api/search?q=...&includeBody=true (BM-081: タイトル/ID/担当者は常にLIKE、
  // includeBody=trueの時のみ本文(description)もFTS5(trigram)で検索する。
  // BT-459:workspace=<projects[].file>を付けるとそのワークスペースだけを対象にする
  // (省略時はワークスペース横断・全件対象。未登録のworkspaceは400 unknown_workspace)。
  // AIエージェント(Kiro/Claude Code/Codex)が過去タスクを本文から探す窓口としても使う想定のため、
  // 認証等は既存の他APIと同じ(ローカルループバック運用前提)扱いとする。
  if (req.url && req.url.split('?')[0] === '/api/search' && req.method === 'GET') {
    const searchParams = new URL(req.url, 'http://localhost').searchParams;
    const q = searchParams.get('q') || '';
    const includeBody = searchParams.get('includeBody') === 'true';
    const workspace = searchParams.get('workspace') || null;
    if (workspace && !(config.projects || []).some(p => p.file === workspace)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unknown_workspace', message: `未登録のワークスペースです: ${workspace}` }));
      return;
    }
    const db = getDb(BACKLOG_DIR);
    const { results, bodySearchSkipped } = buildSearchResults(db, config, q, { includeBody, workspace });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ results, bodySearchSkipped }));
    return;
  }

  // API: GET /api/task/:id (BT-222: taskId単体の詳細取得。boardの全件取得を経由せず1件だけ
  // 欲しい場面向け。boardと同じitem形状(children/childrenTotal等含む)で返す)
  const taskDetailMatch = req.method === 'GET' && req.url.match(/^\/api\/task\/([^/?]+)$/);
  if (taskDetailMatch) {
    const taskId = decodeURIComponent(taskDetailMatch[1]);
    const db = getDb(BACKLOG_DIR);
    const task = buildTaskDetail(db, config, taskId);
    if (!task) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(task));
    return;
  }

  // API: GET /api/activity (BT-243: task_eventsをtasksと結合し、親子関係・タイトルを補完した
  // イベント配列をoccurred_at降順で返す。BT-408: クエリ q(キーワード)・tagId(タグ)で絞り込める。
  // どちらも省略すれば従来どおり全件。期間の絞り込みはクライアント側で行う)
  if (req.url.split('?')[0] === '/api/activity' && req.method === 'GET') {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const filters = { q: params.get('q') || '' };
    if (params.has('tagId')) {
      const tagId = Number(params.get('tagId'));
      if (!Number.isInteger(tagId)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'tagId must be an integer' }));
        return;
      }
      filters.tagId = tagId;
    }
    const db = getDb(BACKLOG_DIR);
    const activity = buildActivity(db, config, filters);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(activity));
    return;
  }

  // API: POST /api/update-status (BT-189: DB版。newStatusはstatus code(todo/ready/do/done)を
  // 受け取る。isChildパラメータは廃止(BT-187)。完了時の自動処理(BT-179で移植):
  // pin/running解除、コミットハッシュ紐付け、GitHub連携完了時同期(旧BT-119相当)
  if (req.url === '/api/update-status' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, newStatus, actor, skipCommentIfClosed }) => {
      if (!taskId || !newStatus) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId and newStatus are required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const validCodes = db.prepare('SELECT code FROM statuses').all().map(r => r.code);
      if (!validCodes.includes(newStatus)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Invalid newStatus: "${newStatus}". Must be one of: ${validCodes.join(', ')}` }));
        return;
      }
      const existing = tasksRepo.getByDisplayId(db, taskId);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
        return;
      }

      const isCompleting = newStatus === 'done';
      const project = isCompleting ? (config.projects || []).find(p => p.file === existing.workspace) : null;
      const commitHashes = isCompleting ? getCommitHashesForTask(project && project.workspace, taskId) : [];

      const actionActor = tasksRepo.normalizeActor(actor);
      tasksRepo.updateStatus(db, taskId, newStatus, actionActor);
      if (isCompleting) {
        if (commitHashes.length > 0) tasksRepo.updateCommitHash(db, taskId, commitHashes);
        tasksRepo.setPin(db, existing.workspace, taskId, false, actionActor);
        tasksRepo.setRunning(db, existing.workspace, taskId, false, actionActor);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, actor: actionActor }));
      broadcastUpdate();

      if (isCompleting && existing.github_issue_number && project) {
        // updateStatus済み(自身はdone)の状態で、同じissueを共有する他タスクの完了状況からcloseするか決める(BM-158)
        const plan = tasksRepo.planGithubCompletionSync(db, existing);
        const sync = () => syncCompletionToGithub(project.prefix, existing, commitHashes, plan);
        // BT-502: 外部でclose済みと分かって完了にする時は、closeされたIssueへ完了コメントを重ねない
        if (skipCommentIfClosed === true) syncUnlessClosed(project.prefix, existing, sync);
        else sync();
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/reorder (BT-189: DB版。isChild/parentIdパラメータは廃止(BT-187)、
  // スコープはorderedIds先頭タスクのparent_id/statusから自動判定する)
  if (req.url === '/api/reorder' && req.method === 'POST') {
    readRequestBody(req).then(({ orderedIds }) => {
      if (!orderedIds || !Array.isArray(orderedIds) || orderedIds.length < 2) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'orderedIds array (2+ items) is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      try {
        tasksRepo.reorder(db, orderedIds);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        broadcastUpdate();
      } catch (e) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/toggle-today (BT-189: DB版。isChildパラメータは廃止(BT-187)、
  // レスポンスキーもtodayFlag→pinnedに改名。BT-318: Epicは子タスクを一括操作する)
  if (req.url === '/api/toggle-today' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, value, actor }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const existing = tasksRepo.getByDisplayId(db, taskId);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
        return;
      }
      const pinned = value !== false;
      const actionActor = tasksRepo.normalizeActor(actor);
      const children = tasksRepo.getChildren(db, taskId);
      if (children.length > 0) {
        // Epicの「今日やる」は子タスクの集約値だけを正とする。旧実装で残った
        // 親自身のピンも、この操作を契機に必ず解除して表示との不整合を防ぐ。
        for (const child of children) {
          tasksRepo.setPin(db, existing.workspace, child.display_id, pinned, actionActor);
        }
        tasksRepo.setPin(db, existing.workspace, taskId, false, actionActor);
      } else {
        tasksRepo.setPin(db, existing.workspace, taskId, pinned, actionActor);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, taskId, pinned, actor: actionActor, affectedTaskIds: children.length > 0 ? children.map(child => child.display_id) : [taskId] }));
      broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/toggle-running (BT-189: DB版。isChildパラメータは廃止(BT-187))
  if (req.url === '/api/toggle-running' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, value, actor }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const existing = tasksRepo.getByDisplayId(db, taskId);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
        return;
      }
      const running = value !== false;
      const actionActor = tasksRepo.normalizeActor(actor);
      tasksRepo.setRunning(db, existing.workspace, taskId, running, actionActor);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, taskId, running, actor: actionActor }));
      broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: GET /api/workspace-overview (BT-498: ホーム画面のワークスペースカード用の軽量な概要。
  // boardのitem組み立てをせず、集計SQLだけで返す。WebSocket接続時に送られるoverviewと同じ内容)
  if (req.url === '/api/workspace-overview' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(buildOverview()));
    return;
  }

  // API: POST /api/toggle-workspace-pin {file, value?, actor?} (BT-498: ホーム画面のピン留めワークスペース)
  if (req.url === '/api/toggle-workspace-pin' && req.method === 'POST') {
    readRequestBody(req).then(({ file, value }) => {
      const result = setWorkspacePin(file, value);
      if (!result.success) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, file: result.file, pinned: result.pinned, pinnedWorkspaces: result.pinnedWorkspaces }));
      broadcastUpdate();
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/update-column-order (BT-428。内部API: 設定画面の列並べ替え用)
  if (req.url === '/api/update-column-order' && req.method === 'POST') {
    readRequestBody(req).then(({ orderedIds }) => {
      const result = updateColumnOrder(orderedIds);
      if (!result.success) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, columns: result.columns }));
      broadcastUpdate();
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: GET /api/github-settings?prefix=BT
  if (req.url && req.url.startsWith('/api/github-settings') && req.method === 'GET') {
    const prefix = new URL(req.url, 'http://localhost').searchParams.get('prefix');
    if (!prefix) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'prefix is required' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(getGithubSettings(prefix)));
    return;
  }

  // API: POST /api/github-settings
  if (req.url === '/api/github-settings' && req.method === 'POST') {
    readRequestBody(req).then(({ prefix, repoUrl, token }) => {
      if (!prefix) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'prefix is required' }));
        return;
      }
      const result = saveGithubSettings(prefix, repoUrl, token);
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/github-create-issue（BT-079/BT-134、BT-192: DB版。isChildパラメータは廃止(BT-187)、
  // Epic判定はtasksRepo.getChildren()の有無で行う）
  if (req.url === '/api/github-create-issue' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, actor }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const task = tasksRepo.getByDisplayId(db, taskId);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} not found` }));
        return;
      }
      const project = (config.projects || []).find(p => p.file === task.workspace);
      if (!project) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Project not found for workspace "${task.workspace}"` }));
        return;
      }
      const creds = readGithubCredentials()[project.prefix];
      if (!creds || !creds.repoUrl || !creds.token) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `GitHub連携が未設定です (prefix: ${project.prefix})` }));
        return;
      }
      if (task.github_issue_number) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} is already linked to issue #${task.github_issue_number}` }));
        return;
      }
      // Epic(子タスクを持つ親)の場合、親Issue作成後に各子タスクをGitHub Issueとして
      // 個別作成し、Sub-issues機能で親に紐付ける(BT-134)
      const children = tasksRepo.getChildren(db, taskId);
      const isEpic = children.length > 0;

      githubClient.issues.create(creds.repoUrl, creds.token, {
        title: buildBacklogLinkedTitle(taskId, task.title),
        body: appendBacklogFooter(shortenAiHeaders(task.description), taskId),
        labels: [BACKLOG_LINK_LABEL],
      })
        .then(async (issue) => {
          tasksRepo.setGithubLink(db, taskId, issue.number, issue.html_url, actor);

          const subIssues = [];
          const failedChildIds = [];
          if (isEpic) {
            for (const child of children) {
              if (child.github_issue_number) continue; // 既に紐付け済みの子はスキップ
              try {
                const subIssue = await githubClient.issues.create(creds.repoUrl, creds.token, {
                  title: buildBacklogLinkedTitle(child.display_id, child.title),
                  body: appendBacklogFooter(shortenAiHeaders(child.description), child.display_id),
                  labels: [BACKLOG_LINK_LABEL],
                });
                await githubClient.issues.addSubIssue(creds.repoUrl, creds.token, issue.number, subIssue.id);
                tasksRepo.setGithubLink(db, child.display_id, subIssue.number, subIssue.html_url, actor);
                subIssues.push({ taskId: child.display_id, issueNumber: subIssue.number, issueUrl: subIssue.html_url });
              } catch (e) {
                console.error(`[github-create-issue] Failed to create sub-issue for ${child.display_id}:`, e.message);
                failedChildIds.push(child.display_id);
              }
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true, issueNumber: issue.number, issueUrl: issue.html_url, subIssues, failedChildIds,
          }));
          broadcastUpdate();
        })
        .catch((e) => {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `GitHub API error: ${e.message}` }));
        });
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/github-link-issue（BT-122、BT-192: DB版。isChildパラメータは廃止(BT-187)。
  // md版にあった「完了済みタスクは非対応」制限(BT-129)はDB版では撤廃される
  // (完了済みでも行が消えず論理削除のみのため取得できる。これはBT-181の
  // 「この設計による副次効果」に沿った意図的な仕様変更)）
  // BM-158: 1issue:nタスクを許可する。既に別タスクへ紐づいているissueは409 already_linked
  // (linkedTaskIds付き)で止め、allowShared:true を付けて再送した時だけ紐づける。
  // 成功時のレスポンスに sharedWith(同じissueに紐づく他タスクのID配列、無ければ空)が付く。
  if (req.url === '/api/github-link-issue' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, issueNumber, allowShared, actor }) => {
      if (!taskId || !issueNumber) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId and issueNumber are required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const task = tasksRepo.getByDisplayId(db, taskId);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} not found` }));
        return;
      }
      const project = (config.projects || []).find(p => p.file === task.workspace);
      if (!project) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Project not found for workspace "${task.workspace}"` }));
        return;
      }
      const creds = readGithubCredentials()[project.prefix];
      if (!creds || !creds.repoUrl || !creds.token) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `GitHub連携が未設定です (prefix: ${project.prefix})` }));
        return;
      }
      if (task.github_issue_number) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} is already linked to issue #${task.github_issue_number}` }));
        return;
      }
      const normalizedNumber = String(issueNumber).replace(/^#/, '').trim();
      if (!/^\d+$/.test(normalizedNumber)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Invalid issue number: "${issueNumber}"` }));
        return;
      }

      // 同一workspace内で既にその番号を使っている他タスクがある場合は、allowSharedが無い限り409で確認を求める
      const sharedWith = tasksRepo.listByGithubIssueNumber(db, task.workspace, normalizedNumber, taskId).map(r => r.display_id);
      if (sharedWith.length > 0 && allowShared !== true) {
        res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: 'already_linked',
          message: `Issue #${normalizedNumber} is already linked to other task(s): ${sharedWith.join(', ')}`,
          linkedTaskIds: sharedWith,
        }));
        return;
      }

      githubClient.issues.get(creds.repoUrl, creds.token, normalizedNumber)
        .then(async (issue) => {
          tasksRepo.setGithubLink(db, taskId, issue.number, issue.html_url, actor);
          // BT-542: 紐づけたIssueにもラベルを付ける。失敗しても紐づけは成立させ、警告を返す
          let warning;
          try {
            await githubClient.issues.addLabels(creds.repoUrl, creds.token, issue.number, [BACKLOG_LINK_LABEL]);
          } catch (e) {
            warning = importStatus.labelWarning('GitHub', issue.number, e.message);
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, issueNumber: issue.number, issueUrl: issue.html_url, sharedWith, warning }));
          broadcastUpdate();
        })
        .catch((e) => {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `GitHub API error: ${e.message}` }));
        });
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/github-unlink-issue（BT-470）。こちら側のGitHub Issue紐づけを外すだけで、GitHubへは何もしない。
  // 履歴(external_link_removed)を記録する。紐づいていなければ404。
  if (req.url === '/api/github-unlink-issue' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, actor }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const task = tasksRepo.getByDisplayId(db, taskId);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} not found` }));
        return;
      }
      const previous = tasksRepo.clearGithubLink(db, taskId, actor);
      if (!previous) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task ${taskId} is not linked to a GitHub issue` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, issueNumber: previous }));
      broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: GET /api/github-preview-issues?prefix=BT（BT-107: Issue一覧プレビュー、mdへの書き込みは行わない）
  if (req.url && req.url.startsWith('/api/github-preview-issues') && req.method === 'GET') {
    const prefix = new URL(req.url, 'http://localhost').searchParams.get('prefix');
    if (!prefix) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'prefix is required' }));
      return;
    }
    const project = (config.projects || []).find(p => p.prefix === prefix);
    if (!project) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Unknown prefix: "${prefix}"` }));
      return;
    }
    const creds = readGithubCredentials()[prefix];
    if (!creds || !creds.repoUrl || !creds.token) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `GitHub連携が未設定です (prefix: ${prefix})` }));
      return;
    }

    // 既取り込み済みのissue番号 → backlog内タスクID配列(このワークスペース内、親・子とも、BT-192: DB版)。
    // BM-158: 1issue:nタスクを許可したため、1つの番号に複数のタスクIDが紐づき得る(作成順)。
    const db = getDb(BACKLOG_DIR);
    const linkedRows = db.prepare(`SELECT display_id, github_issue_number FROM tasks
      WHERE workspace = ? AND github_issue_number IS NOT NULL AND deleted_at IS NULL ORDER BY id`).all(project.file);
    const existingNumberToTaskIds = new Map();
    for (const r of linkedRows) {
      const key = String(r.github_issue_number);
      if (!existingNumberToTaskIds.has(key)) existingNumberToTaskIds.set(key, []);
      existingNumberToTaskIds.get(key).push(r.display_id);
    }

    githubClient.issues.listAllForRepo(creds.repoUrl, creds.token, { state: 'all' })
      .then((issues) => {
        // Issues APIはPull Requestも返すため除外する
        const onlyIssues = (issues || []).filter((i) => !i.pull_request);
        // BT-108: 本文の "- [ ] #123" 形式task listから子issue番号を抽出(Epic表現)
        const parseTaskListChildren = (body) => {
          const matches = (body || '').matchAll(/-\s*\[[ xX]\]\s*#(\d+)/g);
          return Array.from(matches, (m) => Number(m[1]));
        };
        const preview = onlyIssues.map((issue) => ({
          number: issue.number,
          title: issue.title,
          body: issue.body || '',
          url: issue.html_url,
          state: issue.state,
          labels: importStatus.listLabels(issue), // BT-543
          updatedAt: issue.updated_at || null,
          alreadyImported: existingNumberToTaskIds.has(String(issue.number)),
          importedTaskId: (existingNumberToTaskIds.get(String(issue.number)) || [])[0] || null,
          importedTaskIds: existingNumberToTaskIds.get(String(issue.number)) || [],
          importedTasks: importStatus.describeLinkedTasks(db, existingNumberToTaskIds.get(String(issue.number))),
          // BT-542: ラベルはあるがこのDBに紐づくタスクが無い = 別の環境で取り込んだ(紐づけた)Issue
          importedElsewhere: !existingNumberToTaskIds.has(String(issue.number)) && importStatus.hasBacklogLabel(issue),
          childIssueNumbers: parseTaskListChildren(issue.body),
        }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, issues: preview }));
      })
      .catch((e) => {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `GitHub API error: ${e.message}` }));
      });
    return;
  }

  // API: POST /api/github-fetch-issues（BT-078: GitHub Issue→カード取り込み）
  if (req.url === '/api/github-fetch-issues' && req.method === 'POST') {
    readRequestBody(req).then(({ prefix, issueNumbers, statuses }) => {
      // BT-511: issue番号ごとの取り込みステータス(省略分はtodo)
      const parsedStatuses = importStatus.parseStatuses(statuses);
      if (parsedStatuses.error) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: parsedStatuses.error }));
        return;
      }
      const statusFields = (issue) => {
        const status = parsedStatuses.map.get(String(issue.number)) || 'todo';
        return { status, completedAt: status === 'done' ? importStatus.toCompletedAt(issue.closed_at) : null };
      };
      if (!prefix) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'prefix is required' }));
        return;
      }
      // BT-109: issueNumbers指定時はその番号のみに絞り込む(選択的取り込み)。未指定なら従来通り全件対象
      const selectedNumbers = Array.isArray(issueNumbers) ? new Set(issueNumbers.map(String)) : null;
      const project = (config.projects || []).find(p => p.prefix === prefix);
      if (!project) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Unknown prefix: "${prefix}"` }));
        return;
      }
      const creds = readGithubCredentials()[prefix];
      if (!creds || !creds.repoUrl || !creds.token) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `GitHub連携が未設定です (prefix: ${prefix})` }));
        return;
      }

      // 既取り込み済みのissue番号集合(このワークスペース内、親・子とも、BT-192: DB版)
      const db = getDb(BACKLOG_DIR);
      const existingNumbers = tasksRepo.listGithubLinkedNumbers(db, project.file);

      // BT-108: 本文の "- [ ] #123" 形式task listから子issue番号を抽出(Epic表現)
      const parseTaskListChildren = (body) => Array.from((body || '').matchAll(/-\s*\[[ xX]\]\s*#(\d+)/g), (m) => Number(m[1]));
      // task list行はmd側のフィールド書式(- キー: 値)と衝突するため、説明欄に取り込む前に取り除く
      const stripTaskListLines = (body) => (body || '')
        .split(/\r?\n/)
        .filter((line) => !/^\s*-\s*\[[ xX]\]\s*#\d+/.test(line))
        .join('\n')
        .trim();

      githubClient.issues.listAllForRepo(creds.repoUrl, creds.token, { state: 'all' })
        .then(async (issues) => {
          // Issues APIはPull Requestも返すため除外する
          const allIssues = (issues || []).filter((i) => !i.pull_request);
          const issueByNumber = new Map(allIssues.map((i) => [i.number, i]));
          // 他issueのtask listに子として現れる番号は、親経由でのみ取り込む(単独では取り込めない)
          const allChildNumbers = new Set();
          for (const i of allIssues) {
            for (const childNum of parseTaskListChildren(i.body)) allChildNumbers.add(childNum);
          }

          let targetIssues = selectedNumbers ? allIssues.filter((i) => selectedNumbers.has(String(i.number))) : allIssues;
          let added = 0;
          let skipped = 0;
          const warnings = [];
          const writeBack = async (issue, taskId) => {
            const warning = await writeBacklogLinkToGithubIssue(creds, issue, taskId);
            if (warning) warnings.push(warning);
          };
          for (const issue of targetIssues) {
            if (allChildNumbers.has(issue.number)) continue; // 子issueは親の取り込み時に一括で処理する
            if (existingNumbers.has(String(issue.number))) { skipped++; continue; }
            let created;
            try {
              created = tasksRepo.create(db, {
                workspace: project.file,
                title: issue.title,
                ...statusFields(issue),
                description: stripTaskListLines(issue.body),
                githubIssueNumber: issue.number,
                githubIssueUrl: issue.html_url,
                createdBy: 'user',
              });
            } catch (e) { continue; }
            added++;
            // 取り込んだGitHub Issue側にも確定したBacklog番号を書き戻す(BT-143)
            await writeBack(issue, created.display_id);

            // task listで紐付いた子issueを親の直下に一括取り込み
            for (const childNumber of parseTaskListChildren(issue.body)) {
              if (existingNumbers.has(String(childNumber))) { skipped++; continue; }
              const childIssue = issueByNumber.get(childNumber);
              if (!childIssue) continue; // 別リポジトリ参照など一覧に無いものは無視
              let childCreated;
              try {
                childCreated = tasksRepo.create(db, {
                  workspace: project.file,
                  title: childIssue.title,
                  ...statusFields(childIssue),
                  description: stripTaskListLines(childIssue.body),
                  parentDisplayId: created.display_id,
                  githubIssueNumber: childIssue.number,
                  githubIssueUrl: childIssue.html_url,
                  createdBy: 'user',
                });
              } catch (e) { continue; }
              added++;
              await writeBack(childIssue, childCreated.display_id);
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, added, skipped, warnings }));
          if (added > 0) broadcastUpdate();
        })
        .catch((e) => {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `GitHub API error: ${e.message}` }));
        });
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/add-task (BT-190: DB版。statusはstatus code(todo/ready/do/done)を受け取る。
  // projectはconfig.projects[].file値(workspace)。parentIdを渡すと子タスクとして作成され、
  // その場合workspaceは親のworkspaceに強制される(isChild廃止、BT-187)。
  // assignee/startDate/dueDateは任意(BT-263: 登録フォームで最初から入力できるようにするため追加))
  if (req.url === '/api/add-task' && req.method === 'POST') {
    readRequestBody(req).then(({ title, project, status, origin, parentId, description, category, assignee, startDate, dueDate, completedAt }) => {
      if (!title || !title.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'title is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const newStatus = status || 'todo';
      const validCodes = db.prepare('SELECT code FROM statuses').all().map(r => r.code);
      if (!validCodes.includes(newStatus)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Invalid status: "${newStatus}". Must be one of: ${validCodes.join(', ')}` }));
        return;
      }
      // BT-377: completedAtはstatus=doneの追加時のみ指定でき、オフセット付きISO 8601(例 2026-10-12T15:30:00+09:00)。
      // 未来日時は拒否し、UTCのISO文字列に正規化してcompleted_atへ渡す
      let completedAtIso = null;
      if (completedAt !== undefined && completedAt !== null && completedAt !== '') {
        const parsed = new Date(completedAt);
        if (newStatus !== 'done') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt is only allowed when status is "done"' }));
          return;
        }
        if (typeof completedAt !== 'string' || Number.isNaN(parsed.getTime())) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt must be an ISO 8601 date-time string' }));
          return;
        }
        if (parsed.getTime() > Date.now() + 60 * 1000) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt must not be in the future' }));
          return;
        }
        completedAtIso = parsed.toISOString();
      }
      try {
        // BT-229: フロントのプロジェクト選択肢はboard.jsが返すitem.project(表示名=config.projects[].name)を
        // そのまま渡してくることがある(例: Inboxはfile="inbox"だがname="Inbox")。file/name両方で解決してから
        // 実際のworkspaceキー(file)に正規化する。一致しない場合は入力値をそのまま使う(未知ワークスペースは
        // allocateSeq側の「counters行が存在しない」エラーで従来通り検出される)
        const projectEntry = (config.projects || []).find(p => p.file === project || p.name === project);
        const workspace = projectEntry ? projectEntry.file : (project || 'inbox');
        // BM-105: categoryはマスタ(categoriesテーブル、ワークスペース横断で一意)に存在する
        // 名前のみ受け付ける。未登録の名前はunknown_categoryで拒否し、自由入力による乱立を
        // 防ぐ(AIが自己判断で新規カテゴリ名を作らないよう促す意図、ルール側にも事故防止の注意を追記済み)。
        const categoryName = categoriesRepo.resolveCategoryName(db, category);
        const created = tasksRepo.create(db, {
          workspace,
          title: title.trim(),
          status: newStatus,
          category: categoryName,
          description: description || null,
          assignee: assignee || null,
          startDate: startDate || null,
          dueDate: dueDate || null,
          parentDisplayId: parentId || null,
          createdBy: origin || 'user',
          completedAt: completedAtIso,
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, id: created.display_id }));
        broadcastUpdate();
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/open-workspace
  if (req.url === '/api/open-workspace' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, editor }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const result = openWorkspace(taskId, editor);
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, workspace: result.workspace }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/open-workspace-by-project (BM-096: かんばんのレーンヘッダーから、
  // タスクを介さずプロジェクト名だけでワークスペースを開く)
  if (req.url === '/api/open-workspace-by-project' && req.method === 'POST') {
    readRequestBody(req).then(({ project, editor }) => {
      if (!project) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'project is required' }));
        return;
      }
      const result = openWorkspaceByProject(project, editor);
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, workspace: result.workspace }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/create-workspace
  if (req.url === '/api/create-workspace' && req.method === 'POST') {
    readRequestBody(req).then(({ file, prefix, name, workspace }) => {
      if (!file || !prefix) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'file and prefix are required' }));
        return;
      }
      const result = createWorkspaceProject({ file, prefix, name, workspace });
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, file: result.file, prefix: result.prefix, name: result.name, workspace: result.workspace }));
        broadcastUpdate();
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/update-workspace-summary
  if (req.url === '/api/update-workspace-summary' && req.method === 'POST') {
    readRequestBody(req).then(({ project, summary }) => {
      const result = updateWorkspaceSummary(project, summary);
      if (!result.success) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: result.error }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, project: result.project, summary: result.summary }));
      broadcastUpdate();
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/attach-to-parent (BT-191: DB版。2階層制限の検証はtasksRepo.attachToParent内)
  if (req.url === '/api/attach-to-parent' && req.method === 'POST') {
    readRequestBody(req).then(({ taskIds, parentId }) => {
      if (!Array.isArray(taskIds) || taskIds.length === 0 || !parentId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskIds (non-empty array) and parentId are required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const attached = [];
      const failed = [];
      for (const taskId of taskIds) {
        try {
          tasksRepo.attachToParent(db, taskId, parentId);
          attached.push(taskId);
        } catch (e) {
          failed.push({ taskId, error: e.message });
        }
      }
      if (attached.length > 0) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, attached, failed }));
        broadcastUpdate();
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: failed[0] ? failed[0].error : 'attach failed', failed }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/detach-from-parent (BT-191: DB版)
  if (req.url === '/api/detach-from-parent' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const existing = tasksRepo.getByDisplayId(db, taskId);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
        return;
      }
      tasksRepo.detachFromParent(db, taskId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, id: taskId }));
      broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/move-task (BT-191: DB版。isChildパラメータは廃止(BT-187)。
  // 子タスクを移動する場合は親から切り離され新たなトップレベルタスクになる(既存md版と同じ挙動))
  if (req.url === '/api/move-task' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, targetFile }) => {
      if (!taskId || !targetFile) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId and targetFile are required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      try {
        const result = tasksRepo.moveWorkspace(db, taskId, targetFile, config.projects);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, oldId: result.oldId, newId: result.newId, targetFile: result.targetFile }));
        broadcastUpdate();
      } catch (e) {
        const statusCode = e.code === 'has_children' ? 409 : 404;
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.code || e.message }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/append-task-description {taskId, text, timestamp?, actor?, session?, location?} (BT-487, BT-560)
  // 説明欄の末尾へ原子的に追記する。update-taskのdescription(全文置換)と違い、GET→連結→POSTが不要で
  // 並行する更新とも競合しない。履歴には残さず、updated_at/updated_byだけ更新する。
  if (req.url === '/api/append-task-description' && req.method === 'POST') {
    readRequestBody(req).then(body => {
      const { taskId, text, timestamp, actor, session, location } = body || {};
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (!taskId) { send(400, { error: 'invalid_request', message: 'taskId is required' }); return; }
      try {
        const result = tasksRepo.appendDescription(getDb(BACKLOG_DIR), taskId, text, {
          timestamp, actor, session, location,
          defaultLocation: file => (config.projects || []).find(p => p.file === file)?.workspace,
        });
        send(200, { ok: true, ...result });
        broadcastUpdate();
      } catch (e) {
        const status = e.code === 'not_found' ? 404 : ['invalid_text', 'invalid_timestamp', 'invalid_header'].includes(e.code) ? 400 : 500;
        send(status, { error: e.code || 'internal_error', message: e.message });
      }
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/update-task (BT-190: DB版。isChildパラメータは廃止(BT-187)。
  // title/descriptionに加えcategory/assignee/startDate/dueDateも同じエンドポイントで
  // 更新できるよう統合した(BT-187決定)。渡されたフィールドのみ更新する。
  // artifactsはBT-225で追加(成果物パスの配列、渡すと丸ごと入れ替え)
  if (req.url === '/api/update-task' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId, title, description, category, assignee, startDate, dueDate, completedAt, artifacts }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const fields = {};
      if (title !== undefined) fields.title = title;
      if (description !== undefined) fields.description = description;
      if (category !== undefined) fields.category = category;
      if (assignee !== undefined) fields.assignee = assignee;
      if (startDate !== undefined) fields.startDate = startDate;
      if (dueDate !== undefined) fields.dueDate = dueDate;
      if (completedAt !== undefined) fields.completedAt = completedAt;
      if (Object.keys(fields).length === 0 && artifacts === undefined) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'at least one field (title/description/category/assignee/startDate/dueDate/completedAt/artifacts) is required' }));
        return;
      }
      if (fields.title !== undefined && !fields.title.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'title must not be empty' }));
        return;
      }
      if (fields.title !== undefined) fields.title = fields.title.trim();
      if (artifacts !== undefined && !Array.isArray(artifacts)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'artifacts must be an array of path strings' }));
        return;
      }

      const db = getDb(BACKLOG_DIR);
      const existing = tasksRepo.getByDisplayId(db, taskId);
      if (!existing) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Task not found: ${taskId}` }));
        return;
      }
      if (fields.completedAt !== undefined) {
        const parsed = new Date(fields.completedAt);
        const isoWithOffset = typeof fields.completedAt === 'string'
          && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(fields.completedAt);
        if (existing.status !== 'done') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt can only be changed for tasks with status "done"' }));
          return;
        }
        if (!isoWithOffset || Number.isNaN(parsed.getTime())) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt must be an ISO 8601 date-time string with an offset' }));
          return;
        }
        if (parsed.getTime() > Date.now()) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'completedAt must not be in the future' }));
          return;
        }
        fields.completedAt = parsed.toISOString();
      }
      // BM-105: categoryはマスタ(categoriesテーブル、ワークスペース横断で一意)に存在する
      // 名前のみ受け付ける。空文字/nullは「カテゴリなし」として常に許可する(resolveCategoryName側の仕様)。
      if (fields.category !== undefined) {
        try {
          fields.category = categoriesRepo.resolveCategoryName(db, fields.category);
        } catch (e) {
          const statusCode = e.code === 'unknown_category' ? 400 : 500;
          res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: e.code || 'internal_error', message: e.message }));
          return;
        }
      }
      if (Object.keys(fields).length > 0) tasksRepo.updateFields(db, taskId, fields);
      if (artifacts !== undefined) tasksRepo.setArtifacts(db, taskId, artifacts);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/delete-tasks（複数一括削除、BT-190: DB版。has_childrenのタスクはfailedに含まれる）
  if (req.url === '/api/delete-tasks' && req.method === 'POST') {
    readRequestBody(req).then(({ taskIds }) => {
      if (!Array.isArray(taskIds) || taskIds.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskIds (non-empty array) is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      const succeeded = [];
      const failed = [];
      for (const taskId of taskIds) {
        try {
          tasksRepo.softDelete(db, taskId);
          succeeded.push(taskId);
        } catch (e) {
          failed.push({ taskId, error: e.code || e.message });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, succeeded, failed }));
      if (succeeded.length > 0) broadcastUpdate();
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // API: POST /api/delete-task (BT-190: DB版。isChildパラメータは廃止(BT-187))
  if (req.url === '/api/delete-task' && req.method === 'POST') {
    readRequestBody(req).then(({ taskId }) => {
      if (!taskId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'taskId is required' }));
        return;
      }
      const db = getDb(BACKLOG_DIR);
      try {
        tasksRepo.softDelete(db, taskId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        broadcastUpdate();
      } catch (e) {
        const statusCode = e.code === 'has_children' ? 409 : 404;
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.code || e.message }));
      }
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    });
    return;
  }

  // Static files
  let urlPath = req.url.split('?')[0]; // strip query string
  urlPath = decodeURIComponent(urlPath);
  if (urlPath === '/') urlPath = '/index.html';
  // resolve to absolute, preventing path traversal
  let filePath = path.normalize(path.join(publicDir, urlPath));

  // Security: prevent path traversal
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath);
  const contentType = MIME[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}

const server = http.createServer(serveStatic);

// ============================================================
// WebSocket
// ============================================================

const wss = new WebSocketServer({ server });

// BT-498: 変更を全クライアントへ配る。
// - 全クライアントへ軽量なoverview(件数・実行中・ピン等)を送る
// - boardは、購読(subscribe)している接続にだけ、購読範囲ごとに1回だけ構築して送る
// - 接続が無ければ何も構築しない(AIエージェントのAPI操作のたびに全量boardを作っていた無駄をなくす)
function broadcastUpdate() {
  const clients = [...wss.clients].filter(client => client.readyState === 1); // OPEN
  if (clients.length === 0) return;
  const overviewJson = JSON.stringify(buildOverview());
  const boardJsonByScope = new Map();
  for (const client of clients) {
    client.send(overviewJson);
    const scope = client.boardScope;
    if (!scope) continue;
    if (!boardJsonByScope.has(scope)) boardJsonByScope.set(scope, JSON.stringify(buildBoardMessage(scope)));
    client.send(boardJsonByScope.get(scope));
  }
}

wss.on('connection', (ws) => {
  console.log('[ws] Client connected');
  ws.boardScope = null; // 画面が{type:'subscribe'}を送るまでboardは送らない
  ws.send(JSON.stringify(buildOverview()));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || msg.type !== 'subscribe') return;
    const scope = normalizeScope(msg.scope);
    if (scope === undefined) {
      ws.send(JSON.stringify({ type: 'error', error: 'invalid_scope', message: '未登録のワークスペースです' }));
      return;
    }
    ws.boardScope = scope;
    if (scope) ws.send(JSON.stringify(buildBoardMessage(scope)));
  });
});

// ============================================================
// Start
// ============================================================

// BM-064: 127.0.0.1(loopback)にバインドし、同一PC上のプロセスからのみ接続可能にする。
// LAN上の他端末からは到達不能になる(OSのネットワークスタックレベルでの遮断であり、
// ファイアウォール設定とは独立)。本サーバーは認証機構を持たないため、update-check/refreshや
// update-and-sync相当の実行ボタンを画面に置くにあたり、ネットワーク到達範囲自体を絞る対応。
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[backlog-dashboard] Listening on http://localhost:${PORT}`);
});

// BM-063: 起動直後に1回確認し、以後30分おきにバックグラウンドで再確認する。
// git fetchが使えない環境(originが無い等)でも起動自体は失敗させず、
// updateCheckState.errorにメッセージが残るだけにする。
refreshUpdateCheck();
setInterval(refreshUpdateCheck, UPDATE_CHECK_INTERVAL_MS);
