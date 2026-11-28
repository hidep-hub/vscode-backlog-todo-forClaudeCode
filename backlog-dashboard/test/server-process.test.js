'use strict';

// BT-489: scripts/server-process.ps1 (Listen状態に頼らず、ポートを握るサーバープロセスを特定するヘルパー)を検証する。
// PowerShell(Windows)専用のスクリプトなので、Windows以外ではスキップする。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const HELPER = path.join(__dirname, '..', 'scripts', 'server-process.ps1');
const SKIP = process.platform !== 'win32' ? 'Windows専用(PowerShell)' : false;

function ps(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${HELPER}'; ${command}`], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

// 目印付きのダミーHTTPサーバーを別プロセスで起動し、待ち受けが始まるまで待つ
async function startDummyServer(marker) {
  const port = await freePort();
  const code = `/*${marker}*/ require('http').createServer((q, r) => r.end('ok')).listen(${port}, '127.0.0.1');`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const deadline = Date.now() + 10000;
  for (;;) {
    const ok = await new Promise(resolve => {
      const c = net.connect(port, '127.0.0.1', () => { c.destroy(); resolve(true); });
      c.on('error', () => resolve(false));
    });
    if (ok) return { child, port };
    if (Date.now() > deadline) { child.kill(); throw new Error('ダミーサーバーが起動しませんでした'); }
    await new Promise(r => setTimeout(r, 100));
  }
}

test('BT-489 ヘルパーはASCIIだけで書かれている(PowerShell 5.1がBOMなしUTF-8をANSIで読むため)', () => {
  const bytes = fs.readFileSync(HELPER);
  assert.equal(bytes.some(b => b > 127), false);
});

test('BT-489 netstat解析: ローカルポートが一致し、PIDが0でない行だけ拾う(状態は問わない。クライアント側は拾わない)', { skip: SKIP }, () => {
  const lines = [
    '  TCP    127.0.0.1:3333         0.0.0.0:0              LISTENING       1180',
    '  TCP    127.0.0.1:3333         127.0.0.1:51400        ESTABLISHED     1180',
    '  TCP    127.0.0.1:3333         127.0.0.1:51401        TIME_WAIT       0',
    '  TCP    127.0.0.1:51400        127.0.0.1:3333         ESTABLISHED     16908',
    '  TCP    127.0.0.1:33330        0.0.0.0:0              LISTENING       999',
    '  TCP    [::1]:3333             [::]:0                 LISTENING       2222',
    '  UDP    0.0.0.0:3333           *:*                                    777',
    '',
  ];
  const json = JSON.stringify(lines).replace(/'/g, "''");
  const out = ps(`$l = ConvertFrom-Json '${json}'; (Get-PortOwnerProcessIdsFromNetstat -Lines $l -Port 3333) -join ','`);
  assert.equal(out, '1180,2222');
  // LISTEN行が無い(状態が壊れた)場合でも、ESTABLISHED行の所有PIDで特定できる
  const noListen = JSON.stringify(lines.filter(l => !l.includes('LISTENING'))).replace(/'/g, "''");
  assert.equal(ps(`$l = ConvertFrom-Json '${noListen}'; (Get-PortOwnerProcessIdsFromNetstat -Lines $l -Port 3333) -join ','`), '1180');
});

test('BT-489 ポートを握るプロセスを特定できる。コマンドラインの目印が合わなければ$null', { skip: SKIP }, async () => {
  const { child, port } = await startDummyServer('bt489-dummy-server');
  try {
    assert.equal(ps(`(Get-PortOwnerProcessIds -Port ${port}) -join ','`), String(child.pid));
    assert.equal(ps(`Get-ServerProcessId -Port ${port} -CommandPattern 'bt489-dummy-server'`), String(child.pid));
    assert.equal(ps(`$r = Get-ServerProcessId -Port ${port} -CommandPattern 'no-such-marker'; if ($null -eq $r) { 'null' } else { $r }`), 'null');
    assert.equal(ps(`Test-ServerProcess -ProcessId ${child.pid} -CommandPattern 'bt489-dummy-server'`), 'True');
  } finally {
    child.kill();
  }
});

test('BT-489 誰も使っていないポートでは空になる', { skip: SKIP }, async () => {
  const port = await freePort();
  assert.equal(ps(`@(Get-PortOwnerProcessIds -Port ${port}).Count`), '0');
  assert.equal(ps(`$r = Get-ServerProcessId -Port ${port}; if ($null -eq $r) { 'null' } else { $r }`), 'null');
});

test('BT-489 起動・再起動スクリプトに、改行(LF/CRLF)以外の単独のCRが紛れていない(コメント行が分断されて実行される事故の防止)', () => {
  for (const name of ['server-process.ps1', 'restart-startup-task.ps1', 'start-hidden.ps1']) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');
    assert.equal(/\r(?!\n)/.test(text), false, `${name} に単独のCRがあります`);
  }
});

test('BT-489 再起動・起動スクリプトが、PowerShellで構文エラーなく読み込める', { skip: SKIP }, () => {
  for (const name of ['server-process.ps1', 'restart-startup-task.ps1', 'start-hidden.ps1']) {
    const file = path.join(__dirname, '..', 'scripts', name);
    const out = ps(`$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$t, [ref]$e); $e.Count`);
    assert.equal(out, '0', `${name} に構文エラーがあります`);
  }
});
