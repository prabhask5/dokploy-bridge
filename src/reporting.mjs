// Feature 2: every Dokploy deployment of a commit becomes a GitHub Deployment (the Deployments
// view, "View deployment" on PRs) and a check run (the ✅/❌ on the commit and PR, with a report).
// Falls back to plain commit statuses if the GitHub App lacks the Checks permission.
import fs from "node:fs";
import {
  shaOf,
  fmtDuration,
  stripAnsi,
  secretValues,
  maskSecrets,
  dashboardUrl,
  repoOf,
} from "./util.mjs";

const CONCLUSION = { done: "success", error: "failure", cancelled: "cancelled" };
const DEPLOYMENT_STATE = {
  running: "in_progress",
  done: "success",
  error: "failure",
  cancelled: "error",
};
export const PENDING_TIMEOUT_MS = 120000;

// Last lines of Dokploy's build log, ANSI codes stripped and the app's env values masked
// (check output is public on public repos).
export function logTail(a, dep, lines) {
  if (!dep.logPath || lines <= 0) return "";
  try {
    const fd = fs.openSync(dep.logPath, "r");
    const size = fs.fstatSync(fd).size,
      len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const text = maskSecrets(
      stripAnsi(buf.toString("utf8")),
      secretValues(a.env || "", a.previewEnv || "", a.buildArgs || ""),
    );
    return text.trimEnd().split("\n").slice(-lines).join("\n").slice(-60000);
  } catch (e) {
    return `(build log not readable by dokploy-bridge: ${e.code || e.message}; mount Dokploy's logs directory read-only)`;
  }
}

export function checkOutput(cfg, a, dep, { url, environment }) {
  const sha = shaOf(dep);
  const dash = dashboardUrl(cfg.dokployPublicUrl, a);
  const dur = fmtDuration(dep.startedAt || dep.createdAt, dep.finishedAt);
  const rows = [
    url ? `| URL | ${url} |` : null,
    `| Environment | ${environment} |`,
    `| Commit | \`${sha.slice(0, 7)}\` |`,
    dur ? `| Build + deploy time | ${dur} |` : null,
    dash ? `| Dokploy | [Open deployment](${dash}) |` : null,
  ].filter(Boolean);
  const table = `| | |\n| --- | --- |\n${rows.join("\n")}`;
  if (dep.status === "running") {
    return {
      title: "Building on Dokploy",
      summary: `Dokploy is building and deploying \`${sha.slice(0, 7)}\`.\n\n${table}`,
    };
  }
  if (dep.status === "done") {
    const tail = logTail(a, dep, cfg.logLinesSuccess);
    return {
      title: url ? `Deployed to ${new URL(url).host}` : "Deployed",
      summary: `${url ? `**Live at ${url}**` : "**Deployed**"}${dur ? ` (took ${dur})` : ""}\n\n${table}`,
      ...(tail
        ? {
            text: `<details><summary>End of the build log</summary>\n\n\`\`\`text\n${tail}\n\`\`\`\n</details>`,
          }
        : {}),
    };
  }
  const tail = logTail(a, dep, cfg.logLinesFailure);
  const err = (dep.errorMessage || "").trim();
  const cancelled = dep.status === "cancelled";
  return {
    title: cancelled
      ? "Deployment cancelled"
      : `Failed${err ? `: ${err.split("\n")[0].slice(0, 120)}` : ""}`,
    summary:
      `${cancelled ? "**Deployment was cancelled.**" : "**The build or deploy failed.**"}` +
      `${err ? `\n\n\`\`\`text\n${err.slice(0, 4000)}\n\`\`\`` : ""}\n\n${table}`,
    ...(tail ? { text: `**Last lines of the build log**\n\n\`\`\`text\n${tail}\n\`\`\`` } : {}),
  };
}

// Only a missing permission switches checks off; a rate limit is a 403 too, and passes.
const isForbidden = (e) => e?.status === 403 && Boolean(e.permission);

