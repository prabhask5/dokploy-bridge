// Cloudflare Access (email + one-time PIN) in front of application domains, from the app's
// description in Dokploy:
//   access: protected    the whole domain asks for the sign-in; `exempt:` paths stay open
//   access: public       the domain is open; `exempt:` paths ask for the sign-in
// The paths Uptime Kuma checks (`health:`, and those of the monitors on the domain) always stay
// open. Every address (host, or host/path) is one Access application of its own, so an address
// that changes sides is changed in place. Only what carries the bridge's mark is ever changed or
// removed. ARCHITECTURE.md "Cloudflare Access".
import { accessMarkers, monitorMarkers } from "./util.mjs";
import { GONE_GRACE_MS, appDomains, checksHost, monitorFor } from "./domains.mjs";

const MARK = "(dokploy-bridge)";
export const ONLY_ME = `Only me ${MARK}`;
export const OPEN = `Public path ${MARK}`;
const SESSION = "720h"; // a month
// How often everything is compared with Cloudflare when nothing changed in Dokploy.
export const RESYNC_MS = 10 * 60 * 1000;
// How long after a failure the next attempt waits.
export const RETRY_MS = 60 * 1000;

const SIGN_IN = "sign-in";
const BYPASS = "open";
const appName = (address, role) => `${address}${role === BYPASS ? " open" : ""} ${MARK}`;

const domainPath = (d) => (d.path && d.path !== "/" ? `/${d.path.replace(/^\/+|\/+$/g, "")}` : "");
const baseOf = (d) => `${d.host.toLowerCase()}${domainPath(d)}`;

