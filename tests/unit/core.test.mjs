// The plumbing every feature stands on: state file, logger, HTTP clients, the main loop's listing of
// apps, and the container health check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore } from "../../src/store.mjs";
import { createLog } from "../../src/log.mjs";
import { createDokploy, createGitHub, HttpError } from "../../src/clients.mjs";
import { tick } from "../../src/index.mjs";
import {
  app,
  ctxWith,
  fakeGitHub,
  memoryStore,
  recordingLog,
  testConfig,
} from "../support/helpers.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));

// ---------------------------------------------------------------- store

test("store: a missing file starts empty, and save() writes it atomically", () => {
  const file = path.join(tmp(), "nested", "state.json");
  const { state, save } = createStore(file);
  assert.deepEqual(state, { baselined: false, apps: {}, reported: {}, previews: {}, pending: {} });
  state.baselined = true;
  save();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).baselined, true);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test("store: an existing file keeps its fields and gains the ones it lacks", () => {
  const file = path.join(tmp(), "state.json");
  fs.writeFileSync(file, JSON.stringify({ baselined: true, domains: { d1: { host: "x" } } }));
  const { state } = createStore(file);
  assert.equal(state.baselined, true);
  assert.deepEqual(state.domains, { d1: { host: "x" } });
  assert.deepEqual(state.pending, {});
});

test("store: a damaged file is an error, never silently replaced", () => {
  const file = path.join(tmp(), "state.json");
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => createStore(file), /cannot read state file/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("store: a damaged file falls back to the copy from the write before, and is kept", () => {
  const dir = tmp();
  const file = path.join(dir, "state.json");
  const first = createStore(file);
  first.state.baselined = true;
  first.save(); // no .bak yet: nothing was there before
  first.state.reported.d1 = { status: "done" };
  first.save(); // .bak holds the first write
  fs.writeFileSync(file, "{ cut short");
  const log = recordingLog();
  const { state, save } = createStore(file, { log });
  assert.equal(state.baselined, true);
  assert.deepEqual(state.reported, {}, "the write before, not the damaged one");
  assert.match(log.lines[0], /could not be read .*using .*state\.json\.bak/);
  const damaged = fs.readdirSync(dir).filter((f) => f.startsWith("state.json.damaged-"));
  assert.equal(damaged.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, damaged[0]), "utf8"), "{ cut short");
  // the next write keeps a good .bak, never the damaged file
  save();
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")).baselined, true);
});

test("store: a file that is JSON but not an object counts as damaged", () => {
  const file = path.join(tmp(), "state.json");
  fs.writeFileSync(file, "[]");
  assert.throws(() => createStore(file), /cannot read state file.*not a JSON object/);
});

// ---------------------------------------------------------------- log

