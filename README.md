<img src="assets/icon.svg" alt="" width="88" align="right">

# dokploy-bridge

Vercel-style GitHub integration for a self-hosted [Dokploy](https://dokploy.com). Every push and pull request gets a deployment in GitHub's Deployments view and a ✅ or ❌ check with a build report, and previews clean themselves up when the PR closes. A small companion container that you run next to Dokploy, with nothing to set up per repository.

## Features

- **Checks on every commit.** A check named `Dokploy` (production) or `Dokploy Preview` (pull requests) spins while Dokploy builds. It then ends ✅ with the live URL and build time, or ❌ with the error and the last lines of the build log, with the app's secrets masked.
- **GitHub Deployments.** Each deploy shows up as `Production` or `Preview (PR #n)` in the repository's Deployments sidebar, with a **View deployment** button on the pull request.
- **Previews that clean up.** When a pull request is closed or merged and Dokploy removes its preview, the preview's GitHub deployments and environment are deleted. The Deployments view only lists what's live.
- **Settings for new apps.** Apps you create can start with rollbacks, your build type and your preview settings (wildcard domain, HTTPS, certificate, limit, collaborators only), set once from `NEW_APP_*` variables. For apps from GitHub, the preview port follows the app's first domain, and previews use the production environment variables until you set your own.
- **Domains that just work.** A domain you add can get HTTPS, your certificate setting and the port from the app's Dockerfile `EXPOSE`, set once from `NEW_DOMAIN_*` variables, so you only type the host. For a Docker Compose service, type the host and pick the service. See [Compose services](#compose-services).
- **Uptime monitors.** With [Uptime Kuma](https://github.com/louislam/uptime-kuma) 1.23 or 2, a domain you add, to an app or a Compose service, gets a monitor once it has deployed. Removing the domain or the app deletes the monitor; stopping the app pauses it until the app runs again. A monitor you made by hand for a Dokploy domain is taken over, with its history. Every monitor the bridge looks after carries the `dokploy-bridge` tag. Preview domains get none. See [Uptime monitors](#uptime-monitors).
- **A sign-in in front of an app.** `access: protected` in an app's description puts its domains behind Cloudflare Access (email and one-time PIN), with the paths you list left open. The path Uptime Kuma checks always stays open. See [Cloudflare Access](#cloudflare-access).
- **Leaves what exists alone.** On its first run the bridge only records the apps and deployments already there; it doesn't change or report them.

## Self-hosting

You need a Dokploy server whose apps deploy from the **GitHub** provider (Git URLs, GitLab, Bitbucket and Gitea aren't supported), and Docker on that server. The bridge talks to Dokploy's API over Dokploy's Docker network, and to GitHub as the GitHub App Dokploy already uses. It needs no webhooks, no ports and no app of its own.

### Quick start

The recommended way: the bridge runs on its own, next to Dokploy rather than inside it. On the Dokploy server:

```bash
git clone https://github.com/prabhask5/dokploy-bridge.git && cd dokploy-bridge
cp .env.example .env
nano .env                  # set DOKPLOY_API_KEY, and ideally DOKPLOY_PUBLIC_URL
docker compose up -d --build
docker compose logs -f     # "dokploy-bridge <version> starting", then "baseline: N existing app(s)"
```

Then push a commit to any app's repository, and its check appears on GitHub within a few seconds.

Run this way, the bridge doesn't depend on the thing it reports on. Dokploy can be updated, reinstalled or broken without taking the bridge down with it, and the bridge never reports its own deploys. To update the bridge, run `git pull && docker compose up -d --build`.

**While Dokploy is down**, the bridge keeps trying on every pass and logs why, once. After three minutes without a successful pass its container turns unhealthy, so whatever watches your containers notices. After ten minutes, the checks still spinning on GitHub are closed as neutral, "Dokploy stopped answering", since nothing can tell how those builds ended. When Dokploy answers again, the bridge logs how long it was gone and posts each of those builds' real result in a new check. Uptime Kuma's monitors run in Kuma, and keep checking your sites whether the bridge or Dokploy is up or not.

### How it stays reliable

- **A check always ends.** Each check and deployment it makes on GitHub is written down as soon as GitHub returns its id, so a pass that fails or is stopped halfway carries on next time instead of leaving a check that spins for ever. A build Dokploy never records is closed two minutes after it stops, and one that was running when Dokploy went down after ten minutes.
- **Nothing is deleted on a hiccup.** A domain, app or preview must be missing from Dokploy's answers on two passes at least five minutes apart before its monitor or GitHub deployments are removed, and more than `KUMA_MAX_DELETES_PER_TICK` monitor deletions at once are refused.
- **Brief outages are retried.** Reads and updates that get no answer, or a 502, 503 or 504, are sent again twice within a few seconds. GitHub's rate limit pauses GitHub calls until it resets, without switching checks off. A GitHub token that stops working is replaced.
- **Stopping is safe.** `docker stop` lets the current pass finish (up to eight seconds) and saves the state before exiting.
- **The state file survives a power cut.** It is flushed to disk on every write, and the previous copy is kept as `state.json.bak`; if the file is ever damaged, the bridge starts from that copy and says so.

`DOKPLOY_API_KEY` must belong to a Dokploy **owner or admin** (_Settings → Profile → API/CLI_). Only they can read the GitHub App's private key, which the bridge needs to act as that app.

### Running it inside Dokploy instead

The bridge can also be deployed as a Dokploy app itself. It is then managed from Dokploy's dashboard like your other apps, but it is updated, restarted and rolled back by the tool it watches, and its own deploys show up in its own checks:

1. **Create an application** from this repository, with the **Dockerfile** build type.
2. **Environment:** the variables from [`.env.example`](.env.example).
3. **Advanced → Volumes:**
   - a bind mount from a host folder (e.g. `/opt/dokploy-bridge/data`) to `/data`
   - optionally `/etc/dokploy/logs` to `/etc/dokploy/logs`, for build logs in checks
4. **Turn Preview Deployments off** for this app. A preview would start a second bridge, and every check and deployment would be reported twice.
5. **Deploy.** Dokploy apps join `dokploy-network`, so the default `DOKPLOY_URL` works.

**Only ever run one bridge** per Dokploy server.

### GitHub permissions

The bridge uses the GitHub App that Dokploy created when you connected GitHub. In _GitHub → Settings → Developer settings → GitHub Apps → (your Dokploy app) → Permissions_, give it:

| Repository permission   | Access         | Used for                                                                     |
| ----------------------- | -------------- | ---------------------------------------------------------------------------- |
| Checks                  | Read and write | Check runs. Without it the bridge falls back to plain commit statuses.       |
| Deployments             | Read and write | The Deployments view, and deleting closed PRs' deployments                   |
| Commit statuses         | Read and write | The fallback when Checks is missing                                          |
| Contents, Pull requests | Read           | Finding the commit being built (Dokploy's app usually already has these)     |
| Administration          | Read and write | Optional. Deleting the empty `Preview (PR #n)` environment after a PR closes |

After changing permissions, GitHub asks you to **accept them** on each installation (_Settings → Applications → Installed GitHub Apps → Configure_).

### Environment variables

Only `DOKPLOY_API_KEY` is required. All of them are listed with their defaults in [`.env.example`](.env.example).

| Variable                                                                                                                                                                                                                        | Purpose                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DOKPLOY_API_KEY`                                                                                                                                                                                                               | An owner or admin API key. Required.                                                                                                                                                                   |
| `DOKPLOY_PUBLIC_URL`                                                                                                                                                                                                            | Your dashboard's public address, for "Open in Dokploy" links on GitHub.                                                                                                                                |
| `DOKPLOY_URL`                                                                                                                                                                                                                   | Where the bridge reaches Dokploy's API. Default `http://dokploy:3000`.                                                                                                                                 |
| `POLL_SECONDS`                                                                                                                                                                                                                  | How often to check Dokploy. Default `10`.                                                                                                                                                              |
| `IGNORE_APPS`                                                                                                                                                                                                                   | Comma-separated apps to leave alone. An app can also opt out with `dokploy-bridge: off` in its description.                                                                                            |
| `PREVIEW_PORT_SYNC`, `PREVIEW_ENV_INHERIT`                                                                                                                                                                                      | Turn the preview follow-ups for new apps off.                                                                                                                                                          |
| `NEW_APP_ROLLBACK_REGISTRY`                                                                                                                                                                                                     | Turn rollbacks on for new apps, using this registry (its name or ID in Dokploy).                                                                                                                       |
| `NEW_APP_BUILD_TYPE`                                                                                                                                                                                                            | Build type for new apps, such as `dockerfile`. Only replaces Dokploy\'s default (Nixpacks), never a type you picked.                                                                                   |
| `NEW_APP_PREVIEWS`, `NEW_APP_PREVIEW_WILDCARD`, `NEW_APP_PREVIEW_HTTPS`, `NEW_APP_PREVIEW_CERTIFICATE`, `NEW_APP_PREVIEW_LIMIT`, `NEW_APP_PREVIEW_COLLABORATORS_ONLY`                                                           | Preview settings for new apps, applied once they deploy from GitHub. Unset ones keep Dokploy's default.                                                                                                |
| `NEW_DOMAIN_HTTPS`, `NEW_DOMAIN_CERTIFICATE`, `NEW_DOMAIN_PORT_FROM_DOCKERFILE`                                                                                                                                                 | Settings for domains added from now on, applied once. The port is read from the Dockerfile's last `EXPOSE` (Dockerfile builds from GitHub), or from the running container (Compose services).          |
| `KUMA_URL`, `KUMA_USERNAME`, `KUMA_PASSWORD`                                                                                                                                                                                    | Turn uptime monitors on. The user must not have 2FA on.                                                                                                                                                |
| `KUMA_MONITOR_INTERVAL`, `KUMA_MONITOR_RETRIES`, `KUMA_MONITOR_RETRY_INTERVAL`, `KUMA_MONITOR_TIMEOUT`, `KUMA_MONITOR_RESEND`, `KUMA_MONITOR_EXPIRY_NOTIFICATION`, `KUMA_MONITOR_MAX_REDIRECTS`, `KUMA_MONITOR_ACCEPTED_STATUS` | Settings for new monitors. Defaults `60`, `2`, `20`, `48`, `0`, `true`, `10`, `200-299`.                                                                                                               |
| `KUMA_MONITOR_NOTIFICATIONS`                                                                                                                                                                                                    | Comma-separated notification names. Default: the ones marked default in Kuma.                                                                                                                          |
| `KUMA_MAX_DELETES_PER_TICK`                                                                                                                                                                                                     | Refuse to delete more monitors than this at once. Default `3`.                                                                                                                                         |
| `KUMA_ADOPT`                                                                                                                                                                                                                    | Take over monitors made by hand for Dokploy domains, keeping their history (never ones another tool or you marked as yours: see `KUMA_KEEP_TAGS`). `false`: only tag the bridge's own. Default `true`. |
| `KUMA_KEEP_TAGS`                                                                                                                                                                                                                | Comma-separated tags that keep a monitor from being taken over. Default `manual`; empty for none.                                                                                                      |
| `KUMA_PAUSE_STOPPED`                                                                                                                                                                                                            | Pause the monitors the bridge made while their app is stopped in Dokploy, resume them when it runs. Default `true`.                                                                                    |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ACCESS_EMAILS`                                                                                                                                                     | Turn [Cloudflare Access](#cloudflare-access) on: the token, the account, and the comma-separated addresses that may sign in. Set all three.                                                            |
| `GITHUB_DEPLOYMENTS`, `GITHUB_CHECKS`                                                                                                                                                                                           | Turn deployments or checks off. Without checks, the bridge uses commit statuses.                                                                                                                       |
| `PREVIEW_CLEANUP`, `DELETE_PREVIEW_ENVIRONMENTS`                                                                                                                                                                                | Turn cleanup off, or keep the empty environment (if you don't grant Administration).                                                                                                                   |
| `CHECK_NAME_PRODUCTION`, `CHECK_NAME_PREVIEW`                                                                                                                                                                                   | The check names. Default `Dokploy` and `Dokploy Preview`.                                                                                                                                              |
| `ENVIRONMENT_PRODUCTION`, `ENVIRONMENT_PREVIEW`                                                                                                                                                                                 | The GitHub environment names. The preview one must contain `{pr}`.                                                                                                                                     |
| `LOG_TAIL_LINES_SUCCESS`, `LOG_TAIL_LINES_FAILURE`                                                                                                                                                                              | Lines of the build log in a check. `0` for none.                                                                                                                                                       |
| `DRY_RUN`                                                                                                                                                                                                                       | `true` logs every change instead of making it.                                                                                                                                                         |
| `LOG_LEVEL`                                                                                                                                                                                                                     | `debug` for more detail.                                                                                                                                                                               |

### Compose services

The bridge looks after the domains of Docker Compose services and stacks as it does those of apps: the `NEW_DOMAIN_*` settings, the uptime monitor with the same lines in the description, and [Cloudflare Access](#cloudflare-access). In Dokploy you type the host and pick the service; its form asks for the service, and the bridge does the rest.

- **The port** is one the service's container exposes: the domain's own if it is among them, or the only one, or a usual web port (80, 8080, 3000 and so on). If it picks the wrong one, set the port in Dokploy; the bridge sets it only once.
- **The service is deployed again.** Dokploy applies a Compose domain only when it deploys the service, so the bridge asks for that once per new or renamed domain, for a service that is running. It deploys what is saved in Dokploy, so edits you haven't deployed yet go live with it. Docker restarts only the containers that changed. `NEW_DOMAIN_REDEPLOY=false` leaves it to you, and so does having no other `NEW_DOMAIN_*` setting.
- **Removing a domain** deletes its monitor. The address itself keeps working until you deploy the service again.
- **Domains already there** when the bridge first sees Compose services are left as they are. To hand one over, remove it in Dokploy and add it again.
- Checks, GitHub Deployments and the `NEW_APP_*` settings are for apps only.

### Uptime monitors

Uptime Kuma has no API for monitors; the bridge signs in the way Kuma's own web page does. It needs to reach Kuma, for example by connecting Kuma's container to Dokploy's network:

```bash
docker network connect dokploy-network uptime-kuma   # then KUMA_URL=http://uptime-kuma:3001
```

Each app's monitor can be tuned with lines in its Dokploy description:

```
monitor: Stellar Planner    the monitor's name (default: the app's name), or "off" for none
health: /api/health         the path to check (default: the domain's root)
keyword: ok                 makes it a keyword monitor that needs this text in the response
```

- Domains that existed when the feature was turned on keep their settings, and get no new monitor.
- Every monitor the bridge looks after carries the `dokploy-bridge` tag, so you can tell it from other tools' and your own.
- If a monitor you made by hand already checks a Dokploy domain, the bridge takes it over in place, keeping its history and its place on status pages. It gets the tag and the bridge's description, interval and retries, and the `health:` path if the app names one. From then on it is paused and deleted like the bridge's own. One you had paused (say, while the app was scaled down) is resumed once the app runs. Each change is logged in one line.
- A monitor another tool or you marked as yours is never touched: one with a tag in `KUMA_KEEP_TAGS` (default `manual`), or whose description says another tool manages or made it ("Managed by …", "Created by …"). Tag a monitor `manual` to keep it yours, list your other tools' tags in `KUMA_KEEP_TAGS`, or set `KUMA_ADOPT=false` to keep them all yours.
- Monitors aren't added to any status page; that's left to you.

### Cloudflare Access

Put a sign-in in front of an app by adding a line to its description in Dokploy. Visitors enter their email address, get a one-time PIN, and stay signed in for a month. It works on Cloudflare's free plan.

#### Setup

You need a domain on Cloudflare whose DNS records are **proxied** (orange cloud) or go to a Cloudflare Tunnel.

1. **Turn on Zero Trust**, if you never have. In the [Cloudflare dashboard](https://dash.cloudflare.com), open _Zero Trust_, choose a team name and the **Free** plan. Cloudflare asks for payment details even for the free plan, and doesn't charge them.
2. **Copy your account ID.** In the dashboard, press Ctrl+K (⌘K on a Mac), type `Copy account ID` and select it.
3. **Make an API token.** Open [_My Profile → API Tokens_](https://dash.cloudflare.com/profile/api-tokens), then _Create Token → Create Custom Token_. Add these two permissions, choose your account under _Account Resources_, create the token and copy it (it is shown once):

   | Permission                                                      | Access | Used for                                                                             |
   | --------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------ |
   | Account → Access: Apps and Policies                             | Edit   | The applications and policies                                                        |
   | Account → Access: Organizations, Identity Providers, and Groups | Edit   | Finding the one-time PIN, and switching it on. Read is enough when it is already on. |

4. **Give them to the bridge**, in `.env` (or in the app's _Environment_ if the bridge runs inside Dokploy):

   ```bash
   CLOUDFLARE_API_TOKEN=your-token
   CLOUDFLARE_ACCOUNT_ID=your-account-id
   CLOUDFLARE_ACCESS_EMAILS=you@example.com,teammate@example.com
   ```

5. **Restart it:** `docker compose up -d` (or redeploy the app in Dokploy). The first log line now lists `Cloudflare Access`.
6. **Protect an app.** In Dokploy, edit the app's description and add these lines, with a path your app answers without a login as `health:`:

   ```
   access: protected
   health: /api/health
   ```

7. **Check it.** Within a few seconds the log says `app.example.com is behind the Cloudflare sign-in`. Open the app in a private window: Cloudflare asks for your email. From a terminal, the first command shows a redirect to `cloudflareaccess.com`, and the second your app's own answer:

   ```bash
   curl -sI https://app.example.com | grep -i location
   curl -s -o /dev/null -w '%{http_code}\n' https://app.example.com/api/health
   ```

#### Choosing what is protected

The lines are read on every pass, for apps that existed before the bridge too.

Everything behind the sign-in, except some paths:

```
access: protected
exempt: /api/public, /webhooks
```

Everything open, except some paths, which ask for the sign-in:

```
access: public
exempt: /admin, /internal
```

- **The sign-in** is Cloudflare's: an address in `CLOUDFLARE_ACCESS_EMAILS`, a PIN sent to it, and a session of a month.
- **A path covers everything below it**: `/admin` is also `/admin/users`. The more specific path wins. For a domain that has a path in Dokploy, `exempt:` is relative to it, like `health:`.
- **What Uptime Kuma checks is never blocked.** The `health:` path, and the path of every monitor Kuma has on the domain, stay open without being listed, even inside a path you protect. If the bridge's own monitor checked another path, it is moved to `health:`. A monitor on the domain's root is the one exception: opening the root would open everything, so give a protected app a `health:` line. Until then its monitor sees the sign-in page, not the app, and the log says so.
- **Removing the `access:` line** removes the protection after 5 minutes. Emptying the `CLOUDFLARE_*` variables doesn't: what is at Cloudflare stays, so remove the `access:` lines first. A value the bridge can't read (a typo) changes nothing, and is logged.
- **Only its own.** The bridge makes its own two policies and one Access application per address, all marked `(dokploy-bridge)`, and puts them right every 10 minutes. An address that already has somebody else's Access application is left as it is, and logged.

#### What it doesn't cover

- Requests that don't pass through Cloudflare. The domain's DNS record must be proxied (or go to a tunnel), and someone who can reach your server directly, such as on your home network, isn't asked to sign in.
- Preview deployments, which have their own domains and stay public.
- The first seconds of a new domain, until the next pass. Write the `access:` line before you add the domain.

### Updating, starting over, security

- **Updating:** `git pull && docker compose up -d --build`. Keep the `/data` volume, so nothing is reported twice.
- **Trying it first:** `DRY_RUN=true` shows what the bridge would do without changing anything.
- **Starting over:** stop the bridge and delete `state.json` from `/data`. The next start treats everything as already there.
- **Security:** the API key can do anything in Dokploy, and the bridge reads Dokploy's GitHub App key, so don't expose the container. It listens on no port. Check output is public on public repositories: env values are masked, but if your builds print other secrets, set `LOG_TAIL_LINES_*=0`.

### Troubleshooting

| You see                                           | What to do                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `cannot reach Dokploy at http://dokploy:3000`     | Run the bridge on `dokploy-network`, or set `DOKPLOY_URL`.                                                         |
| `cannot read the GitHub App private key`          | The API key isn't an owner's or admin's.                                                                           |
| `403 ... Resource not accessible by integration`  | A permission from the table above is missing, or not yet accepted on the installation.                             |
| `not reporting deployment ... no commit`          | A manual deploy or a rollback: there's no commit to put a check on. Nothing to fix.                                |
| `build log not readable` in a check               | Mount `/etc/dokploy/logs` into the container at the same path.                                                     |
| `environment kept (no Administration permission)` | Grant Administration, or set `DELETE_PREVIEW_ENVIRONMENTS=false` to keep the environments.                         |
| `Cloudflare ... -> 403`                           | The token lacks a permission from [Cloudflare Access](#cloudflare-access), or the account ID is another account's. |
| `nothing is protected: CLOUDFLARE_API_TOKEN, …`   | An app has an `access:` line, but the bridge has no Cloudflare settings: see [Setup](#setup).                      |
| An app says `access: protected` but opens freely  | Its DNS record isn't proxied by Cloudflare, or your computer reaches the server directly (home network, VPN).      |
| `cannot reach Uptime Kuma`                        | Connect Kuma's container to `dokploy-network`, or fix `KUMA_URL`.                                                  |

## Development

Prerequisites: Node 22.18 or newer (with Corepack, which provides pnpm). No services are needed for the tests.

```bash
corepack enable && pnpm install
git config core.hooksPath .githooks   # format and lint before every push
pnpm test                              # every test
```

- [docs/development.md](docs/development.md): commands, trying it against a real Dokploy safely, a local Uptime Kuma
- [ARCHITECTURE.md](ARCHITECTURE.md): how every part works, and why
- [tests/README.md](tests/README.md): how the tests are organised

## Project structure

```
src/         the bridge: main loop, Dokploy, GitHub and Uptime Kuma clients, the features
tests/       every test: unit, end to end against fake Dokploy and GitHub servers, the image
docs/        development guide
dev/         a local Uptime Kuma for development
assets/      the icon (icon.svg; icon.png to upload as the Dokploy app's icon)
```

## License

[MIT](LICENSE) © 2026 Claude Code
