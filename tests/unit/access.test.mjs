import { test } from "node:test";
import assert from "node:assert/strict";
import { ONLY_ME, OPEN, RESYNC_MS, RETRY_MS, planDomain, syncAccess } from "../../src/access.mjs";
import { createCloudflare, HttpError } from "../../src/clients.mjs";
import { loadConfig } from "../../src/config.mjs";
import { asApp } from "../../src/compose.mjs";
import { GONE_GRACE_MS } from "../../src/domains.mjs";
import { accessMarkers } from "../../src/util.mjs";
import { app, ctxWith, memoryStore, recordingLog, testConfig } from "../support/helpers.mjs";

const ENV = {
  CLOUDFLARE_API_TOKEN: "cf-token",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_ACCESS_EMAILS: "Owner@example.org",
};
const KUMA = { KUMA_URL: "http://kuma:3001", KUMA_USERNAME: "u", KUMA_PASSWORD: "p" };
const HOST = "app.example.org";

// A fake Cloudflare account. asks(url): whether a visitor of that address gets the sign-in, by
// Access's own rule: the application with the most specific matching path decides.
function fakeCloudflare({ apps = [], otp = true, fail = () => false } = {}) {
  let next = 1;
  const db = {
    apps: [...apps],
    policies: [],
    identity_providers: otp ? [{ id: "otp", type: "onetimepin" }] : [],
    calls: [],
    onWrite: () => {},
  };
  const cf = async (method, path, body) => {
    db.calls.push(`${method} ${path}`);
    if (fail(method, path, body)) throw new HttpError(`Cloudflare ${method} ${path} -> 403`, 403);
    const [kind, id] = path.split("/");
    if (method === "GET") return structuredClone(db[kind]);
    let out = null;
    if (method === "POST") db[kind].push((out = { id: `${kind}-${next++}`, ...body }));
    else {
      const i = db[kind].findIndex((x) => x.id === id);
      if (i < 0) throw new HttpError("gone", 404);
      if (method === "PUT") out = db[kind][i] = { id, ...body };
      else db[kind].splice(i, 1);
    }
    const all = db.apps.map((x) => x.domain);
    assert.equal(new Set(all).size, all.length, "two applications on one address");
    db.onWrite();
    return structuredClone(out);
  };
  const asks = (address) => {
    const hit = db.apps
      .filter((x) => address === x.domain || address.startsWith(`${x.domain}/`))
      .sort((x, y) => y.domain.length - x.domain.length)[0];
    if (!hit) return false;
    return db.policies.find((p) => p.id === hit.policies[0].id).decision === "allow";
  };
  const writes = () => db.calls.filter((c) => !c.startsWith("GET"));
  return { cf, db, asks, writes };
}

function fakeKuma(monitors) {
  const kuma = {
    down: false,
    edits: [],
    async connect() {
      if (kuma.down) throw new Error("cannot reach Uptime Kuma");
    },
    close() {},
    monitors: () => monitors,
    notifications: () => [],
    async call(event, arg) {
      if (event === "getMonitor") return { monitor: { ...monitors.find((m) => m.id === arg) } };
      assert.equal(event, "editMonitor");
      kuma.edits.push(arg);
      Object.assign(
        monitors.find((m) => m.id === arg.id),
        arg,
      );
      return { ok: true };
    },
  };
  return kuma;
}

const site = (description, over = {}) =>
  app({
    name: "site",
    description,
    domains: [{ domainId: "d1", host: HOST, https: true, path: "/" }],
    ...over,
  });

function setup({ env = {}, monitors, state = {}, ...opts } = {}) {
  const fake = fakeCloudflare(opts);
  const ctx = ctxWith({
    cfg: testConfig({ ...ENV, ...(monitors && KUMA), ...env }),
    store: memoryStore(state),
  });
  ctx.cf = fake.cf;
  if (monitors) ctx.kuma = fakeKuma(monitors);
  let t = 1e12;
  ctx.now = () => t;
  const run = (apps, { after = 1000, listed = apps.map((a) => a.applicationId) } = {}) => {
    t += after;
    return syncAccess(ctx, new Map(apps.map((a) => [a.applicationId, a])), new Set(listed));
  };
  return { ctx, run, log: ctx.log.lines, state: ctx.store.state, ...fake };
}