test("log: timestamped lines, debug only when asked, once() only once", () => {
  const out = [];
  const log = createLog({ out: (...a) => out.push(a) });
  log.info("hello");
  log.debug("hidden");
  log.once("k", "first");
  log.once("k", "second");
  assert.equal(out.length, 2);
  assert.match(out[0][0], /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(
    out.map((a) => a.slice(1).join(" ")),
    ["hello", "first"],
  );
  const dbg = [];
  createLog({ debug: true, out: (...a) => dbg.push(a) }).debug("shown");
  assert.deepEqual(dbg[0].slice(1), ["[debug]", "shown"]);
});

// ---------------------------------------------------------------- Dokploy client

const response = (status, body) => ({
  ok: status < 400,
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
  json: async () => body,
});

test("dokploy: sends the API key and parses JSON", async () => {
  const calls = [];
  const dk = createDokploy({
    cfg: testConfig({ DOKPLOY_API_KEY: "k1" }),
    log: recordingLog(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(200, [{ id: 1 }]);
    },
  });
  assert.deepEqual(await dk("GET", "project.all"), [{ id: 1 }]);
  assert.equal(calls[0].url, "http://dokploy:3000/api/project.all");
  assert.equal(calls[0].init.headers["x-api-key"], "k1");
});

test("dokploy: an empty body is null, a 401 names the API key, the status is kept", async () => {
  const cfg = testConfig();
  const empty = createDokploy({ cfg, log: recordingLog(), fetchImpl: async () => response(200) });
  assert.equal(await empty("GET", "x"), null);
  const denied = createDokploy({
    cfg,
    log: recordingLog(),
    fetchImpl: async () => response(401, { message: "no" }),
  });
  await assert.rejects(denied("GET", "project.all"), (e) => {
    assert.ok(e instanceof HttpError);
    assert.equal(e.status, 401);
    assert.match(e.message, /is DOKPLOY_API_KEY valid/);
    return true;
  });
});

test("dokploy: an unreachable server says which network to join", async () => {
  const dk = createDokploy({
    cfg: testConfig(),
    log: recordingLog(),
    sleep: async () => {},
    fetchImpl: async () => {
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    },
  });
  await assert.rejects(dk("GET", "project.all"), /ENOTFOUND.*same Docker network/);
});

test("dokploy: DRY_RUN sends reads but only logs writes", async () => {
  const log = recordingLog();
  let sent = 0;
  const dk = createDokploy({
    cfg: testConfig({ DRY_RUN: "true" }),
    log,
    fetchImpl: async () => (sent++, response(200, [])),
  });
  assert.deepEqual(await dk("GET", "project.all"), []);
  assert.equal(await dk("POST", "application.update", { applicationId: "a" }), null);
  assert.equal(sent, 1);
  assert.match(log.lines[0], /\[dry-run\] Dokploy POST application\.update/);
});

const noSleep = async () => {};

test("dokploy: a read is retried on 502/503/504 and on no answer, then given up", async () => {
  let n = 0;
  const flaky = createDokploy({
    cfg: testConfig(),
    log: recordingLog(),
    sleep: noSleep,
    fetchImpl: async () => (++n === 1 ? response(503, "busy") : response(200, [1])),
  });
  assert.deepEqual(await flaky("GET", "project.all"), [1]);
  assert.equal(n, 2);
  let tries = 0;
  const down = createDokploy({
    cfg: testConfig(),
    log: recordingLog(),
    sleep: noSleep,
    fetchImpl: async () => {
      tries++;
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    },
  });
  await assert.rejects(down("GET", "project.all"), /ECONNREFUSED/);
  assert.equal(tries, 3, "once and two retries");
});

test("dokploy: a write is never repeated, and an answer that isn't JSON says so", async () => {
  let tries = 0;
  const dk = createDokploy({
    cfg: testConfig(),
    log: recordingLog(),
    sleep: noSleep,
    fetchImpl: async () => (tries++, response(503, "busy")),
  });
  await assert.rejects(dk("POST", "domain.update", {}), (e) => e.status === 503);
  assert.equal(tries, 1);
  const html = createDokploy({
    cfg: testConfig(),
    log: recordingLog(),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "<html>proxy</html>" }),
  });
  await assert.rejects(html("GET", "project.all"), /not JSON.*DOKPLOY_URL/);
});

// ---------------------------------------------------------------- GitHub client

function githubSetup({ githubUrl, env = {} } = {}) {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const provider = {
    githubAppId: 9,
    githubInstallationId: 3,
    githubPrivateKey: privateKey.export({ type: "pkcs1", format: "pem" }),
    ...(githubUrl ? { githubUrl } : {}),
  };
  const calls = [];
  let providerReads = 0;
  const dk = async () => (providerReads++, provider);
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/access_tokens")) return response(201, { token: "inst-token" });
    return response(200, { ok: true });
  };
  const gh = createGitHub({ cfg: testConfig(env), log: recordingLog(), dk, fetchImpl });
  return { gh, calls, reads: () => providerReads };
}

test("github: api.github.com for github.com, one installation token for many calls", async () => {
  const { gh, calls, reads } = githubSetup({ githubUrl: "https://github.com" });
  await gh("g1", "GET", "/repos/me/web/pulls/1");
  await gh("g1", "GET", "/repos/me/web/pulls/2");
  assert.equal(reads(), 1);
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      "https://api.github.com/app/installations/3/access_tokens",
      "https://api.github.com/repos/me/web/pulls/1",
      "https://api.github.com/repos/me/web/pulls/2",
    ],
  );
  assert.equal(calls[1].init.headers.authorization, "Bearer inst-token");
  const jwt = calls[0].init.headers.authorization.replace("Bearer ", "").split(".");
  const claims = JSON.parse(Buffer.from(jwt[1], "base64url"));
  assert.equal(claims.iss, "9");
  assert.ok(claims.exp - claims.iat <= 600, "GitHub refuses app JWTs valid for over 10 minutes");
});

