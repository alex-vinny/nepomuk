'use strict';

// Pure helpers for `wi create-task` and `wi create-tasks`: the fields of a Task under a parent,
// and the plan file that a batch create reads. No network — the commands in index.js do the I/O.

const DEFAULT_ACTIVITY = 'Development';

/**
 * Fields of a Task created under `parentFields`. Area and Iteration come from `area`/`iteration`,
 * else the parent. The assignee comes from the task, then the command, then the parent — a Task
 * with nobody on it is the usual result of forgetting, so leaving it empty takes `unassigned`.
 */
function taskFields({ title, hours, desc, activity, assignee, area, iteration, unassigned } = {}, parentFields = {}) {
  if (!String(title || '').trim()) throw new Error('task without a title');
  if (unassigned && assignee) throw new Error(`"${String(title).trim()}": --unassigned and an assignee (${assignee}) contradict each other`);
  const fields = { 'System.Title': String(title).trim() };
  const areaPath = area || parentFields['System.AreaPath'];
  const iterationPath = iteration || parentFields['System.IterationPath'];
  if (areaPath) fields['System.AreaPath'] = areaPath;
  if (iterationPath) fields['System.IterationPath'] = iterationPath;
  if (desc) fields['System.Description'] = desc;
  // Activity is required on Tasks in some processes (TF401320 without it).
  fields['Microsoft.VSTS.Common.Activity'] = activity || DEFAULT_ACTIVITY;
  if (hours != null && hours !== '') {
    const h = Number(hours);
    if (!Number.isFinite(h) || h < 0) throw new Error(`invalid hours for "${title}": ${hours}`);
    fields['Microsoft.VSTS.Scheduling.OriginalEstimate'] = h;
    fields['Microsoft.VSTS.Scheduling.RemainingWork'] = h;
  }
  if (unassigned) return fields;
  const pa = parentFields['System.AssignedTo'];
  const who = assignee || (pa && (pa.uniqueName || pa.displayName));
  if (who) fields['System.AssignedTo'] = who;
  return fields;
}

/**
 * Project a Task is created in: the parent's own project (`System.TeamProject`). A bare parent id
 * resolves against the configured default project, but reading a work item is org-level, so the
 * parent can live in another project; creating there would put the child in the default project
 * with the parent's Area/Iteration, refused only by luck (an Activity missing from that process)
 * and otherwise created cross-project. The resolved project is used only when the parent did not
 * report its own.
 */
function taskProject(resolvedProject, parentFields = {}) {
  return parentFields['System.TeamProject'] || resolvedProject;
}

/**
 * Reads a plan: either a list of tasks, or an object keyed by parent id (one file for several
 * parents). Each task takes `title` (or `titulo`), `hours` (or `horas`), and optional `desc`,
 * `activity`, `assignee`. Every task is checked before anything is created: a plan that fails
 * halfway leaves a parent with half its tasks.
 */
function parsePlan(plan, parentId) {
  let list = plan;
  if (!Array.isArray(plan)) {
    if (!plan || typeof plan !== 'object') throw new Error('plan must be a list of tasks or an object keyed by parent id');
    list = plan[String(parentId)];
    if (!list) throw new Error(`plan has no tasks for parent #${parentId} (keys: ${Object.keys(plan).join(', ') || 'none'})`);
  }
  if (!Array.isArray(list) || !list.length) throw new Error(`plan for parent #${parentId} is empty`);
  const errors = [];
  const tasks = list.map((t, i) => {
    const title = t && (t.title ?? t.titulo);
    const hours = t && (t.hours ?? t.horas);
    if (!String(title || '').trim()) errors.push(`task ${i + 1}: missing title`);
    if (hours != null && (!Number.isFinite(Number(hours)) || Number(hours) < 0)) errors.push(`task ${i + 1}: invalid hours "${hours}"`);
    return { title: title && String(title).trim(), hours: hours == null ? null : Number(hours), desc: t && t.desc, activity: t && t.activity, assignee: t && t.assignee };
  });
  if (errors.length) throw new Error('plan rejected, nothing created:\n  ' + errors.join('\n  '));
  return tasks;
}

/** Total of the estimates that were given; tasks without hours do not count. */
function totalHours(tasks) {
  return tasks.reduce((sum, t) => sum + (t.hours == null ? 0 : t.hours), 0);
}

/**
 * The PATCH ops of `wi complete`: the hours always, the assignee and the state only when
 * asked. One PATCH, so a board that gates the state on CompletedWork or on Assigned To sees
 * every field at once — two calls would leave the hours written and the state refused.
 */
