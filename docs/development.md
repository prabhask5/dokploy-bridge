# Development

Everything you need to change dokploy-bridge and check the change. How the parts work is in [ARCHITECTURE.md](../ARCHITECTURE.md); the rules are in [CLAUDE.md](../CLAUDE.md).

## Setup

Node 22.18 or newer, with Corepack (it provides the pnpm version pinned in `package.json`).

```bash
corepack enable
pnpm install
git config core.hooksPath .githooks   # runs format and lint before every push
```

The bridge itself has no dependencies. The ones `pnpm install` brings are Prettier and ESLint.

## Commands

| Command                        | What it does                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------- |
| `pnpm test`                    | Every test under `tests/` (Node's built-in runner; no services, ~1 second)      |
| `pnpm lint`                    | ESLint                                                                          |
| `pnpm format` / `format:check` | Prettier: rewrite, or only check                                                |
| `standards run image`          | Builds the Docker image and checks it against `tests/image.toml` (needs Docker) |
| `pnpm start`                   | Runs the bridge with the current environment                                    |

CI is [prabhask5/standards](https://github.com/prabhask5/standards), which finds and runs all of it by itself. With its command [installed](https://github.com/prabhask5/standards#on-your-computer), `standards check` runs the format, the lint and the tests your change can affect, as the pre-push hook does before every push. Skip it once with `git push --no-verify`.

One test file, or the tests whose name matches:

```bash
node --test tests/unit/domains.test.mjs
node --test --test-name-pattern=sweep "tests/**/*.test.mjs"
```

How the tests are built (the fake GitHub, the fake Dokploy, the end-to-end server) is in [tests/README.md](../tests/README.md).

## Trying it against a real Dokploy, safely

`DRY_RUN` sends every read and logs every write instead of sending it. `ONCE` runs one pass and exits.

```bash
DOKPLOY_API_KEY=… DOKPLOY_URL=https://dokploy.example.com DATA_DIR=./data-dev \
DRY_RUN=true ONCE=true LOG_LEVEL=debug pnpm start
```

- The first pass is the baseline: it records what exists and changes nothing. Run it twice to see what a normal pass would do.
- Use a throwaway `DATA_DIR` (`data-dev/` is ignored by git and Docker; delete it when done). A dry run's state marks deployments as already reported, so it must never be the state of a real bridge.
- From outside the Dokploy server, `DOKPLOY_URL` is the dashboard's public address. Build-log tails will say the log isn't readable, because the logs are files on the server.

## A local Uptime Kuma

For work on monitors, [`dev/compose.yml`](../dev/compose.yml) runs Uptime Kuma 2. The bridge speaks 1.23 too: set `KUMA_VERSION=1.23.17` to try that one.

```bash
docker compose -f dev/compose.yml up -d
# create the admin user at http://127.0.0.1:3001, then:
KUMA_URL=http://127.0.0.1:3001 KUMA_USERNAME=admin KUMA_PASSWORD=… \
DOKPLOY_API_KEY=… DOKPLOY_URL=… DATA_DIR=./data-dev ONCE=true pnpm start
docker compose -f dev/compose.yml down -v   # remove it and its data
```

Monitors are only made for domains added after the domain feature's first pass, so add a domain to an app in Dokploy between two runs.

## Making a change

1. Read the section of [ARCHITECTURE.md](../ARCHITECTURE.md) for the part you change.
2. Write or change the test first (`tests/unit/<module>.test.mjs`), then the code.
3. A new setting goes in `src/config.mjs`, `.env.example` and the README's table.
4. Update ARCHITECTURE.md in the same pull request when how something works changes.
5. Open a pull request. `ci / required` must be green before it can merge, and it is squash-merged.