test("github: GitHub Enterprise Server uses <url>/api/v3; GITHUB_API_URL wins", async () => {
  const ghes = githubSetup({ githubUrl: "https://git.example.com/" });
  await ghes.gh("g1", "GET", "/x");
  assert.equal(ghes.calls[1].url, "https://git.example.com/api/v3/x");
  const forced = githubSetup({
    githubUrl: "https://git.example.com",
    env: { GITHUB_API_URL: "https://proxy.example.com/gh/" },
  });
  await forced.gh("g1", "GET", "/x");
  assert.equal(forced.calls[1].url, "https://proxy.example.com/gh/x");
});

test("github: without the private key (not an owner or admin key) the error says so", async () => {
  const gh = createGitHub({
    cfg: testConfig(),
    log: recordingLog(),
    dk: async () => ({ githubAppId: 1 }),
    fetchImpl: async () => assert.fail("must not call GitHub"),
  });
  await assert.rejects(gh("g1", "GET", "/x"), /owner or admin/);
});

test("github: a missing permission is a 403 HttpError with a pointer to the README", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const gh = createGitHub({
    cfg: testConfig(),
    log: recordingLog(),
    dk: async () => ({
      githubAppId: 1,
      githubInstallationId: 2,
      githubPrivateKey: privateKey.export({ type: "pkcs1", format: "pem" }),
    }),
    fetchImpl: async (url) =>
      url.endsWith("/access_tokens")
        ? response(201, { token: "t" })
        : response(403, { message: "Resource not accessible by integration" }),
  });
  await assert.rejects(gh("g1", "POST", "/repos/me/web/check-runs", {}), (e) => {
    assert.equal(e.status, 403);
    assert.match(e.message, /missing a permission/);
    return true;
  });
});

// A GitHub client whose API answers come from answer(url, init, n), n counting API calls.
function scriptedGitHub(answer, { now } = {}) {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const log = recordingLog();
  const tokens = [];
  let n = 0;
  let providerReads = 0;
  const gh = createGitHub({
    cfg: testConfig(),
    log,
    sleep: async () => {},
    ...(now ? { now } : {}),
    dk: async () => (
      providerReads++,
      {
        githubAppId: 1,
        githubInstallationId: 2,
        githubPrivateKey: privateKey.export({ type: "pkcs1", format: "pem" }),
      }
    ),
    fetchImpl: async (url, init) => {
      if (url.endsWith("/access_tokens")) {
        tokens.push(`t${tokens.length + 1}`);
        return response(201, { token: tokens.at(-1) });
      }
      return answer(url, init, ++n);
    },
  });
  return { gh, log, tokens, calls: () => n, providerReads: () => providerReads };
}

const withHeaders = (res, headers) => ({ ...res, headers: new Headers(headers) });

test("github: a rate limit is not a missing permission, and pauses GitHub calls until it ends", async () => {
  let t = 1e12;
  const { gh, log, calls } = scriptedGitHub(
    () =>
      withHeaders(response(403, { message: "API rate limit exceeded" }), {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(t / 1000 + 120),
      }),
    { now: () => t },
  );
  await assert.rejects(gh("g1", "POST", "/repos/me/web/check-runs", {}), (e) => {
    assert.equal(e.status, 403);
    assert.equal(e.rateLimited, true);
    assert.equal(e.permission, undefined);
    return true;
  });
  assert.match(log.lines.join("\n"), /rate limit reached; no GitHub calls until/);
  // Until the reset nothing is sent at all.
  await assert.rejects(gh("g1", "GET", "/x"), (e) => e.rateLimited === true);
  assert.equal(calls(), 1);
  t += 121000;
  await assert.rejects(gh("g1", "GET", "/x"));
  assert.equal(calls(), 2, "sent again once the limit has passed");
});

