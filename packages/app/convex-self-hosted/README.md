# Self-hosted Convex backend (local dev)

Day-to-day development runs on a Convex backend in Docker on this PC. The cloud deployment
`dev:grand-finch-267` stays as pre-production, and the published sites use it.

| Part                | Where                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend API         | `https://dev-api.bonobo-senate.com` (tunnel) and `http://127.0.0.1:3210` (this PC)                                                                                  |
| Backend HTTP routes | `https://dev-site.bonobo-senate.com` (tunnel) and `http://127.0.0.1:3211`                                                                                           |
| Dashboard           | `http://127.0.0.1:6791` (log in with `CONVEX_SELF_HOSTED_ADMIN_KEY`)                                                                                                |
| Cloudflare tunnel   | `bonobo-senate-dev`, runs as the `tunnel` container                                                                                                                 |
| Files bucket        | R2 `bonobo-senate-local-files`                                                                                                                                      |
| Workers             | `bonobo-senate-local-r2-upload-finalizer`, `bonobo-senate-local-r2-media-transformer`, `bonobo-senate-local-plugin-runner` (`--env local` in each `wrangler.jsonc`) |
| Upload events       | R2 notification on the local bucket, queue `bonobo-senate-local-r2-upload-events`                                                                                   |
| Polar webhook       | Sandbox endpoint `bs-press-local-self-hosted` to `https://dev-site.bonobo-senate.com/polar/events`                                                                  |

## Secrets

All secrets live in `packages/app/.env.self-hosted.local`. Git ignores it (`**/*.local`). Never commit it
and never print it. Each entry has a comment that says what it is, where it is used, and how to rotate it.

The same file is read by Docker Compose (`--env-file`), the Convex CLI (`--env-file`) and Vite
(`--mode self-hosted`, only `VITE_*` names reach the browser).

The backend's Convex env (`convex env list --env-file .env.self-hosted.local`) is a copy of the cloud env
with these changes: its own `R2_*` keys and bucket, `LIST_CURSOR_SECRET`, `CLOUDFLARE_EVENTS_SECRET`,
plugin runner and media transformer URLs and secrets, `POLAR_WEBHOOK_SECRET`, `VITE_CONVEX_HTTP_URL`
(the tunnel site URL) and `APP_BASE_URL` (`http://localhost:5173`). Liveblocks names are left out.

## Start and stop

Run from `packages/app`. Docker Desktop must be running.

```powershell
docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d
docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local stop
```

`stop` keeps the data. The data is in the Docker volume `bonobo-senate-convex-data`. `down -v` deletes
it, so do not use `-v` unless you want an empty backend.

Check it: `curl https://dev-api.bonobo-senate.com/version` answers 200. Logs:
`docker logs bonobo-senate-convex-backend-1`.

## Use it

```powershell
vp env exec pnpm --dir packages/app run dev:self-hosted      # Vite against the local backend
vp env exec pnpm --dir packages/app run convex:self-hosted   # watcher that pushes convex/ to it
```

Every other Convex CLI command needs `--env-file .env.self-hosted.local`, for example
`vp env exec pnpm --dir packages/app exec convex logs --env-file .env.self-hosted.local`. Without it,
the CLI reads `.env.local` and talks to the cloud deployment.

The CLI uses `http://127.0.0.1:3210` on purpose. Cloudflare stops requests over 100 MB and responses
that take more than 100 seconds, so large pushes, imports and exports must not go through the tunnel.

The push rules from the `convex-admin-ops` skill still apply: the watcher pushes the whole working tree,
so run it only while every uncommitted change is yours.

## Shared with the cloud

These services are the same for both deployments. Work on the local backend can change what the cloud
sees:

- **Clerk** (dev instance). Deleting an account on the local backend deletes the Clerk user, and the
  cloud loses it too.
- **Polar sandbox.** Local usage events charge the same sandbox customers. Polar sends every webhook to
  both endpoints, so both backends see the same subscription and credit changes.
- **Modal, AI providers, GitHub, browser and code runners.** Local runs use the same keys and cost the
  same money.

## Re-import data from the cloud

An export is a read-only copy of the cloud. It does not include pending scheduled functions. Check the
cost first (database reads, about $0.22 per GB) and do not export during a cloud data migration.

1. `convex export --path <zip>` (cloud, through `.env.local`).
2. `convex import --replace-all --yes --env-file .env.self-hosted.local <zip>`. Ids stay the same.
3. Before the backend runs imported work against shared services, check its queues: deletion requests,
   Polar cancel jobs, the usage event outbox, browser wipes, Workpool `work` and `pendingStart` tables,
   and plugin schedules.

The local bucket only has the objects that were copied. After a re-import, copy new objects from the
cloud bucket with a read-only token, and keep their ETags (server-side copies compare them).

## Workers

Deploy a local Worker from its package folder with `vp env exec pnpx wrangler deploy --env local`. Its
secrets are in the secrets file: `CLOUDFLARE_EVENTS_SECRET` (finalizer `EVENTS_SECRET`, with
`CONVEX_HTTP_URL` set to the tunnel site URL), `LOCAL_MEDIA_TRANSFORMER_SECRET` (transformer
`MEDIA_TRANSFORMER_SECRET`), `PLUGIN_RUNNER_SECRET` and `PLUGIN_RUNNER_HOST_SECRET` (runner).

The shared browser and code runners block `bonobo-senate.com`, which covers `dev-api` and `dev-site`,
and the local Worker hosts. When you add a local Worker, add its host to `BROWSER_WEB_DENIED_HOSTS` in
`packages/browser-runner/wrangler.jsonc` (the `dev` env) and `PRESS_DENIED_HOSTS` in
`packages/code-execution-runner/wrangler.jsonc`.

## Check the pipelines

- **Uploads.** After an upload, `docker logs bonobo-senate-convex-backend-1` shows
  `POST /api/r2/event` with 204 from the tunnel, and the `files_r2_assets` doc gets `etag` and
  `storedFileBytes`. On 2026-12-02 R2 sent no event for the first browser upload into the new bucket.
  Later uploads worked. If an asset stays without `etag`, put the same bytes again at the same key in
  `bonobo-senate-local-files` (`wrangler r2 object get`, then `put`). That sends a new event, and the
  ETag does not change. Without it, the hourly cleanup retries the upload only after 24 hours.
- **Polar webhooks.** The backend's Polar token cannot read webhook deliveries. To send a test event,
  create a sandbox customer through the API and delete it again. Each step sends two events to both
  endpoints, and both backends ignore a customer with no external id. Expect `POST /polar/events` with
  202 in the backend logs.

## Upgrade

Keep the backend and dashboard images on the same revision. Change both tags in `docker-compose.yml`,
then run `up -d`. Read the Convex self-hosting upgrade notes first; some upgrades need an export and
import.

## Known gaps

- Three plugins have their own backend, and each backend talks to the cloud only: Council (the
  `bonobo-council-service` Worker), Chitchat and Gmail (their own Convex deployments). Their pages and
  jobs do not work on the local backend. The other plugins run in the local plugin runner or call
  outside services only, so they work here.
- The local data is a copy of the cloud from 2026-12-02 08:50 UTC, taken while the S9 search migration
  was still running on the cloud. The local backend runs the S9 bridge code, but its S9 data steps
  stopped at that point. Once S9 finishes on the cloud, re-import the cloud data (see above) before you
  push the S9 strict code here.
