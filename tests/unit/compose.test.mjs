// Compose services: their domains and monitors, on the code applications use. The fake Dokploy
// behaves as v0.32.0 does: domains of a Compose service are applied by a deployment only, a
// deployment takes a while, and docker.getConfig answers with `docker inspect`.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { tick } from "../../src/index.mjs";
import { GONE_GRACE_MS } from "../../src/domains.mjs";
import { webPort } from "../../src/compose.mjs";
import { ctxWith, testConfig, memoryStore, fakeKuma } from "../support/helpers.mjs";

const ENV = {
  KUMA_URL: "http://kuma:3001",
  KUMA_USERNAME: "bridge",
  KUMA_PASSWORD: "secret",
  NEW_DOMAIN_HTTPS: "true",
  NEW_DOMAIN_CERTIFICATE: "none",
  NEW_DOMAIN_PORT_FROM_DOCKERFILE: "true",
};

const GATEWAY = { "8080/tcp": {}, "8081/tcp": {}, "9878/tcp": {} };

// One Compose service "exchange" (services gateway and data), as Dokploy keeps it.
function setup({ env = ENV, compose = {}, first = true, shape = "environments", state = {} } = {}) {
  const c = {
    composeId: "c1",
    name: "exchange",
    appName: "exchange-x1",
    composeType: "docker-compose",
    composeStatus: "done",
    description: "",
    domains: [],
    deployments: [{ deploymentId: "dep0", status: "done", createdAt: "2026-01-01T00:00:00.000Z" }],
    ...compose,
  };
  const world = {
    c,
    list: [c],
    writes: [],
    asked: [],
    containers: { data: { "8081/tcp": {} }, gateway: GATEWAY },
    fail: {},
  };
  let deps = 1;
  // A deployment by the owner or the bridge: starts, and ends when finish() is called.
  world.deploy = () => {
    c.composeStatus = "running";
    c.deployments.unshift({
      deploymentId: `dep${deps++}`,
      status: "running",
      createdAt: "2026-01-03T00:00:00.000Z",
      routed: c.domains.map((d) => `${d.host}:${d.port}:${d.https}`),
    });
  };
  world.finish = (status = "done") => {
    c.composeStatus = status;
    c.deployments[0].status = status;
  };
  const dk = async (method, p, body) => {
    const name = p.split("?")[0];
    const q = new URLSearchParams(p.split("?")[1]);
    if (world.fail[name]) throw new Error(world.fail[name]);
    if (method === "POST") {
      world.writes.push([name, body]);
      if (name === "domain.update") {
        world.beforeUpdate?.(body);
        const d = c.domains.find((x) => x.domainId === body.domainId);
        Object.assign(d, body);
        return d;
      }
      if (name === "compose.redeploy") return world.deploy();
      throw new Error(`fake Dokploy: unhandled ${p}`);
    }
    world.asked.push(name);
    const brief = world.list.map(({ composeId, name: n, composeStatus }) => ({
      composeId,
      name: n,
      composeStatus,
    }));
    if (name === "project.all")
      return shape === "environments"
        ? [{ environments: [{ applications: [], compose: brief }] }]
        : [{ applications: [], compose: brief }];
    if (name === "compose.one") return structuredClone(c);
    if (name === "docker.getContainersByAppNameMatch") {
      assert.equal(q.get("appName"), "exchange-x1");
      assert.equal(q.get("appType"), c.composeType);
      return Object.keys(world.containers).map((s) => ({
        containerId: `id-${s}`,
        name: `exchange-x1-${s}-1`,
        state: "running",
      }));
    }
    if (name === "docker.getConfig") {
      const s = q.get("containerId").slice(3);
      const label =
        c.composeType === "stack"
          ? { "com.docker.swarm.service.name": `exchange-x1_${s}` }
          : { "com.docker.compose.service": s };
      return { Config: { Labels: label, ExposedPorts: world.containers[s] } };
    }
    throw new Error(`fake Dokploy: unhandled ${p}`);
  };
  const { kuma, db } = fakeKuma();
  const heartbeat = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-")), "hb");
  const ctx = ctxWith({
    dk,
    cfg: testConfig({ ...env, HEARTBEAT_FILE: heartbeat }),
    store: memoryStore(state),
  });
  ctx.kuma = kuma;
  let t = 1e12;
  ctx.now = () => t;
  world.pass = async (n = 1) => {
    for (; n > 0; n--) {
      t += GONE_GRACE_MS;
      await tick(ctx);
    }
  };
  const added = (event) => db.calls.filter(([e]) => e === event);
  Object.assign(world, { ctx, db, added, state: ctx.store.state, lines: ctx.log.lines });
  world.did = (name) => world.writes.filter(([n]) => n === name).map(([, b]) => b);
  return first ? world.pass().then(() => world) : Promise.resolve(world);
}