test("github: a 429 with Retry-After pauses for that long", async () => {
  let t = 1e12;
  const { gh } = scriptedGitHub(() => withHeaders(response(429, {}), { "retry-after": "30" }), {
    now: () => t,
  });
  await assert.rejects(gh("g1", "GET", "/x"), (e) => e.retryAt === t + 30000);
});

test("github: a token GitHub refuses (401) is replaced once, with the App read again", async () => {
  const { gh, tokens, providerReads } = scriptedGitHub((url, init, n) =>
    n === 1
      ? response(401, { message: "Bad credentials" })
      : response(200, { auth: init.headers.authorization }),
  );
  assert.deepEqual(await gh("g1", "GET", "/x"), { auth: "Bearer t2" });
  assert.deepEqual(tokens, ["t1", "t2"]);
  assert.equal(providerReads(), 2);
});

test("github: reads and updates are retried on 502; a POST that creates is not", async () => {
  const patch = scriptedGitHub((url, init, n) =>
    n < 3 ? response(502, "bad gateway") : response(200, { ok: 1 }),
  );
  assert.deepEqual(await patch.gh("g1", "PATCH", "/repos/me/web/check-runs/5", {}), { ok: 1 });
  assert.equal(patch.calls(), 3);
  const create = scriptedGitHub(() => response(502, "bad gateway"));
  await assert.rejects(
    create.gh("g1", "POST", "/repos/me/web/check-runs", {}),
    (e) => e.status === 502,
  );
  assert.equal(
    create.calls(),
    1,
    "it may have been made: the next pass finds out from the records",
  );
});

test("github: a missing permission is marked as one", async () => {
  const { gh } = scriptedGitHub(() =>
    response(403, { message: "Resource not accessible by integration" }),
  );
  await assert.rejects(
    gh("g1", "POST", "/repos/me/web/check-runs", {}),
    (e) => e.permission === true,
  );
});

test("github: DRY_RUN gives writes fake negative ids and never asks for a token", async () => {
  const gh = createGitHub({
    cfg: testConfig({ DRY_RUN: "true" }),
    log: recordingLog(),
    dk: async () => assert.fail("no token needed"),
    fetchImpl: async () => assert.fail("nothing sent"),
  });
  assert.deepEqual(await gh("g1", "POST", "/repos/me/web/deployments", {}), { id: -1 });
  assert.deepEqual(await gh("g1", "POST", "/repos/me/web/check-runs", {}), { id: -2 });
  assert.equal(await gh("g1", "DELETE", "/repos/me/web/deployments/5"), null);
});

// ---------------------------------------------------------------- tick: listing apps

function dokployWith(projects, apps, { fail = [] } = {}) {
  const reads = [];
  const dk = async (method, p) => {
    if (p === "project.all") return projects;
    const id = /applicationId=([^&]+)/.exec(p)?.[1];
    if (p.startsWith("application.one")) {
      reads.push(id);
      if (fail.includes(id)) throw new Error(`boom ${id}`);
      return apps[id];
    }
    if (p.startsWith("previewDeployment.all")) return [];
    throw new Error(`unexpected ${method} ${p}`);
  };
  return { dk, reads };
}

function tickCtx(dk, env = {}) {
  const dir = tmp();
  const ctx = ctxWith({
    cfg: testConfig({ HEARTBEAT_FILE: path.join(dir, "hb"), ...env }),
    store: memoryStore({ baselined: false }),
    gh: fakeGitHub().gh,
    dk,
  });
  return { ctx, heartbeat: path.join(dir, "hb") };
}

const brief = (id, extra = {}) => ({ applicationId: id, name: id, appName: `${id}-x`, ...extra });

test("tick: reads apps from both Dokploy shapes, once each", async () => {
  const projects = [
    { applications: [brief("old")] },
    { environments: [{ applications: [brief("new"), brief("old")] }, {}] },
  ];
  const apps = { old: brief("old"), new: brief("new") };
  const { dk, reads } = dokployWith(projects, apps);
  const { ctx, heartbeat } = tickCtx(dk);
  await tick(ctx);
  assert.deepEqual(reads.sort(), ["new", "old"]);
  assert.equal(ctx.store.state.baselined, true);
  assert.deepEqual(Object.keys(ctx.store.state.apps).sort(), ["new", "old"]);
  assert.equal(ctx.store.state.apps.old.baseline, true);
  assert.ok(Math.abs(Date.now() - Number(fs.readFileSync(heartbeat, "utf8"))) < 5000);
});