test("accessMarkers: both lines, lists, brackets and mistakes", () => {
  const m = accessMarkers("Planner\naccess: Protected\nexempt: [/api/*, hook/ , /api]\nhealth: /h");
  assert.deepEqual([m.mode, m.exempt, m.warnings], ["protected", ["/api", "/hook"], []]);
  assert.equal(accessMarkers("").mode, undefined);
  assert.equal(accessMarkers(null).mode, undefined);
  const typo = accessMarkers("access: protcted");
  assert.deepEqual([typo.mode, typo.invalid, typo.warnings.length], [undefined, true, 1]);
  assert.deepEqual(accessMarkers("access: protected\nexempt: /, /*, /a b").exempt, []);
  // An empty exempt: doesn't swallow the next line.
  assert.deepEqual(accessMarkers("access: protected\nexempt:\nhealth: /up").exempt, []);
  assert.match(accessMarkers("exempt: /a").warnings[0], /without an access/);
  assert.match(accessMarkers("access: public").warnings[0], /protects nothing/);
});

test("protected: the domain asks, exempt paths and the health path don't", async () => {
  const s = setup();
  await s.run([site("access: protected\nexempt: /api/public, /hook\nhealth: /api/health")]);
  for (const p of ["", "/admin", "/api", "/api/healthy"]) assert.equal(s.asks(HOST + p), true, p);
  for (const p of ["/api/public/x", "/hook", "/api/health"])
    assert.equal(s.asks(HOST + p), false, p);
  // The sign-in: the owner's address, one-time PIN straight away, a month.
  const main = s.db.apps.find((x) => x.domain === HOST);
  assert.equal(main.session_duration, "720h");
  assert.deepEqual(main.allowed_idps, ["otp"]);
  assert.equal(main.auto_redirect_to_identity, true);
  assert.equal(main.app_launcher_visible, false);
  const policy = s.db.policies.find((p) => p.name === ONLY_ME);
  assert.deepEqual(policy.include, [{ email: { email: "owner@example.org" } }]);
  assert.equal(policy.session_duration, "720h");
  assert.equal(s.db.policies.find((p) => p.name === OPEN).decision, "bypass");
});

test("a Compose service's domain is protected like an application's", async () => {
  const s = setup();
  const compose = asApp({
    composeId: "c1",
    name: "exchange",
    composeStatus: "done",
    description: "access: protected\nhealth: /up",
    domains: [{ domainId: "d1", host: HOST, https: true, path: "/", domainType: "compose" }],
  });
  await s.run([compose]);
  assert.equal(s.asks(HOST), true);
  assert.equal(s.asks(`${HOST}/up`), false);
});

test("public: only the exempt paths ask, never the health path", async () => {
  const s = setup();
  await s.run([site("access: public\nexempt: /admin\nhealth: /admin/health")]);
  assert.equal(s.asks(HOST), false);
  assert.equal(s.asks(`${HOST}/admin/users`), true);
  assert.equal(s.asks(`${HOST}/admin/health`), false);
  // A health path that is no part of what asks needs nothing.
  const t = setup();
  await t.run([site("access: public\nexempt: /admin\nhealth: /up")]);
  assert.deepEqual(
    t.db.apps.map((x) => x.domain),
    [`${HOST}/admin`],
  );
});

test("the health path is never blocked, not even between two calls", async () => {
  const s = setup();
  s.db.onWrite = () => assert.equal(s.asks(`${HOST}/api/health`), false);
  const health = "\nhealth: /api/health";
  for (const d of [
    "access: protected",
    "access: public\nexempt: /api",
    "access: protected\nexempt: /api",
    "access: public\nexempt: /api/health",
    "access: protected",
  ])
    await s.run([site(d + health)]);
  await s.run([site(health)]);
  await s.run([site(health)], { after: GONE_GRACE_MS });
  assert.deepEqual(s.db.apps, []);
});

test("a health path that can't be opened holds back a new sign-in", async () => {
  let broken = true;
  const s = setup({ fail: (m, p, b) => broken && m === "POST" && b?.domain === `${HOST}/up` });
  const a = site("access: protected\nhealth: /up");
  await s.run([a]);
  assert.deepEqual(s.db.apps, []);
  assert.match(s.log.at(-1), /-> 403; trying again/);
  const calls = s.db.calls.length;
  await s.run([a]); // not before RETRY_MS
  assert.equal(s.db.calls.length, calls);
  await s.run([a], { after: RETRY_MS });
  assert.equal(s.log.filter((l) => l.includes("trying again")).length, 1);
  broken = false;
  await s.run([a], { after: RETRY_MS });
  assert.equal(s.asks(HOST), true);
  assert.equal(s.asks(`${HOST}/up`), false);
  assert.match(s.log.at(-1), /in order again/);
});

