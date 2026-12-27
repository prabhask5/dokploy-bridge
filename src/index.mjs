#!/usr/bin/env node
// dokploy-bridge: GitHub Deployments + checks, preview cleanup and preview follow-ups for
// every application on a self-hosted Dokploy, and domains and monitors for its Compose services
// too. See README.md.
import fs from "node:fs";
import { loadConfig } from "./config.mjs";
import { createLog } from "./log.mjs";
import { createStore } from "./store.mjs";
import { createCloudflare, createDokploy, createGitHub } from "./clients.mjs";
import { followUpNewApp } from "./previews.mjs";
import { applyNewAppSettings, newAppState } from "./newapps.mjs";
import { syncApp } from "./sync.mjs";
import { isIgnored } from "./util.mjs";
import { hasNewAppSettings } from "./newapps.mjs";
import { domainsEnabled, hasDomainSettings, syncDomains } from "./domains.mjs";
import { asApp } from "./compose.mjs";
import { syncAccess } from "./access.mjs";
import { createKuma } from "./kuma.mjs";
import { OUTAGE_SETTLE_MS, settleForOutage } from "./reporting.mjs";

export const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export function createContext(cfg, overrides = {}) {
  const log = overrides.log || createLog({ debug: cfg.debug });
  const store = overrides.store || createStore(cfg.stateFile, { log });
  const dk = overrides.dk || createDokploy({ cfg, log });
  const gh = overrides.gh || createGitHub({ cfg, log, dk });
  const kuma = overrides.kuma || (cfg.kuma.url ? createKuma({ cfg, log }) : null);
  const cf = overrides.cf || (cfg.access.token ? createCloudflare({ cfg, log }) : null);
  const now = overrides.now || Date.now;
  return {
    cfg,
    log,
    store,
    dk,
    gh,
    kuma,
    cf,
    now,
    flags: { checksUnavailable: false },
    swept: new Set(),
  };
}

const minutes = (ms) =>
  `${Math.round(ms / 60000)} minute${Math.round(ms / 60000) === 1 ? "" : "s"}`;

// Dokploy didn't answer the pass's first question. The time is kept in the state, so a restart
// during an outage doesn't start the count again. After OUTAGE_SETTLE_MS the checks still open are
// closed as "not known" (settleForOutage), so none spins for as long as Dokploy is down.
async function dokployDown(ctx, error, now) {
  const { log, store } = ctx;
  const { state } = store;
  if (state.dokployDownSince === undefined) {
    state.dokployDownSince = now;
    store.save();
    log.info(
      `Dokploy is not answering: ${error.message}. Checks still building are closed as "not known" if it stays down for ${minutes(OUTAGE_SETTLE_MS)}.`,
    );
  }
  const down = now - state.dokployDownSince;
  if (down < OUTAGE_SETTLE_MS) return;
  const closed = await settleForOutage(ctx);
  if (closed)
    log.info(
      `Dokploy has not answered for ${minutes(down)}: ${closed} open check(s) closed as "not known"; their results follow when it answers again`,
    );
}

export async function tick(ctx) {
  const { cfg, log, dk, store } = ctx;
  const { state } = store;
  const now = (ctx.now || Date.now)();
  let projects;
  try {
    projects = await dk("GET", "project.all");
    if (!Array.isArray(projects))
      throw new Error(
        `Dokploy's project.all answered ${projects === null ? "nothing" : `a ${typeof projects}`}, not a list of projects`,
      );
  } catch (e) {
    await dokployDown(ctx, e, now);
    throw e;
  }
  if (state.dokployDownSince !== undefined) {
    log.info(`Dokploy answers again, after ${minutes(now - state.dokployDownSince)}`);
    delete state.dokployDownSince;
    store.save();
  }
  // Newer Dokploy versions nest applications under environments; older ones list them on the project.
  const byId = new Map();
  for (const p of projects) {
    for (const app of [
      ...(p.applications || []),
      ...(p.environments || []).flatMap((e) => e.applications || []),
    ]) {
      if (app?.applicationId && !byId.has(app.applicationId)) byId.set(app.applicationId, app);
    }
  }
  const appsList = [...byId.values()];
  const firstRun = !state.baselined;
  const fetched = new Map();
  for (const brief of appsList) {
    if (isIgnored(brief, cfg.ignoreApps)) {
      log.debug(`[${brief.name}] ignored`);
      continue;
    }
    const fresh = !state.apps[brief.applicationId];
    const s = (state.apps[brief.applicationId] ||= { baseline: firstRun });
    s.newApp ??= newAppState(fresh && !firstRun);
    s.newApp.build ??= "n/a"; // apps with state from before NEW_APP_BUILD_TYPE existed
    try {
      const a = await dk("GET", `application.one?applicationId=${brief.applicationId}`);
      if (isIgnored(a, cfg.ignoreApps)) continue;
      fetched.set(a.applicationId, a);
      if (!s.baseline) {
        await applyNewAppSettings(ctx, a, s);
        await followUpNewApp(ctx, a, s);
      }
      await syncApp(ctx, a, firstRun);
    } catch (e) {
      log.info(`[${brief.name}] ${e.message}`);
    }
  }
  // Compose services, for their domains only.
  const composes = new Map();
  if (domainsEnabled(cfg) || cfg.access.token)
    for (const p of projects)
      for (const c of [
        ...(p.compose || []),
        ...(p.environments || []).flatMap((e) => e.compose || []),
      ])
        if (c?.composeId) composes.set(c.composeId, c);
  for (const brief of composes.values()) {
    if (isIgnored(brief, cfg.ignoreApps)) continue;
    try {
      const c = await dk("GET", `compose.one?composeId=${brief.composeId}`);
      if (!isIgnored(c, cfg.ignoreApps)) fetched.set(c.composeId, asApp(c));
    } catch (e) {
      log.info(`[${brief.name}] ${e.message}`);
    }
  }
  const listed = new Set([...byId.keys(), ...composes.keys()]);
  // Before the monitors: a health path is open by the time a new monitor checks it.
  try {
    await syncAccess(ctx, fetched, listed);
  } catch (e) {
    log.info(`Cloudflare Access: ${e.message}`);
  }
  try {
    await syncDomains(ctx, fetched, listed, new Set(composes.keys()));
  } catch (e) {
    log.info(`domains: ${e.message}`);
  }
  if (firstRun) {
    state.baselined = true;
    log.info(
      `baseline: ${appsList.length} existing app(s) left as configured; existing deployments not reported`,
    );
  }
  store.save();
  fs.writeFileSync(cfg.heartbeatFile, String(Date.now()));
}

