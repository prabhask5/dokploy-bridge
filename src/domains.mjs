// Domains of applications and Compose services added after this feature first ran:
//  - NEW_DOMAIN_* settings are applied once (HTTPS, certificate, port from the Dockerfile or the
//    Compose service's container)
//  - a Compose service is deployed again, which is when its domains start to work (compose.mjs)
//  - an Uptime Kuma monitor is created once the app has deployed
//  - that monitor is paused while the app is stopped and resumed when it runs again (KUMA_PAUSE_STOPPED)
//  - that monitor is deleted when the domain or its app is removed
//  - every monitor it looks after carries the dokploy-bridge tag
// Domains that already existed are recorded and their settings left alone. A monitor made by hand
// for any Dokploy domain is taken over in place, history and all (KUMA_ADOPT), unless another tool
// or the owner marked it as theirs.
import { exposedByContainer, routeDomains, startRoute, webPort } from "./compose.mjs";
import {
  dockerfilePath,
  exposedPort,
  hasGithubSource,
  hostOf,
  monitorMarkers,
  repoOf,
} from "./util.mjs";

// The tag on every monitor the bridge looks after.
export const TAG = { name: "dokploy-bridge", color: "#2563EB" };

const tagNames = (m) =>
  (m.tags || []).map((t) =>
    String(t.name || "")
      .trim()
      .toLowerCase(),
  );
const hasOurTag = (m) => tagNames(m).includes(TAG.name);

