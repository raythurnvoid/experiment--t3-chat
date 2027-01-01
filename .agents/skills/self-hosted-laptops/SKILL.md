---
name: self-hosted-laptops
description: Set up, restore or refresh a Bonobo Senate laptop from a cloud snapshot or from another PC's data. Use when several independent self-hosted backends may be online together.
---

# Self-hosted laptops

The [runbook](../../../packages/app/convex-self-hosted/README.md) describes the first PC. Its “New laptop” transfer procedure assumes the old writer stops. For several active laptops, each database must have its own public routes. Never connect two independent databases behind the same tunnel or hostnames.

**Target settings.** [pcs.ts](../../../packages/app/convex-self-hosted/pcs.ts) holds the public names of every PC: hosts, bucket, Workers, Polar organization and endpoint IDs, and plugin backends. The [resync script](../../../packages/app/convex-self-hosted/resync.mjs) picks the PC that `.env.self-hosted.local` names and refuses to run when the computer name does not match. To add a laptop, follow the comment at the top of `pcs.ts`. `scripts/self-hosted-pcs.test.ts` fails when two PCs share a name.

**Public app address.** A laptop can serve the built app to other devices when it has an `appUrl` in `pcs.ts`. The runbook lists every place that needs the address: [Public app address](../../../packages/app/convex-self-hosted/README.md#public-app-address).

**Two ways to get data.** From a cloud snapshot, follow this page. From another PC that keeps running (`dataFrom` in `pcs.ts`), follow [Copy the data of another PC](../../../packages/app/convex-self-hosted/README.md#copy-the-data-of-another-pc). That way has more risks, because both databases then hold the same users, plans and jobs. So such a PC never gets the shared Clerk key of step 2 below.

**Docker Desktop.** An agent must not start it from its own shell. The stack can then stop when the agent's session ends (likely, not proven). Start it through Explorer or by signing in to Windows: [Start and stop](../../../packages/app/convex-self-hosted/README.md#start-and-stop).

## First setup

1. Give the laptop a unique label and its own tunnel, routes, writable bucket, queues, Workers and plugin backends. Record their nonsecret IDs, the owner and the laptop's Polar organization and endpoint IDs. Reserve the existing names for the first PC.
2. Use the shared local Clerk dev instance. Make a Polar sandbox organization for this laptop, with the name "Bonobo Senate local <pc name>". Two PCs never share one. The user makes the organization and accepts Polar's terms. Then add the products, the token and one endpoint at the laptop's site URL plus `/polar/events`: [Local Polar sandbox](../../../packages/app/convex-self-hosted/README.md#local-polar-sandbox). Save the token and the signing secret in the ignored env file and in two My Dear Vault items: `polar.sh - Bonobo Senate local <pc name> - organization token` and `polar.sh - Bonobo Senate local <pc name> - webhook secret`. My Dear Vault has no item with the other secrets. Copy provider keys from the provider's dashboard, and make the laptop's own secrets new. Register the laptop's Gmail callback and plugin host mappings, and check the shared runners' network restrictions.
3. Use a clean checkout of the pushed code that matches the snapshot. Install from the Windows repo root with `vp env exec pnpm install --frozen-lockfile --config.confirmModulesPurge=false`. Give the checkout its own dependencies. Configure its instance name and secret. Check its CLI URL is `http://127.0.0.1:3210`. Keep external traffic closed during setup.
4. From `packages/app`, start only this backend with `docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d backend`. Generate its matching admin key with the container's `./generate_admin_key.sh`, capturing it directly into the ignored env file without showing its output. Apply the fence below. For a fresh backend deploy the matching functions with `vp env exec pnpm exec convex deploy --env-file .env.self-hosted.local --typecheck disable -y`. Use the import and verification sequence below.

## Choose and protect the data

- The owner runs a refresh by hand when useful, such as before working on a laptop that is behind or after a checked release. Reuse an approved private cloud zip and verify its hash. Importing replaces local-only work.
- Use a cloud zip that fits the code. A zip from before 1 January 2027 still has the old sharing data, and the current schema refuses it. If a cloud migration is running, wait for its final audit and strict release. Before an export, read the current cloud spend and estimate what the export adds. The cloud team stops at $23 per month.
- Pause the target's writers, workers, sign-ins and incoming callbacks. Keep the local backend available for admin commands. From `packages/app`, set `$backup` and `$zip` to distinct absolute paths in private storage outside Git. Use a new filename for each backup. To save local data use `vp env exec pnpm exec convex export --env-file .env.self-hosted.local --include-file-storage --path $backup`. Check its hash and archive contents. Save the separate R2 files, plugin databases, Worker state and secrets needed to restore them. Take wanted files out separately if they must survive a fresh import.
- To **move** this database, follow the runbook's local-to-local restore and stop its old writer. To **refresh** it, use the cloud zip below. Keep the local backup for rollback into a fresh isolated target.

## Re-sync in order

Run each command from `packages/app` and check its result before continuing. On a fresh machine, run the fence once during setup. On every import, confirm it is still active. The following commands show the current step names. The script takes the laptop's hosts, bucket and Polar endpoint from `pcs.ts`. Save the current host data and matching plugin credentials before rotating registrations.

| Step | Command or check |
| --- | --- |
| 1. One export for the group | Only the export operator runs `vp env exec node convex-self-hosted/resync.mjs export --zip $zip`. Each recipient checks `(Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash` against the operator's hash. Record the snapshot date and compatible code revision. |
| 2. Fence the target | `vp env exec node convex-self-hosted/resync.mjs fence`. Check the local instance and bucket. Keep the cloud source bucket read-only. |
| 3. Replace local data | `vp env exec node convex-self-hosted/resync.mjs import --zip $zip`. This replaces all local tables and keeps the imported document IDs. |
| 4. Inspect queues | `vp env exec node convex-self-hosted/resync.mjs queue-check`. Resolve pending usage, cancellation, deletion, storage and plugin work before enabling outside credentials. |
| 5. Restore local credentials | `vp env exec node convex-self-hosted/resync.mjs live`. Verify the local Clerk issuer, this laptop's Polar organization and endpoint, local files bucket and Worker targets. Never use cloud billing or identity credentials to make this step pass. |
| 6. Relink sign-in | `vp env exec node convex-self-hosted/resync.mjs clerk-relink`. Check failures, missing emails and external IDs before enabling sign-in. |
| 7. Relink billing | Run `vp env exec node convex-self-hosted/resync.mjs polar-relink` twice. Customers match by Convex user ID. The repeat must report zero writes when provider state is unchanged. |
| 8. Register plugins | `vp env exec node convex-self-hosted/resync.mjs registrations`. Check which app and plugin env files received the rotated secrets. |
| 9. Prepare plugin backends | Run `vp env exec node convex-self-hosted/resync.mjs plugin-backends`. Record each verified volume backup. The runbook gives the restore commands. |
| 10. Council | `vp env exec node convex-self-hosted/resync.mjs council` after confirming its Worker belongs only to the target laptop. |
| 11. Plugin versions | Open the target tunnel first (command below). Then run `vp env exec node convex-self-hosted/resync.mjs plugin-versions`. Verify installed versions route to this laptop's plugin origins. |
| 12. Files | `vp env exec node convex-self-hosted/resync.mjs r2`. Confirm the source is read-only and the destination is this laptop's separate bucket. Follow the runbook for copy credentials, ETag checks and token expiry. |

Open the target tunnel before step 11 with `docker compose -f convex-self-hosted/docker-compose.yml --env-file .env.self-hosted.local up -d tunnel`. Test from outside that only this laptop's hosts answer. After step 12, check a known file and its bytes, a Clerk sign-in and a matching Polar customer. Verify one signed webhook, upload callback and plugin read on this laptop. With two laptops online, use a distinct QA file on each. Check the other database and bucket for unintended changes. Record snapshot hash, commit, laptop label, queue counts and outcomes before reopening normal traffic.

## Hosted accounts after replacement

**Account policy.** The shared local Clerk instance uses Restricted (invitation only) sign-up. Create real accounts on the cloud and bring them in by import and relink. Avoid local-only invitations and signups. Do not delete accounts on a laptop. Before a user signs in on a laptop, confirm its database contains the imported ID. Restricted sign-up alone cannot protect an existing user's shared external ID on a stale laptop.

**Manual orphan report.** Read all `users._id` values from the latest cloud snapshot and record its hash and date. List every shared local Clerk user and every customer of this laptop's Polar organization whose `external_id` is absent from that set. Read every page. Include provider, exact record ID and external ID. Flag missing external IDs separately. The report is read-only. The owner checks any newer accounts, reviews exact IDs and deletes by hand if appropriate.

**Webhook handling.** A laptop accepts non-deleted customer-state events for absent users and skips the snapshot and credit writes. A subscription event can still cache a row for an absent user. Deletion cleanup and shared catalog updates keep their existing behavior. After import, replay current state with `polar-relink`.