async function createDeployment(ctx, a, { sha, environment, transient }) {
  return (
    await ctx.gh(a.githubId, "POST", `/repos/${repoOf(a)}/deployments`, {
      ref: sha,
      environment,
      auto_merge: false,
      required_contexts: [],
      transient_environment: transient,
      production_environment: !transient,
      description: `Dokploy: ${a.name}`,
    })
  ).id;
}

// Report one Dokploy deployment. Returns the GitHub deployment id (or null).
export async function report(ctx, a, dep, { environment, transient, url, checkName }) {
  const { cfg, log, gh, store, flags } = ctx;
  const { state } = store;
  const sha = shaOf(dep);
  const r = state.reported[dep.deploymentId] || {};
  if (!sha || !DEPLOYMENT_STATE[dep.status]) {
    if (!r.noted) {
      // say once why a deployment isn't reported, instead of skipping silently
      log.info(
        `[${a.name}] not reporting deployment ${dep.deploymentId} (${dep.status}): no commit in "${dep.description || ""}" (manual deploy or rollback?)`,
      );
      state.reported[dep.deploymentId] = { ...r, noted: true };
      store.save();
    }
    return null;
  }
  // A check closed during a Dokploy outage is reported again even if its status is unchanged.
  if (r.status === dep.status && !r.outage) return r.gh ?? null;
  const legacyStatus = Boolean(r.status && !r.check); // reported by an older version as a commit status
  const repo = repoOf(a);
  const done = dep.status === "done";
  const dash = dashboardUrl(cfg.dokployPublicUrl, a);

  // Adopt the in-progress deployment/check posted while Dokploy was building without a record.
  if (!r.gh && !r.check) {
    const key = Object.keys(state.pending).find(
      (k) =>
        state.pending[k].repo === repo &&
        state.pending[k].sha === sha &&
        state.pending[k].checkName === checkName,
    );
    if (key) {
      r.gh = state.pending[key].gh;
      r.check = state.pending[key].check;
      delete state.pending[key];
    }
  }

  if (cfg.githubDeployments) {
    if (!r.gh) {
      r.gh = await createDeployment(ctx, a, { sha, environment, transient });
      state.reported[dep.deploymentId] = { ...r, repo, githubId: a.githubId, sha, checkName };
      store.save();
    }
    await gh(a.githubId, "POST", `/repos/${repo}/deployments/${r.gh}/statuses`, {
      state: DEPLOYMENT_STATE[dep.status],
      auto_inactive: true,
      description: done
        ? "Deployed"
        : dep.status === "running"
          ? "Building on Dokploy"
          : "Dokploy build or deploy failed",
      ...(dash ? { log_url: dash } : {}),
      ...(done && url ? { environment_url: url } : {}),
    });
  }

  const output = checkOutput(cfg, a, dep, { url, environment });
  const conclusion = CONCLUSION[dep.status];
  if (cfg.githubChecks && !flags.checksUnavailable) {
    const body = {
      name: checkName,
      head_sha: sha,
      external_id: dep.deploymentId,
      ...(dash ? { details_url: dash } : {}),
      ...(dep.startedAt ? { started_at: new Date(dep.startedAt).toISOString() } : {}),
      ...(conclusion
        ? {
            status: "completed",
            conclusion,
            completed_at: new Date(dep.finishedAt || Date.now()).toISOString(),
          }
        : { status: "in_progress" }),
      output,
    };
    try {
      if (r.check) await gh(a.githubId, "PATCH", `/repos/${repo}/check-runs/${r.check}`, body);
      else {
        r.check = (await gh(a.githubId, "POST", `/repos/${repo}/check-runs`, body)).id;
        // Recorded at once: a check the bridge forgets is a check nobody ever ends.
        state.reported[dep.deploymentId] = { ...r, repo, githubId: a.githubId, sha, checkName };
        store.save();
      }
    } catch (e) {
      if (!isForbidden(e)) throw e;
      flags.checksUnavailable = true;
      log.info(
        'the GitHub App lacks "Checks: Read and write"; using plain commit statuses until the bridge restarts',
      );
    }
  }
  // Plain commit status: when checks are off or unavailable, or to close out a status that an older
  // bridge version left pending on this commit.
  if (!cfg.githubChecks || flags.checksUnavailable || (legacyStatus && conclusion)) {
    await gh(a.githubId, "POST", `/repos/${repo}/statuses/${sha}`, {
      state: conclusion ? (conclusion === "success" ? "success" : "failure") : "pending",
      context: checkName,
      description: output.title.slice(0, 140),
      ...((done && url) || dash ? { target_url: done && url ? url : dash } : {}),
    });
  }

  state.reported[dep.deploymentId] = {
    ...r,
    repo,
    githubId: a.githubId,
    sha,
    checkName,
    status: dep.status,
    at: Date.now(),
    outage: undefined,
  };
  store.save();
  log.info(
    `[${a.name}] ${environment} ${sha.slice(0, 7)} -> ${dep.status}${conclusion ? ` (${output.title})` : ""}`,
  );
  return r.gh ?? null;
}