// Why a monitor isn't up for taking over, or undefined if it is: it carries a tag in
// KUMA_KEEP_TAGS, or its description says another tool manages or made it ("Managed by x",
// "Created by x"). No particular tool is assumed.
export function claimedBy(m, keepTags) {
  const kept = tagNames(m).find((t) => keepTags.includes(t));
  if (kept) return `tagged ${kept}`;
  const by = /^\s*(managed|created|made|maintained|owned)\s+by\s+([^\s(;,.]+)/i.exec(
    m.description || "",
  );
  if (by && by[2].toLowerCase() !== TAG.name) return `${by[1].toLowerCase()} by ${by[2]}`;
  return undefined;
}

// Monitors whose URL is what they check; any other type never matches a domain.
const URL_TYPES = new Set(["http", "keyword", "json-query"]);
export const checksHost = (m, host) =>
  URL_TYPES.has(m.type || "http") && hostOf(m.url) === host.toLowerCase();

export const appDomains = (a) =>
  (a.domains || []).filter(
    (d) =>
      d.domainId &&
      d.host &&
      (a.isCompose
        ? (d.domainType || "compose") === "compose"
        : (d.domainType || "application") === "application"),
  );

const hasDeployed = (a) =>
  a.applicationStatus === "done" || (a.deployments || []).some((d) => d.status === "done");

// Dokploy's Stop sets "idle" (Start sets "done"); an app scaled to no replicas is stopped too.
export const isStopped = (a) => a.applicationStatus === "idle" || a.replicas === 0;

export const hasDomainSettings = (cfg) =>
  cfg.newDomain.https !== undefined ||
  cfg.newDomain.certificate !== undefined ||
  cfg.newDomain.portFromDockerfile;

// How long a domain or app must stay missing from Dokploy's answers before the bridge acts on it:
// a Dokploy that is restarting or migrating can list fewer apps for a moment.
export const GONE_GRACE_MS = 5 * 60 * 1000;

export const domainsEnabled = (cfg) => Boolean(cfg.kuma.url) || hasDomainSettings(cfg);

// Compose services came to the bridge after applications did, so they have a baseline of their own:
// those there when they were first looked at (state.composes[id].existing) keep the domains they had
// when first read, which may be a later pass if one failed to load.
function baselineComposes({ log, store }, apps, composes) {
  const { state } = store;
  const first = state.composes === undefined;
  state.composes ||= {};
  for (const id of composes) state.composes[id] ||= { existing: first };
  let kept = 0;
  for (const a of apps.values()) {
    const s = a.isCompose && state.composes[a.applicationId];
    if (!s || !s.existing || s.read) continue;
    for (const d of appDomains(a)) {
      if (state.domains[d.domainId]) continue;
      state.domains[d.domainId] = { appId: a.applicationId, host: d.host, origin: "existing" };
      kept++;
    }
    s.read = true;
  }
  store.save();
  if (kept) log.info(`domains: ${kept} existing domain(s) of Compose services left as configured`);
}

// apps: Map of id -> app or Compose service (asApp) fetched this tick (not ignored).
// listed: Set of every id project.all returned, ignored ones included.
// composes: those of them that are Compose services.
export async function syncDomains(ctx, apps, listed, composes = new Set()) {
  const { cfg, log, store } = ctx;
  if (!domainsEnabled(cfg)) return;
  const { state } = store;
  state.domains ||= {};
  baselineComposes(ctx, apps, composes);

  if (!state.domainsBaselined) {
    for (const a of apps.values())
      for (const d of appDomains(a))
        state.domains[d.domainId] ||= { appId: a.applicationId, host: d.host, origin: "existing" };
    state.domainsBaselined = true;
    store.save();
    log.info(`domains: ${Object.keys(state.domains).length} existing domain(s) left as configured`);
    return;
  }

  const kumaWork = [];
  const present = new Set();
  for (const a of apps.values()) {
    const known = [];
    for (const d of appDomains(a)) {
      present.add(d.domainId);
      let rec = state.domains[d.domainId];
      if (rec?.goneAt) {
        delete rec.goneAt;
        store.save();
      }
      if (!rec) {
        rec = state.domains[d.domainId] = {
          appId: a.applicationId,
          host: d.host,
          origin: "new",
          filled: !hasDomainSettings(cfg),
          monitor: cfg.kuma.url ? "pending" : "n/a",
        };
        if (a.isCompose) startRoute(rec, a, d);
        log.info(`[${a.name}] new domain ${d.host}`);
        store.save();
      }
      const adopting = cfg.kuma.url && cfg.kuma.adopt && !rec.adoptChecked && !rec.created;
      if (rec.origin !== "new") {
        // A domain from before the bridge: its settings are left alone, but a monitor made by
        // hand for it is taken over, once, and then looked after like the bridge's own.
        // One renamed since goes on, for the monitor of its new name.
        if (!rec.created && rec.monitor !== "pending") {
          if (adopting && !monitorMarkers(a.description).off)
            kumaWork.push({ kind: "adopt", rec, a, d });
          continue;
        }
      } else {
        try {
          if (!rec.filled) await fillDomain(ctx, a, d, rec);
        } catch (e) {
          rec.fillTries = (rec.fillTries || 0) + 1;
          if (rec.fillTries >= 5) {
            rec.filled = true;
            log.info(`[${a.name}] ${d.host}: giving up on NEW_DOMAIN_* settings: ${e.message}`);
          } else log.info(`[${a.name}] ${d.host}: ${e.message}`);
          store.save();
        }
        // A monitor an earlier version found and left alone is looked at again, once.
        if (adopting && rec.monitor === "done" && rec.monitorId)
          kumaWork.push({ kind: "adopt", rec, a, d });
      }
      if (rec.host !== d.host) {
        // Renamed in Dokploy: replace our monitor for the old name.
        if (rec.created && rec.monitorId) kumaWork.push({ kind: "delete", rec: { ...rec }, a });
        Object.assign(rec, {
          host: d.host,
          monitorId: undefined,
          created: undefined,
          paused: undefined,
        });
        if (rec.monitor !== "n/a") rec.monitor = "pending";
        if (a.isCompose) startRoute(rec, a);
        store.save();
      }
      known.push({ d, rec });
    }
    if (a.isCompose)
      await routeDomains(
        ctx,
        a,
        known.map((x) => x.rec),
        cfg.newDomain.redeploy && hasDomainSettings(cfg),
      );
    for (const { d, rec } of known) {
      const stopped = cfg.kuma.pauseStopped && isStopped(a);
      // The monitor waits for the settings above, so it gets the final scheme and port, and for a
      // deployment that has the domain.
      const live = a.isCompose ? rec.route === "done" : hasDeployed(a);
      if (cfg.kuma.url && rec.monitor === "pending" && rec.filled && live && !stopped)
        kumaWork.push({ kind: "create", rec, a, d });
      // Monitors the bridge made before it tagged them get the tag, once.
      if (cfg.kuma.url && rec.created && rec.monitorId && !rec.tagged)
        kumaWork.push({ kind: "tag", rec, a });
      // A monitor taken over by an earlier version: whether it was paused then is read once.
      const unread = rec.adopted && rec.paused === undefined;
      if (cfg.kuma.url && rec.created && rec.monitorId && unread)
        kumaWork.push({ kind: "readPaused", rec, a });
      // Only monitors the bridge looks after are paused, and only ones it paused, or found
      // paused when it took them over, are resumed.
      if (cfg.kuma.url && cfg.kuma.pauseStopped && rec.created && rec.monitorId && !unread) {
        if (stopped && !rec.paused) kumaWork.push({ kind: "pause", rec, a });
        else if (!stopped && rec.paused) kumaWork.push({ kind: "resume", rec, a });
      }
    }
  }

  // A domain is gone when its app was read this tick without it, or the app itself is gone.
  // Apps that failed to load or are ignored keep their records until we know more.
  // Either way it must have been missing for GONE_GRACE_MS, on two passes at least.
  const now = (ctx.now || Date.now)();
  const removed = Object.entries(state.domains).filter(([id, rec]) => {
    if (present.has(id) || !(apps.has(rec.appId) || !listed.has(rec.appId))) return false;
    if (rec.goneAt === undefined) {
      rec.goneAt = now;
      store.save();
      log.debug(
        `domain ${rec.host}: missing from Dokploy; acting on it if still missing in ${GONE_GRACE_MS / 60000} minutes`,
      );
    }
    return now - rec.goneAt >= GONE_GRACE_MS;
  });
  // A domain removed and added again is a new one with the same monitor, which stays with it.
  const removedIds = new Set(removed.map(([id]) => id));
  for (const [, rec] of removed)
    if (
      Object.entries(state.domains).some(
        ([id, r]) => !removedIds.has(id) && r.created && r.monitorId === rec.monitorId,
      )
    )
      rec.created = false;
  const deletes = removed.filter(([, rec]) => rec.created && rec.monitorId);
  if (cfg.kuma.url && deletes.length > cfg.kuma.maxDeletes) {
    log.once(
      `kuma-cap-${deletes.length}`,
      `domains: ${deletes.length} monitors would be deleted at once, more than KUMA_MAX_DELETES_PER_TICK (${cfg.kuma.maxDeletes}); not deleting any. Raise the limit if this is intended.`,
    );
  } else {
    for (const [id, rec] of removed) {
      if (cfg.kuma.url && rec.created && rec.monitorId) kumaWork.push({ kind: "delete", rec, id });
      else {
        delete state.domains[id];
        store.save();
      }
    }
  }

  if (!kumaWork.length) return;
  const { kuma } = ctx;
  if (!kuma) return;
  let tagId;
  const tag = async () => (tagId ??= await bridgeTag(ctx, kuma));
  // Failed work is tried again on every pass; the same failure is logged once, until it changes
  // or clears.
  const failures = (ctx.flags.kumaFailures ||= new Map());
  const failed = (key, message) => {
    if (failures.get(key) === message) log.debug(message);
    else log.info(message);
    failures.set(key, message);
  };
  try {
    await kuma.connect();
    failures.delete("connect");
    for (const w of kumaWork) {
      const label = w.a ? `[${w.a.name}] ` : "";
      const key = `${w.kind} ${w.rec.host}`;
      try {
        if (w.kind === "create") await createMonitor(ctx, kuma, w.a, w.d, w.rec, tag);
        else if (w.kind === "adopt") await adoptExisting(ctx, kuma, w.a, w.d, w.rec, tag);
        else if (w.kind === "tag") await tagOwn(ctx, kuma, w.a, w.rec, tag);
        else if (w.kind === "readPaused") readPaused(ctx, kuma, w.a, w.rec);
        else if (w.kind === "pause") {
          await kuma.call("pauseMonitor", w.rec.monitorId);
          w.rec.paused = true;
          log.info(`${label}app stopped: monitor for ${w.rec.host} paused`);
        } else if (w.kind === "resume") {
          await kuma.call("resumeMonitor", w.rec.monitorId);
          w.rec.paused = false;
          log.info(`${label}app running again: monitor for ${w.rec.host} resumed`);
        } else {
          await kuma.call("deleteMonitor", w.rec.monitorId);
          log.info(`${label}monitor for ${w.rec.host} deleted`);
          if (w.id) delete state.domains[w.id];
        }
        store.save();
        failures.delete(key);
      } catch (e) {
        failed(key, `${label}${w.rec.host}: ${e.message}`);
      }
    }
  } catch (e) {
    failed("connect", `uptime monitors: ${e.message}`);
  } finally {
    kuma.close();
  }
}

// The port a Compose service's domain should lead to; undefined: not known yet.
async function composePort(ctx, a, d) {
  // Before the first deploy there is no container; during one it may be the old one.
  if (!hasDeployed(a) || a.applicationStatus === "running") return undefined;
  const exposed = await exposedByContainer(ctx, a, d);
  if (!exposed && isStopped(a)) return undefined;
  const port = webPort(exposed, d.port);
  if (port) return port;
  ctx.log.info(
    `[${a.name}] ${d.host}: ${exposed ? `the container of ${d.serviceName} exposes no port` : `no container of ${d.serviceName} found`}; domain port left at ${d.port}`,
  );
  return d.port;
}

async function fillDomain(ctx, a, d, rec) {
  const { cfg, log, dk, gh, store } = ctx;
  const nd = cfg.newDomain;
  const patch = {};
  let known = true;
  let failure;
  if (nd.portFromDockerfile && a.isCompose) {
    try {
      const port = await composePort(ctx, a, d);
      known = port !== undefined;
      if (known && port !== d.port) patch.port = port;
    } catch (e) {
      // The rest doesn't depend on it.
      known = false;
      failure = e;
    }
  }
  if (nd.portFromDockerfile && a.buildType === "dockerfile") {
    // Wait for the repository: the domain is often added before it's connected.
    if (!hasGithubSource(a)) return;
    const path = dockerfilePath(a);
    const file = await gh(
      a.githubId,
      "GET",
      `/repos/${repoOf(a)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(a.branch || "")}`,
    );
    const port = exposedPort(
      Buffer.from(file?.content || "", "base64").toString("utf8"),
      a.dockerBuildStage,
    );
    if (port && port !== d.port) patch.port = port;
    else if (!port) log.debug(`[${a.name}] no EXPOSE in ${path}; domain port left at ${d.port}`);
  }
  // Not again while a Compose service's port is waited for: the owner may have changed them since.
  if (!rec.settled) {
    if (nd.https !== undefined && d.https !== nd.https) patch.https = nd.https;
    if (nd.certificate !== undefined && d.certificateType !== nd.certificate)
      patch.certificateType = nd.certificate;
  }
  if (Object.keys(patch).length) {
    await dk("POST", "domain.update", domainUpdate(d, patch));
    Object.assign(d, patch);
    log.info(
      `[${a.name}] ${d.host}: ${Object.entries(patch)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}`,
    );
    // The preview port follows the first domain; let it follow the corrected port.
    if (patch.port && ctx.store.state.apps[a.applicationId])
      ctx.store.state.apps[a.applicationId].previewPortSynced = false;
    if (a.isCompose) startRoute(rec, a);
  }
  if (known) rec.filled = true;
  else rec.settled = true;
  store.save();
  if (failure) throw failure;
}

// domain.update validates the whole domain, not just the fields being changed: host and
// customCertResolver are required, and https needs a certificate type. So the domain's
// current values go along with the patch.
export function domainUpdate(d, patch) {
  const next = { ...d, ...patch };
  const body = {
    domainId: d.domainId,
    host: next.host,
    path: next.path,
    port: next.port,
    https: next.https,
    certificateType: next.certificateType || (next.https ? "none" : undefined),
    customCertResolver: next.customCertResolver ?? "",
    internalPath: next.internalPath,
    stripPath: next.stripPath,
  };
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== null));
}

