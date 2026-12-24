// A minimal Uptime Kuma client, for 1.23 and 2.x. Kuma has no REST API for monitors or status
// pages; its own UI does everything over Socket.IO, so this speaks just enough of that protocol
// (Engine.IO v4 frames over a WebSocket) to log in, add, change, tag, pause and delete monitors.
//
// Frames: "0{…}" open, "40" connect, "2"/"3" ping/pong, "42[event, …]" event,
// "42<id>[event, …]" event expecting an ack, "43<id>[result]" the ack.
// Reads (getTags, getMonitor) go through even in DRY_RUN; writes are only logged.

const WRITES = new Set([
  "add",
  "editMonitor",
  "deleteMonitor",
  "pauseMonitor",
  "resumeMonitor",
  "addTag",
  "addMonitorTag",
]);

// What a dry run's log line names: the monitor or tag, by name or id.
const subject = (event, args) => {
  if (event === "add" || event === "addTag") return args[0]?.name;
  if (event === "editMonitor") return `#${args[0]?.id} ${args[0]?.name}`;
  if (event === "addMonitorTag") return `tag #${args[0]} on monitor #${args[1]}`;
  return args[0] ?? "";
};

export function createKuma({ cfg, log, WebSocketImpl = globalThis.WebSocket }) {
  const base = cfg.kuma.url;
  let ws = null;
  let nextId = 0;
  let fakeId = 0;
  const acks = new Map();
  const events = new Map(); // latest payload of each server-pushed event
  const waiters = [];

  const onEvent = (name, payload) => {
    events.set(name, payload);
    for (const w of waiters.splice(0)) {
      if (w.name === name && w.wanted(payload)) w.resolve(payload);
      else waiters.push(w);
    }
  };
  const waitFor = (name, wanted = () => true, ms = 10000) =>
    events.has(name) && wanted(events.get(name))
      ? Promise.resolve(events.get(name))
      : new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`Kuma did not send ${name}`)), ms);
          waiters.push({ name, wanted, resolve: (v) => (clearTimeout(t), resolve(v)) });
        });

  // Kuma tells its version in the `info` it sends after the login.
  const major = () => parseInt(events.get("info")?.version, 10);
  // Kuma 2 refuses a new monitor without `conditions`; 1.23 refuses one with it.
  const forVersion = (monitor) => (major() >= 2 ? { conditions: [], ...monitor } : monitor);

  function onMessage(sock, raw) {
    const data = String(raw);
    if (data === "2") return sock.send("3");
    if (data.startsWith("0")) return sock.send("40");
    if (data.startsWith("40")) return onEvent("_connected", true);
    const m = /^4([23])(\d*)(\[.*)$/s.exec(data);
    if (!m) return;
    const [, kind, id, json] = m;
    let arr;
    try {
      arr = JSON.parse(json);
    } catch {
      return; // a frame we can't read is dropped; its call, if any, times out
    }
    if (kind === "3") {
      const a = acks.get(Number(id));
      if (a) {
        acks.delete(Number(id));
        a.resolve(arr[0]);
      }
    } else onEvent(arr[0], arr[1]);
  }

  function emit(event, ...args) {
    if (cfg.dryRun && WRITES.has(event)) {
      log.info(`[dry-run] Kuma ${event} ${subject(event, args)}`);
      if (event === "add") return Promise.resolve({ ok: true, monitorID: --fakeId });
      if (event === "addTag")
        return Promise.resolve({ ok: true, tag: { id: --fakeId, ...args[0] } });
      return Promise.resolve({ ok: true });
    }
    if (!ws) return Promise.resolve({ ok: false, msg: "not connected" });
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        acks.delete(id);
        reject(new Error(`Kuma ${event}: no answer`));
      }, 20000);
      acks.set(id, { resolve: (v) => (clearTimeout(t), resolve(v)) });
      ws.send(`42${id}${JSON.stringify([event, ...args])}`);
    });
  }

  async function call(event, ...args) {
    if (event === "add") args[0] = forVersion(args[0]);
    const res = await emit(event, ...args);
    if (res && res.ok === false) throw new Error(`Kuma ${event}: ${res.msg || "failed"}`);
    return res;
  }

  async function connect() {
    if (ws) return;
    const url = `${base.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`;
    const sock = (ws = new WebSocketImpl(url));
    sock.onmessage = (e) => onMessage(sock, e.data);
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      events.clear();
      for (const a of acks.values()) a.resolve({ ok: false, msg: "connection closed" });
      acks.clear();
    };
    try {
      await new Promise((resolve, reject) => {
        sock.onerror = () => reject(new Error(`cannot reach Uptime Kuma at ${base}`));
        waitFor("_connected").then(resolve, reject);
      });
      // Kuma 2 listens for the login only once it has sent its first `info`, for which it may have
      // to read its database; a login sent before that is lost, without an answer.
      await waitFor("info");
      const res = await emit("login", {
        username: cfg.kuma.username,
        password: cfg.kuma.password,
        token: "",
      });
      if (res?.tokenRequired) throw new Error("the Kuma user has 2FA on: use a user without 2FA");
      if (!res?.ok) throw new Error(`Kuma login failed: ${res?.msg || "unknown error"}`);
      await Promise.all([
        waitFor("monitorList"),
        waitFor("notificationList"),
        waitFor("info", (info) => Boolean(info?.version)),
      ]);
    } catch (e) {
      close();
      throw e;
    }
  }

  function close() {
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    ws = null;
    events.clear();
  }

  return {
    connect,
    close,
    call,
    monitors: () => Object.values(events.get("monitorList") || {}),
    notifications: () => Object.values(events.get("notificationList") || {}),
  };
}