test("tick: ignored apps are not read; an app that fails doesn't stop the others", async () => {
  const projects = [
    {
      environments: [
        {
          applications: [
            brief("skip", { description: "dokploy-bridge: off" }),
            brief("listed"),
            brief("broken"),
            brief("fine"),
          ],
        },
      ],
    },
  ];
  const apps = { listed: brief("listed"), fine: brief("fine") };
  const { dk, reads } = dokployWith(projects, apps, { fail: ["broken"] });
  const { ctx } = tickCtx(dk, { IGNORE_APPS: "listed" });
  await tick(ctx);
  assert.deepEqual(reads, ["broken", "fine"]);
  assert.ok(ctx.log.lines.some((l) => /\[broken\] boom broken/.test(l)));
  assert.equal(ctx.store.state.baselined, true);
});

test("tick: apps first seen after the baseline are new apps; earlier ones never are", async () => {
  let projects = [{ environments: [{ applications: [brief("a")] }] }];
  const apps = { a: brief("a"), b: brief("b") };
  const dk = async (m, p) =>
    p === "project.all" ? projects : dokployWith(projects, apps).dk(m, p);
  const { ctx } = tickCtx(dk);
  await tick(ctx);
  projects = [{ environments: [{ applications: [brief("a"), brief("b")] }] }];
  await tick(ctx);
  const { a, b } = ctx.store.state.apps;
  assert.equal(a.baseline, true);
  assert.deepEqual(a.newApp, { rollback: "n/a", previews: "n/a", build: "n/a" });
  assert.equal(b.baseline, false);
  // nothing configured for new apps, so the pending parts are settled without a write
  assert.deepEqual(b.newApp, { rollback: "done", previews: "pending", build: "done" });
});

test("tick: Dokploy being down fails the tick and leaves no fresh heartbeat", async () => {
  const { ctx, heartbeat } = tickCtx(async () => {
    throw new Error("cannot reach Dokploy");
  });
  await assert.rejects(tick(ctx), /cannot reach Dokploy/);
  assert.equal(fs.existsSync(heartbeat), false);
});

test("tick: an answer from Dokploy that is not a list of projects fails the pass", async () => {
  const { ctx, heartbeat } = tickCtx(async () => ({ error: "maintenance" }));
  await assert.rejects(tick(ctx), /not a list of projects/);
  assert.equal(fs.existsSync(heartbeat), false);
});

// ---------------------------------------------------------------- tick: Dokploy outage