test("monitors on the domain are exempt by the path they really check", async () => {
  const monitors = [
    { id: 7, name: "by hand", type: "http", url: `https://${HOST}/status?full=1` },
    { id: 8, name: "elsewhere", type: "http", url: "https://other.example.org/x" },
  ];
  const s = setup({ monitors });
  const a = site("access: protected");
  await s.run([a]);
  assert.equal(s.asks(`${HOST}/status`), false);
  assert.equal(s.asks(HOST), true);
  // Kuma away and the bridge restarted: what it said last still counts.
  s.ctx.kuma.down = true;
  s.ctx.flags = {};
  await s.run([a]);
  assert.equal(s.asks(`${HOST}/status`), false);
  assert.equal(s.asks(HOST), true);
});

test("a monitor on the domain's root is pointed out, and the root stays closed", async () => {
  const s = setup({ monitors: [{ id: 7, name: "root", type: "http", url: `https://${HOST}` }] });
  await s.run([site("access: protected")]);
  assert.equal(s.asks(HOST), true);
  assert.match(s.log.join("\n"), /add "health: \/some\/path"/);
});

test("the bridge's own monitor follows a health: line added later; its old path isn't opened", async () => {
  const monitors = [
    { id: 7, name: "site", type: "http", url: `https://${HOST}/old`, active: true },
  ];
  const s = setup({
    monitors,
    state: { domains: { d1: { appId: "app1", host: HOST, created: true, monitorId: 7 } } },
  });
  await s.run([site("access: protected\nhealth: /up")]);
  assert.equal(monitors[0].url, `https://${HOST}/up`);
  assert.equal(s.asks(`${HOST}/up`), false);
  assert.equal(s.asks(`${HOST}/old`), true);
  await s.run([site("access: protected\nhealth: /up")], { after: RESYNC_MS });
  assert.equal(s.ctx.kuma.edits.length, 1);
});

test("quiet when nothing changed; what was changed at Cloudflare is put right", async () => {
  const s = setup();
  const a = site("access: protected\nexempt: /api");
  await s.run([a]);
  const calls = s.db.calls.length;
  await s.run([a]);
  assert.equal(s.db.calls.length, calls);
  const writes = s.writes().length;
  await s.run([a], { after: RESYNC_MS });
  assert.equal(s.writes().length, writes);
  s.db.apps.find((x) => x.domain === HOST).allowed_idps = [];
  s.db.policies.find((p) => p.name === ONLY_ME).include = [{ everyone: {} }];
  s.db.apps = s.db.apps.filter((x) => x.domain === HOST);
  await s.run([a], { after: RESYNC_MS });
  assert.equal(s.writes().length, writes + 3);
  assert.equal(s.db.policies[0].include[0].email.email, "owner@example.org");
  assert.equal(s.asks(`${HOST}/api`), false);
});

test("a lost state file: everything is found again by its mark, nothing made twice", async () => {
  const s = setup();
  const a = site("access: protected\nhealth: /up");
  await s.run([a]);
  const writes = s.writes().length;
  delete s.state.access;
  s.ctx.flags = {};
  await s.run([a]);
  assert.equal(s.writes().length, writes);
  assert.equal(Object.keys(s.state.access.apps).length, 2);
});

test("protection comes off only after the grace period, and never by a typo or a failed read", async () => {
  const s = setup();
  await s.run([site("access: protected")]);
  await s.run([site("access: protcted")], { after: GONE_GRACE_MS * 3 });
  await s.run([], { after: GONE_GRACE_MS * 3, listed: ["app1"] });
  await s.run([], { after: GONE_GRACE_MS * 3, listed: ["app1"] });
  assert.equal(s.asks(HOST), true);
  await s.run([site("")]);
  assert.equal(s.asks(HOST), true);
  await s.run([site("access: protected")], { after: GONE_GRACE_MS }); // back: counts afresh
  await s.run([site("")], { after: GONE_GRACE_MS });
  assert.equal(s.asks(HOST), true);
  await s.run([site("")], { after: GONE_GRACE_MS });
  assert.deepEqual(s.db.apps, []);
  assert.deepEqual(s.state.access.apps, {});
});

test("an app removed from Dokploy, and a renamed domain", async () => {
  const s = setup();
  await s.run([site("access: protected")]);
  const domains = [{ domainId: "d1", host: "new.example.org", https: true }];
  await s.run([site("access: protected", { domains })]);
  assert.deepEqual(
    s.db.apps.map((x) => x.domain),
    ["new.example.org"],
  );
  await s.run([]);
  await s.run([], { after: GONE_GRACE_MS });
  assert.deepEqual(s.db.apps, []);
});

