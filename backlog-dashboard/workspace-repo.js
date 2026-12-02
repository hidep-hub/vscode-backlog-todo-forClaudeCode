'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');

/**
 * Convert the common SSH form of a Git remote into a browser-openable HTTPS URL.
 * Keep other remote schemes unchanged so local/custom Git remotes remain visible.
 */
function normalizeRepoOriginUrl(origin) {
  let url = String(origin || '').trim().replace(/\.git$/, '');
  const sshUriMatch = url.match(/^ssh:\/\/git@([^/:]+)(?::\d+)?\/(.+)$/);
  if (sshUriMatch) {
    url = `https://${sshUriMatch[1]}/${sshUriMatch[2]}`;
  } else {
    const sshMatch = url.match(/^git@([^:]+):(.+)$/);
    if (sshMatch) url = `https://${sshMatch[1]}/${sshMatch[2]}`;
  }
  return url;
}

/**
 * Resolve the origin URL configured for one workspace directory.
 * A workspace without Git or without an origin is a normal empty result.
 */
function resolveWorkspaceRepoUrl(workspacePath, runGit = execFileSync, pathExists = fs.existsSync) {
  if (!workspacePath || !pathExists(workspacePath)) return '';
  try {
    const origin = runGit('git', ['-C', workspacePath, 'remote', 'get-url', 'origin'], {
      cwd: workspacePath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return normalizeRepoOriginUrl(origin);
  } catch {
    return '';
  }
}

/**
 * Build the project display name -> repository URL map used by the board API.
 * Projects without a workspace or a resolvable origin are omitted.
 */
function buildWorkspaceRepoMap(projects, resolve = resolveWorkspaceRepoUrl, fallback = () => '') {
  const map = {};
  for (const project of projects || []) {
    if (!project || !project.name) continue;
    const repoUrl = (project.workspace ? resolve(project.workspace) : '') || fallback(project);
    if (repoUrl) map[project.name] = repoUrl;
  }
  return map;
}

module.exports = {
  normalizeRepoOriginUrl,
  resolveWorkspaceRepoUrl,
  buildWorkspaceRepoMap,
};