// Whether an Access path covers another: itself, and everything below it.
function covers(outer, inner) {
  const re = outer
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}(/.*)?$`).test(inner);
}

// What one domain needs at Cloudflare: address -> "sign-in" or "open". `monitored`: the
// addresses (host/path) Uptime Kuma's monitors check. `bases`: every domain's own address; one of
// those is never opened as a health path, since that would open all of that domain.
export function planDomain(a, d, monitored = [], bases = new Set()) {
  const { mode, exempt } = accessMarkers(a.description);
  const plan = new Map();
  const notes = [];
  if (!mode) return { plan, notes };
  const base = baseOf(d);
  bases = new Set([...bases, base]);
  for (const p of exempt) plan.set(base + p, mode === "protected" ? BYPASS : SIGN_IN);
  if (mode === "protected") plan.set(base, SIGN_IN);

  const { health } = monitorMarkers(a.description);
  const checked = new Set(monitored);
  if (health) checked.add(cleanAddress(base + health));
  const closed = [...plan].filter(([, role]) => role === SIGN_IN).map(([address]) => address);
  for (const address of checked) {
    if (!closed.some((c) => covers(c, address))) continue;
    if (bases.has(address)) {
      notes.push(
        `Uptime Kuma checks ${address}/ itself, which is behind the sign-in, so its monitor sees the sign-in page and not the app. Opening it would open everything: add "health: /some/path" to the description`,
      );
      continue;
    }
    if (plan.get(address) === SIGN_IN)
      notes.push(`${address} is in exempt: but Uptime Kuma checks it, so it stays open`);
    plan.set(address, BYPASS);
  }
  return { plan, notes };
}

// host/path without the query, the fragment and a trailing slash: how Access names an address.
const cleanAddress = (s) => s.replace(/[?#].*$/, "").replace(/\/+$/, "");
const addressOf = (url) => {
  try {
    const u = new URL(url);
    return cleanAddress(u.hostname.toLowerCase() + u.pathname);
  } catch {
    return undefined;
  }
};

// The addresses a Cloudflare application answers for.
const addressesOf = (app) => [
  ...new Set(
    [
      ...(app.destinations || [])
        .filter((x) => (x.type || "public") === "public")
        .map((x) => x.uri),
      ...(app.self_hosted_domains || []),
      app.domain,
    ].filter(Boolean),
  ),
];

// apps: Map of applicationId -> app fetched this tick (not ignored).
// listed: Set of every applicationId project.all returned, ignored apps included.
export async function syncAccess(ctx, apps, listed) {
  const { cfg, log, store, flags } = ctx;
  const { state } = store;
  const asked = [];
  for (const a of apps.values()) {
    const m = accessMarkers(a.description);
    for (const w of m.warnings) log.once(`access-${a.applicationId}-${w}`, `[${a.name}] ${w}`);
    if (m.mode) for (const d of appDomains(a)) asked.push({ a, d, mode: m.mode });
  }
  if (!cfg.access.token) {
    for (const { a } of asked)
      log.once(
        `access-off-${a.applicationId}`,
        `[${a.name}] has access: in its description, but nothing is protected: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_ACCESS_EMAILS are not set`,
      );
    return;
  }
  const known = (state.access ||= { apps: {} });
  const now = (ctx.now || Date.now)();
  const run = (flags.access ||= {});

  // What Dokploy asks for, and what of ours is no longer asked for.
  const bases = new Set([...apps.values()].flatMap((a) => appDomains(a).map(baseOf)));
  const plans = () => {
    const list = asked.map((x) => ({ ...x, ...planDomain(x.a, x.d, monitoredOn(x.d), bases) }));
    // A domain of its own at host/path has the last word on that address.
    for (const p of list)
      for (const q of list)
        if (p !== q && p.plan.get(baseOf(p.d)) === SIGN_IN) q.plan.delete(baseOf(p.d));
    return list;
  };
  const monitoredOn = (d) => known.monitored?.[d.domainId] || [];
  const wantedBy = (list) => new Set(list.flatMap((p) => [...p.plan.keys()]));
  let planned = plans();
  const leaving = markLeaving(ctx, apps, listed, wantedBy(planned), now);

  // Cloudflare (and Kuma) are asked when something changed here, and every RESYNC_MS.
  const sig = JSON.stringify([
    cfg.access.emails,
    leaving,
    planned.map(({ a, d, plan }) => [
      d.domainId,
      [...plan],
      monitorMarkers(a.description).health,
      state.domains?.[d.domainId]?.monitorId,
    ]),
  ]);
  if (!planned.length && !leaving.length) return;
  if (run.failedAt !== undefined && now - run.failedAt < RETRY_MS) return;
  if (run.failedAt === undefined && run.sig === sig && now - run.at < RESYNC_MS) return;

  const problems = [];
  const attempt = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      problems.push(`${label}${e.message}`);
      return undefined;
    }
  };
  const monitors = ctx.kuma ? await attempt("", () => readMonitors(ctx, planned)) : undefined;
  if (monitors) planned = plans();
  for (const { a, notes } of planned)
    for (const n of notes) log.once(`access-${a.applicationId}-${n}`, `[${a.name}] ${n}`);
  const wanted = wantedBy(planned);

  await attempt("", async () => {
    const cf = await cloudflare(ctx, known, wanted.size > 0);
    for (const p of planned) {
      const label = `[${p.a.name}] `;
      // Open paths first: a health path is open before the sign-in goes up around it. If one can't
      // be opened, a sign-in that isn't there yet waits for the next attempt.
      let opened = true;
      for (const [address, role] of p.plan)
        if (role === BYPASS)
          opened =
            (await attempt(label, () => ensureApp(ctx, cf, known, p, address, role))) && opened;
      for (const [address, role] of p.plan)
        if (role === SIGN_IN && (opened || known.apps[address]))
          await attempt(label, () => ensureApp(ctx, cf, known, p, address, role));
    }
    // The sign-in goes before the open paths inside it.
    const order = (address) => (known.apps[address].role === SIGN_IN ? 0 : 1);
    for (const address of leaving.filter((x) => !wanted.has(x)).sort((x, y) => order(x) - order(y)))
      await attempt("", () => removeApp(ctx, known, address));
    if (ctx.kuma && monitors) await attempt("", () => followHealth(ctx, planned, known, monitors));
  });

  if (problems.length) {
    const text = problems.join("; ");
    if (text !== run.problem) log.info(`Cloudflare Access: ${text}; trying again every minute`);
    ctx.flags.access = { failedAt: now, problem: text };
  } else {
    if (run.problem) log.info("Cloudflare Access: in order again");
    ctx.flags.access = { at: now, sig };
  }
}

// The addresses of ours that Dokploy no longer asks for and that may go now. An `access:` line
// that says something else counts at once. A line, domain or app that is simply missing must stay
// missing for GONE_GRACE_MS: it would open what was protected. Apps that failed to load, are
// ignored, or whose access: line can't be read keep everything.
function markLeaving(ctx, apps, listed, wanted, now) {
  const { log, store } = ctx;
  const leaving = [];
  for (const [address, rec] of Object.entries(store.state.access.apps)) {
    const a = apps.get(rec.appId);
    const m = a && accessMarkers(a.description);
    if (wanted.has(address) || (!a && listed.has(rec.appId)) || m?.invalid) {
      if (rec.goneAt !== undefined) {
        delete rec.goneAt;
        store.save();
      }
      continue;
    }
    if (m?.mode && appDomains(a).some((d) => d.domainId === rec.domainId)) {
      leaving.push(address);
      continue;
    }
    if (rec.goneAt === undefined) {
      rec.goneAt = now;
      store.save();
      log.info(
        `${address}: no longer asked for in Dokploy; its Cloudflare Access application is removed if that is still so in ${GONE_GRACE_MS / 60000} minutes`,
      );
    }
    if (now - rec.goneAt >= GONE_GRACE_MS) leaving.push(address);
  }
  return leaving;
}

// Cloudflare as it is now: the applications, the policy each role needs, the one-time PIN.
async function cloudflare(ctx, known, policies) {
  const { cfg, log, cf, store } = ctx;
  if (!policies) return {};
  const everyone = [{ everyone: {} }];
  const onlyMe = cfg.access.emails.map((email) => ({ email: { email } }));
  const have = await cf("GET", "policies");
  const ensure = async (key, want) => {
    const mine =
      have.find((p) => p.id === known[key]) || have.find((p) => p.name === want.name) || undefined;
    if (!mine) {
      known[key] = (await cf("POST", "policies", want)).id;
      store.save();
      log.info(`Cloudflare Access: policy "${want.name}" made`);
      return known[key];
    }
    if (known[key] !== mine.id) {
      known[key] = mine.id;
      store.save();
    }
    const same =
      mine.name === want.name &&
      mine.decision === want.decision &&
      rules(mine.include) === rules(want.include) &&
      !mine.exclude?.length &&
      !mine.require?.length &&
      (!want.session_duration || mine.session_duration === want.session_duration);
    if (!same) {
      await cf("PUT", `policies/${mine.id}`, want);
      log.info(`Cloudflare Access: policy "${want.name}" put right`);
    }
    return mine.id;
  };
  const policy = {
    [SIGN_IN]: await ensure("onlyMe", {
      name: ONLY_ME,
      decision: "allow",
      include: onlyMe,
      session_duration: SESSION,
    }),
    [BYPASS]: await ensure("open", { name: OPEN, decision: "bypass", include: everyone }),
  };
  let otp = (await cf("GET", "identity_providers")).find((p) => p.type === "onetimepin")?.id;
  if (!otp) {
    const body = { name: "One-time PIN", type: "onetimepin", config: {} };
    otp = (await cf("POST", "identity_providers", body)).id;
    log.info("Cloudflare Access: sign-in by one-time PIN switched on");
  }
  return { policy, otp, apps: await cf("GET", "apps") };
}

const rules = (include) =>
  JSON.stringify((include || []).map((r) => JSON.stringify(r).toLowerCase()).sort());

// One address's application, made or put right. True unless it threw.
async function ensureApp(ctx, { policy, otp, apps }, known, { a, d }, address, role) {
  const { log, cf, store } = ctx;
  const want = {
    name: appName(address, role),
    domain: address,
    destinations: [{ type: "public", uri: address }],
    type: "self_hosted",
    session_duration: SESSION,
    app_launcher_visible: false,
    policies: [{ id: policy[role], precedence: 1 }],
    ...(role === SIGN_IN && { allowed_idps: [otp], auto_redirect_to_identity: true }),
  };
  const what =
    role === SIGN_IN ? `${address} is behind the Cloudflare sign-in` : `${address} is open`;
  const rec = known.apps[address];
  const names = [SIGN_IN, BYPASS].map((r) => appName(address, r));
  const mine =
    apps.find((x) => x.id === rec?.id) ||
    apps.find((x) => names.includes(x.name) && addressesOf(x).includes(address));
  const record = (id) => {
    const next = { id, role, appId: a.applicationId, domainId: d.domainId };
    if (JSON.stringify(rec) === JSON.stringify(next)) return;
    known.apps[address] = next;
    store.save();
  };
  if (!mine) {
    const other = apps.find((x) => addressesOf(x).includes(address));
    if (other) {
      log.once(
        `access-other-${address}-${other.id}`,
        `[${a.name}] ${address} already has the Access application "${other.name}", which the bridge didn't make; leaving it as it is`,
      );
      return true;
    }
    record((await cf("POST", "apps", want)).id);
    log.info(`[${a.name}] ${what}${rec ? " (its application was gone from Cloudflare)" : ""}`);
    return true;
  }
  record(mine.id);
  const wrong = ["name", "domain", "type", "session_duration", "app_launcher_visible"].filter(
    (k) => mine[k] !== want[k],
  );
  if (addressesOf(mine).join() !== address) wrong.push("destinations");
  if ((mine.policies || []).map((p) => p.id ?? p).join() !== policy[role]) wrong.push("policies");
  if (role === SIGN_IN) {
    if ((mine.allowed_idps || []).join() !== otp) wrong.push("allowed_idps");
    if (mine.auto_redirect_to_identity !== true) wrong.push("auto_redirect_to_identity");
  }
  if (wrong.length) {
    await cf("PUT", `apps/${mine.id}`, want);
    log.info(`[${a.name}] ${what} (changed: ${wrong.join(", ")})`);
  }
  return true;
}

