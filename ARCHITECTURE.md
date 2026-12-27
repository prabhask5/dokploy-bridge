# dokploy-bridge: architecture

dokploy-bridge adds what Vercel does on GitHub to a self-hosted [Dokploy](https://dokploy.com): a check and a GitHub Deployment for every production and preview deploy, cleanup of a pull request's preview when it closes, settings for new apps and domains, and an Uptime Kuma monitor per new domain. It is one Node.js process with no runtime dependencies. It polls Dokploy's API and acts on GitHub as the GitHub App Dokploy already uses.

Three constraints shaped it:

- **Nothing per repository.** Dokploy sends no deploy webhooks, so the bridge polls. It acts on GitHub through Dokploy's own App, so there are no webhooks, workflow files or second GitHub App to set up.
- **Never surprise the owner.** What existed before the bridge is recorded and left alone, every feature can be switched off, and `DRY_RUN` shows every change before it is made.
- **Never get stuck.** A check must always end, even if Dokploy never writes a record. An error in one app never stops the others.

This document explains every part at the level of real function names. The rules for changing it are in [CLAUDE.md](CLAUDE.md); the commands in [docs/development.md](docs/development.md).

## Contents

- [The system at a glance](#the-system-at-a-glance)
- [The main loop](#the-main-loop)
- [Configuration](#configuration)
- [State](#state)
- [The HTTP clients](#the-http-clients)
- [Reporting deployments and checks](#reporting-deployments-and-checks)
- [Builds Dokploy hasn't recorded yet](#builds-dokploy-hasnt-recorded-yet)
- [When Dokploy is down](#when-dokploy-is-down)
- [Cleaning up closed pull requests](#cleaning-up-closed-pull-requests)
- [New apps](#new-apps)
- [Domains and uptime monitors](#domains-and-uptime-monitors)
- [Cloudflare Access](#cloudflare-access)
- [The Uptime Kuma client](#the-uptime-kuma-client)
- [Security](#security)
- [Outside programs and their quirks](#outside-programs-and-their-quirks)
- [Infrastructure and deployment](#infrastructure-and-deployment)
- [Testing and CI](#testing-and-ci)
- [Decisions](#decisions)
- [Limits and future work](#limits-and-future-work)
- [Glossary](#glossary)

## The system at a glance

```
                    the Dokploy server
 ┌──────────────────────────────────────────────────────────────────┐
 │  dokploy-network (Docker)                                        │
 │                                                                  │
 │  ┌─────────────┐  GET project.all,          ┌─────────────────┐  │
 │  │   Dokploy   │◀─ application.one, … ──────│  dokploy-bridge │  │
 │  │  :3000/api  │  POST application.update,  │  node src/      │  │
 │  └─────────────┘  domain.update             │  index.mjs      │  │
 │         │ writes                            │                 │  │
 │         ▼                                   │  /data/         │  │
 │  /etc/dokploy/logs/… ──── read-only mount ─▶│   state.json    │  │
 │                                             └───┬─────────┬───┘  │
 │  ┌──────────────┐  Socket.IO over WebSocket     │         │      │
 │  │ Uptime Kuma  │◀──────────────────────────────┘         │      │
 │  │ (optional)   │  login, add, pause/resume, delete       │      │
 │  └──────────────┘                                         │      │
 └───────────────────────────────────────────────────────────┼──────┘
                                                             │ HTTPS, as Dokploy's GitHub App
                                                             ▼
                                  api.github.com (or GitHub Enterprise Server /api/v3)
                                  deployments, check runs, statuses, environments
```

- **dokploy-bridge**: one Node.js process (ES modules, plain JavaScript), in a container on the Dokploy server. It listens on no port.
- **Dokploy**: the deployment platform. The bridge reads its tRPC-style REST API with an owner or admin API key, and reads its build logs from disk when they are mounted.
- **GitHub**: where deployments and checks appear. The bridge signs in as the GitHub App Dokploy created when GitHub was connected.
- **Uptime Kuma** (optional): the bridge creates, pauses, resumes and deletes monitors through the same Socket.IO events Kuma's web page uses.

**Tech stack:** Node.js ≥ 22.18 (built-in `fetch`, `WebSocket`, `crypto`, `node:test`), no runtime dependencies, Prettier and ESLint as dev tools, the `node:24-alpine` image. Targets Dokploy's current API (both the older and newer project shapes) and Uptime Kuma 1.23 and 2.x.

| Module                | Responsibility                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `src/index.mjs`       | `createContext()`, `tick()`, `main()`                                                      |
| `src/config.mjs`      | Environment → `cfg`, with validation; `loadConfig(env)` is pure                            |
| `src/log.mjs`         | Timestamped logger; `log.once(key, …)`                                                     |
| `src/store.mjs`       | `state.json`, loaded once, written atomically                                              |
| `src/clients.mjs`     | `dk()` (Dokploy) and `gh()` (GitHub as Dokploy's App), `HttpError`                         |
| `src/kuma.mjs`        | `createKuma()`: a minimal Socket.IO client                                                 |
| `src/util.mjs`        | Pure helpers: commit parsing, URLs, secret masking, environment names, description markers |
| `src/reporting.mjs`   | Deployments, check runs, the commit-status fallback, in-progress checks                    |
| `src/sync.mjs`        | One app: production and previews reported, then cleanup                                    |
| `src/cleanup.mjs`     | Deleting closed pull requests' deployments and environments                                |
| `src/newapps.mjs`     | `NEW_APP_*` settings, once                                                                 |
| `src/previews.mjs`    | Preview port and preview environment variables for new apps                                |
| `src/domains.mjs`     | `NEW_DOMAIN_*` settings and Kuma monitors for new domains                                  |
| `src/compose.mjs`     | Compose services: their domains' port and the deployment that makes them work              |
| `src/access.mjs`      | Cloudflare Access in front of domains (`access:`, `exempt:`)                               |
| `src/healthcheck.mjs` | The container's `HEALTHCHECK`                                                              |

## The main loop

`main()` loads the configuration, prints every error and exits 1 if there is one, creates the context, saves the state once (to prove the data directory is writable before anything else happens), logs which features are on, and then runs `tick()` every `POLL_SECONDS` (default 10, minimum 5). A tick that throws is logged and the next one tries again; the same failure on pass after pass is logged once, again when it changes, and "passes succeed again" when it clears, so a long Dokploy outage doesn't fill the log.

**Stopping.** `SIGTERM` and `SIGINT` let a pass that is under way finish, for at most 8 seconds (inside Docker's 10), then save the state and exit 0; between passes they exit at once. A pass can be between making something on GitHub and writing it down, and the records are written as each thing is made (see `report()` and `markBuilding()`), so even a pass cut short at 8 seconds leaves nothing that the next start would make twice or never close.

**Stray errors.** A promise rejection nobody handled is logged and the loop carries on. An exception that escaped is logged, the state saved, and the process exits 1, for Docker's restart policy to start it again in a known state.

### The context

Every function receives one object instead of importing clients:

```js
{ cfg, log, store: { state, save }, dk, gh, kuma, now, flags: { checksUnavailable }, swept: Set }
```

`createContext(cfg, overrides)` builds the real ones, and tests pass fakes through `overrides`. `flags` holds what the bridge learned while running (the GitHub App lacks the Checks permission; the rollback registry's resolved id), and `swept` the repositories already swept for orphaned previews since this start. `now()` is the clock (`Date.now`); tests replace it to step through grace periods and outages.

### A tick

1. **List the apps.** `GET project.all`. An answer that isn't a list fails the pass, like no answer at all: either way it counts towards an outage (see [When Dokploy is down](#when-dokploy-is-down)), and an earlier outage that ends here is logged. Newer Dokploy versions nest applications under `project.environments[].applications`, older ones list them under `project.applications`; both are read, deduplicated by `applicationId` in a `Map`.
2. **For each app** that isn't ignored (`dokploy-bridge: off` in its description, or its `name` or `appName` in `IGNORE_APPS`):
   1. Make sure it has a state record. On the very first tick every app is recorded with `baseline: true`. An app that appears later is new: `newApp` is `pending`, so it gets the `NEW_APP_*` settings.
   2. `GET application.one` for the full app (domains, environment variables, recent deployments). The ignore check runs again on the full record, in case the list's entry lacks the description.
   3. For new apps only: `applyNewAppSettings()` then `followUpNewApp()`.
   4. `syncApp()`: report deployments, clean up previews.

   Each app runs inside its own `try`. An error is logged with the app's name and the loop moves on, so one broken app (a deleted repository, a revoked installation) never stops the others.

3. **Compose services**, only when a domain feature or Cloudflare Access is on: each that isn't ignored is read with `compose.one` and given an application's shape by `asApp()`, for the next step only.
4. **Access, then domains.** `syncAccess()` and `syncDomains()` get the apps and Compose services read in steps 2 and 3 and the ids of every listed one, so they can tell a domain that was removed from one that merely belongs to an app that failed to load this tick.
5. **Finish.** On the first tick, set `baselined` and log how many apps were left alone. Save the state, and write the current time to the heartbeat file.

The heartbeat is written only at the end of a tick that got through step 1, which is what makes the health check meaningful (see [Infrastructure](#infrastructure-and-deployment)).

Apps are processed one after another, and every API call is awaited. With a 10-second interval and tens of apps that is fast enough, keeps the request rate to Dokploy and GitHub gentle, and means no two writes to the state ever race.

## Configuration

`loadConfig(env = process.env)` is a pure function from an environment to `{ cfg, errors }`. Small parsers make the intent of each setting explicit:

- `bool(v, def)` and `num(v, def)`: a setting with a default.
- `opt(v)` and `optBool(v)`: an _optional_ setting, `undefined` when unset. For the `NEW_APP_*` and `NEW_DOMAIN_*` settings, unset means "leave Dokploy's value alone", which is different from `false`.
- `list(v)`: comma-separated names.

Validation collects every problem rather than stopping at the first: a missing `DOKPLOY_API_KEY`, URLs that aren't http(s), booleans that aren't booleans, build types and certificate types outside Dokploy's sets, Kuma numbers below their minimum (an interval under 20 seconds is refused, as Kuma's form refuses it), a preview environment name without `{pr}` (cleanup needs to recognise it), and identical check names for production and previews (the in-progress adoption below matches on the name). `main()` prints them all and exits 1, so the container fails on deploy rather than half-working.

Settings from versions that copied a template app's settings (`TEMPLATE_APP`, `DEFAULTS`, `DEFAULTS_FILE`) are collected in `cfg.retiredVars`, and `main()` says once that they do nothing.

## State

`state.json` in `DATA_DIR` (default `/data`). `createStore(file)` reads it once at start and merges it over the empty shape, so a file from an older version gains the keys it lacks. `save()` writes `state.json.tmp`, flushes it to disk (`fsync`), keeps the current file as `state.json.bak`, and renames the new one over `state.json`, which is atomic on one file system: a crash leaves either the old file or the new one.

A file that can't be read (not JSON, or JSON that isn't an object), as a power cut can leave one on a file system that hadn't written it out, falls back to `state.json.bak`, the state from the write before: the damaged file is kept as `state.json.damaged-<time>`, the good copy takes its place, and the log says so. With no readable copy either, it is an error, never silently replaced: starting over would forget which checks are open and which monitors are the bridge's.

**The shape is a compatibility promise** to running installs: fields are added, never renamed or repurposed.

| Key                             | Shape                                                                                                                                                                           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baselined`                     | bool                                                                                                                                                                            | Set after the first tick. On that tick existing deployments are recorded with `skipped: true` and not reported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps[applicationId]`           | `{ baseline, newApp, previewPortSynced, previewEnvWritten, defaults? }`                                                                                                         | `baseline: true`: the app existed before the bridge and nothing here touches it. `newApp: { rollback, previews, build }`, each `pending`, `done` or `n/a`. `defaults` is legacy and ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `reported[deploymentId]`        | `{ gh, check, repo, githubId, sha, checkName, status, at, skipped?, noted?, outage? }`                                                                                          | Dokploy deployment → GitHub deployment id and check run id. Reported again only when `status` changes, or when `outage` is set: its check was closed as "not known" during a Dokploy outage, and the result goes in a new check. `githubId` (the GitHub provider) lets an outage close the check without asking Dokploy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `previews[previewDeploymentId]` | `{ repo, githubId, environment, gh: [ids], tries?, goneAt? }`                                                                                                                   | Live previews, so they can be cleaned up when Dokploy removes them. `goneAt`: when Dokploy first listed the app without it (cleared if it comes back).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pending[key]`                  | `{ repo, githubId, sha, gh, check, checkName, environment, at, stoppedAt?, posted?, statusPosted? }`                                                                            | In-progress checks posted before Dokploy wrote a record. Key `<appId>\|prod` or `<appId>\|pr<n>`. `posted: false` while not everything is on GitHub yet (the next pass carries on); a record without `posted` is complete. `statusPosted`: a pending commit status went out in place of a check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `composes[composeId]`           | `{ existing, read? }`                                                                                                                                                           | `existing`: the Compose service was there when the bridge first looked at them, so the domains it had when first read (`read`) are `origin: "existing"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `dokployDownSince`              | ms since the epoch                                                                                                                                                              | Set when a pass first finds Dokploy not answering, removed when it answers again. Kept in the state, so a restart during an outage doesn't start the count again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `domainsBaselined`              | bool                                                                                                                                                                            | Set on the first tick with a domain feature on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `domains[domainId]`             | `{ appId, host, origin, filled?, fillTries?, monitor?, monitorId?, created?, name?, paused?, tagged?, adopted?, adoptChecked?, goneAt?, settled?, route?, routeTries?, seen? }` | Domains of applications and Compose services. `settled`, `route`, `routeTries`, `seen`: Compose services only, see [Compose services](#compose-services). `origin: "existing"` domains keep their settings and get no new monitor. `created` is true for monitors the bridge looks after (made, or taken over), and only those are ever deleted or paused; `paused` is true while the bridge has paused it, or since it took it over paused; on an `adopted` record, a missing `paused` (taken over by 0.5.0) is read from Kuma once. `tagged`: the `dokploy-bridge` tag pass has run for it. `adopted`: a monitor made by hand that the bridge took over. `adoptChecked`: the domain's monitors were looked at for taking over (once, while `KUMA_ADOPT` is on). `goneAt`: when Dokploy first answered without the domain (cleared if it comes back). |

`access` is `{ onlyMe, open, apps, monitored }`: the ids of the two Access policies; `apps[address]` = `{ id, role, appId, domainId, goneAt? }`, the Access application of each address (`role` is `sign-in` or `open`; `goneAt` as for domains); and `monitored[domainId]`, the addresses Kuma's monitors checked when last asked.

Two things are deliberately not in the state: GitHub installation tokens (re-minted after a restart) and what the bridge learned about permissions (it learns again, and says so again, which is what an owner who just granted a permission wants).

## The HTTP clients

The clients for Dokploy, GitHub and Cloudflare live in `src/clients.mjs`, are created with an injectable `fetchImpl` (and `sleep`, and for GitHub `now`), time out every request after 30 seconds (`AbortSignal.timeout`), send a descriptive `User-Agent`, and throw an `HttpError` carrying `.status`. Feature code branches on `.status` and the flags below, never on message text. An answer that should be JSON and isn't (a proxy's error page) is an error that says so.

**Retries.** A request that got no answer, or a 502, 503 or 504, is sent again twice more, after 1 and 3 seconds, if its method changes nothing when repeated: `GET`, `PUT`, `PATCH`, `DELETE` (and asking GitHub for an installation token). A `POST` is never repeated by the client: one that creates something may have created it before the connection broke. The feature code records each thing it creates as soon as it has the id, so the next pass carries on instead.

**Dry run.** They all check `cfg.dryRun` for anything that isn't a `GET`: the request is logged instead of sent. `dk()` returns `null`, and `gh()` returns `{ id: -1 }`, `{ id: -2 }`, … (or `null` for a `DELETE`), so the feature code runs its whole path, including recording ids in the state. That is why a dry run needs a throwaway data directory.

### `dk(method, path, body)`: Dokploy

Calls `<DOKPLOY_URL>/api/<path>` with the `x-api-key` header. A non-JSON answer adds "is DOKPLOY_URL Dokploy's own address?". A network failure becomes an error that says to put the bridge on Dokploy's Docker network (the cause in almost every first install); a 401 or 403 adds "is DOKPLOY_API_KEY valid?".

### `cf(method, path, body)`: Cloudflare Access

Calls `https://api.cloudflare.com/client/v4/accounts/<account>/access/<path>` with the API token and returns the answer's `result`. A `GET` is always a list and comes whole, page after page. A 401 or 403 points to the README's permissions. In a dry run a write returns `{ id: "dry-run-1" }`, … (`null` for a `DELETE`).

### `gh(githubId, method, path, body)`: GitHub as Dokploy's App

A Dokploy server can have several GitHub providers, so every call names the provider (`githubId`, from the app). `token(githubId)`:

1. `GET github.one?githubId=…` once per provider, for its App id, installation id, private key and URL. Only owner and admin API keys get the private key; without it the error says so.
2. Picks the API base: `GITHUB_API_URL` if set, `https://api.github.com` for github.com, otherwise `<githubUrl>/api/v3` (GitHub Enterprise Server).
3. Builds an RS256 JWT by hand with `node:crypto` (`iat` one minute in the past for clock skew, `exp` nine minutes ahead, `iss` the App id; GitHub refuses JWTs valid for more than ten minutes) and exchanges it at `POST /app/installations/<id>/access_tokens`.
4. Caches the installation token for 50 minutes (GitHub issues them for 60).

Every request then carries the token and `x-github-api-version: 2022-11-28`.

- **A 401** (a token GitHub no longer takes: revoked, or the App's key changed in Dokploy) drops the cached token and provider and tries once more with new ones.
- **A missing permission**: a 403 whose body says "not accessible by integration" is thrown with `permission: true` and a pointer to the README's permission table. Only these switch the checks off (below).
- **The rate limit**: a 429, or a 403 with `x-ratelimit-remaining: 0` or a body about the rate limit, is thrown with `rateLimited: true` and `retryAt`, from `Retry-After` or `X-RateLimit-Reset` (a minute without either). Until then every GitHub call fails at once without being sent, and one line says until when. The work waits for the next pass after that, like any other failure.

## Reporting deployments and checks

`syncApp(ctx, a, baseline)` handles one app whose source is GitHub (`sourceType: "github"` with `githubId`, `owner` and `repository`; other sources are skipped).

### Production and previews

For production it uses the environment `ENVIRONMENT_PRODUCTION`, a non-transient environment, the app's first application domain as the URL, and the check `CHECK_NAME_PRODUCTION`. For each preview from `GET previewDeployment.all` it uses `ENVIRONMENT_PREVIEW` with `{pr}` filled in, a transient environment, the preview's own domain, and `CHECK_NAME_PREVIEW`. Every deployment in each list goes through `report()`.

On the baseline tick, deployments that have finished are recorded as `{ status, skipped: true }` without reporting anything, so GitHub isn't flooded with history and no check lands on an old commit. A deployment that is still running on the baseline tick is reported, because it is new work.

### `report(ctx, a, dep, opts)`

1. **Which commit.** `shaOf(dep)` finds `Hash: <sha>` or `Commit: <sha>` in the deployment's description (which one depends on the Dokploy version and whether the build is done). A deployment without one is a manual deploy or a rollback; it is skipped, and logged once (`noted`) instead of silently.
2. **Only changes.** If the recorded status equals the current one, nothing is sent.
3. **Adopt an in-progress check** (see the next section) posted for the same repository, commit and check name before Dokploy wrote this record.
4. **GitHub Deployment** (`GITHUB_DEPLOYMENTS`). The first time, `POST /repos/{r}/deployments` with `ref: <sha>`, the environment, `transient_environment`/`production_environment`, `required_contexts: []` (GitHub must not wait for other checks) and `auto_merge: false`. The id is saved _before_ the status is posted, so a crash in between never creates a second deployment. Then a deployment status from Dokploy's: `running → in_progress`, `done → success`, `error → failure`, `cancelled → error`, with `auto_inactive: true` (an older success in the same environment becomes inactive), the dashboard link as `log_url`, and on success the live URL as `environment_url`, which is the **View deployment** button on a pull request.
5. **Check run** (`GITHUB_CHECKS`). `POST /repos/{r}/check-runs` the first time, `PATCH` afterwards, with `external_id` = Dokploy's deployment id, `details_url` the dashboard, `status: in_progress` while building or `completed` with `success`, `failure` or `cancelled`. The body comes from `checkOutput()`:
   - a table: URL, environment, short commit, build-and-deploy time (`fmtDuration`), a link to the deployment in Dokploy
   - on success: "Live at …" and, in a collapsed `<details>`, the last `LOG_TAIL_LINES_SUCCESS` lines of the build log
   - on failure: Dokploy's error message (first line in the title, up to 4,000 characters in the body) and the last `LOG_TAIL_LINES_FAILURE` lines of the log

   A new check's id is saved as soon as GitHub gives it, like the deployment's: if a later step fails, the next pass updates this check instead of making a second one, which nothing would ever close.

6. **Commit status fallback.** If the App lacks the Checks permission, the first 403 that says so (`permission`, not a rate limit) sets `flags.checksUnavailable`, logs it once, and from then until the bridge restarts it posts plain commit statuses (`POST /repos/{r}/statuses/{sha}`, context = the check name). The fallback also closes a pending status that an older version of the bridge left on the same commit.
7. Record `{ gh, check, repo, sha, checkName, status, at }`, save, log one line.

`logTail()` reads at most the last 256 KB of the log file (`dep.logPath`) with a positioned read, so a huge log costs the same as a small one. It strips ANSI codes, masks secrets (see [Security](#security)), keeps the last N lines, and caps the result at 60,000 characters (GitHub's check text limit is 65,535). When the logs aren't mounted, the check says so instead of failing.

## Builds Dokploy hasn't recorded yet

Some Dokploy versions write the deployment record only when the build ends. Without help, the check would appear only after the build, which defeats a check that "spins while it builds".

So when the app reports `applicationStatus: "running"` (or a preview `previewStatus: "running"`) and no running deployment with a commit exists, `syncApp()` asks GitHub which commit is being built: the branch head for production (`GET /repos/{r}/commits/{branch}`), the pull request's head for a preview (`GET /repos/{r}/pulls/{n}`). If no finished deployment of that commit exists, `markBuilding()` posts an in-progress GitHub deployment and check (or a pending status) and records it in `pending[<appId>|prod]` or `pending[<appId>|pr<n>]`. The record is written first (`posted: false`) and after each thing made, so a pass that fails or stops halfway is carried on by the next one, making nothing twice; a record closed with nothing on GitHub yet is just forgotten.

- If the same commit is already pending, nothing happens. If another commit is pending under the same key, that one is closed as "Superseded by a newer commit".
- When Dokploy's record appears, `report()` finds the pending entry by repository, commit and check name, takes over its deployment and check ids, and deletes it. The spinning check becomes the finished one, rather than a second check.
- `settleStale()` guarantees an end. When the app stops building, the pending entry gets `stoppedAt`. If no record has adopted it `PENDING_TIMEOUT_MS` (2 minutes) later, `closePending()` completes it: `failure` if the app's status is `error`, otherwise `neutral` with "Build ended without a Dokploy deployment record". If the app starts building again in the meantime, `stoppedAt` is cleared.

An in-progress check for a preview is added to that preview's list of GitHub deployment ids at once, so cleanup finds it even if Dokploy never records the build.

## When Dokploy is down

A pass whose first question to Dokploy (`project.all`) gets no answer, an error, or something that isn't a list fails, and `dokployDown()` notes it:

- **The first failing pass** records `dokployDownSince` and logs that Dokploy is not answering, and what will happen if it stays down. The container turns unhealthy three minutes after the last good pass (see [Infrastructure](#infrastructure-and-deployment)).
- **After `OUTAGE_SETTLE_MS` (10 minutes)**, `settleForOutage()` closes every check still open, since nothing can say how those builds ended: each `pending` entry through `closePending()`, and each reported deployment still `running` with its GitHub deployment set `inactive` and its check completed `neutral` ("Dokploy stopped answering"), or an `error` commit status in the fallback. These records get `outage: true` and lose their check id. Later failing passes find nothing more to close.
- **When Dokploy answers again**, the pass logs how long it was down and clears `dokployDownSince`. `report()` reports every `outage` record again even if its status hasn't changed, in a new check run (a completed check run is never reopened), and the deployment's new status follows the `inactive` one.

Monitors are never touched during an outage: their records only change on a pass that read Dokploy, and they run in Uptime Kuma, which doesn't need the bridge.

## Cleaning up closed pull requests

When a pull request closes, Dokploy removes its preview. GitHub keeps the preview's deployments, and the Deployments sidebar fills with dead previews. `src/cleanup.mjs` removes them (`PREVIEW_CLEANUP`).

- **`retireRemovedPreviews()`**: every preview in the state for this repository that Dokploy no longer lists, on two passes at least `GONE_GRACE_MS` (5 minutes) apart (`goneAt`): a Dokploy that is restarting or migrating can answer with fewer previews for a moment, and a preview cleaned up by mistake loses its GitHub deployments. Its environment name is in the record (older records find it from their first GitHub deployment). After 5 failed attempts (`tries`) the record is dropped, so a permanently failing cleanup can't retry forever.
- **`retirePreviewEnv()`**: lists the environment's deployments 100 at a time, marks each `inactive` (GitHub refuses to delete an active deployment) and deletes it. It re-reads page 1 every round, because deleting shifts the pages, and stops after 20 rounds or a round that deleted nothing. Then it deletes the empty environment (`DELETE /repos/{r}/environments/{name}`), which needs the Administration permission. A 403 there is expected, not an error: the bridge logs once how to grant it or silence it, and the empty environment stays under Settings → Environments.
- **`sweepOrphans()`**: once per repository per start, it lists up to 1,000 of the repository's deployments, and retires every environment that matches the preview name pattern (`previewEnvPattern()` turns `Preview (PR #{pr})` into an anchored regular expression) but belongs to no live preview. This catches previews closed while the bridge was down, or before it existed.

With cleanup off, records of removed previews are still dropped, so the state doesn't grow.

## New apps

Apps first seen after the bridge's first run can get settings from `NEW_APP_*` variables. There is deliberately no template app: what new apps get is visible in one place, the environment.

`applyNewAppSettings()` (`src/newapps.mjs`) applies each part once, with one `application.update`:

- **Rollbacks** (`NEW_APP_ROLLBACK_REGISTRY`) as soon as the app appears. The value may be a registry's id or its name; `registry.all` resolves it once per start (cached in `flags.registryId`). A name that matches nothing is logged once and the part is marked done.
- **Build type** (`NEW_APP_BUILD_TYPE`) as soon as the app appears, and only over Dokploy's default (`nixpacks`). A type the owner already picked is theirs.
- **Preview settings** (`NEW_APP_PREVIEWS`, wildcard domain, HTTPS, certificate, limit, collaborators only) once the app deploys from GitHub. Previews need GitHub, and the repository is often connected a little after the app is created, so this part waits; the others don't.

Each part moves from `pending` to `done` whether or not there was anything to set, so changing a variable later never affects apps that already passed.

`followUpNewApp()` (`src/previews.mjs`) keeps previews working without the owner touching them:

- **Preview port** (`PREVIEW_PORT_SYNC`). Dokploy keeps a preview port separate from the app's domains, so a preview can listen on the wrong port. Once the app has its first application domain, the preview port is set to that domain's port, once. If `NEW_DOMAIN_PORT_FROM_DOCKERFILE` later corrects the domain's port, `previewPortSynced` is reset, so the preview follows.
- **Preview environment** (`PREVIEW_ENV_INHERIT`). Previews start with empty environment variables, so most apps crash in a preview. While the preview variables are empty, or still exactly what the bridge last wrote (`previewEnvWritten`), they are set to the production variables. The moment the owner writes their own, the bridge stops.

## Domains and uptime monitors

`syncDomains()` (`src/domains.mjs`) runs when `KUMA_URL` or any `NEW_DOMAIN_*` setting is set. Its first tick records every existing domain as `origin: "existing"` and does nothing else. After that, a domain the bridge hasn't seen is new.

**Settings** (`fillDomain()`), once per new domain:

- `NEW_DOMAIN_HTTPS` and `NEW_DOMAIN_CERTIFICATE` where they differ from the domain's values.
- `NEW_DOMAIN_PORT_FROM_DOCKERFILE`, for Dockerfile builds from GitHub. It reads the Dockerfile from the app's branch (`GET /repos/{r}/contents/<buildPath>/<dockerfile>?ref=<branch>`), and `exposedPort()` finds the first port of the last `EXPOSE` in the stage that is built: the last stage, or the one named by `dockerBuildStage`. Backslash continuations are joined first, and an `EXPOSE` in an earlier stage is ignored. If the repository isn't connected yet, it waits.
- The patch goes through `domainUpdate()`, because Dokploy's `domain.update` validates the whole domain: `host` and `customCertResolver` must be sent even when unchanged, and `https` needs a `certificateType`.
- A failure is retried on the next tick, up to 5 times (`fillTries`), then given up with a log line.

**Monitors** wait for the settings (so the monitor gets the final scheme and port) and for the app to have deployed once (so it doesn't start red):

- If a Kuma monitor already checks the domain's host (an `http`, `keyword` or `json-query` monitor whose URL has that host), it is taken over; see below. One marked as someone else's (see below), or any monitor while `KUMA_ADOPT=false`, is recorded with `created: false` instead and never edited, paused or deleted.
- Otherwise `monitorFor()` builds a monitor with the fields Kuma's own form sends. The name is the app's (or `monitor:` from its description), with the host added when an app has several domains. The URL is the domain plus its path plus `health:` from the description. `keyword:` makes it a keyword monitor. Notifications are those named in `KUMA_MONITOR_NOTIFICATIONS`, or Kuma's defaults. `monitor: off` in the description means no monitor.
- A domain renamed in Dokploy (same id, new host) has its old monitor deleted and a new one made.
- A monitor the bridge made is paused (`pauseMonitor`, `paused: true`) while its app is stopped, and resumed when the app runs again; a stopped app gets no new monitor until it runs. Stopped means `applicationStatus: "idle"` (Dokploy's Stop sets it; Start sets `"done"`) or `replicas: 0`. Only monitors the bridge paused, or found paused when it took them over, are resumed, so one you paused by hand on a monitor the bridge made stays paused, and monitors it did not make are never touched. `KUMA_PAUSE_STOPPED=false` turns this off, so a stopped app alerts like any other.

### Compose services

A Compose service goes through the same code, in the shape `asApp()` gives it (`applicationId` is its `composeId`, `applicationStatus` its `composeStatus`, `isCompose`). `src/compose.mjs` holds what is different.

**A baseline of their own** (`baselineComposes()`, `state.composes`). The services listed the first time are `existing`; the domains each has when it is first read successfully are recorded as existing ones, also when that is a later pass. So updating a running bridge to a version that knows Compose services changes nothing that is there.

**The port** (`exposedByContainer()`, `webPort()`), with `NEW_DOMAIN_PORT_FROM_DOCKERFILE`. There is no one Dockerfile to read, but the container knows: `docker.getContainersByAppNameMatch` lists the project's containers, and `docker.getConfig` (`docker inspect`) gives the one whose label names the domain's service, with the ports its image and Compose file expose. Docker keeps them without their order, so with several the domain's own port wins, then a usual web port, then the lowest that isn't 443. HTTPS and the certificate don't wait for it: before the first deploy there is no container, so they are set at once (`settled`) and the port after the deploy.

**The deployment** (`routeDomains()`). Dokploy routes a Compose service with labels it writes into the Compose file at deploy time, so a domain, or a change to one, does nothing until then. A new or renamed domain's `route` is `pending` until a deployment has finished that isn't in `seen`, the deployments that were there when the domain last changed; then it is `done`, and the monitor is made. Meanwhile the bridge asks for one (`compose.redeploy`, `asked`), once, when all of the service's new domains have their settings and only if:

- `NEW_DOMAIN_REDEPLOY` is on and another `NEW_DOMAIN_*` setting is too;
- the domain isn't one from before the bridge;
- the service is `done`. A first deploy, one under way, a stopped service and a failed one are the owner's, and the next that succeeds has the domain anyway.

`compose.redeploy` rather than `compose.deploy`: it builds what is on the server and doesn't fetch new commits. A deployment that fails isn't repeated. A request Dokploy refuses is tried on 5 passes (`routeTries`).

### Monitors in detail

**The tag.** Every monitor the bridge looks after carries the tag `dokploy-bridge` (`TAG`, blue), so an owner with several tools can tell them apart. `bridgeTag()` finds it with `getTags`, or makes it with `addTag`, the first time a tick needs it; `addMonitorTag` puts it on a monitor the bridge creates or takes over. Monitors made before the tag existed (`created`, no `tagged`) are tagged once by `tagOwn()`.

**Taking over** (`takeOver()`, `KUMA_ADOPT`, on by default). A monitor made by hand for a Dokploy domain is changed in place rather than deleted and made again, which would lose its history and its place on status pages. The bridge reads it with `getMonitor` (the shape Kuma's edit form gets), sets the bridge's description, interval, retry interval and retries, and the URL from `monitorFor()` when the app's description names a `health:` path (without one the bridge has no path to prefer, so the monitor's own is kept), and saves it with `editMonitor`. The name, notifications and everything else stay as the owner set them. The record becomes `created: true, adopted: true`, so pausing and deleting work as for the bridge's own. A monitor found paused is recorded `paused: true`, as if the bridge had paused it: it stays paused while the app is stopped and is resumed when the app runs (left paused with `KUMA_PAUSE_STOPPED=false`), and the takeover line says so. A hand-made monitor is often paused because its app was scaled down, and nothing else would ever resume it. Records taken over by 0.5.0 have no `paused`; `readPaused()` reads it from the monitor list once. One line is logged: what, before → after, and that history was kept. This happens:

- when a new domain's monitor is due and one already exists (`createMonitor()`);
- once (`adoptChecked`) for each domain an earlier version recorded with `created: false`, and each `origin: "existing"` domain, at the first sync after the upgrade (`adoptExisting()`).

Never taken over (`claimedBy()`, which assumes no particular tool): a monitor with a tag in `KUMA_KEEP_TAGS` (default `manual`), or whose description starts with "Managed by", "Created by", "Made by", "Maintained by" or "Owned by" followed by any name but `dokploy-bridge`, the way tools mark their own; and any monitor that doesn't check a Dokploy domain of an app the bridge reads. A hand-made monitor added later for an `origin: "existing"` domain isn't noticed, since Kuma is connected only when a tick has monitor work.

**Removal.** A domain is gone when its app was read this tick without it, or its app no longer exists in Dokploy at all, and it has been so on two passes at least `GONE_GRACE_MS` (5 minutes) apart (`goneAt`, cleared if it comes back). Apps that failed to load or are ignored keep their records, and the grace period covers a Dokploy that answers with fewer apps for a moment while it restarts, so a hiccup can't delete monitors. Monitors the bridge looks after (`created`, including those it took over) are deleted, and the record removed. A domain removed and added again is a new domain that took its old monitor over by then, so a monitor another record looks after stays. If more than `KUMA_MAX_DELETES_PER_TICK` (default 3) would be deleted at once, nothing is deleted and it says so once: a mass deletion is far more likely to be a bug or a misread API answer than an owner deleting four apps in ten seconds.

Kuma is connected only when a tick has monitor work, and closed at the end of it. Work that fails is tried again on every pass; the same failure is logged once (`flags.kumaFailures`), and again when it changes or comes back.

## Cloudflare Access

`syncAccess()` (`src/access.mjs`) runs on every tick, before `syncDomains()`, so a health path is open by the time a new monitor checks it. It needs the three `CLOUDFLARE_*` settings; without them an `access:` line only gets a warning. It applies to every app the bridge reads, baseline or not: the line in the description is the owner asking.

**What is asked for.** `accessMarkers()` reads `access:` and `exempt:`, and `planDomain()` turns them into a map from address (`host` or `host/path`) to `sign-in` or `open`:

| Description                     | The domain | Each `exempt:` path | Paths Uptime Kuma checks               |
| ------------------------------- | ---------- | ------------------- | -------------------------------------- |
| `access: protected`             | sign-in    | open                | open                                   |
| `access: public` with `exempt:` | nothing    | sign-in             | open, when they are inside such a path |

Access lets the most specific path decide and covers everything below a path, so an open address inside a protected one is a hole of exactly that path. A trailing `/*` is dropped, because Cloudflare's `/api/*` leaves out `/api` itself.

**At Cloudflare** there are two reusable policies, `Only me (dokploy-bridge)` (allow, `CLOUDFLARE_ACCESS_EMAILS`, 720 h) and `Public path (dokploy-bridge)` (bypass, everyone), and one self-hosted application per address. A sign-in application allows only the one-time PIN and goes straight to it. One application per address means an address that changes sides is changed in place by one `PUT`, with no moment in between and no two applications on one address.

**The paths Kuma checks** are `health:` and the path of every monitor on the domain, whoever made it, read from Kuma by `readMonitors()` and kept in `access.monitored` for passes when Kuma doesn't answer. They are never blocked:

- Open addresses are made before the sign-in around them, and removed after it. If one can't be made, a sign-in that isn't there yet waits for the next attempt.
- The bridge's own monitor follows `health:` (`followHealth()`), since the line may have been added after the monitor was made.
- A monitor on a domain's own root can't be exempt, because that would open the whole domain. Kuma follows the redirect to the sign-in page and calls it up, so the log asks for a `health:` line.

**When it talks to Cloudflare.** When what is asked for changed, every `RESYNC_MS` (10 minutes) to put right what was changed there, and `RETRY_MS` (1 minute) after a failure. Otherwise a tick costs no request. What it learned is in `flags.access`, so a restart compares everything once.

**Whose is it.** An application is the bridge's by its recorded id, or by its exact name and address, which is how a lost state file finds everything again. Anything else on a wanted address is logged once and left alone.

**Removal** (`markLeaving()`). An address goes at once when the app's `access:` line still says something valid that no longer needs it. When the line, the domain or the app is missing, it goes only after `GONE_GRACE_MS`, since removing it opens what was protected. An app that failed to load, is ignored, or has an unreadable `access:` keeps everything. The two policies stay.

## The Uptime Kuma client

Kuma has no REST API for monitors. Its web page does everything over Socket.IO, so `createKuma()` (`src/kuma.mjs`) speaks just enough of that protocol, Engine.IO v4 frames over Node's built-in `WebSocket`, to need no library:

| Frame              | Meaning                                                     |
| ------------------ | ----------------------------------------------------------- |
| `0{…}`             | Engine.IO open; the client answers `40` (Socket.IO connect) |
| `40`               | connected                                                   |
| `2` / `3`          | ping / pong; pings are answered at once                     |
| `42[event, …]`     | an event pushed by the server                               |
| `42<id>[event, …]` | an event from the client that expects an acknowledgement    |
| `43<id>[result]`   | the acknowledgement                                         |

`connect()` opens `ws(s)://<KUMA_URL>/socket.io/?EIO=4&transport=websocket`, waits for the connect frame and Kuma's first `info` event, emits `login`, and then waits for the `monitorList` and `notificationList` events Kuma pushes after a login, and for the `info` that carries its version. The first `info` matters: Kuma 2 starts listening for `login` only after sending it, which can take a database read, and a login sent earlier is lost without an answer. `call("add", …)` adds `conditions: []` when that version is 2 or later. Every pushed event's latest payload is kept, and `waitFor(name)` resolves on it with a 10-second timeout. `call(event, …)` sends with a fresh id, waits up to 20 seconds for the acknowledgement, and turns `{ ok: false, msg }` into an error. If the socket closes, every waiting call is resolved with `ok: false`, so nothing hangs. A user with two-factor authentication gets `tokenRequired`, and the error says to use a user without it.

In a dry run, `add`, `editMonitor`, `pauseMonitor`, `resumeMonitor`, `deleteMonitor`, `addTag` and `addMonitorTag` are logged and answered with fake ids; the login and the reads (`getTags`, `getMonitor`) still happen, so a dry run shows which monitors already exist.

## Security

- **What the bridge holds.** The Dokploy API key (it can do anything in Dokploy) and, in memory, Dokploy's GitHub App private key and installation tokens. The container listens on no port and the README says not to expose it.
- **Least surprise on GitHub.** The bridge uses only the permissions in the README table, and works with less: no Checks means commit statuses, no Administration means empty environments stay.
- **Secrets never reach GitHub unmasked.** Check output is public on public repositories, and build logs print environment variables more often than anyone intends. Everything taken from a log goes through `stripAnsi()` and `maskSecrets()`. `secretValues()` takes every `KEY=value` line of the app's environment, preview environment and build arguments, strips `export` and quotes, keeps values of 6 characters or more (shorter ones would mask ordinary words), and sorts them longest first, so a secret that contains another is masked whole. `LOG_TAIL_LINES_*=0` turns log tails off for builds that print other secrets.
- **Nothing destructive by default to what the owner made.** Existing apps, domains and deployments are recorded and left alone; only monitors the bridge made or took over, and preview environments it can tell are its own, are deleted, and monitor deletions are capped per tick. Monitors with a tag in `KUMA_KEEP_TAGS`, or described as another tool's, are never touched, and `KUMA_ADOPT=false` leaves every hand-made monitor alone.
- **The sign-in fails closed.** A typo, a failed read or a missing line for less than five minutes never takes a protection away. The Cloudflare token can only manage Access, in one account.
- **The image** holds `package.json` and `src/` only, with no dependencies to audit. It runs as root only to read Dokploy's root-owned build logs.

## Outside programs and their quirks

Every quirk below is something the code depends on. Re-check it when the program changes.

**Dokploy** (its API is not a stable public API):

- Projects list applications directly or under environments, depending on the version.
- The commit is only in the deployment's description, as `Hash: <sha>` while running or `Commit: <sha>` when done.
- Some versions write the deployment record only when the build ends (hence `pending`).
- Build logs are files at `deployment.logPath` on the host, readable only with `/etc/dokploy/logs` mounted at the same path.
- `domain.update` validates the whole domain (hence `domainUpdate()`).
- A Compose service's domains are container labels, written at deploy time: until the next deployment a new one doesn't answer, and a removed one still does. With HTTPS off, its router is on port 80 only, so a proxy or tunnel that comes in over HTTPS gets Traefik's 404. Its form demands a service name. Checked on v0.32.0, for Compose files and stacks.
- The default build type of a new app is `nixpacks`.

**GitHub**: app JWTs may live at most 10 minutes; installation tokens 60. A deployment must be `inactive` before it can be deleted. Deleting an environment needs Administration: write.

**Uptime Kuma 1.23 and 2.x**: no REST API for monitors; 2.x refuses a new monitor without `conditions` (`NOT NULL constraint failed: monitor.conditions`) and 1.23 refuses one with it (no such column); 2.x doesn't hear a `login` sent before its first `info`; deleting a monitor removes it from status pages (a foreign-key cascade), so the bridge never edits status pages (`saveStatusPage` replaces every group on a page, too risky to do unattended); `editMonitor` saves every field it is sent, so a change starts from `getMonitor`'s whole monitor, and it leaves tags alone (they have their own events); a user with 2FA can't sign in unattended.

**Cloudflare Access**: a token without a permission gets an empty list, not an error, so an empty list is never taken as "gone": removals go by id, and making something without the permission fails with a 403. `PUT` replaces the whole application. A path can't have a query string or a port.

### Endpoints used

| Dokploy                                                          | For                                                |
| ---------------------------------------------------------------- | -------------------------------------------------- |
| `GET project.all`                                                | Listing apps                                       |
| `GET application.one`                                            | The full app                                       |
| `GET previewDeployment.all`                                      | An app's previews                                  |
| `GET github.one`                                                 | The GitHub App's credentials                       |
| `GET registry.all`                                               | Resolving `NEW_APP_ROLLBACK_REGISTRY` by name      |
| `POST application.update`                                        | New-app settings, preview port, preview env        |
| `POST domain.update`                                             | `NEW_DOMAIN_*` settings                            |
| `GET compose.one`                                                | A Compose service with its domains and deployments |
| `GET docker.getContainersByAppNameMatch`, `GET docker.getConfig` | The port a Compose service's container exposes     |
| `POST compose.redeploy`                                          | Making a Compose service's new domain work         |

| GitHub                                                        | For                                   | Permission                    |
| ------------------------------------------------------------- | ------------------------------------- | ----------------------------- |
| `POST/GET/DELETE /repos/{r}/deployments`, `POST …/statuses`   | Deployments, cleanup                  | Deployments: write            |
| `POST/PATCH /repos/{r}/check-runs`                            | Checks                                | Checks: write                 |
| `POST /repos/{r}/statuses/{sha}`                              | Fallback without checks               | Commit statuses: write        |
| `GET /repos/{r}/commits/{branch}`, `GET /repos/{r}/pulls/{n}` | The commit being built                | Contents, Pull requests: read |
| `DELETE /repos/{r}/environments/{name}`                       | Removing an empty preview environment | Administration: write         |
| `GET /repos/{r}/contents/{path}`                              | The Dockerfile's `EXPOSE` port        | Contents: read                |

| Cloudflare (below `/accounts/{id}/access`) | For                                       | Permission                                                           |
| ------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------- |
| `GET/POST/PUT policies`                    | The two policies                          | Access: Apps and Policies: edit                                      |
| `GET/POST/PUT/DELETE apps`                 | One application per address               | Access: Apps and Policies: edit                                      |
| `GET/POST identity_providers`              | Finding the one-time PIN, switching it on | Access: Organizations, Identity Providers, and Groups: read, or edit |

| Uptime Kuma (Socket.IO events)                                   | For                                   |
| ---------------------------------------------------------------- | ------------------------------------- |
| `login`, then the pushed `monitorList`, `notificationList`       | Signing in, finding existing monitors |
| `add`, `deleteMonitor`                                           | Creating and deleting monitors        |
| `pauseMonitor`, `resumeMonitor` (the monitor's id)               | Pausing while the app is stopped      |
| `getTags`, `addTag`, `addMonitorTag` (tag id, monitor id, value) | The `dokploy-bridge` tag              |
| `getMonitor`, `editMonitor` (the whole monitor)                  | Taking a monitor over in place        |

## Infrastructure and deployment

**Image.** `Dockerfile`: `node:24-alpine`, `package.json` and `src/` copied in (nothing to install), `DATA_DIR=/data` declared as a volume, `CMD ["node", "src/index.mjs"]`.

**Health.** `HEALTHCHECK` runs `src/healthcheck.mjs` every 60 seconds. It is healthy when the heartbeat file (`/tmp/dokploy-bridge.heartbeat`) was written within 3 minutes, or 3 poll intervals if that is longer. Because the heartbeat is written only at the end of a tick that could list Dokploy's apps, "unhealthy" means "has not done its job for minutes", not "the process is alive": a bridge that can't reach Dokploy shows as unhealthy in Docker and Dokploy.

**Running it.** Two supported ways, both on the Dokploy server:

- `docker-compose.yml` (the recommended way, independent of Dokploy's own lifecycle): builds the image, joins the external `dokploy-network` (so `http://dokploy:3000` resolves), keeps `/data` in a named volume, and mounts `/etc/dokploy/logs` read-only for log tails.
- As a Dokploy application built from the Dockerfile (managed from Dokploy's dashboard, but updated and restarted by what it watches), with a bind mount for `/data`. Its preview deployments must stay off: **two bridges must never run at once**, or every check and deployment is reported twice.

**Configuration** is environment variables only (`.env.example` lists them all with defaults). **Observing** it is its log (one line per thing it does, `LOG_LEVEL=debug` for more) and the GitHub UI itself.

**Updating** is pulling and rebuilding. Keeping `/data` is what keeps it from treating everything as new.

## Testing and CI

All tests are in `tests/` and run with Node's built-in `node:test`, so there is nothing to install for them and no service to start. See [tests/README.md](tests/README.md).

- **Unit tests** (`tests/unit/`, one file per module). A context from `ctxWith()` with an in-memory store, a recording log, a scriptable Dokploy function and `fakeGitHub()`, an in-memory GitHub that stores deployments, statuses, check runs and environments, logs every call, and simulates a missing permission with `forbid: [[method, /path/]]`. Tests assert on what GitHub ended up with rather than exact call sequences. `core.test.mjs` covers the plumbing: the state file (atomic writes, a damaged file refused), the logger, both HTTP clients (headers, dry run, the API base for GitHub Enterprise, token caching, the JWT's lifetime, the error hints), `tick()`'s reading of both Dokploy shapes, per-app error isolation, and the health check run as a real process.
- **End to end** (`tests/e2e/bridge.test.mjs`): one local HTTP server plays Dokploy and a GitHub Enterprise API, and two real ticks run through the real clients: the baseline, then a new deployment that must be reported. It checks the API key header and verifies the GitHub App JWT's signature against a freshly generated key.
- **Image** (`tests/image.toml`): builds the image and checks that it refuses to start without an API key, explains a bad setting, holds only `package.json` and `src/`, declares `/data` and its health check, and that one pass against an unreachable Dokploy fails with the network hint.

**CI** is [prabhask5/standards](https://github.com/prabhask5/standards), which finds the suites by itself: Prettier, ESLint and the Markdown links, `pnpm test`, and the image. A test file nothing would run fails the build, and a failed test runs once more by itself and is reported as flaky if it then passes. The `ci / required` check gates merges into `main`, which takes squash-merged pull requests only.

## Decisions

- **Polling, not webhooks.** Dokploy has no outgoing webhooks for deploy status, and polling needs no inbound port or per-repository setup. Ten seconds is fast enough for a check to feel live. The cost is a few requests to Dokploy every ten seconds and up to ten seconds of delay.
- **Dokploy's GitHub App, not a new one.** It is already installed on the right repositories with most of the right access, so there is nothing for the owner to create. The cost: the bridge needs an owner or admin API key to read the App's key, and the owner grants a few extra permissions to that App.
- **Baseline on the first run.** Reporting history would flood GitHub and might post checks on old commits; only new work is reported. The same rule protects existing apps and domains from settings meant for new ones.
- **Delete closed previews, don't only mark them inactive.** Inactive deployments still crowd the Deployments sidebar, and a closed pull request should leave no trace there.
- **No dependencies.** Node 22 has `fetch`, `WebSocket` and RS256 signing built in. A hand-rolled JWT and a 120-line Socket.IO client cost less than a dependency tree in a process that holds a deployment platform's admin key.
- **One JSON file, not a database.** The state is small (a record per deployment and domain), is read once and rewritten atomically, and an owner can read and edit it. Records of old deployments are kept: a GitHub deployment id has to be remembered for as long as Dokploy might change that deployment's status.
- **`NEW_APP_*` variables, not a template app.** Earlier versions copied a template app's settings to new apps. It was hard to see what new apps would get. Explicit variables, each optional, replaced it.

## Limits and future work

- GitHub only. Docker Compose services are handled for their domains (settings, monitors, Access), not for deployments, checks or `NEW_APP_*`.
- Dokploy's API isn't a stable public API, so field names can change between versions; reading both shapes is how the bridge copes today.
- Uptime Kuma's Socket.IO events aren't a public API either. They were tried on 1.23.17, 2.0.0 and 2.5.13; a later version may differ.
- Build-log tails need the bridge on the server where builds run.
- `state.reported` grows with every deployment. At a few hundred bytes per record it would take a very busy server years to matter; pruning records of deployments Dokploy no longer lists would be the fix.
- A deployment Dokploy deletes while it is still `running` keeps its check open until a Dokploy outage closes it; closing a running check whose deployment Dokploy no longer lists, after a grace period, would be the fix.
- Work is sequential. With hundreds of apps a tick would take longer than the interval; processing apps with a small concurrency limit would be the first change.

## Glossary

- **Tick**: one pass of the main loop over every app.
- **Baseline**: the first tick, which records what exists and changes nothing; also an app or domain that existed by then.
- **New app / new domain**: one first seen after the baseline; the only kind the bridge changes.
- **Pending check**: an in-progress check posted for a build Dokploy hasn't recorded yet, adopted or closed later.
- **Preview**: a Dokploy preview deployment of a pull request, with its own domain and GitHub environment (`Preview (PR #n)`).
- **Orphan sweep**: the once-per-start search for preview environments with no live preview.
- **Provider**: a GitHub connection in Dokploy (`githubId`), with its App id, installation id and private key.
