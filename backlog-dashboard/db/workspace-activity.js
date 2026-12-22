'use strict';

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

function parseDays(value) {
  if (value === undefined || value === null) return DEFAULT_DAYS;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  return Number.isSafeInteger(days) && days >= 1 && days <= MAX_DAYS ? days : null;
}

function addDays(date, offset) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

function jstDate(value) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp)
    ? null
    : new Date(timestamp + JST_OFFSET_MS).toISOString().slice(0, 10);
}

function jstDayStartUtc(date) {
  return new Date(`${date}T00:00:00.000+09:00`).toISOString();
}

/**
 * Build a compact daily task-activity series without constructing board items or reading task bodies.
 * Logical deletions remain in historical created/done counts because the row retains its activity dates.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projects?: Array<{file: string, prefix?: string}>}} config
 * @param {{days?: string|number|null, workspace?: string, now?: Date|number|string}} options
 */
function buildWorkspaceActivity(db, config, options = {}) {
  const days = parseDays(options.days);
  if (days === null) return { error: 'invalid_days' };

  const projects = (config.projects || []).filter(project => project.file);
  let selectedProjects = projects;
  if (options.workspace !== undefined) {
    selectedProjects = projects.filter(project => project.file === options.workspace);
    if (selectedProjects.length === 0) return { error: 'unknown_workspace' };
  }

  const now = new Date(options.now === undefined ? Date.now() : options.now);
  if (Number.isNaN(now.getTime())) return { error: 'invalid_now' };
  const asOf = now.toISOString();
  const today = jstDate(asOf);
  const firstDate = addDays(today, 1 - days);
  const endExclusiveDate = addDays(today, 1);
  const fromUtc = jstDayStartUtc(firstDate);
  const untilUtc = jstDayStartUtc(endExclusiveDate);
  const dates = Array.from({ length: days }, (_, index) => addDays(firstDate, index));
  const dateSet = new Set(dates);

  const byWorkspace = new Map(selectedProjects.map(project => [project.file, {
    byDate: new Map(dates.map(date => [date, { created: 0, done: 0 }])),
    undatedDone: 0,
  }]));

  if (selectedProjects.length > 0) {
    const workspacePlaceholders = selectedProjects.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT workspace, created_at AS createdAt, completed_at AS completedAt, status
      FROM tasks
      WHERE workspace IN (${workspacePlaceholders})
        AND (
          (created_at >= ? AND created_at < ?)
          OR (completed_at >= ? AND completed_at < ?)
          OR (status = 'done' AND completed_at IS NULL)
        )
    `).all(
      ...selectedProjects.map(project => project.file),
      fromUtc, untilUtc, fromUtc, untilUtc,
    );

    for (const row of rows) {
      const aggregate = byWorkspace.get(row.workspace);
      if (!aggregate) continue;

      const createdDate = jstDate(row.createdAt);
      if (dateSet.has(createdDate)) aggregate.byDate.get(createdDate).created += 1;

      const completedDate = row.status === 'done' ? jstDate(row.completedAt) : null;
      if (dateSet.has(completedDate)) aggregate.byDate.get(completedDate).done += 1;
      if (row.status === 'done' && row.completedAt === null) aggregate.undatedDone += 1;
    }
  }

  const workspaces = selectedProjects.map(project => {
    const aggregate = byWorkspace.get(project.file);
    const series = dates.map(date => ({ date, ...aggregate.byDate.get(date) }));
    const totals = series.reduce((total, point) => ({
      created: total.created + point.created,
      done: total.done + point.done,
    }), { created: 0, done: 0 });
    return {
      file: project.file,
      prefix: project.prefix || '',
      series,
      totals,
      undatedDone: aggregate.undatedDone,
    };
  });

  return { asOf, days, workspaces };
}

module.exports = { buildWorkspaceActivity, parseDays, DEFAULT_DAYS, MAX_DAYS };
