# Self-hosted Convex backend (local dev)

Day-to-day development runs on a Convex backend in Docker on this PC. The cloud deployment
`dev:grand-finch-267` stays as pre-production, and the published sites use it.

Several PCs can each run their own backend. [pcs.ts](pcs.ts) lists the public names of every PC. This
page names the first PC (`rt0n`). On another PC, read its names from `pcs.ts`.

| Part                | Where                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend API         | `https://dev-api.bonobo-senate.com` (tunnel) and `http://127.0.0.1:3210` (this PC)                                                                                  |
| Backend HTTP routes | `https://dev-site.bonobo-senate.com` (tunnel) and `http://127.0.0.1:3211`                                                                                           |
| Dashboard           | `http://127.0.0.1:6791` (log in with `CONVEX_SELF_HOSTED_ADMIN_KEY`)                                                                                                |
| Built app           | `http://localhost:4173`. A PC with an `appUrl` in `pcs.ts` also has a public one (see "Public app address")                                                         |
| Cloudflare tunnel   | `bonobo-senate-dev`, runs as the `tunnel` container                                                                                                                 |
| Files bucket        | R2 `bonobo-senate-local-files`                                                                                                                                      |
| Workers             | `bonobo-senate-local-r2-upload-finalizer`, `bonobo-senate-local-r2-media-transformer`, `bonobo-senate-local-plugin-runner` (`--env local` in each `wrangler.jsonc`) |
| Upload events       | R2 notification on the local bucket, queue `bonobo-senate-local-r2-upload-events`                                                                                   |
| Polar billing       | Sandbox organization `bonobo-senate-local`, endpoint `bs-local` at `https://dev-site.bonobo-senate.com/polar/events` (see "Local Polar sandbox")                    |
| Clerk               | Its own development instance "Bonobo Senate local" (not the cloud's instance)                                                                                       |
| Plugin backends     | Chitchat and Gmail in Docker, Council as the `bonobo-council-local` Worker (see "Plugins with their own backend")                                                   |

## Secrets

All secrets live in `packages/app/.env.self-hosted.local`. Git ignores it (`**/*.local`). Never commit it
and never print it. Each entry has a comment that says what it is, where it is used, and how to rotate it.

The same file is read by Docker Compose (`--env-file`), the Convex CLI (`--env-file`) and Vite
(`--mode self-hosted`, only `VITE_*` names reach the browser).

The backend's Convex env (`convex env list --env-file .env.self-hosted.local`) is a copy of the cloud env
with these changes: its own `R2_*` keys and bucket, `LIST_CURSOR_SECRET`, `CLOUDFLARE_EVENTS_SECRET`,
plugin runner and media transformer URLs and secrets, `POLAR_ORGANIZATION_TOKEN`, `POLAR_WEBHOOK_SECRET`, `CLERK_SECRET_KEY` and
`CLERK_FRONTEND_API_URL` (the local Clerk instance), `MCP_DENIED_HOSTS` (adds the cloud plugin backends),
`VITE_CONVEX_HTTP_URL` (the tunnel site URL) and `APP_BASE_URL` (this PC's `appUrl`, or
`http://localhost:4173` without one). The built app's origins are also in `ALLOWED_ORIGINS` for HTTP requests,
plugin frames and Polar returns. Liveblocks names are left out. `resync.mjs fence` and `resync.mjs live` write
this env (see "Re-sync from the cloud"). `GITHUB_MOUNTS_SYNC_CRON` is in this env too: it says when this
backend copies the app's GitHub repo. Without it, that job is off. After you change it, deploy again.
`PLUGIN_VERSIONS_KEEP_COUNT` says how many versions of each plugin keep their source files. It works without
a deploy.

The Chitchat and Gmail backends keep their secrets in `.env.self-hosted.local` in their own plugin repo,
because the Convex CLI reads one env file per backend and the names would clash.

## Start and stop

Open the built app at `http://localhost:4173`. After the first checkout or a pull, rebuild it
from the repo root. This command builds static files with the local settings and replaces the
frontend container after its image is ready.

nginx serves precompressed JavaScript and CSS with one worker under the half-CPU limit.
The browser caches files in `/assets/` by their build hash and checks the HTML again on each visit.

```powershell
vp env exec pnpm --dir packages/app run build:self-hosted
```

Run the following commands from `packages/app` with Docker Desktop running.

```powershell
docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d
docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d dashboard
docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local --profile dashboard stop
```

The second command starts the optional dashboard. The frontend, backend and tunnel restart with Docker
unless manually stopped. Start Gmail and Chitchat once with their own Compose files. They use the same
restart policy. For unattended startup after sign-in, enable **Start Docker Desktop when you sign in**
in Docker Desktop settings. It is off after an install.

An agent must not start Docker Desktop from its own shell. When the agent's session ends, its programs
can end too, and then the whole stack is down. On December 23 it was down for 19 minutes. The cause is
likely, not proven: Docker ended in the same minute as the session that had started it. Sign in to Windows
again, or start it through Explorer, with the full path of the program:

```powershell
Start-Process explorer.exe '"<path>\Docker Desktop.exe"'
```

Docker can also end by itself, and nothing starts it again. On December 24 at 10:22 UTC its program
`com.docker.backend.exe` (Docker Desktop 4.103.0) ended with `exit status 0xc0000005`, a memory access error.
The whole stack was down for 5 minutes, until somebody started Docker. The logs show no cause. To see if this
happened again, search for `exit status` in `%LOCALAPPDATA%\Docker\log\host\monitor.log*`.

`stop` keeps the data. The default volume is `bonobo-senate-convex-data`. After a restore to a fresh
volume, stop both backends and set `BONOBO_CONVEX_DATA_VOLUME` in the ignored local env file to the
verified volume name. Check the mount with `docker inspect` after startup. Keep the old volume and its
matching env backup for rollback. Use `stop` when switching volumes.

Check it: `curl https://dev-api.bonobo-senate.com/version` answers 200. Logs:
`docker logs bonobo-senate-convex-backend-1`.

## Check resource use

Leave the app idle for ten minutes. In PowerShell, run:

```powershell
$services = docker ps --format '{{.Names}}' | Where-Object { $_ -match '^bonobo-(senate|gmail|chitchat)-convex-' }
docker stats --no-stream $services
Get-Process vmmemWSL | Select-Object ProcessName, @{n='GiB'; e={[math]::Round($_.WorkingSet64 / 1GB, 2)}}
```

Docker shows memory and CPU for each running service. Task Manager's Performance tab shows CPU and
memory for the whole PC. The WSL process includes other projects and the Linux file cache.

WSL may take half of the PC's memory. On a PC with 32 GB, write this to `%USERPROFILE%\.wslconfig` before
Docker starts, so Windows keeps enough:

```ini
[wsl2]
memory=12GB
```

## Use it

Use the built app for daily work. Start Vite on port 5173 when editing the UI with hot reload.

Use the `localhost` spelling in the browser so Clerk and backend origin checks match. Polar checkout
returns to the page that opened it. Gmail completes OAuth on the plugin's public callback, then the
user returns to the original app tab. Plugin frames still use the public Convex site URL.

```powershell
vp env exec pnpm --dir packages/app run dev:self-hosted      # Vite against the local backend
vp env exec pnpm --dir packages/app run convex:self-hosted   # watcher that pushes convex/ to it
```

For a browser on this PC, set these values in `.env.self-hosted.local`:

```dotenv
VITE_CONVEX_BROWSER_URL=http://127.0.0.1:3210
VITE_CONVEX_BROWSER_HTTP_URL=http://127.0.0.1:3211
```

The app sends Convex queries to port 3210 and HTTP requests such as sign-in and chat to port 3211.
The app uses both values only on `localhost`. On the public app address the same build uses the public hosts.
Keep `VITE_CONVEX_URL` and `VITE_CONVEX_HTTP_URL` on their public tunnel addresses. Plugin frames use these
exact origins for their connection policy, session tokens and backend selection. Copied API examples and
external callbacks also need an address reachable outside this PC.

Every other Convex CLI command needs `--env-file .env.self-hosted.local`, for example
`vp env exec pnpm --dir packages/app exec convex logs --env-file .env.self-hosted.local`. Without it,
the CLI reads `.env.local` and talks to the cloud deployment.

Do not run `convex dev` with `--env-file .env.self-hosted.local` yourself, not even with `--once`. With a
self-hosted URL the CLI removes `CONVEX_DEPLOYMENT` from `.env.local` and writes the local URL there, so
plain commands and `pnpm run dev` stop reaching the cloud. `convex:self-hosted` runs
[convex-dev.mjs](convex-dev.mjs), which puts `.env.local` back. For a one-shot push, use
`convex deploy --env-file .env.self-hosted.local --typecheck disable -y`; it does not write `.env.local`.

The CLI uses `http://127.0.0.1:3210` on purpose. Cloudflare stops requests over 100 MB and responses
that take more than 100 seconds, so large pushes, imports and exports must not go through the tunnel.

The push rules from the `convex-admin-ops` skill still apply: the watcher pushes the whole working tree,
so run it only while every uncommitted change is yours.

## Public app address

A PC with an `appUrl` in [pcs.ts](pcs.ts) also serves the built app on that address, through its tunnel. The
container port stays on `127.0.0.1`. Anybody can open the address and gets an anonymous account, like on the
published sites.

The address must be in all of these places:

| Place                                                                                                         | What breaks without it                                 |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| The DNS record of the host, to this PC's tunnel. `cloudflared.yml` does not make it.                          | The name does not open.                                |
| [cloudflared.yml](cloudflared.yml), to `http://frontend:80`. Restart the tunnel after a change.               | The page answers 404.                                  |
| `ALLOWED_ORIGINS` of the backend. `fence` and `live` add it.                                                  | Sign-in, chat, plugin pages and the return from Polar. |
| `r2-files-cors.<wranglerEnv>.json`, set on the files bucket ([command](../../r2-upload-finalizer/README.md)). | Documents, images and uploads.                         |
| `BROWSER_APP_ORIGINS` in the `wrangler.jsonc` of this PC's browser runner. Deploy it after a change.          | Uploads from the computer into the cloud browser.      |
| `VITE_APP_BASE_URL` in `.env.self-hosted.local`, the same value as `APP_BASE_URL`. Then build, before `live`. | MCP sign-ins, also on `localhost`.                     |

An MCP sign-in always returns to `APP_BASE_URL`, also when it started on `localhost`. Log in on the public
address with the same account to finish it. Clerk needs no change, because the shared local instance is a
development instance.

Before you change `APP_BASE_URL` on a PC, check that the table `plugins_mcp_oauth_clients` is empty. An MCP
server that does not read `client.json` knows the old return address of each client in it and refuses the new
one. Delete such rows. Their members then connect again.

## What needs the tunnel, also on localhost

With the tunnel off, sign-in with Clerk, Files and documents work on `http://localhost:4173`. These parts do not:

- **Node actions.** A Convex file that starts with `"use node"` calls the backend at its public address
  (`CONVEX_CLOUD_ORIGIN`), not inside Docker. The agent's shell is one of them. With the tunnel off, such a call
  fails, and the function log shows Cloudflare's "Tunnel error" page.
- **`plugin-versions`.** A publish runs a plugin review, and the review is a Node action. Without the tunnel the
  step stops with "Plugin review model step failed; try again".
- **Anonymous accounts and plugin pages.** The backend reads the keys for their tokens from its public HTTP
  address. Plugin pages also load from there.
- **Callbacks.** Uploads finish, and runners answer, through the public addresses.
- **MCP sign-ins** on a PC with a public app address. They return to that address.

## Shared with the cloud

These services are the same for both deployments. Work on the local backend can change what the cloud
sees:

- **Modal, AI providers, GitHub, browser and code runners.** Local runs use the same keys and cost the
  same money.
- **The Gmail OAuth client.** The local Gmail backend uses the cloud's Google OAuth client in project
  `121632970568`. Its registered local callback is
  `https://dev-gmail-site.bonobo-senate.com/oauth/google/callback`. A second Pub/Sub subscription
  on the shared topic sends notifications to the local Gmail plugin tunnel. Keep the local
  `GMAIL_PUSH_TOPIC` and its own `GMAIL_PUSH_TOKEN` in the Gmail plugin's ignored env file.
  The token also lives in My Dear Vault. The plugin reset restores these two local settings when present.
  See the [Gmail setup](../../../plugins/bonobo-plugin-gmail/self-hosted/README.md).

## Local Clerk instance

All laptops share the local Clerk development instance, separate from the cloud instance. Deleting a local
account never deletes a cloud user. Each Clerk-backed `users` doc has a user with the same email in the
local instance, with `external_id` set to the `users` id. The `+clerk_test` QA accounts sign in with
code `424242` there too. The shared local Clerk instance uses Restricted (invite-only) sign-up. Create accounts on the cloud, then import and relink them. Keep account deletion off laptops.

## Local Polar sandbox

Each PC has its own Polar sandbox organization with the display name "Bonobo Senate local <pc name>". Never let two
PCs share one:

- After each usage event, Polar sends an event to every webhook endpoint of the organization. When one PC is off, the
  work on the other PC makes these events fail, and Polar turns the endpoint off.
- The app deletes a Polar customer that has the right email but an unknown user id. It also creates a Free plan when
  the last plan ends. In a shared organization, a copied PC would do that to the plans of the first PC.

| PC         | Organization                                                                                | Webhook endpoint                                                            |
| ---------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| rt0n       | Bonobo Senate local rt0n (`bonobo-senate-local`, `9e2dade1-72b7-46ca-a556-f5f1f72b0ab2`)    | `bs-local` at `https://dev-site.bonobo-senate.com/polar/events`             |
| laptop-rt0 | Bonobo Senate local rt0 (`bonobo-senate-local-rt0`, `1cb2a5bc-393e-4cef-abd2-22dfef04c843`) | `bs-laptop-rt0` at `https://laptop-rt0-site.bonobo-senate.com/polar/events` |

[pcs.ts](pcs.ts) holds the organization ID and the endpoint ID of each PC. `live` and `polar-relink` stop when two PCs
have the same organization.

Give a new organization the same content as the others. The currency is Euro. The `Press app usage` meter sums `amount`
on `press_usage_event`. Free is €0 per month. Pay As You Go costs €0.01 per metered unit. Pro is €40 per month plus the
same unit price. The app finds products by name and grants monthly credits, so leave meter-credit benefits detached from
the products. The endpoint sends the 15 selected product, benefit, customer and subscription events.

Save the organization's token and the endpoint's signing secret in the ignored env file. Polar shows both values only
once. The token needs these scopes: `products:read customers:read customers:write subscriptions:read subscriptions:write
checkouts:write customer_sessions:write events:read events:write webhooks:read organizations:read`. The backend uses
`POLAR_SERVER=sandbox`. `live` requires both values, stops when they equal the ones of the cloud or of the source PC, and
checks the organization and the address of the endpoint. It cannot check the signing secret, because Polar does not
show it again. Only a signed delivery with status 202 proves it. The token of the laptop rt0 ends on
2027-12-24, and the one of rt0n on 2027-01-08. After that day, usage events and plan changes fail.

**When Polar turns the endpoint off.** Polar tries each event 10 times in about 10 to 17 minutes. After 10 failed events
in a row it turns the endpoint off and sends an email to every member of the organization. All plans of a relink renew
at the same time each month, so this happens when the PC is off at that moment. No money and no plan is lost, but the
balances here stay old. Run `polar-relink`, which reads the missed state. Then turn the endpoint on again in the Polar
dashboard.

**Before each `polar-relink`** on a PC in normal use, stop the tunnel (`docker compose … stop tunnel`) and close the app on
this PC. The step reads whole tables and writes them back later. A visitor who comes in between loses the credit row, and
then every save of that visitor is refused.

`polar-relink` reads each signed-in user's immutable Convex ID as the Polar `external_id`.
It reuses the matching customer even if their email changed. Only a missing customer is created.
The local Polar component tables `products`, `customers` and `subscriptions` hold the catalog,
user links and plans. The step removes imported IDs of another organization from those local copies.
It keeps an existing local plan, including a paid plan. It uses the app's Free-plan setup when a user has no subscription.
It rebuilds signed-in `billing_usage_snapshots` from local customer state and checks for a posted
monthly grant before replaying a period. Anonymous users keep their credit and period.
With the same provider state, a second run should report zero for every write count.

After the relink, check one billing event in this PC's organization and one signed webhook delivery on this PC's backend.

## New laptop

For several laptops running at once, use the [self-hosted laptops skill](../../../.agents/skills/self-hosted-laptops/SKILL.md). It covers the shared local Clerk accounts, one Polar organization per PC and owner-run manual refreshes. To give a second PC the data of the first one while both keep running, follow "Copy the data of another PC". The transfer below assumes one active writer.

My Dear Vault holds two items for the Polar organization of each PC: **polar.sh - Bonobo Senate local rt0 - organization
token** and **polar.sh - Bonobo Senate local rt0 - webhook secret** for the laptop rt0, and the same two names without
"rt0" for rt0n. The local Clerk key has no item. Copy it from the Clerk dashboard.
On the new laptop, write these values directly into `packages/app/.env.self-hosted.local`.
Restore the other local settings and secrets from the Secrets section, including the local Clerk issuer.
Use the admin key for the target local backend. Verify its URL is `http://127.0.0.1:3210`.

- **Fresh start from the cloud.** Follow the re-sync table below. The import keeps the Convex
  user IDs. After `live`, run `clerk-relink` and `polar-relink`. They find existing local Clerk
  users by external ID, and Polar customers too when this PC's organization already has them.
- **Move existing local data.** Pause writers on the old laptop. From `packages/app` there, run
  `vp env exec pnpm exec convex export --env-file .env.self-hosted.local --include-file-storage --path <backup.zip>`.
  Transfer that backup privately. On the fresh target, deploy the matching app code, run
  `vp env exec node convex-self-hosted/resync.mjs fence`, then run
  `vp env exec pnpm exec convex import --env-file .env.self-hosted.local <backup.zip>` there.
  Run `queue-check`, check the Workpool queues, then run `live` and both relinks
  before opening traffic. With the same external accounts and current billing state, both relinks
  should have zero edits. The zip includes Convex file storage. Keep the existing local R2 bucket
  and its credentials separately. The app export also leaves out plugin databases and deployment env.
  Switch the tunnel to the new laptop once the old writer is stopped.

## Copy the data of another PC

Use this when two PCs run at the same time and the second one starts with the first one's data. The PC's
`dataFrom` in [pcs.ts](pcs.ts) names the source. `resync.mjs` then refuses the steps that would act twice
on the shared Clerk accounts or read the cloud: `export`, `clerk-relink` and `r2`.

After the copy, both databases hold the same users, plans, jobs and ids. These rules keep one PC from
damaging the other:

- **Own files bucket and R2 key.** Imported jobs delete files. `fence` and `live` check that this PC's key
  opens its own bucket and no other one.
- **Own secrets and tunnels.** `fence` and `live` compare this PC's secrets with hashes of the source PC's
  values and stop when two are equal. With the source PC's tunnel token, this PC would get a part of its
  traffic. With the source PC's MCP key, a token refresh here could end a sign-in there. This PC has its own
  MCP key, so it shows "needs reconnect" for the imported sign-ins.
- **Own browser runner.** The runner stores saved logins by user and workspace id. With a shared runner,
  one PC could delete the logins the other PC saved.
- **No Clerk secret key.** The app uses it only to delete the shared Clerk user and to change the user id
  stored there. `live` writes a placeholder. Imported accounts sign in without the key. An account made after
  the export gets an error here. "Delete account" removes only this PC's data.
- **Own Polar organization.** `live` and `polar-relink` stop when this PC names the organization of another PC. The
  imported plans, customers and balances belong to the source PC. `polar-relink` replaces them: every signed-in user
  gets a customer and a Free plan in this PC's organization. Change a plan here with a checkout (test card). The
  step needs `POLAR_QA_BILLING_MAILBOX` for the test accounts (see "Re-sync from the cloud").
- **Plugins with a schedule start turned off.** A schedule that is due runs at once, and the source PC runs it
  too. T3 Code must stay off: its automations start work on the user's PC through one shared relay. Turn the
  others on again on the Plugins page after you check what they call. GitHub Sources only reads GitHub, and
  Data Probe only calls the app itself.
- **No Gmail backend.** Two PCs must not sync the same mailbox. The mails are files in `/emails`, so they
  can still be read.

The source PC sends these files encrypted:

| File            | Content                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| Env             | Its backend env (`convex env list`) without its own secrets and without the Clerk key                     |
| App export      | `convex export --include-file-storage`, without the table `_components/r2/_components/actionRetrier/runs` |
| Chitchat export | `convex export` of its Chitchat backend                                                                   |

For each secret that must differ, the env file has `<NAME>_SHA256` with the hash of its value. `fence` and
`live` name a missing one.

The table that is left out of the app export holds the source PC's R2 key as plain text. Open the export in
memory and drop the table before you write the file to disk. `import` leaves it out too, and stops when it is
still there.

Copy the bucket inside R2, from the source PC, right after the export. The source PC keeps running, and its
cleanup jobs delete old files that the export still names. The copy must keep the size, the
ETag and the content type of every file. `compare` finds missing files, but most rows hold no ETag, so it
cannot see a file with wrong content.

Run from `packages/app`, in this order. `E` is the env file, `Z` the app export, `C` the Chitchat export.

| Step                               | What it does                                                                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `fence --base-env E`               | Starts from the source PC's env instead of the cloud env. Deploy the app code after this step.                                                |
| `pause`                            | Stops all functions and crons of this backend, so nothing changes the data before `compare`.                                                  |
| `import --zip Z`                   | Same as below. Refuses an export that does not name the source PC's bucket.                                                                   |
| `compare --zip Z`                  | Exports this backend and compares every table and stored file with `Z`. Also lists files that are missing in the bucket or have another ETag. |
| `resume`                           | Starts functions and crons again. The fence is still on.                                                                                      |
| `queue-check`                      | Same as below.                                                                                                                                |
| `schedules-off`                    | Turns off every plugin with a schedule, in every workspace.                                                                                   |
| `live --base-env E`                | Refuses while a plugin with a schedule is on.                                                                                                 |
| `polar-relink`                     | Same as below, in this PC's own Polar organization. Run it twice.                                                                             |
| `registrations`                    | Only for the plugins that have a backend on this PC.                                                                                          |
| `plugin-backends --chitchat-zip C` | Imports `C` before the Chitchat tunnel starts, without the Files connections. Press Connect Files again on the Chitchat page.                 |
| `plugin-versions`                  | Same as below.                                                                                                                                |

If `import` stops with "convex import failed", look for `TableNumberConflict` in the `docker logs` of the
backend. If it is there, run `import` once more.

Start the app tunnel after `polar-relink` and before `plugin-versions` (see "What needs the tunnel, also on localhost").

A plugin schedule that is due can start in the same second as `resume`, before `schedules-off`. The fence makes it
fail, and it writes nothing.

`compare` ends with an error when anything is different. If only files are missing, check if they are
missing on the source PC too.

Turn on the upload events of the new bucket after the copy. An event for an object without a row deletes
that object. An event for an imported row changes nothing. A new event rule needs some minutes before it works.
On 2026-12-22 the rule was made at 17:36 UTC. An object of 17:41 got no event, and the first event came for an
object of 17:44. So test an upload about 10 minutes after you make the rule.

A second copy replaces the work that was done on this PC. Export this PC's own data first. Treat that export
as a secret: this backend writes its own R2 key into the same table at every file deletion.

A stopped step can leave a folder `<zip>.tmp-…` next to the zip. It holds user data as plain text.
Delete it.

## When a laptop sleeps or is offline

The tunnel hosts answer with HTTP 530 until the laptop is back.

- **Upload events.** The upload finalizer Worker tries again. On a laptop, `max_retries` is 100, so an event
  waits for more than 6 hours. After that it goes to the dead-letter queue, and nothing reads that queue. The
  file is still not lost: 24 hours after the upload started, the hourly job
  `cleanup expired unfinalized assets` finds it in the bucket and publishes it. A second event for the same
  file changes nothing.
- **Usage events to Polar.** They wait in the database and are sent later. Polar counts each one once.
- **Polar events for a PC that is off.** Polar sends events at each monthly renewal, also when nobody works on the PC.
  When too many fail, Polar turns the endpoint off (see "When Polar turns the endpoint off" above).
- **Crons.** A missed cron runs once after the laptop wakes up, not once for every missed time.

## Backups

[backup.mjs](backup.mjs) backs up a PC that has a `backupBucket` in [pcs.ts](pcs.ts). Run it from `packages/app` with
`vp env exec node convex-self-hosted/backup.mjs <step>`. The first lines of the file list the steps.

| Backup     | Content                                                                               | Kept                                                             |
| ---------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `db`       | Export of the app backend with Convex file storage, without the job queues            | The last one of the 3 newest days and of the 2 weeks before them |
| `chitchat` | The same for the Chitchat backend                                                     | Same                                                             |
| `settings` | The env files, the files in `~/.bonobo-senate-selfhost`, and the env of both backends | Same                                                             |
| `files`    | The files of this PC's bucket, in packs of about 32 MB. Each run packs only new files | Until every kept database is newer than the next full set        |

- **Two places.** `~/.bonobo-senate-selfhost/backup` on this PC, and the PC's own private backup bucket. A backup
  counts only after the script read it again from both places.
- **Files in packs.** One bucket object per file would cost one write request per file. The own bucket of the laptop
  has more than 140,000 small files.
- **Deleted files** stay in their pack. So a new full set starts every 90 days, and the old one goes when the new one
  is complete and no kept database needs the old one.
- **Clean-up.** A day counts only when it has the database of the app. Nothing is deleted before two days have one.
- **The key.** Everything is encrypted before the upload, for one key pair. This PC has only the public key
  (`backup-public.pem`), so it can write backups and cannot open them. The private key is in My Dear Vault, the password app of the user.
  `make_key_pair` in [backup-format.ts](backup-format.ts) makes the pair for another PC.
- **Limits.** The script stops when the backup bucket would grow over 5 GB, or when less than 10 GB are free on the disk.
- **Convex keeps a copy of each export** inside its own volume for some weeks. The database export is about 0.3 GB.

A backup needs these two files in `~/.bonobo-senate-selfhost`: `backup-public.pem`, and `backup-r2.env` with
`BACKUP_R2_ENDPOINT`, `BACKUP_R2_BUCKET`, `BACKUP_R2_ACCESS_KEY_ID` and `BACKUP_R2_SECRET_ACCESS_KEY`. The key of the
backup bucket has "Object Read & Write" on that bucket only. When the PC runs another branch than the checkout, write
its name into `deployed-ref.txt` in the same folder. The backup then names the commit of that branch.

This PowerShell command, run from `packages/app`, starts a backup every day at 13:00. A missed one starts later.

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.bonobo-senate-selfhost\backup"
$command = 'powershell -NoProfile -ExecutionPolicy Bypass -File convex-self-hosted\backup-task.ps1'
Register-ScheduledTask -TaskName 'bonobo-senate-backup' `
	-Action (New-ScheduledTaskAction -Execute conhost.exe -Argument "--headless $command" -WorkingDirectory $PWD) `
	-Trigger (New-ScheduledTaskTrigger -Daily -At 13:00) `
	-Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit '06:00')
```

An agent must not run the step `run` itself. The Convex CLI hides env values from an agent, so the script stops. Start the
task instead: `Start-ScheduledTask bonobo-senate-backup`.

- **A failed backup shows a Windows notification.** [backup-task.ps1](backup-task.ps1) shows it, also when the last good
  backup is older than 48 hours. `log.txt` has the reason. `backup.mjs list` ends with the time of the last good run.
- **When the internet goes away,** the run waits for it, until 4 hours after its start. Then it fails, and the next run
  uploads what is missing.
- **No notification does not prove a backup.** The task runs only while the user is signed in to Windows, and a deleted
  task tells nobody. The `LastTaskResult` of the task is always 0, because `conhost` hides the exit code. Look at
  `backup.mjs list`.
- **A killed run** leaves its export as plain text in `backup/tmp-…` until the next run.
- **`state.json` is the memory of the script.** When it is lost and there are backups, `run` stops. Move the old local
  backups to another folder, and make a new empty backup bucket. Delete the old ones only after a good run.
- **Memory.** A file of the bucket is in memory a few times while it is packed. A file near 2 GB can stop the run.

### Restore a backup

Only one PC may run under one name. When the old PC still works, stop its backends first. Also stop every folder sync
that uses this app: an old database does not know the newest files, so a sync would remove them from your PC.

The backup fits only the code that made it. `fetch` prints that commit. **The laptop runs the branch `sync-cli`, and that
branch does not have `backup.mjs`.** So you need two checkouts:

- **`main`** for every `backup.mjs` and `resync.mjs` step, and for Docker.
- **The printed commit** only for the two deploys in step 5.

After `sync-cli` is merged into `main` and a new backup is made, the printed commit has both. Then one checkout is enough.

Run all commands from `packages/app` in PowerShell 7.

1. Check out `main` with its submodules and install the packages. A new PC also needs its computer name in `pcs.ts`.
2. Write `backup-r2.env` with the values from My Dear Vault. Then get the newest backup and all packs:
   `backup.mjs fetch <folder>`.
3. Open all files with the private key from My Dear Vault. This asks for the key and does not show it:

   ```powershell
   $key = Read-Host -MaskInput
   foreach ($file in Get-ChildItem <folder>/*.sealed) {
   	$out = [IO.Path]::ChangeExtension($file.FullName, ($file.Name -match '^(db|chitchat)-' ? 'zip' : 'opened'))
   	$key | vp env exec node convex-self-hosted/backup.mjs open $file.FullName $out
   }
   ```

4. Settings: `backup.mjs restore-settings <folder>/settings-….opened` writes the env files to their places. Start only the
   two backends: `up -d backend` with the Compose file of the app, and the same with the one of Chitchat. Keep the tunnels
   off, so nobody writes into the empty database. The step also writes `….app-backend.env` and `….chitchat-backend.env`.
   Load each one into its backend, from the folder of that backend, with
   `Get-Content -Raw <file> | vp env exec pnpm exec convex env set --force --env-file .env.self-hosted.local`.
5. Deploy the code. Make a second worktree at the commit that `fetch` printed for `db`, and one of the Chitchat repo at
   the commit of `chitchat`. Install the packages, and copy the `.env.self-hosted.local` of each repo into it. Then run
   `convex deploy --env-file .env.self-hosted.local --typecheck disable -y` in both.
6. Run `resync.mjs pause`, then `convex import --replace-all --env-file .env.self-hosted.local <folder>/db-….zip`, and the
   same import for Chitchat in its folder. When it stops with `TableNumberConflict` in the `docker logs` of the backend,
   run it once more.
7. Files: `backup.mjs restore-files (Get-ChildItem <folder>/files-*.opened).FullName` uploads every file that the bucket
   does not have. After a stop, start it again. It goes on where it was.
8. `resync.mjs compare --zip <folder>/db-….zip` compares all tables and files. Then run `resync.mjs resume`.
9. Build the app with `build:self-hosted` in the worktree of step 5, start the tunnels, and open a document.
10. Write `deployed-ref.txt` again when the PC runs a branch, and set up the scheduled task.

Delete the opened files at the end. They hold user data and keys as plain text.

## Re-sync from the cloud

[resync.mjs](resync.mjs) replaces all local data with a fresh copy of the cloud and reconnects what must
stay local. Run it from `packages/app` with `vp env exec node convex-self-hosted/resync.mjs <step>`, one
step at a time, in this order. Each step prints names, ids and counts, never a secret value.

Before you start:

- Check the Convex team spend on the dashboard Usage page. The export reads the whole database
  (about $0.22 per GB).
- Do not export while a data migration runs on the cloud. Ask its owner, or read its handoff file.
- Put the zip outside the repo, for example in your task's personal `+ai` folder.
- Set `$env:TEMP` to that private task folder for both relinks. Their temporary table files contain user data.
- Take a local backup first. Keep other local writers, app sessions and incoming webhooks paused
  through both relinks. Some steps replace whole local tables. Resolve imported usage and
  cancellation jobs before enabling real credentials. Keep historical charge receipts.
- Closing the tunnel alone leaves the loopback API open. A browser on this PC can create an anonymous
  account and home file while the import runs. Use an isolated backend for the refresh. If keeping
  port 3210 for the CLI, put it behind a temporary maintenance proxy that refuses browser requests
  and WebSocket upgrades with a browser Origin. Keep port 3211 closed. Confirm a browser gets 503,
  the admin CLI works, and every table count matches the cloud zip before running either relink.
- Check the billing email for each signed-in test user. Polar rejects `example.com` because it cannot
  receive mail. Set `POLAR_QA_BILLING_MAILBOX` in the ignored local env file to an owner-approved
  mailbox that accepts plus aliases. For each signed-in `+clerk_test@example.com` account, Polar
  gets a separate `+bs-qa-<user id>` alias. Clerk and Convex keep the original email.
  An organization token already selects its organization when creating
  a customer. Including `organization_id` in that POST returns HTTP 422.

| Step              | What it does                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export --zip Z`  | Exports the cloud to `Z` and writes `Z.sha256`. Read-only on the cloud. No pending scheduled functions and no file storage.                                                     |
| `fence`           | Sets the local env with outside credentials replaced (Clerk, Polar, AI providers, runners, GitHub, Modal), so imported queued work cannot act on shared services.               |
| `import --zip Z`  | `convex import --replace-all`, only while the fence is on. Ids stay the same. Writes this PC's bucket name in the file rows and their links.                                    |
| `queue-check`     | Prints the queued work: due deletions, Polar cancel jobs, the usage outbox, R2 deletion jobs, chat runs, browser wipes, plugin schedules, MCP sign-ins and scheduled functions. |
| `live`            | Sets the local env with real values. Requires the local sandbox token and webhook secret.                                                                                        |
| `clerk-relink`    | Creates missing users in the local Clerk instance and points `users.clerkUserId` at them. Run it before anybody signs in: it replaces the `users` table.                        |
| `polar-relink`    | Reuses local sandbox customers by external ID, repairs local billing rows and checks each signed-in user's plan. Run it twice and check the second run's write counts.           |
| `registrations`   | Rotates the chitchat, gmail and council service registrations. The import brought the cloud's secret hashes. Writes the new secrets to the env files.                           |
| `plugin-backends` | Stops each plugin, copies its data volume to a named backup and checks the copy before starting an empty backend. Save the two backup names in the refresh record. |
| `council`         | Sets the new `COUNCIL_SERVICE_EXCHANGE_SECRET` on the local Council Worker.                                                                                                     |
| `plugin-versions` | Publishes a plugin's HEAD here when its latest version does not list the local host, allows it in custom organizations, and moves every installation to it.                     |
| `r2`              | Copies new objects from the cloud files bucket and keeps their ETags (multipart ones too).                                                                                      |

`import` leaves the Workpool queues and the R2 retry queue empty. Their jobs point at functions of the old
backend and can never run.

The `r2` step needs a read-only token on `bonobo-senate-press-files`. Create an R2 API token in the
Cloudflare dashboard with "Object Read only" on that bucket and a 24-hour expiry. Add its keys to the
secrets file as `R2_COPY_SOURCE_ACCESS_KEY_ID` and `R2_COPY_SOURCE_SECRET_ACCESS_KEY`, run the step, then
remove both lines and delete the token. Never give the copy a token that can write the real bucket.

### Roll back a plugin refresh

Before rotating registrations, save the matching host database and the app and plugin env files in private encrypted storage. Keep the two verified Docker backups until the new plugins pass a live read. A backup name ends in `-backup-<uuid>`.

To roll back, stop the plugin stack with `docker compose -f self-hosted/docker-compose.yml --env-file .env.self-hosted.local stop` from its repo. Restore the matching host data and credentials. Clone the selected backup to a new volume so the backup stays read-only:

```powershell
$recovery = "bonobo-plugin-recovery-" + [guid]::NewGuid()
$plugin = (Split-Path -Leaf (Get-Location)) -replace '^bonobo-plugin-', ''
if ($plugin -notin @('gmail','chitchat') -or $backupName -notlike "bonobo-$plugin-convex-data-backup-*") { throw "Wrong plugin backup" }
$actual = docker volume inspect $backupName --format '{{.Name}}'
if ($LASTEXITCODE -ne 0 -or $actual -ne $backupName) { throw "Backup missing" }
docker volume create $recovery
if ($LASTEXITCODE -ne 0) { throw "Cannot create recovery volume" }
docker run --rm --network none -v "${backupName}:/source:ro" -v "${recovery}:/backup" alpine:3 sh -ec 'cp -a /source/. /backup/ && diff -qr /source /backup'
if ($LASTEXITCODE -ne 0) { throw "Recovery copy failed" }
```

After exit 0, save a private Compose override with the following content. Replace `RECOVERY_VOLUME` with the value of `$recovery`. Start the plugin with both files and verify a known record. Keep using both files while running on the recovery volume.

```yaml
volumes:
  data:
    name: RECOVERY_VOLUME
    external: true
```

```powershell
docker compose -f self-hosted/docker-compose.yml -f $override --env-file .env.self-hosted.local up -d --wait
```

## Plugins with their own backend

Council, Chitchat and Gmail each have a backend outside the app. Each one has a local copy:

| Plugin   | Local backend                                                                                         | Secrets                                                              |
| -------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Chitchat | Docker, `dev-chitchat-api` / `dev-chitchat-site.bonobo-senate.com` (ports 3220/3221)                  | `plugins/bonobo-plugin-chitchat/.env.self-hosted.local`              |
| Gmail    | Docker, `dev-gmail-api` / `dev-gmail-site.bonobo-senate.com` (ports 3230/3231)                        | `plugins/bonobo-plugin-gmail/.env.self-hosted.local`                 |
| Council  | Worker `bonobo-council-local` at `council-dev.bonobo-senate.com`, its own D1, queues, RealtimeKit app | `packages/app/.env.self-hosted.local` (`COUNCIL_*`, `REALTIMEKIT_*`) |

Each plugin repo's `self-hosted/README.md` explains its backend. Council uses
`wrangler deploy --env local` in `packages/council`.

The plugin pages pick their backend by the host they run in. Each plugin has `src/hosts.json`, which
maps a Bonobo Senate HTTP origin to the plugin backend for that host. The manifest's
`uiOutboundOrigins` is the list of all those backends. A host that is not in the file gets an error page
and no request. So one published version works on both the cloud and the local backend.

Each manifest has only one `serviceEventsUrl`, and it names the cloud backend. The local backend lists the
cloud plugin backends in `MCP_DENIED_HOSTS`, so it never sends them access notices (its Chitchat receivers
show `lastStatus: 0`). Planned next step: a per-host profile in the manifest (`uiOutboundOrigins` and
`serviceEventsUrl` per host), resolved when the page is served. Do this before the first real user, and
before you need to test revocation while a plugin page is closed.

## Workers

Deploy a local Worker from its package folder with `vp env exec pnpx wrangler deploy --env local`. Its
secrets are in the secrets file: `CLOUDFLARE_EVENTS_SECRET` (finalizer `EVENTS_SECRET`, with
`CONVEX_HTTP_URL` set to the tunnel site URL), `LOCAL_MEDIA_TRANSFORMER_SECRET` (transformer
`MEDIA_TRANSFORMER_SECRET`), `PLUGIN_RUNNER_SECRET` and `PLUGIN_RUNNER_HOST_SECRET` (runner).

The shared browser and code runners block `bonobo-senate.com`, which covers `dev-api` and `dev-site`,
and the local Worker hosts. When you add a local Worker, add its host to `BROWSER_WEB_DENIED_HOSTS` in
`packages/browser-runner/wrangler.jsonc` (the `dev` env) and `PRESS_DENIED_HOSTS` in
`packages/code-execution-runner/wrangler.jsonc`. Deploy the change to both affected runners.
Check each local hostname through the live runner. For the code runner, require status 403 and
the body `Blocked outbound request`. A 404 can come from the destination itself. Include a
public URL that returns 200 so the check also proves that allowed fetches work.

## Check the pipelines

- **Uploads.** After an upload, `docker logs bonobo-senate-convex-backend-1` shows
  `POST /api/r2/event` with 204 from the tunnel, and the `files_r2_assets` doc gets `etag` and
  `storedFileBytes`. On 2026-12-02 R2 sent no event for the first browser upload into the new bucket.
  Later uploads worked. If an asset stays without `etag`, put the same bytes again at the same key in
  `bonobo-senate-local-files` (`wrangler r2 object get`, then `put`). That sends a new event, and the
  ETag does not change. Without it, the hourly cleanup retries the upload only after 24 hours.
- **Polar webhooks.** Inspect the deliveries of this PC's endpoint in the dashboard of its sandbox organization.
  Match one event to `POST /polar/events` with status 202 in the local backend logs and check the
  resulting local billing row.
- **Plugin backends.** A Chitchat message sent on the local app lands in the local Chitchat backend
  (`convex data messages --env-file .env.self-hosted.local` in the plugin repo), not in the cloud one.
  Council's Worker calls show in `docker logs bonobo-senate-convex-backend-1` as
  `/api/v1/plugins/service-grants/*`.

## Check a cold Files load

The local backend uses four active function threads. The thread comparison here ran with the
cloud's one-second query and mutation limit. With 36–37 reconnecting browser connections, two,
four, eight and unlimited threads logged 1, 0, 26 and 0 timed-out completions in one restart each.
Four threads also passed ten single-tab restarts and three more reconnect tests. The owner could
open both Files workspaces and Gmail.

The local time limit is 5 s (`DATABASE_UDF_USER_TIMEOUT_SECONDS` in `docker-compose.yml`, whole
seconds). The cloud limit stays 1 s. The first call after a restart or deploy loads the module
code, and this PC is often busy. On 2026-12-03 nine restarts with a 10 s limit measured first
calls with the full tab set: chat, a rich text file with the agent sidebar, a Messages thread, a
plugin page, API keys, and the user's own tabs. Three of them ran next to `lint:tsc:full`. After
each restart a script posted a message, typed in the file, renamed a file, and opened API keys.
The slowest first call took 0.68 s, but on a busier PC two first calls passed 1 s and timed out
(`plugins:list_published_plugins` and the old `ai_chat:thread_get`). Warm calls stayed under
30 ms, also under load.

The limit was 2 s until 2026-12-24. The backend throws the worker away after a call over the limit,
so the next call is cold again. On a laptop at 100% load this happened 153 times in two hours. With 5 s it
happened 15 times in the first 5 minutes after the restart, and then not once in 30 minutes. No call was
refused in these 30 minutes.

A longer limit can hide a slow function, so look at the calls of 2 to 5 s now and then. The backend
counts them since its last start. This prints one line for each length of time, with the count last:

```bash
curl -s http://127.0.0.1:3210/metrics | grep -E 'user_function_execution_seconds_bucket.*udf_type="(query|mutation)".*vmrange="[2-4]\.[0-9]+e0'
```

To check that the setting works, run a query that loops for a known time: the error text names
the live limit (`Function execution timed out (maximum duration: 5s)`). Inside a query
`Date.now()` does not move, so loop a fixed number of steps instead of until a time.

To tell a cold-load timeout from a slow function, look at the same function's warm calls in the
logs (`convex logs --env-file .env.self-hosted.local`). A cold load happens once per module after
a restart or deploy. If a warm call takes more than 1 s, the function is slow and will time out
in the cloud too. Fix the function, not the limit.

`Too many concurrent requests` and `Timed out waiting for capacity` are not time limits. Right
after a restart every open tab asks at once, and a call may wait only 200 ms for a free thread
while the queue is busy. Then the call fails before it starts. The backend retries such queries
for open pages, but a mutation fails for its caller. `ISOLATE_QUEUE_CONGESTED_TIMEOUT_MS=5000` in
`docker-compose.yml` lets these calls wait instead. The wait does not count toward the time
limit: the clock starts when the call gets a thread.

Agree on a restart window with anyone using the local backend. Compare the live module hashes
with the bundle from the pushed commit before and after each run. A second deploy can change the
code while the browser is open.

The main backend can use four CPUs and 12 GiB of RAM. It used 1.46 GiB in the December 4
snapshot and 2.25 GiB in an earlier warm sample. On December 13 it reached its old 3 GiB limit and
went unhealthy, and one full-table operator walk alone took it from 1.5 to 2.4 GiB, so the limit
went to 5 GiB. On December 14 it sat at 4.5 GiB of 5 GiB at rest before a large-folder test, so the
limit went to 8 GiB. A seed of about 9,800 Markdown files with frontmatter then took it to 90% of
8 GiB, and the index backlog after it kept it near 98% for an hour, so the limit is now 12 GiB.

That growth came from function workers, not from data. Each worker keeps its own JS heap (about
21 MB), and with the default pool of 300 workers and a one-day idle time, the long index backlog kept
about 300 workers alive (11.4 of 12 GiB on December 14). So `docker-compose.yml` now caps the pool
at 64 workers. After one hour idle, or one day of life, a worker gets a fresh JS isolate: the
worker stays, and its cached JS state is reset. Do not raise the memory
limit again for this. First read `http://127.0.0.1:3210/metrics`: live JS isolates are
`convex_local_backend_create_isolate_seconds_count` minus `convex_local_backend_destroy_isolate_seconds_count`.
This page needs no login, so the first rule in `cloudflared.yml` answers 404 for it on the public hosts.

After a limit change, recreate only the backend; its data volume stays:
`docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d --no-deps backend`. The four function threads share that CPU
limit with database work. Each tunnel gets one CPU and 96 MiB (22–31 MiB measured).
The dashboard gets one CPU and 128 MiB (41 MiB measured). The Gmail and Chitchat backends
each get one CPU and 384 MiB (Gmail: 201 MiB measured. Chitchat: 277 MiB with two open pages, 321 MiB with
six). Chitchat caps its pool at 8 workers. Its compose file says why. The daily setup runs the built frontend,
the three backends and their three tunnels. The dashboard is optional.

To measure bundle sizes, run `convex deploy --debug-bundle-path <folder>` as its own step. It
only writes the bundle and does not push, even though it ends with a `Deployed` line. Deploy
again without the flag. Until then, the browser asks for functions the backend does not have.

Restart the backend, open Files as the owner and check that file rows appear. For Gmail, check
the heading inside the plugin frame. Collect function completions from startup through one minute
after opening the page. A timeout waiting for capacity can have zero user time. Count it even
if a retry loads the page. Raising the function time limit cannot fix a wait for capacity.

Count live backend WebSockets during the run. A single-tab run adds one connection, but other
people's tabs on the same backend stay connected, so count them before the run too. For a
reconnect test, check that the other QA tabs have returned to their saved URLs. Starting their
navigations can leave some tabs blank while the browser is busy.

If a test changes the Docker settings, restore the normal Compose service in a `finally` block.
Check both loopback ports and confirm that `https://dev-api.bonobo-senate.com/version` returns 200.

### Memory allocator

The backend runs with jemalloc instead of the default Linux allocator (glibc malloc). With glibc,
memory outside the JS heaps grew about 1 GB in each burst of 2,000 small file writes and did not go
back down when the backend was idle (upstream issue get-convex/convex-backend#563). So the memory
always went up until a restart.

`backend/Dockerfile` adds jemalloc to the upstream image. `MALLOC_CONF` in `docker-compose.yml` sets
`background_thread:true,narenas:4`. On 2026-12-18, in the same 2,000-file burst, memory outside the JS
heaps stayed near 0 during the burst and during 15 minutes idle, against about 1 GB with glibc.
Writes took 241 s, against 289 s with glibc. Writes then hit the API limit of 600 files per minute,
so the backend was not the slow part.

After a burst, the total memory (RSS) comes back down when the function workers recycle their JS isolates,
after about 60 minutes idle. It stops at about 1.6 GB, not at the level of a fresh start. The cause is the
64 workers (`MAX_ISOLATE_WORKERS=64`): a recycle gives each worker a fresh isolate of about 20 MB but keeps the
worker. So the floor has a cap and does not grow. On 2026-12-18 a 2,000-file burst took the backend to 2.97 GB.
After 55 minutes idle it was at 2.43 GB. At the recycle it dropped to 1.47 GB in one minute, and after 85 minutes
idle it was at 1.66 GB: 1.26 GB of JS isolates and about 0.13 GB outside them.

To check it on the running backend, both commands must print a number above 0:
`docker exec bonobo-senate-convex-backend-1 sh -c 'grep -c jemalloc /proc/1/maps'` and
`docker exec bonobo-senate-convex-backend-1 sh -c 'tr "\0" "\n" < /proc/1/environ | grep -c ^MALLOC_CONF=background_thread'`.
Do not print the whole environment: it holds the instance secret.

## Upgrade

Keep the backend and dashboard images on the same revision. Change the revision in `backend/Dockerfile`,
in the dashboard tag and in the backend image tag in `docker-compose.yml`. Then run `build backend` and
`up -d --no-deps backend`. If the dashboard is running, update it too with `up -d --no-deps dashboard`.
Read the [Convex upgrade notes](https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/upgrading.md) first.

Both images use the stable release of 2026-12-21, revision `26984c6a3edad03fda0d181642f0eb25b1107ed2`.
Check for a recent completed backup before starting the new backend. If needed, make an export first.
This upgrade moves the database from version 136 to 137. Wait for `Migrated 137` in the logs.
If `/version` returns `unknown`, check the running container's `org.opencontainers.image.revision` label.
A migration can be one-way.
To recover, restore the earlier export on a fresh volume with the matching version.

## Known gaps

- **Media plugin credentials.** Image descriptions and video summaries use the installation's
  OpenAI key or its publisher's key. Changing the host's provider key does not update either.
  If a copied publisher key returns 401, restore the local installation key for each affected
  first-party plugin. Repeat this after a fresh data copy. Video transcription can finish
  and save its file even when the summary fails.
- **T3 Code after a data copy.** An imported installation may still point to a QA placeholder.
  In the owner's Setup page, set the PC's current relay and use Check host to verify its version.
  Checking the host and pairing with the desktop are separate steps.
- **Council needs permission to write meeting files.** Create the `/meetings` folder in Files, then
  give Council Edit access to that folder in My file permissions. The host checks the acting member's
  access when it grants Council permission to process a meeting under `/meetings/<id>`.
- **The cloud runs older plugin versions.** Council 0.2.19, Chitchat 0.8.16 and Gmail 0.5.2 (the ones with
  `hosts.json`) are published only on the local backend. `resync.mjs plugin-versions` publishes them again
  after each re-sync until the cloud has them.
- Before exporting, check the migration receipt. Both saved and draft passes must be complete and
  the final audit must be present. The operator process can exit after a publication conflict with
  both passes still unfinished. The December 9 restore passed the count check for all 491 tables.