async function main() {
  const { cfg, errors } = loadConfig();
  if (errors.length) {
    for (const e of errors) console.error(`config: ${e}`);
    process.exit(1);
  }
  let ctx;
  try {
    ctx = createContext(cfg);
    ctx.store.save();
  } catch (e) {
    console.error(`cannot use state file ${cfg.stateFile}: ${e.message}`);
    process.exit(1);
  }
  const features = [
    (cfg.previewPortSync || cfg.previewEnvInherit) && "preview follow-ups",
    hasNewAppSettings(cfg) && "new-app settings",
    cfg.githubDeployments && "deployments",
    cfg.githubChecks && "checks",
    cfg.previewCleanup && "preview cleanup",
    hasDomainSettings(cfg) && "new-domain settings",
    cfg.kuma.url && "uptime monitors",
    cfg.access.token && "Cloudflare Access",
    cfg.dryRun && "DRY RUN",
  ]
    .filter(Boolean)
    .join(", ");
  if (cfg.retiredVars.length) {
    ctx.log.info(
      `${cfg.retiredVars.join(", ")} no longer do anything: dokploy-bridge doesn't copy settings to new apps any more. Remove them.`,
    );
  }
  ctx.log.info(
    `dokploy-bridge ${VERSION} starting: ${features}; polling ${cfg.dokployUrl} every ${cfg.interval / 1000}s`,
  );

  // A stray error must not take the bridge down silently: a rejection nobody handled is logged
  // and the loop goes on; an exception that escaped is logged, the state saved, and the process
  // ends, for Docker's restart policy to start it again in a known state.
  process.on("unhandledRejection", (e) =>
    ctx.log.info(`unexpected error, carrying on: ${e?.stack || e}`),
  );
  process.on("uncaughtException", (e) => {
    ctx.log.info(`unexpected error, restarting: ${e?.stack || e}`);
    try {
      ctx.store.save();
    } finally {
      process.exit(1);
    }
  });

  // Stopping: a pass that is under way is let finish (it may be between making something on GitHub
  // and writing it down), for at most STOP_WAIT_MS, inside Docker's 10 seconds.
  const STOP_WAIT_MS = 8000;
  let stopping = false;
  let inTick = false;
  let wake = () => {};
  const finish = (code = 0) => {
    try {
      ctx.store.save();
    } finally {
      process.exit(code);
    }
  };
  for (const sig of ["SIGTERM", "SIGINT"])
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      ctx.log.info(`${sig}: stopping${inTick ? " once this pass is done" : ""}`);
      if (!inTick) finish();
      setTimeout(() => {
        ctx.log.info(`the pass did not end within ${STOP_WAIT_MS / 1000}s; stopping now`);
        finish();
      }, STOP_WAIT_MS).unref();
      wake();
    });

  // The same failure on every pass is logged once, and again when it changes or clears.
  let lastFailure = null;
  while (!stopping) {
    inTick = true;
    try {
      await tick(ctx);
      if (lastFailure) ctx.log.info("passes succeed again");
      lastFailure = null;
    } catch (e) {
      if (e.message !== lastFailure) ctx.log.info(`tick failed: ${e.message}`);
      else ctx.log.debug(`tick failed: ${e.message}`);
      lastFailure = e.message;
    }
    inTick = false;
    if (stopping || cfg.once) break;
    await new Promise((r) => {
      const t = setTimeout(r, cfg.interval);
      wake = () => (clearTimeout(t), r());
    });
  }
  finish();
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/src/index.mjs"))
  main();