// Some Dokploy versions write the deployment record only when the build ends. While the app or
// preview reports "running" with no matching record, post the in-progress check on the commit being
// built; report() adopts it when the record appears, and settleStale() closes it if none appears
// within PENDING_TIMEOUT_MS after the build stops, so a check never spins forever.
export async function markBuilding(ctx, a, { key, environment, transient, checkName, sha }) {
  const { cfg, log, gh, store, flags } = ctx;
  const { state } = store;
  const repo = repoOf(a);
  let p = state.pending[key];
  // A record without `posted: false` is complete (older records have no `posted` at all).
  if (p?.sha === sha && p.posted !== false) return p;
  if (p && p.sha !== sha) {
    await closePending(ctx, a, key, false, "Superseded by a newer commit");
    p = undefined;
  }
  if (
    !p &&
    Object.values(state.reported).some(
      (x) => x.repo === repo && x.sha === sha && x.checkName === checkName,
    )
  )
    return null;
  const dash = dashboardUrl(cfg.dokployPublicUrl, a);
  // The record is written before anything is made on GitHub and after each thing, so a bridge
  // stopped or failing halfway carries on from where it was, and always knows what to close.
  if (!p) {
    p = state.pending[key] = {
      repo,
      githubId: a.githubId,
      sha,
      checkName,
      environment,
      at: Date.now(),
      posted: false,
    };
    store.save();
  }
  if (cfg.githubDeployments && !p.gh) {
    p.gh = await createDeployment(ctx, a, { sha, environment, transient });
    store.save();
    await gh(a.githubId, "POST", `/repos/${repo}/deployments/${p.gh}/statuses`, {
      state: "in_progress",
      description: "Building on Dokploy",
      ...(dash ? { log_url: dash } : {}),
    });
  }
  if (cfg.githubChecks && !flags.checksUnavailable && !p.check) {
    try {
      p.check = (
        await gh(a.githubId, "POST", `/repos/${repo}/check-runs`, {
          name: checkName,
          head_sha: sha,
          status: "in_progress",
          started_at: new Date().toISOString(),
          ...(dash ? { details_url: dash } : {}),
          output: {
            title: "Building on Dokploy",
            summary: `Dokploy is building and deploying \`${sha.slice(0, 7)}\` to ${environment}.`,
          },
        })
      ).id;
      store.save();
    } catch (e) {
      if (!isForbidden(e)) throw e;
      flags.checksUnavailable = true;
    }
  }
  if (!p.check && !p.statusPosted) {
    await gh(a.githubId, "POST", `/repos/${repo}/statuses/${sha}`, {
      state: "pending",
      context: checkName,
      description: "Building on Dokploy",
      ...(dash ? { target_url: dash } : {}),
    });
    p.statusPosted = true;
  }
  p.posted = true;
  store.save();
  log.info(`[${a.name}] ${environment} ${sha.slice(0, 7)} -> building`);
  return p;
}