export function monitorFor(cfg, a, d, notifications) {
  const k = cfg.kuma;
  const m = monitorMarkers(a.description);
  const others = appDomains(a);
  const base = m.name || a.name;
  const name =
    others[0]?.domainId === d.domainId || others.length < 2 ? base : `${base} (${d.host})`;
  const wanted = k.notifications.length
    ? notifications.filter((n) => k.notifications.includes(n.name))
    : notifications.filter((n) => n.isDefault);
  const path = d.path && d.path !== "/" ? d.path.replace(/\/+$/, "") : "";
  return {
    // Kuma's own defaults for a new monitor, as its UI sends them.
    type: m.keyword ? "keyword" : "http",
    name,
    parent: null,
    url: `${d.https === false ? "http" : "https"}://${d.host}${path}${m.health || ""}`,
    method: "GET",
    interval: k.interval,
    retryInterval: k.retryInterval,
    resendInterval: k.resend,
    maxretries: k.retries,
    timeout: k.timeout,
    notificationIDList: Object.fromEntries(wanted.map((n) => [n.id, true])),
    ignoreTls: false,
    upsideDown: false,
    packetSize: 56,
    expiryNotification: k.expiryNotification,
    maxredirects: k.maxRedirects,
    accepted_statuscodes: k.acceptedStatus,
    dns_resolve_type: "A",
    dns_resolve_server: "1.1.1.1",
    docker_container: "",
    docker_host: null,
    proxyId: null,
    mqttUsername: "",
    mqttPassword: "",
    mqttTopic: "",
    mqttSuccessMessage: "",
    authMethod: null,
    oauth_auth_method: "client_secret_basic",
    httpBodyEncoding: "json",
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: { mechanism: "None" },
    kafkaProducerSsl: false,
    kafkaProducerAllowAutoTopicCreation: false,
    gamedigGivenPortOnly: true,
    keyword: m.keyword || "",
    invertKeyword: false,
    description: `Created by dokploy-bridge for ${a.name}; deleted when ${d.host} is removed from it.`,
  };
}

