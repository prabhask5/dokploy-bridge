// Docker Compose services: what makes their domains different from an application's.
//  - Dokploy routes them with labels it writes into the Compose file, so a new or changed domain
//    works only from the service's next deployment on: the bridge asks for one (NEW_DOMAIN_REDEPLOY)
//  - there is no one Dockerfile to read the port from: it comes from the container of the
//    service the domain points to
// Everything else (settings, monitors, Access) is the applications' code: domains.mjs, access.mjs.

// A Compose service in the shape the code for applications reads.
export const asApp = (c) => ({
  ...c,
  isCompose: true,
  applicationId: c.composeId,
  applicationStatus: c.composeStatus,
});

// Ports web servers usually listen on, the likeliest first. Docker keeps a container's exposed
// ports without their order, so an image that names several says nothing about which is the site.
const WEB_PORTS = [80, 8080, 3000, 8000, 5000, 4000, 8888, 9000];

// The port of a container that a domain should lead to: the one it has if the container exposes
// it, the only one, a usual web port, or the lowest that isn't 443 (Traefik speaks plain HTTP to
// it). `exposed` is Docker's Config.ExposedPorts: { "8080/tcp": {} }.
export function webPort(exposed, current) {
  const ports = Object.keys(exposed || {})
    .filter((p) => !/\/(udp|sctp)$/i.test(p))
    .map((p) => Number.parseInt(p, 10))
    .filter((p) => p > 0)
    .sort((x, y) => x - y);
  if (ports.includes(current)) return current;
  return WEB_PORTS.find((p) => ports.includes(p)) ?? ports.find((p) => p !== 443) ?? ports[0];
}

const labelOf = (config, name) => config?.Config?.Labels?.[name];

// The exposed ports of the container behind a domain, or undefined if there is no such container.
// docker.getConfig is `docker inspect`: it holds the service's environment, so it is never logged.
export async function exposedByContainer({ dk }, a, d) {
  const server = a.serverId ? `&serverId=${encodeURIComponent(a.serverId)}` : "";
  const type = a.composeType === "stack" ? "stack" : "docker-compose";
  const found =
    (await dk(
      "GET",
      `docker.getContainersByAppNameMatch?appName=${encodeURIComponent(a.appName)}&appType=${type}${server}`,
    )) || [];
  // Those with the service's name in theirs first; container_name: can call it anything.
  const named = (c) => String(c.name || "").includes(d.serviceName);
  for (const c of found.filter((x) => x.containerId).sort((x, y) => named(y) - named(x))) {
    const config = await dk(
      "GET",
      `docker.getConfig?containerId=${encodeURIComponent(c.containerId)}${server}`,
    );
    if (
      labelOf(config, "com.docker.compose.service") === d.serviceName ||
      labelOf(config, "com.docker.swarm.service.name") === `${a.appName}_${d.serviceName}`
    )
      return config.Config.ExposedPorts || {};
  }
  return undefined;
}

// The routes of a Compose service's new domains. rec.route: "pending" until a deployment has
// put the domain in place, "asked" once the bridge asked for one, "done" when one has finished.
// rec.seen: the deployments that were there when the domain last changed, which don't count;
// null: to be read from the next answer of Dokploy.
export function startRoute(rec, a, d) {
  rec.route = "pending";
  delete rec.routeTries;
  // One that started after the domain was added has it already (the same clock wrote both).
  rec.seen = d
    ? (a.deployments || [])
        .filter((x) => !(d.createdAt && x.createdAt && x.createdAt >= d.createdAt))
        .map((x) => x.deploymentId)
    : null;
}

// redeploy: whether the bridge may deploy the service itself (domains added since it runs only).
export async function routeDomains(ctx, a, recs, redeploy) {
  const { dk, log, store } = ctx;
  const open = recs.filter((r) => r.route && r.route !== "done");
  for (const rec of open) {
    rec.seen ??= (a.deployments || []).map((x) => x.deploymentId);
    if (
      rec.filled &&
      (a.deployments || []).some((x) => x.status === "done" && !rec.seen.includes(x.deploymentId))
    ) {
      rec.route = "done";
      delete rec.seen;
    }
    store.save();
  }
  const waiting = open.filter((r) => r.route === "pending" && r.origin === "new");
  // One deployment for all of them, when each has its settings.
  if (!waiting.length || recs.some((r) => r.origin === "new" && !r.filled)) return;
  const hosts = waiting.map((r) => r.host).join(", ");
  if (!redeploy) {
    log.once(
      `route-${a.applicationId}-${hosts}`,
      `[${a.name}] ${hosts}: works once you deploy the service again (Dokploy routes Compose services at deploy time)`,
    );
    return;
  }
  // Only a service that runs: a first deploy, one under way, a stopped service and a failed
  // deployment are the owner's, and the next one that succeeds has the domain.
  if (a.applicationStatus !== "done") return;
  try {
    await dk("POST", "compose.redeploy", {
      composeId: a.composeId,
      title: `Domain ${hosts} (dokploy-bridge)`,
    });
    for (const r of waiting) r.route = "asked";
    log.info(`[${a.name}] ${hosts}: deploying the service again, so that the domain works`);
  } catch (e) {
    const tries = (waiting[0].routeTries || 0) + 1;
    for (const r of waiting) {
      r.routeTries = tries;
      if (tries >= 5) r.route = "asked";
    }
    log.info(
      tries >= 5
        ? `[${a.name}] ${hosts}: giving up on deploying the service again (${e.message}); deploy it yourself, and the domain works`
        : `[${a.name}] ${hosts}: ${e.message}`,
    );
  }
  store.save();
}
