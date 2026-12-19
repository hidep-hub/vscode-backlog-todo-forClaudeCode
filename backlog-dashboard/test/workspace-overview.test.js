'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const publicDir = path.join(__dirname, '..', 'public');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('BM-174: board data includes a workspace repository map', () => {
  assert.match(server, /workspaceRepoMap: getWorkspaceRepoMap\(\)/);
  assert.match(server, /workspaceRepoMapCache/);
});

test('BM-175: board data falls back to the configured GitLab project URL', () => {
  assert.match(server, /itsCredentials\.getSettings\(ITS_CREDENTIALS_PATH, project\.file, 'gitlab'\)\.projectUrl/);
  assert.match(server, /onChange: \(\) => broadcast\(buildBoardForClients\(\)\)/);
});

test('BM-174: workspace overview renders the repository URL only when available', () => {
  assert.match(app, /data\.workspaceRepoMap/);
  assert.match(app, /workspace-overview-repo/);
  assert.match(app, /target="_blank" rel="noopener noreferrer"/);
  assert.ok(app.includes('repoUrl && /^https?:\\/\\//i.test(repoUrl)'));
});

test('BM-174: workspace path and repository URL use compact stacked styles', () => {
  assert.match(css, /\.workspace-overview-content\s*\{[\s\S]*?align-items: center/);
  assert.match(css, /\.workspace-overview-main\s*\{[\s\S]*?flex: 1 1 auto/);
  assert.match(css, /\.workspace-overview-details\s*\{[\s\S]*?flex-direction: column[\s\S]*?align-items: flex-end[\s\S]*?text-align: right/);
  assert.match(css, /\.workspace-overview-path, \.workspace-overview-repo\s*\{[\s\S]*?font-size: \.63rem/);
  assert.match(css, /\.workspace-overview\.is-editing \.workspace-overview-details\s*\{[\s\S]*?display: none/);
});