// A domain as Dokploy makes it when only the host is typed and the service picked.
const typed = (over = {}) => ({
  domainId: "d1",
  host: "exchange.example.com",
  serviceName: "gateway",
  https: false,
  port: 3000,
  path: "/",
  certificateType: "none",
  domainType: "compose",
  createdAt: "2026-01-02T00:00:00.000Z",
  ...over,
});

test("only the host is typed: HTTPS, port, one deployment and a monitor follow", async () => {
  const w = await setup();
  w.c.domains = [typed()];
  await w.pass();
  assert.deepEqual(w.did("domain.update"), [
    {
      domainId: "d1",
      host: "exchange.example.com",
      path: "/",
      port: 8080,
      https: true,
      certificateType: "none",
      customCertResolver: "",
    },
  ]);
  await w.pass();
  assert.deepEqual(w.did("compose.redeploy"), [
    { composeId: "c1", title: "Domain exchange.example.com (dokploy-bridge)" },
  ]);
  assert.deepEqual(w.c.deployments[0].routed, ["exchange.example.com:8080:true"]);
  await w.pass(2);
  assert.equal(w.added("add").length, 0, "no monitor before the deployment is done");
  w.finish();
  await w.pass(3);
  assert.equal(w.added("add").length, 1);
  assert.equal(w.added("add")[0][1].url, "https://exchange.example.com");
  assert.equal(w.added("add")[0][1].name, "exchange");
  assert.equal(w.did("compose.redeploy").length, 1, "deployed once");
  assert.equal(w.did("domain.update").length, 1, "set once");
});

test("the first run leaves Compose domains alone, also with state from before Compose support", async () => {
  for (const state of [
    {},
    { domains: { old: { appId: "a", host: "x", origin: "existing" } }, domainsBaselined: true },
  ]) {
    const w = await setup({ compose: { domains: [typed()] }, state });
    await w.pass(3);
    assert.deepEqual(w.writes, []);
    assert.equal(w.state.domains.d1.origin, "existing");
    assert.equal(w.added("add").length, 0);
    // A domain added to it later is new.
    w.c.domains.push(typed({ domainId: "d2", host: "two.example.com" }));
    await w.pass();
    assert.deepEqual(
      w.did("domain.update").map((b) => b.domainId),
      ["d2"],
    );
  }
});

test("a Compose service that failed to load on the first run keeps its domains as they are", async () => {
  const w = await setup({ first: false, compose: { domains: [typed()] } });
  w.fail["compose.one"] = "boom";
  await w.pass(2);
  w.fail = {};
  await w.pass(3);
  assert.equal(w.state.domains.d1.origin, "existing");
  assert.deepEqual(w.writes, []);
});

test("a service made after the first run is new, in the older project shape too", async () => {
  const w = await setup({ first: false, shape: "project", compose: { domains: [typed()] } });
  w.list = [];
  await w.pass();
  w.list = [w.c];
  await w.pass(2);
  assert.equal(w.state.domains.d1.origin, "new");
  assert.equal(w.did("compose.redeploy").length, 1);
});

test("a domain added before the first deploy: HTTPS at once, the port after it, never deployed for the owner", async () => {
  const w = await setup({ compose: { composeStatus: "idle", deployments: [] } });
  w.c.domains = [typed()];
  await w.pass(3);
  assert.equal(w.did("domain.update").length, 1);
  assert.equal(w.did("domain.update")[0].https, true);
  assert.equal(w.did("domain.update")[0].port, 3000);
  assert.ok(!w.asked.includes("docker.getConfig"), "no container to look at yet");
  assert.equal(w.did("compose.redeploy").length, 0);
  w.deploy();
  await w.pass();
  w.finish();
  await w.pass(2);
  assert.equal(w.did("domain.update")[1].port, 8080);
  assert.equal(w.did("compose.redeploy").length, 1, "the port needs one more deployment");
  w.finish();
  await w.pass();
  assert.equal(w.added("add").length, 1);
});

test("what the owner changed while the port was waited for stays", async () => {
  const w = await setup({ compose: { composeStatus: "idle", deployments: [] } });
  w.c.domains = [typed()];
  await w.pass();
  w.c.domains[0].https = false;
  w.deploy();
  w.finish();
  await w.pass();
  assert.equal(w.c.domains[0].port, 8080);
  assert.equal(w.c.domains[0].https, false);
});

