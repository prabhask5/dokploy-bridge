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
import { ctxWith, fakeGitHub, memoryStore, recordingLog, testConfig } from "../support/helpers.mjs";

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
