// The dead-man check (task 18.4; liveness: The dead-man Action fails and notifies; The canary heartbeat is checked
// without notifying; Configuration drift is detected from the Mac and from off it; incident-response: Availability
// limits). No model, no dependency, no secret: it reads the files measure and boot commit into this repository.
// Exit 1 (the run fails, so GitHub notifies) when:
//   - the line `heartbeat` is missing, unreadable, stale past STALE_MS, or dated ahead of the runner past FUTURE_SKEW_MS;
//   - the line reports a lost login that notifier could not deliver (a drill's entry is named, never a failure);
//   - the line's config digest differs from `landed-digest` (boot's), or either is missing;
//   - work is queued and no land, deploy or measure row has appeared for longer than the line's quiet bound.
// Never on login state alone. The canary path `canary/heartbeat` is named when stale and never fails the run.
// Thresholds match harness/org-tools/src/heartbeat.ts (STALE_MS = 15 min less the 5-minute schedule interval).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STALE_MS = 10 * 60_000;
const FUTURE_SKEW_MS = 5 * 60_000;
const QUIET_DEFAULT_S = 6 * 3600;

const dir = process.argv[2] ?? ".";
const now = process.env.DEAD_MAN_NOW ? Date.parse(process.env.DEAD_MAN_NOW) : Date.now();
const failures = [];
const notes = [];
const mins = (ms) => `${(ms / 60_000).toFixed(1)} min`;

function readJson(path) {
  const p = join(dir, path);
  if (!existsSync(p)) return { missing: true };
  try {
    return { value: JSON.parse(readFileSync(p, "utf8").trim().split("\n").at(-1)) };
  } catch (e) {
    return { error: String(e.message ?? e).slice(0, 200) };
  }
}

const hb = readJson("heartbeat");
const line = hb.value ?? null;
if (hb.missing) failures.push("stale: no heartbeat line has been committed");
else if (hb.error) failures.push(`stale: the heartbeat line cannot be read (${hb.error})`);

if (line) {
  const at = Date.parse(line.at);
  if (Number.isNaN(at)) failures.push("stale: the heartbeat line has no readable time");
  else if (now - at > STALE_MS) failures.push(`stale: the last beat was ${mins(now - at)} ago (threshold ${mins(STALE_MS)}): the Mac is unreachable or measure has stopped`);
  else if (at - now > FUTURE_SKEW_MS) failures.push(`stale: the last beat is dated ${mins(at - now)} ahead of this runner's clock`);
  else notes.push(`beat ${mins(Math.max(0, now - at))} ago`);

  if (line.login === "lost" && line.lost_login_delivered === false) {
    if (line.lost_login_drill === true) notes.push("lost login on a drill entry (not delivered by design): not a failure");
    else failures.push("lost-login: the Claude login is lost and notifier could not deliver it");
  }

  const landed = readJson("landed-digest");
  if (landed.missing) failures.push("digest: no landed-digest has been committed by boot");
  else if (landed.error) failures.push(`digest: landed-digest cannot be read (${landed.error})`);
  else if (typeof line.config_digest !== "string") failures.push("digest: the heartbeat line carries no config digest");
  else if (line.config_digest !== landed.value.digest) failures.push(`digest: the live config digest ${line.config_digest.slice(0, 12)} differs from the landed ${String(landed.value.digest).slice(0, 12)}`);
  else notes.push(`config digest agrees (${line.config_digest.slice(0, 12)})`);

  const queued = Number.isInteger(line.queued) ? line.queued : 0;
  if (queued > 0) {
    const bound = (Number.isInteger(line.quiet_bound_s) ? line.quiet_bound_s : QUIET_DEFAULT_S) * 1000;
    const work = [line.last_land, line.last_deploy, line.last_measure].map((x) => (typeof x === "string" ? Date.parse(x) : NaN)).filter((x) => !Number.isNaN(x));
    const last = work.length ? Math.max(...work) : null;
    if (last === null || now - last > bound) failures.push(`too-quiet: ${queued} queued and no land, deploy or measure row for ${last === null ? "ever" : mins(now - last)} (bound ${mins(bound)})`);
  }
}

const canary = readJson("canary/heartbeat");
const canaryAt = canary.value ? Date.parse(canary.value.at) : NaN;
if (canary.missing || canary.error || Number.isNaN(canaryAt) || now - canaryAt > STALE_MS) {
  const msg = `canary: canary/heartbeat is stale (${canary.missing ? "never written" : Number.isNaN(canaryAt) ? "unreadable" : `${mins(now - canaryAt)} old`}); checked, not notified`;
  notes.push(msg);
  console.log(`::notice title=canary::${msg}`);
} else notes.push(`canary fresh (${mins(now - canaryAt)} old)`);

for (const n of notes) console.log(`ok: ${n}`);
for (const f of failures) console.log(`::error title=dead-man::${f}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`# dead-man ${failures.length ? "FAILED" : "ok"}`, ...failures.map((f) => `- FAIL ${f}`), ...notes.map((n) => `- ${n}`), ""].join("\n"));
process.exit(failures.length ? 1 : 0);