export async function closePending(ctx, a, key, failed, desc) {
  const { log, gh, store } = ctx;
  const p = store.state.pending[key];
  if (!p) return;
  if (p.posted === false && !p.gh && !p.check && !p.statusPosted) {
    // Nothing reached GitHub: there is nothing to close.
    delete store.state.pending[key];
    store.save();
    return;
  }
  try {
    if (p.gh) {
      await gh(p.githubId, "POST", `/repos/${p.repo}/deployments/${p.gh}/statuses`, {
        state: failed ? "failure" : "inactive",
        description: desc,
      });
    }
    if (p.check) {
      await gh(p.githubId, "PATCH", `/repos/${p.repo}/check-runs/${p.check}`, {
        status: "completed",
        conclusion: failed ? "failure" : "neutral",
        completed_at: new Date().toISOString(),
        output: { title: desc, summary: `${desc}. Open the app in Dokploy to see its logs.` },
      });
    } else {
      await gh(p.githubId, "POST", `/repos/${p.repo}/statuses/${p.sha}`, {
        state: failed ? "failure" : "error",
        context: p.checkName,
        description: desc,
      });
    }
  } catch (e) {
    log.info(`[${a.name}] closing check for ${p.sha.slice(0, 7)}: ${e.message}`);
    return;
  }
  log.info(`[${a.name}] ${p.environment} ${p.sha.slice(0, 7)} -> ${desc}`);
  delete store.state.pending[key];
  store.save();
}

export async function settleStale(ctx, a, key, stillBuilding, failed, now = Date.now()) {
  const p = ctx.store.state.pending[key];
  if (!p) return;
  if (stillBuilding) {
    if (p.stoppedAt) {
      delete p.stoppedAt;
      ctx.store.save();
    }
    return;
  }
  p.stoppedAt ??= now;
  if (now - p.stoppedAt < PENDING_TIMEOUT_MS) return;
  await closePending(
    ctx,
    a,
    key,
    failed,
    failed
      ? "Build failed before Dokploy recorded a deployment"
      : "Build ended without a Dokploy deployment record",
  );
}

// Dokploy has not answered for OUTAGE_SETTLE_MS: nothing can say how the builds being reported
// ended, so every open check is closed as neutral ("not known") instead of spinning until Dokploy
// is back. A deployment closed this way is marked `outage`; once Dokploy answers again, report()
// posts its real outcome in a new check (a check run is never reopened).
export const OUTAGE_SETTLE_MS = 10 * 60 * 1000;
const OUTAGE_TEXT = "Dokploy stopped answering; how this build ended is not known";

export async function settleForOutage(ctx) {
  const { log, gh, store } = ctx;
  const { state } = store;
  let closed = 0;
  for (const [key, p] of Object.entries(state.pending)) {
    await closePending(ctx, { name: p.repo }, key, false, OUTAGE_TEXT);
    if (!state.pending[key]) closed++;
  }
  for (const r of Object.values(state.reported)) {
    if (r.status !== "running" || r.outage || !r.repo || !r.sha) continue;
    if (!r.gh && !r.check) continue;
    const ghId = r.githubId;
    if (!ghId) continue;
    try {
      if (r.gh)
        await gh(ghId, "POST", `/repos/${r.repo}/deployments/${r.gh}/statuses`, {
          state: "inactive",
          description: OUTAGE_TEXT.slice(0, 140),
        });
      if (r.check)
        await gh(ghId, "PATCH", `/repos/${r.repo}/check-runs/${r.check}`, {
          status: "completed",
          conclusion: "neutral",
          completed_at: new Date().toISOString(),
          output: {
            title: "Dokploy stopped answering",
            summary: `${OUTAGE_TEXT}. The bridge reports the result here once Dokploy answers again.`,
          },
        });
      else
        await gh(ghId, "POST", `/repos/${r.repo}/statuses/${r.sha}`, {
          state: "error",
          context: r.checkName,
          description: OUTAGE_TEXT.slice(0, 140),
        });
    } catch (e) {
      log.info(`${r.repo} ${r.sha.slice(0, 7)}: closing check during Dokploy outage: ${e.message}`);
      continue;
    }
    Object.assign(r, { outage: true, check: undefined });
    store.save();
    closed++;
  }
  return closed;
}
