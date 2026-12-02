'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  normalizeRepoOriginUrl,
  resolveWorkspaceRepoUrl,
  buildWorkspaceRepoMap,
} = require('../workspace-repo');

test('normalizeRepoOriginUrl removes .git and converts SSH remotes to HTTPS', () => {
  assert.equal(normalizeRepoOriginUrl('git@github.com:hidep-hub/example.git'), 'https://github.com/hidep-hub/example');
  assert.equal(normalizeRepoOriginUrl('ssh://git@github.com:22/hidep-hub/example.git'), 'https://github.com/hidep-hub/example');
  assert.equal(normalizeRepoOriginUrl('https://github.com/hidep-hub/example.git'), 'https://github.com/hidep-hub/example');
});

test('resolveWorkspaceRepoUrl reads origin from the workspace directory', () => {
  let command;
  const origin = resolveWorkspaceRepoUrl('C:/work/example', (file, args, options) => {
    command = { file, args, options };
    return 'git@github.com:hidep-hub/example.git\n';
  }, () => true);

  assert.equal(origin, 'https://github.com/hidep-hub/example');
  assert.deepEqual(command.args, ['-C', 'C:/work/example', 'remote', 'get-url', 'origin']);
  assert.equal(command.options.cwd, 'C:/work/example');
});

test('resolveWorkspaceRepoUrl returns empty when Git or origin is unavailable', () => {
  assert.equal(resolveWorkspaceRepoUrl('', () => { throw new Error('must not run'); }), '');
  assert.equal(resolveWorkspaceRepoUrl('C:/work/missing', () => { throw new Error('must not run'); }, () => false), '');
  assert.equal(resolveWorkspaceRepoUrl('C:/work/no-repo', () => { throw new Error('not a repository'); }, () => true), '');
});

test('buildWorkspaceRepoMap omits workspaces without a repository URL', () => {
  const map = buildWorkspaceRepoMap([
    { name: 'with-repo', workspace: 'C:/work/with-repo' },
    { name: 'without-repo', workspace: 'C:/work/without-repo' },
    { name: 'inbox', workspace: '' },
  ], workspace => workspace.endsWith('with-repo') ? 'https://github.com/hidep-hub/example' : '');

  assert.deepEqual(map, { 'with-repo': 'https://github.com/hidep-hub/example' });
});

test('buildWorkspaceRepoMap falls back to configured GitLab URLs and prefers local origin', () => {
  const map = buildWorkspaceRepoMap([
    { name: 'local', workspace: 'C:/work/local' },
    { name: 'crew', workspace: 'C:/work/crew' },
    { name: 'inbox', workspace: '' },
  ], workspace => workspace.endsWith('local') ? 'https://github.com/hidep-hub/local' : '', project => ({
    local: 'https://gitlab.example/local',
    crew: 'https://gitlab.example/crew',
    inbox: 'https://gitlab.example/inbox',
  }[project.name] || ''));

  assert.deepEqual(map, {
    local: 'https://github.com/hidep-hub/local',
    crew: 'https://gitlab.example/crew',
    inbox: 'https://gitlab.example/inbox',
  });
});