test("outage: open checks close as 'not known' after 10 minutes, and get their result after", async () => {
  const SHA = "a".repeat(40);
  const { gh, db } = fakeGitHub();
  let up = true;
  let deps = [{ deploymentId: "dep1", status: "running", description: `Commit: ${SHA}` }];
  const pend = { status: "running", repo: "me/web", sha: "b".repeat(40) };
  const projects = () => [{ environments: [{ applications: [brief("web")] }] }];
  const dk = async (m, p) => {
    if (!up) throw new Error("cannot reach Dokploy at http://dokploy:3000 (ECONNREFUSED)");
    if (p === "project.all") return projects();
    if (p.startsWith("application.one"))
      return app({
        applicationId: "web",
        name: "web",
        applicationStatus: "done",
        deployments: deps,
      });
    if (p.startsWith("previewDeployment.all")) return [];
    throw new Error(`unexpected ${m} ${p}`);
  };
  const dir = tmp();
  const ctx = ctxWith({
    cfg: testConfig({ HEARTBEAT_FILE: path.join(dir, "hb") }),
    // an app the bridge already knows, so no new-app settings are applied
    store: memoryStore({ apps: { web: { baseline: true } } }),
    gh,
    dk,
  });
  let t = 1e12;
  ctx.now = () => t;
  await tick(ctx); // the running deployment gets an in-progress check
  assert.equal(db.checks.length, 1);
  assert.equal(db.checks[0].status, "in_progress");
  // A check posted while building with no record yet, also open.
  ctx.store.state.pending["web|prod"] = {
    ...pend,
    githubId: "g",
    gh: undefined,
    check: undefined,
    checkName: "Dokploy",
    environment: "Production",
    statusPosted: true,
  };

  up = false;
  await assert.rejects(tick(ctx));
  assert.equal(ctx.store.state.dokployDownSince, t);
  assert.equal(db.checks[0].status, "in_progress", "nothing closed yet");
  t += 9 * 60000;
  await assert.rejects(tick(ctx));
  assert.equal(db.checks[0].status, "in_progress");
  t += 2 * 60000;
  await assert.rejects(tick(ctx));
  assert.equal(db.checks[0].status, "completed");
  assert.equal(db.checks[0].conclusion, "neutral");
  assert.equal(ctx.store.state.reported.dep1.outage, true);
  assert.deepEqual(ctx.store.state.pending, {});
  assert.ok(
    db.statuses.some((x) => x.state === "error" && /stopped answering/.test(x.description)),
  );
  assert.match(
    ctx.log.lines.join("\n"),
    /has not answered for 11 minutes: 2 open check\(s\) closed/,
  );
  // A further failing pass changes nothing more.
  const calls = db.calls.length;
  await assert.rejects(tick(ctx));
  assert.equal(db.calls.length, calls);

  // Back, and the build had succeeded: its result comes in a new check.
  up = true;
  deps = [{ ...deps[0], status: "done" }];
  t += 60000;
  await tick(ctx);
  assert.equal(ctx.store.state.dokployDownSince, undefined);
  assert.match(ctx.log.lines.join("\n"), /Dokploy answers again, after 12 minutes/);
  assert.equal(db.checks.length, 2);
  assert.equal(db.checks[1].conclusion, "success");
  assert.equal(ctx.store.state.reported.dep1.outage, undefined);
});

test("outage: a build still running when Dokploy is back gets a new in-progress check", async () => {
  const SHA = "c".repeat(40);
  const { gh, db } = fakeGitHub();
  const deps = [{ deploymentId: "dep1", status: "running", description: `Commit: ${SHA}` }];
  let up = true;
  const dk = async (m, p) => {
    if (!up) throw new Error("down");
    if (p === "project.all") return [{ applications: [brief("web")] }];
    if (p.startsWith("application.one"))
      return app({
        applicationId: "web",
        name: "web",
        applicationStatus: "done",
        deployments: deps,
      });
    return [];
  };
  const ctx = ctxWith({
    cfg: testConfig({ HEARTBEAT_FILE: path.join(tmp(), "hb") }),
    // an app the bridge already knows, so no new-app settings are applied
    store: memoryStore({ apps: { web: { baseline: true } } }),
    gh,
    dk,
  });
  let t = 1e12;
  ctx.now = () => t;
  await tick(ctx);
  up = false;
  await assert.rejects(tick(ctx));
  t += 10 * 60000;
  await assert.rejects(tick(ctx));
  assert.equal(db.checks[0].conclusion, "neutral");
  up = true;
  await tick(ctx);
  assert.equal(db.checks.length, 2);
  assert.equal(db.checks[1].status, "in_progress");
});

// ---------------------------------------------------------------- health check

const healthcheck = new URL("../../src/healthcheck.mjs", import.meta.url).pathname;
function health(env) {
  try {
    execFileSync(process.execPath, [healthcheck], { env, stdio: "pipe" });
    return { ok: true };
  } catch (e) {
    return { ok: false, err: String(e.stderr) };
  }
}

test("healthcheck: healthy after a recent pass, unhealthy when stale or never run", () => {
  const hb = path.join(tmp(), "hb");
  assert.match(health({ HEARTBEAT_FILE: hb }).err, /no heartbeat yet/);
  fs.writeFileSync(hb, String(Date.now() - 10000));
  assert.deepEqual(health({ HEARTBEAT_FILE: hb }), { ok: true });
  fs.writeFileSync(hb, String(Date.now() - 4 * 60000));
  assert.match(health({ HEARTBEAT_FILE: hb }).err, /last successful pass 24\ds ago/);
  // a slow poll interval stretches the allowance to three intervals
  assert.deepEqual(health({ HEARTBEAT_FILE: hb, POLL_SECONDS: "120" }), { ok: true });
});
