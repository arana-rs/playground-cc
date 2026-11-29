---
title: Hosting
description: Serving playground-cc 0.1 with the Compose file.
sidebar:
  order: 3
---

The repository ships a Docker Compose file that serves the built site with
static-web-server and nothing else.

```sh
pnpm install --frozen-lockfile
pnpm --filter web build
docker compose -f deploy/compose.yaml up -d
```

- It serves `web/dist/` on port 8080 of every interface. `PLAYGROUND_PORT`
  changes the port; behind a reverse proxy of your own, set
  `PLAYGROUND_HOST_IP=127.0.0.1` so only the proxy reaches it.
- The container runs as an unprivileged user, with a read-only file system and
  no capabilities. The image is pinned by digest.
- Its configuration is `deploy/static-web-server.toml`. It sends the security
  headers (a strict Content-Security-Policy, `X-Content-Type-Options`,
  `Referrer-Policy` and `Cross-Origin-Opener-Policy`) on every response, 404s
  included, and `Cache-Control: no-cache`, so a new release shows on the next
  load. Directory listing and hidden files are off.
- TLS, the hostname and HSTS are up to you, in your proxy. Serve the playground
  on an origin of its own: nothing else on the same scheme, host and port.

## Source code (AGPL)

The settings menu links to the source code of the build. By default it points
to the official repository at the release's tag. If you serve a modified build,
set `VITE_SOURCE_URL` to its exact source when you build it, as the AGPL
requires:

```sh
VITE_SOURCE_URL=https://example.org/your/fork pnpm --filter web build
```
