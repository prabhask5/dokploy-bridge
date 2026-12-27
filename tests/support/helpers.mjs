// Test doubles: an in-memory store, a recording logger, and scriptable Dokploy/GitHub clients.
import { loadConfig } from "../../src/config.mjs";
import { HttpError } from "../../src/clients.mjs";

export function testConfig(env = {}) {
  const { cfg } = loadConfig({ DOKPLOY_API_KEY: "test", DATA_DIR: "/nonexistent", ...env });
  return cfg;
}

export function memoryStore(initial = {}) {
  const state = { baselined: true, apps: {}, reported: {}, previews: {}, pending: {}, ...initial };
  return { state, save() {} };
}

export function recordingLog() {
  const lines = [];
  const seen = new Set();
  return {
    lines,
    info: (...a) => lines.push(a.join(" ")),
    debug: () => {},
    once: (k, ...a) => {
      if (!seen.has(k)) {
        seen.add(k);
        lines.push(a.join(" "));
      }
    },
  };
}

// A fake GitHub: deployments per repo, check runs, statuses, environments, and a call log.
export function fakeGitHub({ forbid = [] } = {}) {
  let nextId = 100;
  const db = { deployments: [], checks: [], statuses: [], envs: new Set(), calls: [] };
  const deny = (method, path) => forbid.some(([m, re]) => m === method && re.test(path));
  async function gh(_githubId, method, path, body) {
    db.calls.push(`${method} ${path}`);
    if (deny(method, path))
      throw new HttpError(
        `GitHub ${method} ${path} -> 403 Resource not accessible by integration`,
        403,
        { permission: true },
      );
    let m;
    if (method === "POST" && (m = path.match(/^\/repos\/([^/]+\/[^/]+)\/deployments$/))) {
      const d = {
        id: nextId++,
        repo: m[1],
        environment: body.environment,
        ref: body.ref,
        statuses: [],
      };
      db.deployments.push(d);
      db.envs.add(`${m[1]}|${body.environment}`);
      return { id: d.id };
    }
    if (method === "POST" && (m = path.match(/\/deployments\/(\d+)\/statuses$/))) {
      const d = db.deployments.find((x) => x.id === Number(m[1]));
      if (!d) throw new HttpError("404", 404);
      d.statuses.push(body.state);
      return {};
    }
    if (method === "GET" && (m = path.match(/^\/repos\/([^/]+\/[^/]+)\/deployments\?(.*)$/))) {
      const q = new URLSearchParams(m[2]);
      const env = q.get("environment");
      const page = Number(q.get("page") || 1),
        per = Number(q.get("per_page") || 30);
      const all = db.deployments.filter((d) => d.repo === m[1] && (!env || d.environment === env));
      return all
        .slice((page - 1) * per, page * per)
        .map(({ id, environment }) => ({ id, environment }));
    }
    if (method === "GET" && (m = path.match(/\/deployments\/(\d+)$/))) {
      const d = db.deployments.find((x) => x.id === Number(m[1]));
      if (!d) throw new HttpError("404", 404);
      return { id: d.id, environment: d.environment };
    }
    if (method === "DELETE" && (m = path.match(/\/deployments\/(\d+)$/))) {
      db.deployments = db.deployments.filter((x) => x.id !== Number(m[1]));
      return null;
    }
    if (method === "DELETE" && (m = path.match(/^\/repos\/([^/]+\/[^/]+)\/environments\/(.+)$/))) {
      const key = `${m[1]}|${decodeURIComponent(m[2])}`;
      if (!db.envs.delete(key)) throw new HttpError("404", 404);
      return null;
    }
    if (method === "POST" && path.endsWith("/check-runs")) {
      const c = { id: nextId++, ...body };
      db.checks.push(c);
      return { id: c.id };
    }
    if (method === "PATCH" && (m = path.match(/\/check-runs\/(\d+)$/))) {
      const c = db.checks.find((x) => x.id === Number(m[1]));
      Object.assign(c, body);
      return {};
    }
    if (method === "POST" && (m = path.match(/\/statuses\/([0-9a-f]+)$/))) {
      db.statuses.push({ sha: m[1], ...body });
      return {};
    }
    if (method === "GET" && (m = path.match(/\/pulls\/(\d+)$/)))
      return { head: { sha: db.prHeads?.[m[1]] || "f".repeat(40) } };
    if (method === "GET" && path.includes("/commits/"))
      return { sha: db.branchHead || "e".repeat(40) };
    throw new Error(`fake GitHub: unhandled ${method} ${path}`);
  }
  return { gh, db };
}

// A fake Kuma: monitors and notifications, with a log of every call.
export function fakeKuma({ monitors = [] } = {}) {
  const db = {
    monitors: [
      ...monitors,
      ...[1, 3]
        .filter((id) => !monitors.some((m) => m.id === id))
        .map((id) => ({ id, name: `Other ${id}`, url: `https://m${id}.example.org` })),
    ],
    notifications: [
      { id: 1, name: "Email", isDefault: true },
      { id: 2, name: "Pager", isDefault: false },
    ],
    tags: [{ id: 1, name: "other-tool", color: "#4B5563" }],
    calls: [],
    connects: 0,
  };
  let next = 50;
  const find = (id) => db.monitors.find((m) => m.id === id);
  const kuma = {
    async connect() {
      db.connects++;
    },
    close() {},
    monitors: () => db.monitors,
    notifications: () => db.notifications,
    async call(event, ...args) {
      db.calls.push([event, ...args]);
      if (event === "add") {
        const id = next++;
        db.monitors.push({ id, ...args[0] });
        return { ok: true, monitorID: id };
      }
      if (event === "pauseMonitor" || event === "resumeMonitor") {
        const m = db.monitors.find((x) => x.id === args[0]);
        m.active = event === "resumeMonitor";
        return { ok: true };
      }
      if (event === "getTags") return { ok: true, tags: db.tags };
      if (event === "addTag") {
        const tag = { id: db.tags.length + 1, ...args[0] };
        db.tags.push(tag);
        return { ok: true, tag };
      }
      if (event === "addMonitorTag") {
        const [tagId, id, value] = args;
        const { name, color } = db.tags.find((t) => t.id === tagId);
        find(id).tags = [...(find(id).tags || []), { tag_id: tagId, name, color, value }];
        return { ok: true };
      }
      if (event === "getMonitor") return { ok: true, monitor: structuredClone(find(args[0])) };
      if (event === "editMonitor") {
        Object.assign(find(args[0].id), args[0]);
        return { ok: true, monitorID: args[0].id };
      }
      if (event === "deleteMonitor") {
        db.monitors = db.monitors.filter((m) => m.id !== args[0]);
        return { ok: true };
      }
      throw new Error(`fake Kuma: unhandled ${event}`);
    },
  };
  return { kuma, db };
}

export function ctxWith({
  cfg = testConfig(),
  store = memoryStore(),
  gh,
  dk = async () => [],
} = {}) {
  return {
    cfg,
    log: recordingLog(),
    store,
    gh,
    dk,
    flags: { checksUnavailable: false },
    swept: new Set(),
  };
}

export const SHA = "abc1234def5678abc1234def5678abc1234def56";
export const app = (over = {}) => ({
  applicationId: "app1",
  name: "shortless",
  appName: "shortless-x1",
  sourceType: "github",
  githubId: "gh1",
  owner: "me",
  repository: "shortless",
  branch: "main",
  applicationStatus: "done",
  domains: [{ host: "shortless.example.com", https: true, port: 3000 }],
  deployments: [],
  ...over,
});
