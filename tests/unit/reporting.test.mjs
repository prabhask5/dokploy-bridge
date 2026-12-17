import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  report,
  markBuilding,
  settleStale,
  checkOutput,
  logTail,
  PENDING_TIMEOUT_MS,
} from "../../src/reporting.mjs";
import { ctxWith, fakeGitHub, testConfig, app, SHA } from "../support/helpers.mjs";
import { HttpError } from "../../src/clients.mjs";

const dep = (over = {}) => ({
  deploymentId: "d1",
  status: "done",
  description: `Commit: ${SHA}`,
  startedAt: "2026-01-01T00:00:00Z",
  finishedAt: "2026-01-01T00:01:30Z",
  ...over,
});
const opts = {
  environment: "Production",
  transient: false,
  url: "https://shortless.example.com",
  checkName: "Dokploy",
};

test("a finished deployment becomes a GitHub deployment (success) and a completed check", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh });
  const id = await report(ctx, app(), dep(), opts);
  assert.equal(db.deployments.length, 1);
  assert.equal(db.deployments[0].id, id);
  assert.deepEqual(db.deployments[0].statuses, ["success"]);
  assert.equal(db.checks.length, 1);
  assert.equal(db.checks[0].conclusion, "success");
  assert.equal(db.checks[0].output.title, "Deployed to shortless.example.com");
  assert.match(db.checks[0].output.summary, /took 1m 30s/);
  // Reporting the same status again is a no-op.
  const before = db.calls.length;
  await report(ctx, app(), dep(), opts);
  assert.equal(db.calls.length, before);
});

test("running then done updates the same deployment and check", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh });
  await report(ctx, app(), dep({ status: "running", finishedAt: undefined }), opts);
  await report(ctx, app(), dep({ status: "error", errorMessage: "npm ERR! build failed" }), opts);
  assert.equal(db.deployments.length, 1);
  assert.deepEqual(db.deployments[0].statuses, ["in_progress", "failure"]);
  assert.equal(db.checks.length, 1);
  assert.equal(db.checks[0].status, "completed");
  assert.equal(db.checks[0].conclusion, "failure");
  assert.match(db.checks[0].output.title, /^Failed: npm ERR! build failed/);
});

test("deployments without a commit (manual deploys) are skipped with one log line", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh });
  assert.equal(await report(ctx, app(), dep({ description: "Manual deployment" }), opts), null);
  await report(ctx, app(), dep({ description: "Manual deployment" }), opts);
  assert.equal(db.calls.length, 0);
  assert.equal(ctx.log.lines.filter((l) => l.includes("not reporting")).length, 1);
});

test("falls back to commit statuses when the app lacks the Checks permission", async () => {
  const { gh, db } = fakeGitHub({ forbid: [["POST", /check-runs$/]] });
  const ctx = ctxWith({ gh });
  await report(ctx, app(), dep(), opts);
  assert.equal(ctx.flags.checksUnavailable, true);
  assert.equal(db.statuses.length, 1);
  assert.equal(db.statuses[0].state, "success");
  assert.equal(db.statuses[0].context, "Dokploy");
});

test("GITHUB_DEPLOYMENTS=false posts only the check", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh, cfg: testConfig({ GITHUB_DEPLOYMENTS: "false" }) });
  await report(ctx, app(), dep(), opts);
  assert.equal(db.deployments.length, 0);
  assert.equal(db.checks.length, 1);
});

test("in-progress check before Dokploy writes a record is adopted by report()", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh });
  const pend = await markBuilding(ctx, app(), { key: "app1|prod", sha: SHA, ...opts });
  assert.ok(pend.gh && pend.check);
  await report(ctx, app(), dep(), opts);
  assert.equal(db.deployments.length, 1, "no second deployment");
  assert.equal(db.checks.length, 1, "no second check");
  assert.equal(db.checks[0].conclusion, "success");
  assert.deepEqual(ctx.store.state.pending, {});
});

test("a pending check is closed after the build stops without a record", async () => {
  const { gh, db } = fakeGitHub();
  const ctx = ctxWith({ gh });
  await markBuilding(ctx, app(), { key: "k", sha: SHA, ...opts });
  const t0 = Date.now();
  await settleStale(ctx, app(), "k", false, false, t0);
  assert.ok(ctx.store.state.pending.k, "waits first");
  await settleStale(ctx, app(), "k", false, false, t0 + PENDING_TIMEOUT_MS + 1);
  assert.equal(ctx.store.state.pending.k, undefined);
  assert.equal(db.checks[0].conclusion, "neutral");
  assert.deepEqual(db.deployments[0].statuses, ["in_progress", "inactive"]);
});