// The id of the dokploy-bridge tag, made in Kuma the first time it's needed.
async function bridgeTag(ctx, kuma) {
  const { tags = [] } = await kuma.call("getTags");
  const have = tags.find((t) => String(t.name).trim().toLowerCase() === TAG.name);
  if (have) return have.id;
  const res = await kuma.call("addTag", { ...TAG });
  ctx.log.info(`uptime monitors: tag ${TAG.name} made in Uptime Kuma`);
  return res.tag.id;
}

async function createMonitor(ctx, kuma, a, d, rec, tag) {
  const { cfg, log } = ctx;
  const markers = monitorMarkers(a.description);
  if (markers.off) return;
  const found = kuma.monitors().filter((m) => checksHost(m, d.host));
  const free = found.find((m) => !claimedBy(m, cfg.kuma.keepTags));
  if (free && cfg.kuma.adopt) return takeOver(ctx, kuma, a, d, rec, free, tag);
  if (found.length) {
    // Another tool's monitor, or KUMA_ADOPT=false: used as it is, never edited or deleted.
    const mine = free || found[0];
    Object.assign(rec, { monitor: "done", monitorId: mine.id, created: false });
    if (cfg.kuma.adopt) rec.adoptChecked = true;
    const why = claimedBy(mine, cfg.kuma.keepTags);
    const whose = why ? ` (${why})` : "";
    log.info(
      `[${a.name}] ${d.host} already has monitor "${mine.name}" (#${mine.id})${whose}; leaving it as it is`,
    );
    return;
  }
  const monitor = monitorFor(cfg, a, d, kuma.notifications());
  const res = await kuma.call("add", monitor);
  Object.assign(rec, {
    monitor: "done",
    monitorId: res.monitorID,
    created: true,
    name: monitor.name,
  });
  ctx.store.save();
  log.info(`[${a.name}] monitor "${monitor.name}" created for ${monitor.url}`);
  await kuma.call("addMonitorTag", await tag(), res.monitorID, "");
  rec.tagged = true;
}

