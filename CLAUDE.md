# dokploy-bridge

A companion container for a self-hosted Dokploy: GitHub checks and Deployments for every deploy, preview cleanup, settings for new apps and domains, Uptime Kuma monitors. One Node.js process, polling. `README.md` is for people running it; [`ARCHITECTURE.md`](ARCHITECTURE.md) explains every part in depth (read the section for what you change); `docs/development.md` has the commands. This file holds the rules.

## Layout

| Path                                  | What                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `src/index.mjs`                       | `createContext()`, `tick()`, `main()`                                                                     |
| `src/config.mjs`                      | Environment → `cfg` with validation; `loadConfig(env)` is pure                                            |
| `src/store.mjs`, `src/log.mjs`        | `state.json` (atomic writes), the logger (`log.once`)                                                     |
| `src/clients.mjs`, `src/kuma.mjs`     | `dk()` (Dokploy), `gh()` (GitHub as Dokploy's App), `cf()` (Cloudflare Access), the Kuma Socket.IO client |
| `src/reporting.mjs`, `src/sync.mjs`   | Deployments and checks, in-progress checks; one app's pass                                                |
| `src/cleanup.mjs`                     | Closed pull requests' deployments and environments                                                        |
| `src/newapps.mjs`, `src/previews.mjs` | `NEW_APP_*` settings; preview port and env for new apps                                                   |
| `src/domains.mjs`                     | `NEW_DOMAIN_*` settings and monitors                                                                      |
| `src/compose.mjs`                     | Compose services: their domains' port and the deployment that makes them work                             |
| `src/access.mjs`                      | Cloudflare Access in front of domains (`access:`, `exempt:`)                                              |
| `src/util.mjs`                        | Pure helpers                                                                                              |
| `tests/`                              | `unit/`, `e2e/`, `image.toml` (what the image must do); helpers in `support/`                             |
| `dev/compose.yml`                     | A local Uptime Kuma 2                                                                                     |

## Rules

- **Never surprise the owner.** What existed before the bridge (apps, deployments, domains, monitors made by hand) is recorded and left alone. A setting is added in `src/config.mjs`, `.env.example` and the README's table.
- **No runtime dependencies.** `src/` imports only `node:` modules; Prettier and ESLint are dev dependencies, and the image holds `package.json` and `src/` only.
- **Every write respects `DRY_RUN`**: go through `dk()`, `gh()`, `cf()` or `kuma.call()`, never a raw `fetch`.
- **A check must always end.** Whatever starts an `in_progress` check must leave a path to complete it: `report()`, `settleStale()` after `PENDING_TIMEOUT_MS`, or `settleForOutage()` after `OUTAGE_SETTLE_MS` of Dokploy not answering.
- **Write down what you make on GitHub as soon as it has an id**, before the next call: a pass can fail or be stopped at any step, and the next one must carry on, never make it twice. The clients never repeat a `POST`.
- **A path Uptime Kuma checks is never behind the sign-in**, not even between two calls: it is opened before the sign-in goes up around it, and closed after it goes away.
- **At Cloudflare, only what carries the `(dokploy-bridge)` mark is changed or removed.** Other tools keep their own applications and policies in the same account.
- **Nothing is removed on one answer.** Something missing from Dokploy's answers is acted on only after `GONE_GRACE_MS` and two passes (`goneAt`); Dokploy can answer with less for a moment.
- **An error in one app never stops the others**, and a failed tick is logged and retried. A 403 switches checks off only when it is a missing permission (`e.permission`), never a rate limit (`e.rateLimited`).
- **The state's shape is a compatibility promise** to running installs: add fields to `state.json`, never rename or repurpose them. Document a new one in ARCHITECTURE.md's State table.
- **Secrets never reach GitHub unmasked**: anything from a build log goes through `stripAnsi()` and `maskSecrets()` with the app's env, preview env and build args.
- **Feature code never imports the clients**; it takes them from the context, which is how tests swap in fakes.
- Branch on `HttpError.status`, never on message text.
- Logging: `log.info` for what the owner should see, `log.debug` for detail, `log.once` for permission and configuration warnings.
- Tests use `node:test`. Never call real Dokploy, GitHub, Cloudflare or Kuma from a test.
- Update ARCHITECTURE.md in the same pull request as a change to how something works.

## Outside programs

ARCHITECTURE.md ("Outside programs and their quirks") lists every quirk the code depends on, and the endpoints and permissions it uses. The ones that bite most:

- **Dokploy** (no stable API): apps are listed under `project.applications` or `project.environments[].applications`; the commit is only in a deployment's description (`Hash:` or `Commit:`); some versions record a deployment only when its build ends; `domain.update` needs the whole domain; a Compose service's domains work only from its next deployment on.
- **GitHub**: app JWTs live at most 10 minutes; a deployment must be `inactive` before it can be deleted; deleting an environment needs Administration: write.
- **Uptime Kuma 1.23 and 2.x**: no REST API (Socket.IO events, as its UI sends them); a new monitor needs `conditions` on 2.x and must not have it on 1.23; a login sent before the first `info` is lost on 2.x; deleting a monitor removes it from status pages; users with 2FA can't sign in unattended.
- Node ≥ 22.18 (built-in `fetch`, `WebSocket`), `node:24-alpine` in the image.

## Deploying

Runs next to Dokploy on its server, on `dokploy-network`, with `/data` kept between updates: on its own with `docker-compose.yml` (recommended, so it does not depend on what it watches), or as a Dokploy app with previews off. **Two bridges must never run at once.**
