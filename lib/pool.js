'use strict';

const { request } = require('./api');

// ── pure helpers (no network — unit-tested) ─────────────────────────────────

// Compare two ISO timestamps as instants. Azure trims trailing zeros of the
// fraction ("…:01.8Z" vs "…:01.8033333Z"), so comparing the strings misorders
// jobs queued in the same second. Missing values sort last.
function byTime(a, b) {
  const ta = Date.parse(a); const tb = Date.parse(b);
  if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
  if (Number.isNaN(ta)) return 1;
  if (Number.isNaN(tb)) return -1;
  return ta - tb;
}

// A job request is finished once Azure stamps a finishTime or a result.
function isJobFinished(j) {
  return !!(j && (j.finishTime || j.result));
}

// Running = an agent took it and it has not finished; queued = nobody took it yet.
function jobState(j) {
  if (isJobFinished(j)) return 'finished';
  return j.assignTime ? 'running' : 'queued';
}

// The build that owns a job request. `owner.id` is the build id for build plans;
// `scopeId` is the project id, which the Build API accepts in place of the project
// name — that is how a job is traced back to its build without knowing the project.
function jobOwner(j) {
  const owner = (j && j.owner) || {};
  return {
    buildId: owner.id != null ? Number(owner.id) : null,
    projectId: j && j.scopeId ? String(j.scopeId) : null,
    planType: j && j.planType ? String(j.planType) : null,
  };
}

// A job is a "ghost" when its owning build is already completed or cancelling but the
// job still sits in the pool (queued or running). This is what an Azure pipeline does
// when a stage or job has a custom `condition:` without a status function
// (succeeded()/not(canceled())/always()...): cancelling the build does not cancel that
// stage, and the agent keeps receiving its jobs hours later.
function isGhost(job, ownerStatus) {
  if (isJobFinished(job)) return false;
  return ownerStatus === 'completed' || ownerStatus === 'cancelling';
}

/**
 * Pure: shape the pool's open job requests into { running, queued }.
 * - queued is ordered by queueTime (the order the pool hands jobs out), with a 1-based position;
 * - ownerStatus: Map<buildId, status> of the owning builds (missing = unknown, never a ghost);
 * - highlight: Set<buildId> to flag (e.g. the caller's own builds).
 */
function summarizeQueue(jobRequests, { ownerStatus = new Map(), highlight = new Set() } = {}) {
  const open = (jobRequests || []).filter((j) => !isJobFinished(j));
  const row = (j) => {
    const { buildId, projectId, planType } = jobOwner(j);
    const status = buildId != null ? ownerStatus.get(buildId) : undefined;
    return {
      requestId: j.requestId,
      definition: (j.definition && j.definition.name) || null,
      buildId,
      projectId,
      planType,
      ownerStatus: status || null,
      ghost: isGhost(j, status),
      mine: buildId != null && highlight.has(buildId),
      queueTime: j.queueTime || null,
      assignTime: j.assignTime || null,
      agent: (j.reservedAgent && j.reservedAgent.name) || null,
    };
  };
  const running = open.filter((j) => jobState(j) === 'running')
    .map(row)
    .sort((a, b) => byTime(a.assignTime, b.assignTime));
  const queued = open.filter((j) => jobState(j) === 'queued')
    .sort((a, b) => byTime(a.queueTime, b.queueTime))
    .map((j, i) => ({ position: i + 1, ...row(j) }));
  return { running, queued };
}

/** Pure: Map<projectId, Set<buildId>> of the build-owned open jobs, to look their status up per project. */
function ownersByProject(jobRequests) {
  const byProject = new Map();
  for (const j of jobRequests || []) {
    if (isJobFinished(j)) continue;
    const { buildId, projectId, planType } = jobOwner(j);
    if (buildId == null || !projectId || (planType && planType !== 'Build')) continue;
    if (!byProject.has(projectId)) byProject.set(projectId, new Set());
    byProject.get(projectId).add(buildId);
  }
  return byProject;
}

// ── network functions ───────────────────────────────────────────────────────

function orgBase(config, org) {
  return `${config.baseUrl}/${org || config.org}`;
}

// Resolve a pool given by numeric id (as-is) or by name (looked up).
async function resolvePool(config, pool, org) {
  if (pool != null && /^\d+$/.test(String(pool))) {
    return request(`${orgBase(config, org)}/_apis/distributedtask/pools/${pool}?api-version=7.1`, { pat: config.pat });
  }
  const name = pool || 'Azure Pipelines';
  const res = await request(`${orgBase(config, org)}/_apis/distributedtask/pools?poolName=${encodeURIComponent(name)}&api-version=7.1`, { pat: config.pat });
  const pools = (res && res.value) || [];
  if (!pools.length) throw new Error(`No agent pool named "${name}" in org ${org || config.org}.`);
  return pools[0];
}

async function listJobRequests(config, poolId, org) {
  const res = await request(`${orgBase(config, org)}/_apis/distributedtask/pools/${poolId}/jobrequests?api-version=7.1`, { pat: config.pat });
  return (res && res.value) || [];
}

// Status of the owning builds, read per project (project id works in the Build API URL).
async function ownerStatuses(config, jobRequests, org) {
  const statuses = new Map();
  for (const [projectId, ids] of ownersByProject(jobRequests)) {
    const list = [...ids];
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100).join(',');
      const res = await request(`${orgBase(config, org)}/${projectId}/_apis/build/builds?buildIds=${chunk}&api-version=7.1`, { pat: config.pat });
      for (const b of (res && res.value) || []) statuses.set(Number(b.id), b.status);
    }
  }
  return statuses;
}

module.exports = {
  byTime,
  isJobFinished,
  jobState,
  jobOwner,
  isGhost,
  summarizeQueue,
  ownersByProject,
  resolvePool,
  listJobRequests,
  ownerStatuses,
};