// A domain's monitor recorded as someone else's (by an earlier version, or for a domain from
// before the bridge): taken over if it's free, once.
async function adoptExisting(ctx, kuma, a, d, rec, tag) {
  const keep = ctx.cfg.kuma.keepTags;
  const all = kuma.monitors().filter((m) => checksHost(m, d.host));
  const m =
    all.find((x) => x.id === rec.monitorId && !claimedBy(x, keep)) ||
    all.find((x) => !claimedBy(x, keep));
  if (m) await takeOver(ctx, kuma, a, d, rec, m, tag);
  else {
    const other = all.find((x) => x.id === rec.monitorId) || all[0];
    if (other)
      ctx.log.info(
        `[${a.name}] ${d.host}: monitor "${other.name}" (#${other.id}) is someone else's (${claimedBy(other, keep)}); leaving it as it is`,
      );
    rec.adoptChecked = true;
  }
}

const pathOf = (url) => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return "";
  }
};

// Take a monitor over in place, so it keeps its history and its place on status pages: the
// bridge's description, interval and retries, the health path from the app's description if it
// names one, and the tag. From then on it is paused and deleted like one the bridge made.
async function takeOver(ctx, kuma, a, d, rec, m, tag) {
  const { cfg, log, store } = ctx;
  const want = monitorFor(cfg, a, d, []);
  const health = monitorMarkers(a.description).health;
  const cur = (await kuma.call("getMonitor", m.id))?.monitor || m;
  const next = {
    ...cur,
    description: want.description,
    interval: want.interval,
    retryInterval: want.retryInterval,
    maxretries: want.maxretries,
    // Without health: in the app's description the bridge has no path of its own to prefer.
    url: health ? want.url : cur.url,
  };
  const changes = [];
  const paused = !(cur.active ?? m.active ?? true);
  if (!hasOurTag(m)) changes.push(`tag ${TAG.name} added`);
  if (next.url === cur.url) changes.push(`path ${pathOf(cur.url) || "/"} kept`);
  else if (new URL(next.url).origin === new URL(cur.url).origin)
    changes.push(`path ${pathOf(cur.url)} → ${pathOf(next.url)}`);
  else changes.push(`URL ${cur.url} → ${next.url}`);
  for (const [key, what, unit] of [
    ["interval", "interval", "s"],
    ["maxretries", "retries", ""],
    ["retryInterval", "retry interval", "s"],
  ])
    if (cur[key] !== next[key]) changes.push(`${what} ${cur[key]}${unit} → ${next[key]}${unit}`);
  if (cur.description !== next.description) changes.push("description set");
  if (paused) changes.push(pausedNote(cfg));
  const edited = ["description", "interval", "retryInterval", "maxretries", "url"].some(
    (k) => cur[k] !== next[k],
  );
  if (edited) await kuma.call("editMonitor", next);
  if (!hasOurTag(m)) await kuma.call("addMonitorTag", await tag(), m.id, "");
  Object.assign(rec, {
    monitor: "done",
    monitorId: m.id,
    created: true,
    adopted: true,
    adoptChecked: true,
    // Found paused, it is treated as paused by the bridge: resumed when the app runs.
    paused,
    tagged: true,
    filled: rec.filled ?? true,
    name: m.name,
  });
  store.save();
  const made = /^Created by dokploy-bridge/.test(cur.description || "")
    ? "made by an earlier dokploy-bridge"
    : "made by hand";
  log.info(
    `[${a.name}] ${d.host}: took over the monitor "${m.name}" (#${m.id}) ${made}: ${changes.join(", ")}, history kept`,
  );
}