test("check output masks env values in the build log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const logPath = path.join(dir, "build.log");
  fs.writeFileSync(logPath, "step 1\nusing key s3cr3t-value-xyz\n\x1b[31mERROR boom\x1b[0m\n");
  const a = app({ env: "API_KEY=s3cr3t-value-xyz" });
  const out = checkOutput(testConfig(), a, dep({ status: "error", logPath }), {
    url: undefined,
    environment: "Production",
  });
  assert.match(out.text, /using key \*\*\*/);
  assert.doesNotMatch(out.text, /s3cr3t/);
  assert.match(out.text, /ERROR boom/);
  assert.equal(logTail(a, { logPath }, 1), "ERROR boom");
  assert.match(logTail(a, { logPath: path.join(dir, "missing.log") }, 5), /not readable/);
});

// A GitHub that fails the calls `fail` matches, as many times as it says, then works.
function failing(fail) {
  const { gh, db } = fakeGitHub();
  const left = new Map(fail.map(([re, n, e]) => [re, { n, e }]));
  return {
    db,
    gh: async (id, method, path, body) => {
      for (const [re, f] of left)
        if (f.n > 0 && re.test(`${method} ${path}`)) {
          f.n--;
          throw f.e;
        }
      return gh(id, method, path, body);
    },
  };
}

test("a rate limit on a check is not a missing permission: checks stay on", async () => {
  const limited = new HttpError("rate limited", 403, { rateLimited: true });
  const { gh, db } = failing([[/^POST .*check-runs$/, 1, limited]]);
  const ctx = ctxWith({ gh });
  await assert.rejects(report(ctx, app(), dep(), opts), (e) => e.rateLimited);
  assert.equal(ctx.flags.checksUnavailable, false);
  assert.equal(db.statuses.length, 0, "no commit status in place of the check");
  // The next pass carries on with the deployment it already made.
  await report(ctx, app(), dep(), opts);
  assert.equal(db.deployments.length, 1);
  assert.equal(db.checks.length, 1);
  assert.equal(db.checks[0].conclusion, "success");
});

test("a check is recorded as soon as it exists, so a failure after it never makes a second", async () => {
  const boom = new HttpError("GitHub is having a moment", 500);
  const { gh, db } = failing([[/^POST .*\/statuses\/[0-9a-f]+$/, 1, boom]]);
  const ctx = ctxWith({ gh, cfg: testConfig({ GITHUB_DEPLOYMENTS: "false" }) });
  // Checks on, plus a legacy commit status to close: the status fails after the check is made.
  ctx.store.state.reported.d1 = { status: "running", repo: "me/shortless" };
  await assert.rejects(report(ctx, app(), dep(), opts));
  assert.ok(ctx.store.state.reported.d1.check, "the new check is on record");
  await report(ctx, app(), dep(), opts);
  assert.equal(db.checks.length, 1, "no second check");
});

test("markBuilding stopped halfway carries on where it was, making nothing twice", async () => {
  const boom = new HttpError("GitHub is having a moment", 500);
  const { gh, db } = failing([[/^POST .*check-runs$/, 1, boom]]);
  const ctx = ctxWith({ gh });
  await assert.rejects(markBuilding(ctx, app(), { key: "k", sha: SHA, ...opts }));
  const p = ctx.store.state.pending.k;
  assert.equal(p.posted, false);
  assert.ok(p.gh, "the deployment made before the failure is on record");
  await markBuilding(ctx, app(), { key: "k", sha: SHA, ...opts });
  assert.equal(db.deployments.length, 1, "no second deployment");
  assert.equal(db.checks.length, 1);
  assert.equal(ctx.store.state.pending.k.posted, true);
});

test("a pending record with nothing on GitHub yet is simply forgotten when closed", async () => {
  const boom = new HttpError("GitHub is having a moment", 500);
  const { gh, db } = failing([[/^POST .*\/deployments$/, 1, boom]]);
  const ctx = ctxWith({ gh });
  await assert.rejects(markBuilding(ctx, app(), { key: "k", sha: SHA, ...opts }));
  await settleStale(ctx, app(), "k", false, false, 0);
  await settleStale(ctx, app(), "k", false, false, PENDING_TIMEOUT_MS + 1);
  assert.equal(ctx.store.state.pending.k, undefined);
  assert.deepEqual(db.calls, [], "nothing was sent to close");
});
