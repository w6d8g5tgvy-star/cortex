'use strict';
// How an agent session's status maps to the status of the job that started it. Used for jobs on this computer
// (server.js) and on paired computers (runner-client.js), so both agree.
//
// Only an explicit end ends a job. "needs-you" (waiting for an approval), "waiting" (between turns), a missing status
// or one this version does not know all mean the run has not ended: they used to be reported as "done", so a job that
// only paused to ask the user something was marked finished.
const STEP_MAX = 300;

/** done | error | stopped | running. A run that ends after the user asked to stop it counts as stopped. */
function jobStatus(sessionStatus, { stopRequested = false } = {}) {
  if (!['done', 'error', 'stopped'].includes(sessionStatus)) return 'running';
  return stopRequested ? 'stopped' : sessionStatus;
}

const clipStep = (step) => (step === undefined || step === null ? undefined : String(step).slice(0, STEP_MAX));

module.exports = { jobStatus, clipStep, STEP_MAX };