test("applications and policies the bridge didn't make are never touched", async () => {
  const theirs = {
    id: "other-1",
    name: `${HOST} (other-tool)`,
    domain: HOST,
    policies: [{ id: "other-policy" }],
  };
  const s = setup({ apps: [structuredClone(theirs)] });
  s.db.policies.push({
    id: "other-policy",
    name: "Only me (other-tool)",
    decision: "allow",
    include: [],
  });
  const before = structuredClone(s.db.policies[0]);
  await s.run([site("access: protected\nhealth: /up")]);
  await s.run([site("access: public\nexempt: /x")]);
  await s.run([]);
  await s.run([], { after: GONE_GRACE_MS });
  assert.deepEqual(s.db.apps, [theirs]);
  assert.deepEqual(s.db.policies[0], before);
  assert.ok(!s.writes().some((c) => c.includes("other-")));
  assert.match(s.log.join("\n"), /which the bridge didn't make; leaving it/);
});

test("domains with a path: exempt and health are below it; another domain's root is never opened", async () => {
  const domains = [{ domainId: "d1", host: HOST, https: true, path: "/shop" }];
  const s = setup();
  await s.run([site("access: protected\nexempt: /api\nhealth: /up", { domains })]);
  assert.equal(s.asks(HOST), false);
  assert.equal(s.asks(`${HOST}/shop`), true);
  assert.equal(s.asks(`${HOST}/shop/api`), false);
  assert.equal(s.asks(`${HOST}/shop/up`), false);

  const two = setup();
  await two.run([
    site("access: protected\nexempt: /shop"),
    site("access: protected", {
      applicationId: "app2",
      domains: [{ ...domains[0], domainId: "d2" }],
    }),
  ]);
  assert.equal(two.asks(`${HOST}/shop`), true);
});

test("planDomain: a wildcard in the middle of a path still covers the health path", () => {
  const a = site("access: public\nexempt: /t/*/admin\nhealth: /t/1/admin/up");
  assert.equal(planDomain(a, a.domains[0]).plan.get(`${HOST}/t/1/admin/up`), "open");
});

test("without Cloudflare settings an access: line is pointed out, once", async () => {
  const ctx = ctxWith({ cfg: testConfig() });
  const apps = new Map([["app1", site("access: protected")]]);
  await syncAccess(ctx, apps, new Set(["app1"]));
  await syncAccess(ctx, apps, new Set(["app1"]));
  assert.equal(ctx.log.lines.length, 1);
  assert.match(ctx.log.lines[0], /nothing is protected/);
});

test("the one-time PIN is switched on when the account has none", async () => {
  const s = setup({ otp: false });
  await s.run([site("access: protected")]);
  assert.equal(s.db.identity_providers[0].type, "onetimepin");
  assert.deepEqual(s.db.apps[0].allowed_idps, [s.db.identity_providers[0].id]);
});

test("the settings go together and are checked", () => {
  const errors = (env) => loadConfig({ DOKPLOY_API_KEY: "k", ...env }).errors.join("\n");
  assert.equal(errors(ENV), "");
  assert.match(errors({ CLOUDFLARE_API_TOKEN: "x" }), /go together/);
  assert.match(errors({ ...ENV, CLOUDFLARE_ACCOUNT_ID: "nope" }), /32-character/);
  assert.match(errors({ ...ENV, CLOUDFLARE_ACCESS_EMAILS: "me" }), /email addresses/);
});

test("the Cloudflare client: every page, the token, dry run, errors with a hint", async () => {
  const sent = [];
  let status = 200;
  const fetchImpl = async (url, init) => {
    sent.push([init.method, url, init.headers.authorization]);
    const page = Number(new URL(url).searchParams.get("page"));
    const body = { success: true, result: [{ id: page }], result_info: { total_pages: 2 } };
    return new Response(JSON.stringify(body), { status });
  };
  const log = recordingLog();
  const cf = createCloudflare({ cfg: testConfig(ENV), log, fetchImpl });
  assert.deepEqual(await cf("GET", "apps"), [{ id: 1 }, { id: 2 }]);
  assert.equal(sent[0][2], "Bearer cf-token");
  assert.match(sent[0][1], /\/accounts\/a{32}\/access\/apps\?page=1/);
  status = 403;
  await assert.rejects(
    cf("PUT", "apps/x", {}),
    (e) => e.status === 403 && /CLOUDFLARE_API_TOKEN/.test(e.message),
  );
  sent.length = 0;
  const dry = createCloudflare({ cfg: testConfig({ ...ENV, DRY_RUN: "true" }), log, fetchImpl });
  assert.ok((await dry("POST", "apps", { name: "n" })).id);
  assert.equal(await dry("DELETE", "apps/x"), null);
  assert.equal(sent.length, 0);
});