test("settings that were right, and a deploy by the owner since, need no other deployment", async () => {
  const w = await setup();
  w.c.domains = [typed({ https: true, port: 8080 })];
  w.deploy(); // before the bridge's next pass
  await w.pass();
  w.finish();
  await w.pass(2);
  assert.deepEqual(w.writes, []);
  assert.equal(w.added("add").length, 1);
});

test("a deployment under way is waited for", async () => {
  const w = await setup();
  w.deploy();
  w.c.deployments[0].createdAt = "2026-01-01T12:00:00.000Z"; // before the domain
  w.c.domains = [typed({ https: true, port: 8080 })];
  await w.pass(2);
  assert.equal(w.did("compose.redeploy").length, 0);
  w.finish();
  await w.pass(2);
  assert.equal(w.did("compose.redeploy").length, 1);
});

test("a stopped service is not started, and its domain works after the owner's next deploy", async () => {
  const w = await setup({ compose: { composeStatus: "idle" } });
  w.c.domains = [typed()];
  await w.pass(4);
  assert.equal(w.did("compose.redeploy").length, 0);
  assert.equal(w.added("add").length, 0);
  w.deploy();
  w.finish();
  await w.pass();
  assert.equal(w.added("add").length, 1);
  assert.equal(w.did("compose.redeploy").length, 0);
});

test("a failed deployment is not repeated; the owner's next good one counts", async () => {
  const w = await setup();
  w.c.domains = [typed()];
  await w.pass(2);
  w.finish("error");
  await w.pass(4);
  assert.equal(w.did("compose.redeploy").length, 1);
  assert.equal(w.added("add").length, 0);
  w.deploy();
  w.finish();
  await w.pass();
  assert.equal(w.added("add").length, 1);
});

test("two domains added together take one deployment", async () => {
  const w = await setup();
  w.c.domains = [typed(), typed({ domainId: "d2", host: "data.example.com", serviceName: "data" })];
  await w.pass(3);
  assert.deepEqual(
    w.did("domain.update").map((b) => b.port),
    [8080, 8081],
  );
  assert.deepEqual(w.c.deployments[0].routed, [
    "exchange.example.com:8080:true",
    "data.example.com:8081:true",
  ]);
  assert.equal(w.did("compose.redeploy").length, 1);
});

test("a deployment that started before the settings were in place doesn't count", async () => {
  const w = await setup();
  w.c.domains = [typed()];
  // The owner presses Deploy between the bridge's reading and its change.
  w.beforeUpdate = () => {
    w.beforeUpdate = null;
    w.deploy();
  };
  await w.pass();
  w.finish();
  await w.pass();
  assert.equal(w.did("compose.redeploy").length, 1);
  assert.deepEqual(w.c.deployments[0].routed, ["exchange.example.com:8080:true"]);
});

test("the deployment waits until every new domain has its settings", async () => {
  const w = await setup();
  w.c.domains = [typed({ https: true, port: 8080 }), typed({ domainId: "d2", host: "two.com" })];
  let refuse = 2;
  w.beforeUpdate = () => {
    if (refuse-- > 0) throw new Error("not now");
  };
  await w.pass(2);
  assert.equal(w.did("compose.redeploy").length, 0);
  await w.pass(2);
  assert.equal(w.did("compose.redeploy").length, 1);
});

test("NEW_DOMAIN_REDEPLOY=false, or no NEW_DOMAIN_* setting at all: never deployed, the monitor waits", async () => {
  const kumaOnly = Object.fromEntries(Object.entries(ENV).filter(([k]) => k.startsWith("KUMA")));
  for (const env of [{ ...ENV, NEW_DOMAIN_REDEPLOY: "false" }, kumaOnly]) {
    const w = await setup({ env });
    w.c.domains = [typed()];
    await w.pass(4);
    assert.equal(w.did("compose.redeploy").length, 0);
    assert.equal(w.added("add").length, 0);
    assert.equal(w.lines.filter((l) => /works once you deploy/.test(l)).length, 1);
    w.deploy();
    w.finish();
    await w.pass();
    assert.equal(w.added("add").length, 1);
  }
});

test("a port that can't be read doesn't hold up HTTPS, and is given up after five tries", async () => {
  const w = await setup();
  w.fail["docker.getContainersByAppNameMatch"] = "403 no";
  w.c.domains = [typed()];
  await w.pass();
  assert.equal(w.c.domains[0].https, true);
  await w.pass(6);
  assert.equal(w.c.domains[0].port, 3000);
  assert.equal(w.did("domain.update").length, 1);
  assert.equal(w.did("compose.redeploy").length, 1);
});

