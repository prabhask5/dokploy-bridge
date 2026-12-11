import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.mjs";

test("defaults", () => {
  const { cfg, errors } = loadConfig({ DOKPLOY_API_KEY: "k" });
  assert.deepEqual(errors, []);
  assert.equal(cfg.dokployUrl, "http://dokploy:3000");
  assert.equal(cfg.interval, 10000);
  assert.equal(cfg.stateFile, "/data/state.json");
  assert.equal(cfg.checkNameProduction, "Dokploy");
  assert.equal(cfg.environmentPreview, "Preview (PR #{pr})");
  assert.equal(cfg.previewCleanup, true);
  assert.equal(cfg.dryRun, false);
});

test("overrides, booleans, lists, legacy DOKPLOY_INTERNAL_URL", () => {
  const { cfg } = loadConfig({
    DOKPLOY_API_KEY: "k",
    DOKPLOY_INTERNAL_URL: "http://dok:3000/",
    DOKPLOY_PUBLIC_URL: "https://deploy.example.com/",
    POLL_SECONDS: "30",
    DATA_DIR: "/var/lib/bridge/",
    PREVIEW_CLEANUP: "false",
    DRY_RUN: "yes",
    IGNORE_APPS: "a, b ,",
    CHECK_NAME_PRODUCTION: "Production",
    CHECK_NAME_PREVIEW: "Preview",
  });
  assert.equal(cfg.dokployUrl, "http://dok:3000");
  assert.equal(cfg.dokployPublicUrl, "https://deploy.example.com");
  assert.equal(cfg.interval, 30000);
  assert.equal(cfg.stateFile, "/var/lib/bridge/state.json");
  assert.equal(cfg.previewCleanup, false);
  assert.equal(cfg.dryRun, true);
  assert.deepEqual(cfg.ignoreApps, ["a", "b"]);
  assert.equal(
    loadConfig({
      DOKPLOY_API_KEY: "k",
      DOKPLOY_URL: "http://new:1",
      DOKPLOY_INTERNAL_URL: "http://old:2",
    }).cfg.dokployUrl,
    "http://new:1",
  );
});

test("poll interval has a floor of 5s", () => {
  assert.equal(loadConfig({ DOKPLOY_API_KEY: "k", POLL_SECONDS: "1" }).cfg.interval, 5000);
});

test("retired template settings are reported, not used", () => {
  assert.deepEqual(
    loadConfig({ DOKPLOY_API_KEY: "k", TEMPLATE_APP: "shortless" }).cfg.retiredVars,
    ["TEMPLATE_APP"],
  );
  assert.deepEqual(loadConfig({ DOKPLOY_API_KEY: "k" }).cfg.retiredVars, []);
});

test("new-app settings: unset means leave alone; values parsed and validated", () => {
  assert.deepEqual(loadConfig({ DOKPLOY_API_KEY: "k" }).cfg.newApp, {
    previews: undefined,
    previewWildcard: undefined,
    previewHttps: undefined,
    previewCertificate: undefined,
    previewLimit: undefined,
    previewCollaboratorsOnly: undefined,
    rollbackRegistry: undefined,
    buildType: undefined,
  });
  const { cfg, errors } = loadConfig({
    DOKPLOY_API_KEY: "k",
    NEW_APP_PREVIEWS: "false",
    NEW_APP_PREVIEW_LIMIT: "2",
    NEW_APP_PREVIEW_WILDCARD: " *.example.com ",
  });
  assert.deepEqual(errors, []);
  assert.equal(cfg.newApp.previews, false);
  assert.equal(cfg.newApp.previewLimit, 2);
  assert.equal(cfg.newApp.previewWildcard, "*.example.com");
  const bad = loadConfig({
    DOKPLOY_API_KEY: "k",
    NEW_APP_PREVIEWS: "sure",
    NEW_APP_PREVIEW_CERTIFICATE: "acme",
    NEW_APP_PREVIEW_LIMIT: "0",
  }).errors.join("\n");
  assert.match(bad, /NEW_APP_PREVIEWS must be true or false/);
  assert.match(bad, /NEW_APP_PREVIEW_CERTIFICATE must be none, letsencrypt or custom/);
  assert.match(bad, /NEW_APP_PREVIEW_LIMIT must be a whole number/);
});

test("validation errors", () => {
  assert.match(loadConfig({}).errors.join(), /DOKPLOY_API_KEY is required/);
  assert.match(
    loadConfig({ DOKPLOY_API_KEY: "k", ENVIRONMENT_PREVIEW: "Preview" }).errors.join(),
    /must contain \{pr\}/,
  );
  assert.match(
    loadConfig({ DOKPLOY_API_KEY: "k", DOKPLOY_URL: "dokploy:3000" }).errors.join(),
    /DOKPLOY_URL must be an http/,
  );
  assert.match(
    loadConfig({
      DOKPLOY_API_KEY: "k",
      CHECK_NAME_PRODUCTION: "X",
      CHECK_NAME_PREVIEW: "X",
    }).errors.join(),
    /must differ/,
  );
});

test("uptime monitors are off by default and default to the documented monitor settings", () => {
  const { cfg, errors } = loadConfig({ DOKPLOY_API_KEY: "k" });
  assert.deepEqual(errors, []);
  assert.equal(cfg.kuma.url, "");
  assert.equal(cfg.newDomain.https, undefined);
  assert.equal(cfg.newDomain.portFromDockerfile, false);
  const on = loadConfig({
    DOKPLOY_API_KEY: "k",
    KUMA_URL: "http://uptime-kuma:3001/",
    KUMA_USERNAME: "u",
    KUMA_PASSWORD: "p",
    KUMA_MONITOR_ACCEPTED_STATUS: "200-299, 301",
    KUMA_MONITOR_NOTIFICATIONS: "Email, Pager",
  });
  assert.deepEqual(on.errors, []);
  assert.equal(on.cfg.kuma.url, "http://uptime-kuma:3001");
  assert.deepEqual(on.cfg.kuma.acceptedStatus, ["200-299", "301"]);
  assert.deepEqual(on.cfg.kuma.notifications, ["Email", "Pager"]);
  assert.equal(on.cfg.kuma.interval, 60);
  assert.equal(on.cfg.kuma.adopt, true, "KUMA_ADOPT is on by default");
  assert.deepEqual(on.cfg.kuma.keepTags, ["manual"]);
  assert.equal(on.cfg.kuma.retries, 2);
  assert.equal(on.cfg.kuma.maxDeletes, 3);
});

test("uptime monitor and new-domain settings are validated", () => {
  const { errors } = loadConfig({
    DOKPLOY_API_KEY: "k",
    KUMA_URL: "kuma:3001",
    KUMA_MONITOR_INTERVAL: "5",
    KUMA_MONITOR_ACCEPTED_STATUS: "2xx",
    NEW_DOMAIN_HTTPS: "maybe",
    NEW_DOMAIN_CERTIFICATE: "acme",
  });
  const all = errors.join("\n");
  for (const re of [
    /KUMA_URL must be an http/,
    /KUMA_USERNAME and KUMA_PASSWORD are required/,
    /KUMA_MONITOR_INTERVAL must be a whole number of 20/,
    /KUMA_MONITOR_ACCEPTED_STATUS/,
    /NEW_DOMAIN_HTTPS must be true or false/,
    /NEW_DOMAIN_CERTIFICATE must be none, letsencrypt or custom/,
  ])
    assert.match(all, re);
});