function completeOps({ hours, state, assignee } = {}) {
  const h = Number(hours);
  if (hours == null || hours === '' || !Number.isFinite(h) || h < 0) throw new Error(`invalid hours: ${hours}`);
  const ops = [
    { op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.CompletedWork', value: h },
    { op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork', value: 0 },
  ];
  if (assignee != null && String(assignee).trim()) ops.push({ op: 'add', path: '/fields/System.AssignedTo', value: String(assignee).trim() });
  if (state != null && String(state).trim()) ops.push({ op: 'add', path: '/fields/System.State', value: String(state).trim() });
  return ops;
}

/**
 * True when a rule rejection is about the empty Assigned To. Azure names the field in prose
 * ("Rule Error for field Assigned To"), in the org's language, and the generic scraper only
 * catches quoted labels — so this one is matched directly.
 */
function rejectsMissingAssignee(message) {
  return /System\.AssignedTo|\bAssigned To\b|Atribu[íi]do a/i.test(String(message || ''));
}

/**
 * True when the only rule broken is "Remaining Work must be empty". Some processes empty
 * RemainingWork in Done: on a transition the server clears it, but on a task already in Done
 * an explicit 0 is refused (InvalidNotEmpty, seen 2026-11-05). The caller then drops the
 * RemainingWork op and validates again — empty is what the 0 meant.
 */
function onlyRemainingWorkMustBeEmpty(message) {
  const text = String(message || '');
  const fields = new Set([...text.matchAll(/"fieldReferenceName":"([^"]+)"/g)].map((m) => m[1]));
  if (fields.size) return fields.size === 1 && fields.has('Microsoft.VSTS.Scheduling.RemainingWork') && /InvalidNotEmpty/i.test(text);
  const rules = [...text.matchAll(/Rule Error for field ([^.]+)\./g)].map((m) => m[1].trim());
  return rules.length > 0 && rules.every((r) => r === 'Remaining Work') && /InvalidNotEmpty/i.test(text);
}

const HOURS_FIELDS = {
  completed: 'Microsoft.VSTS.Scheduling.CompletedWork',
  remaining: 'Microsoft.VSTS.Scheduling.RemainingWork',
  original: 'Microsoft.VSTS.Scheduling.OriginalEstimate',
};

/**
 * Hold an hours PATCH against the fields the item's type declares. Pure.
 * - `fields`: the type's field reference names (array or Set); null when unknown — nothing checked.
 * - `primary`: the field the command exists to write (CompletedWork, OriginalEstimate). When the
 *   type lacks it, `missing` names it and the caller refuses: the write would fail.
 * - RemainingWork the type lacks is dropped from `ops` and listed in `dropped`: the hours that
 *   matter still go, and the caller says what was left out.
 */
function checkHoursFields({ ops, fields, primary }) {
  if (!fields) return { ops, missing: null, dropped: [] };
  const has = new Set([...fields].map((f) => String(f).toLowerCase()));
  const ref = (o) => o.path.replace(/^\/fields\//, '');
  if (!has.has(primary.toLowerCase())) return { ops, missing: primary, dropped: [] };
  const dropped = [];
  const kept = ops.filter((o) => {
    if (ref(o) === HOURS_FIELDS.remaining && !has.has(HOURS_FIELDS.remaining.toLowerCase())) { dropped.push(HOURS_FIELDS.remaining); return false; }
    return true;
  });
  return { ops: kept, missing: null, dropped };
}

/**
 * The refusal when the item's type has no field for the hours: name the type, the project and
 * the field, and the child-Task route that records them (create the Task, then complete it).
 */
function missingHoursFieldMessage({ id, type, project, field, hours, state }) {
  const short = field.split('.').pop();
  const lines = [
    `the work item type "${type}" of project "${project}" has no ${short} (${field}). Nothing was written.`,
    'Record the hours on a child Task:',
    `  wi create-task ${id} "<title>" --estimate ${hours} --yes`,
  ];
  if (field !== HOURS_FIELDS.original) lines.push(`  wi complete <task-id> --hours ${hours} --state "${state || 'Done'}"`);
  return lines.join('\n');
}

module.exports = { HOURS_FIELDS, checkHoursFields, missingHoursFieldMessage, taskFields, taskProject, parsePlan, totalHours, completeOps, rejectsMissingAssignee, onlyRemainingWorkMustBeEmpty, DEFAULT_ACTIVITY };