const pausedNote = (cfg) =>
  cfg.kuma.pauseStopped
    ? "found paused (resumed when the app runs)"
    : "found paused (left paused: KUMA_PAUSE_STOPPED=false)";

// A monitor an earlier version took over without noting whether it was paused. Found paused, it
// is treated as paused by the bridge, so the next pass resumes it if the app runs.
function readPaused(ctx, kuma, a, rec) {
  const m = kuma.monitors().find((x) => x.id === rec.monitorId);
  if (!m) return;
  rec.paused = !(m.active ?? true);
  if (rec.paused)
    ctx.log.info(
      `[${a.name}] ${rec.host}: the monitor "${m.name}" (#${m.id}) the bridge took over is ${pausedNote(ctx.cfg)}`,
    );
}

// A monitor the bridge made before it tagged its monitors.
async function tagOwn(ctx, kuma, a, rec, tag) {
  const m = kuma.monitors().find((x) => x.id === rec.monitorId);
  if (!m)
    ctx.log.info(`[${a.name}] ${rec.host}: monitor #${rec.monitorId} is no longer in Uptime Kuma`);
  else if (!hasOurTag(m)) {
    await kuma.call("addMonitorTag", await tag(), m.id, "");
    ctx.log.info(
      `[${a.name}] ${rec.host}: tag ${TAG.name} added to the monitor "${m.name}" (#${m.id}) the bridge made`,
    );
  }
  rec.tagged = true;
}