async function removeApp(ctx, known, address) {
  const { id, role } = known.apps[address];
  try {
    await ctx.cf("DELETE", `apps/${id}`);
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  delete known.apps[address];
  ctx.store.save();
  ctx.log.info(
    role === SIGN_IN
      ? `${address}: Cloudflare sign-in removed`
      : `${address}: no longer needs to be exempt from the sign-in`,
  );
}

// The monitor of a domain that the bridge looks after, if there is one.
const ownMonitorId = (ctx, d) => {
  const rec = ctx.store.state.domains?.[d.domainId];
  return rec?.created ? rec.monitorId : undefined;
};

// What Kuma's monitors check on each domain, kept in the state for passes that can't ask it. The
// bridge's own monitor follows `health:` (followHealth), so where it points now doesn't count.
async function readMonitors(ctx, planned) {
  const { kuma, store } = ctx;
  try {
    await kuma.connect();
    const all = kuma.monitors();
    const monitored = {};
    for (const { a, d } of planned) {
      const own = monitorMarkers(a.description).health && ownMonitorId(ctx, d);
      const base = baseOf(d);
      monitored[d.domainId] = [
        ...new Set(
          all
            .filter((m) => m.id !== own && checksHost(m, d.host))
            .map((m) => addressOf(m.url))
            .filter((address) => address === base || address?.startsWith(`${base}/`)),
        ),
      ].sort();
    }
    if (JSON.stringify(store.state.access.monitored) !== JSON.stringify(monitored)) {
      store.state.access.monitored = monitored;
      store.save();
    }
    return all;
  } finally {
    kuma.close();
  }
}

// The bridge's own monitor of a protected domain checks the `health:` path, also when that line
// was added after the monitor was made: the path it had may be behind the sign-in now.
async function followHealth(ctx, planned, known, monitors) {
  const { cfg, kuma, log } = ctx;
  const work = [];
  for (const { a, d, plan } of planned) {
    const m = monitors.find((x) => x.id === ownMonitorId(ctx, d));
    if (!m || !plan.size || !monitorMarkers(a.description).health) continue;
    const { url } = monitorFor(cfg, a, d, []);
    const health = addressOf(url);
    // Only once the path is open.
    if (m.url !== url && (plan.get(health) !== BYPASS || known.apps[health]))
      work.push({ a, d, m, url });
  }
  if (!work.length) return;
  try {
    await kuma.connect();
    for (const { a, d, m, url } of work) {
      const cur = (await kuma.call("getMonitor", m.id))?.monitor || m;
      await kuma.call("editMonitor", { ...cur, url });
      log.info(`[${a.name}] ${d.host}: monitor "${m.name}" (#${m.id}) now checks ${url}`);
    }
  } finally {
    kuma.close();
  }
}