test("no container, or one without a port: the domain's port stays, said once", async () => {
  for (const containers of [{}, { gateway: undefined }]) {
    const w = await setup();
    w.containers = containers;
    w.c.domains = [typed()];
    await w.pass(3);
    assert.equal(w.c.domains[0].port, 3000);
    assert.equal(w.lines.filter((l) => /domain port left at 3000/.test(l)).length, 1);
    assert.equal(w.did("compose.redeploy").length, 1);
  }
});

test("a redeploy Dokploy refuses is tried five times, then left to the owner", async () => {
  const w = await setup();
  w.fail["compose.redeploy"] = "500";
  w.c.domains = [typed()];
  await w.pass(9);
  assert.equal(w.lines.filter((l) => /: 500$/.test(l)).length, 4);
  assert.equal(w.lines.filter((l) => /giving up on deploying/.test(l)).length, 1);
});

test("a stack's container is found by its Swarm name", async () => {
  const w = await setup({ compose: { composeType: "stack" } });
  w.c.domains = [typed()];
  await w.pass();
  assert.equal(w.c.domains[0].port, 8080);
});

// Brings a service to a running domain with a monitor.
async function live(over) {
  const w = await setup(over);
  w.c.domains = [typed()];
  await w.pass(2);
  w.finish();
  await w.pass();
  assert.equal(w.added("add").length, 1);
  return w;
}

test("the description's markers work as on an application", async () => {
  const w = await live({
    compose: { description: "monitor: Exchange\nhealth: /api/v1/status\nkeyword: ok" },
  });
  const m = w.added("add")[0][1];
  assert.deepEqual(
    [m.name, m.url, m.type, m.keyword],
    ["Exchange", "https://exchange.example.com/api/v1/status", "keyword", "ok"],
  );
});

test("stopping pauses the monitor, running resumes it, removing the domain or service deletes it", async () => {
  const w = await live();
  w.c.composeStatus = "idle";
  await w.pass();
  assert.equal(w.added("pauseMonitor").length, 1);
  w.c.composeStatus = "done";
  await w.pass();
  assert.equal(w.added("resumeMonitor").length, 1);
  w.fail["compose.one"] = "boom"; // a failed read is not a removal
  await w.pass(3);
  assert.equal(w.added("deleteMonitor").length, 0);
  w.fail = {};
  w.list = [];
  await w.pass(2);
  assert.equal(w.added("deleteMonitor").length, 1);
  assert.equal(w.state.domains.d1, undefined);
});

test("a renamed domain is deployed again, then gets the new name's monitor", async () => {
  const w = await live();
  w.c.domains[0].host = "market.example.com";
  await w.pass();
  assert.equal(w.added("deleteMonitor").length, 1);
  assert.equal(w.did("compose.redeploy").length, 2);
  assert.equal(w.added("add").length, 1);
  w.finish();
  await w.pass();
  assert.equal(w.added("add")[1][1].url, "https://market.example.com");
});

test("an ignored service, by name or description, is left alone", async () => {
  for (const over of [
    { env: { ...ENV, IGNORE_APPS: "exchange" } },
    { compose: { description: "dokploy-bridge: off" } },
  ]) {
    const w = await setup(over);
    w.c.domains = [typed()];
    await w.pass(3);
    assert.deepEqual(w.writes, []);
    assert.equal(w.added("add").length, 0);
  }
});

test("without a domain feature Compose services aren't even read", async () => {
  const w = await setup({ env: {} });
  await w.pass();
  assert.ok(!w.asked.includes("compose.one"));
});

test("webPort: the domain's own, the only one, a usual one, the lowest", () => {
  const ex = (...ports) => Object.fromEntries(ports.map((p) => [p, {}]));
  assert.equal(webPort(ex("3000/tcp", "8080/tcp"), 3000), 3000);
  assert.equal(webPort(ex("2368/tcp"), 3000), 2368);
  assert.equal(webPort(GATEWAY, 3000), 8080);
  assert.equal(webPort(ex("443/tcp", "80/tcp"), 3000), 80);
  assert.equal(webPort(ex("443/tcp", "7000/tcp", "9999/tcp"), 3000), 7000);
  assert.equal(webPort(ex("53/udp", "5380/tcp"), 3000), 5380);
  assert.equal(webPort(ex("443/tcp"), 3000), 443);
  assert.equal(webPort(ex("11811/udp"), 3000), undefined);
  assert.equal(webPort(undefined, 3000), undefined);
});
