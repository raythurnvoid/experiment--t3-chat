# Bonobo Plugin SDK

SDK for Bonobo Senate workspace plugins. The root export is types-only (a single hand-written `index.d.ts` built on `@cloudflare/workers-types`) — plugin workers are plain Cloudflare-style JS typed via JSDoc. The `bonobo-plugin-sdk/frontend` export adds a small hand-written browser ESM runtime for plugin UI pages and file views (see [Frontend pages](#frontend-pages)).

## Capabilities

A plugin manifest declares capabilities (`BonoboCapability`), which a workspace consents to on install. A capability may authorize more than one caller, so each entry below names every caller it reaches.

Backend run (`fetch(request, env, ctx)`):

- `plugin.secrets.read` — `env.BONOBO.secrets.get(name)` resolves the publisher secret (or the workspace's shadowing installation secret) or `null`.
- `outbound.fetch` — native `fetch` to third-party HTTPS origins listed in the manifest's `outboundOrigins`. An entry may be a wildcard origin like `https://*.example.com` (see [Wildcard origins](#wildcard-origins)).
- `plugin.data.read` — read the plugin's own document store.
- `plugin.data.write` — create, change, and delete documents in that store. Declaring it also requires `plugin.data.read`.
- `workspace.files.read` — the run's host token also carries `files:list` and `files:read`. A read includes the files' metadata (custom fields). Files calls use the member's applied choices in **My file permissions**. An unreadable target answers `403`, and a missing one answers `404`. A folder list shows unreadable items with `locked: true`; a `recursive` list shows a locked item once and lists nothing under a locked folder. Runs may also list Trash and read their own Restore jobs, except scheduled runs. `files/download-urls` stays bound to the triggering upload.
- `workspace.files.own-write` — an invoke run may create or update files and folders marked for this plugin, or move them to Trash. Only exact string `plugin-name` metadata matching the installed plugin name selects an existing node. Members may edit or remove the label through ordinary metadata controls. Applied file consent and current locks still apply. Declaring it also requires `workspace.files.write`.
- `workspace.files.restore` — a run that is not scheduled may restore items from Trash through `/api/v1/files/restore`. Items need no plugin label; applied Can edit decides. Declaring it also requires `workspace.files.write`. See [Restore](#restore).
- `workspace.volumes.write` — write the installation's external Mounts through the five `/api/v1/volumes/*` routes. Workspace readers and the chat agent get read-only access.
- `plugin.schedule.run` — run at the declared interval and request a follow-up. The selected user must grant their own scopes; every operation still checks their current access.

Plugin page and file view (the sandboxed iframe):

- `workspace.files.read` — read access to workspace files and their metadata (custom fields): the frame's UI token carries the `files:list`, `files:read`, and `files:download` scopes. The same capability also reaches backend runs (see the backend list above).
- `plugin.data.read` — read the plugin's own document store; the UI token carries `plugin_data:read`.
- `plugin.data.user-write` — the plugin's UI pages and file views may create, change, and delete documents in that store as the acting member. The frame's UI token never carries a write scope: the write runs through the app's own member-attributed mutations on the frame's own Convex client (see [Using the Convex client](#using-the-convex-client)). Declaring it also requires `plugin.data.read`.
- `ui.outbound.fetch` — the plugin's UI pages and file views may call the manifest's `uiOutboundOrigins`. These must be bare normalized HTTPS or WSS origins, or wildcard origins like `https://*.example.com` and `wss://*.example.com` (see [Wildcard origins](#wildcard-origins)). It is enforced as `connect-src` in the frame's CSP, so the browser refuses other destinations. The capability and origins require each other. Backend `outboundOrigins` stays HTTPS only.
- `workspace.members.read` — the plugin's UI pages and file views may list every member of the workspace, as `{ userId, displayName }` rows through the `list_members` door on the frame's Convex client. Email is never returned. Without it a frame can still resolve names for ids it already holds (the `resolve_member_display` door), which enumerates nobody. Every member reads the roster under one rule, including a member who signed in anonymously.
- `plugin.backend.invoke` — the plugin's UI pages and file views may run the plugin's backend on demand through `POST /api/v1/plugin-backend/invoke` on the UI token. The manifest must declare `backend.endpoints`; the capability and the endpoint list require each other. It is its own consent because "a member's click runs publisher code that can write" is different from "an upload runs it".

Service grant (publisher-registered services):

The host exchange works for any plugin whose publisher registered a service secret with the host; the publisher settings screen issues the secret once and can rotate it. A plugin with no registration cannot obtain a service grant.

- `plugin.service.connect` — lets the plugin's UI token from a page or a file view participate in the exchange, but grants no API scope itself. The exchange checks the session's installation, member, and original file-consent pair, so both frame kinds work the same. The service must also authenticate with the publisher's registered service secret. Declaring it requires `plugin.data.read`, `workspace.files.write`, or `workspace.members.read`. A Files-only registration may receive an empty-scope interactive grant; file authority begins only after sealing.
- `plugin.data.read` — an eligible service grant may read the plugin's own document store.
- `plugin.data.write` — an eligible service grant may write the plugin's document store. A frame's UI token never receives this scope, whatever the installation accepted: a UI session can belong to an anonymous identity and is the surface an XSS reaches first, so a write from there would become injected input the backend later acts on with its secrets.
- `workspace.files.write` — authorizes `files:write` on a sealed processing-phase service grant, capped by an exact destination path prefix. The interactive exchange still never mints this scope; the service gets it by sealing (below). A sealed grant may call the `/api/v1/files/service-uploads/*` routes, `/api/v1/files/write` for editable text, and `/api/v1/files/plugin-archive` for one matching file. Existing files need exact `plugin-name` metadata matching the installation, including same-plugin invoke output or member-labeled files. Live grant, capability, applied file consent, seal, and locks still apply. Registered writer requests also reach the public folder, access, inspection, and generation contracts below. Removing a label does not cancel an accepted upload or change its separate target cleanup rules.
- `workspace.files.manage-read-only` — permits explicit Read-only set/clear, create-true, and `force: true`. It requires `workspace.files.write`. Applied file consent and exact request seals still apply. The old create-read-only capability does not grant this permission.
- `workspace.files.own-write` — registered services use public Files APIs with a sealed grant and current service secret. Optional writer conditions bind the root, folder IDs, generation, and replay receipts. Applied file consent, labels, and file policies still apply. These contracts are exported in `BonoboHttpApi` and leave ordinary service-upload rules unchanged.

Chat agent (see [MCP servers and skills](#mcp-servers-and-skills)):

- `agent.mcp.connect` — the chat agent may call the tools of the manifest's remote `mcpServers`, with member data from the thread as input. A server never gets a Bonobo Senate credential, only its declared headers and sign-in. The capability and `mcpServers` require each other.
- `agent.skills.contribute` — the chat skill catalog lists the manifest's `skills`, and the agent reads them from the plugin's read-only mount. Nothing is written into the workspace. The capability and `skills` require each other.
- `agent.page-tools` — the chat agent may call the tools a page declares in `agent.tools` while a member has that page open in the app. The page code runs each call (see [Page agent tools](#page-agent-tools)). The capability and at least one page with `agent.tools` require each other.
- `agent.view-context` — the plugin's pages and file views may tell the chat agent what they show (see [Agent view context](#agent-view-context)). The text goes with the member's next chat message only and is not saved in the chat. It requires at least one page or file view.

### Wildcard origins

A wildcard origin trusts a whole zone. The plugin may send private data only to a host the member chose, or to a domain the publisher controls. The AI review checks this.

- Form: `https://*.<domain>[:port]` in `outboundOrigins` and `uiOutboundOrigins`, and `wss://*.<domain>[:port]` in `uiOutboundOrigins` only. `*` may only be the whole first label. The rest follows the exact-origin rules. The host may use only letters, digits, dots and hyphens.
- The domain needs at least two parts and must not be an IP address or `localhost`. Publish refuses a public suffix such as `*.workers.dev`, `*.github.io` or `*.co.uk`, an unknown top-level domain such as `*.foo.internal`, and a domain with public suffixes below it such as `*.amazonaws.com`.
- At most 4 wildcard origins per list. They count inside the limit of 16.
- `https://*.example.com` matches `a.example.com` and `a.b.example.com`, with the same scheme and port. It never matches `example.com` itself; list that origin on its own if you need it. The backend and the page CSP use the same rule.
- The install screen shows each wildcard origin with "Any subdomain of example.com". Members accept the exact string. Changing an exact origin to a wildcard origin, or the other way round, asks them to accept it again. In an organization with a plugin policy, the owner must approve it again too.
- In `serviceEventsUrl` and MCP server URLs, a `*` has no special meaning.

### Grant lifecycle and service upload routes

An interactive grant comes from `POST /api/v1/plugins/service-grants/exchange` (UI token + registered service secret) and carries the publisher's registered scopes minus `files:write` — for Council's registration, `plugin_data:read` and `plugin_data:write` — for one working day, renewable. When the service's processing work begins (for Council: when a meeting closes), the service seals it:

Exchange, renew, and seal-processing accept an optional persisted `requestId`. A lost response can be recovered through `/api/v1/plugins/service-grants/recover` with the original bearer, current service secret, operation, request ID, and original destination for a seal. The host returns the exact saved credential while it remains current. Encrypted response storage lasts at most 24 hours; expiry requires reconnect. An old bearer cannot start new work. Calls without a request ID keep their existing behavior.

- `POST /api/v1/plugins/service-grants/seal-processing` — service secret + live interactive `psg_` bearer, body `{ destinationPathPrefix }` (a normalized absolute path of canonical lowercase folder names, not `/`). Mints a NEW processing-phase grant for the same installation and member with exactly the registered scopes (for Council: `["plugin_data:read", "plugin_data:write", "files:write"]`), bound to exactly that prefix, expiring six days from the seal. Renewal rotates a processing token but never moves that deadline. A processing grant cannot seal again, so the window cannot roll forever. Requires `plugin.service.connect` plus the workspace capability gating each registered scope, and refuses if any is missing rather than minting a narrower grant. `workspace.files.manage-read-only` is not required to seal; each new flag change or forced write checks it.

The sealed grant then drives the upload pipeline — plain `Authorization: Bearer <psg_...>` calls (no service secret header), all POST, all requiring the `files:write` scope and the `processing` phase:

| Route                                               | Body                                                                                         | Response                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/files/service-uploads/create-target`       | `{ idempotencyKey, targetKey, path, contentType, size, readOnly, nonCollaborative, force? }` | pending: `{ state: "pending", path, nodeId, uploadUrl, headers, uploadUrlExpiresAt }`; replay after confirm: `{ state: "committed", path, nodeId, actualBytes }` |
| `/api/v1/files/service-uploads/remint`              | `{ idempotencyKey, targetKey }`                                                              | same union as create-target: a fresh asset and URL for a pending target, or `committed`                                                                          |
| `/api/v1/files/service-uploads/finalize`            | `{ idempotencyKey, targetKey }`                                                              | `{ state: "pending" \| "committed" \| "released", path, nodeId, actualBytes \| null }`                                                                           |
| `/api/v1/files/service-uploads/delete`              | `{ idempotencyKey, targetKey, force? }`                                                      | `{ state: "deleted", paths }`                                                                                                                                    |
| `/api/v1/files/service-uploads/archive-destination` | `{ requestId, previousRequestId?, force? }`                                                  | `{ requestId, archivedNodes, complete, refused: [{ path, message, errorCode }] }`                                                                                |

Contract highlights:

- `idempotencyKey` names one upload run (the meeting); `targetKey` names one file in it. For create, remint, and finalize, the pair is the file's identity, so a later run may reuse a target key for a different file. Replays with the same body answer the same target; the same key pair with a different body answers `409`. Each pending create replay or remint creates a fresh upload asset and retires the earlier attempt. The newest accepted attempt wins even if an older PUT finishes later. The target is also bound to the exact destination seal that created it. Active replay, remint, and finalize recheck the file's current path and the access to it. When a service call observes that a member moved the file outside that seal, it closes every old service door with a sticky moved-out fence; moving it back does not return service control. A file in Trash answers `404` until a member restores it. A file the caller cannot open answers `403`. A later read-only lock does not cancel an upload the host already accepted.
- Both mode booleans are required. `readOnly: true` needs `workspace.files.manage-read-only` and current Can edit. The host sets the new placeholder's flag. Optional top-level `force` defaults to false. Omitted and false force have the same request fingerprint; true changes it. `nonCollaborative: true` is valid only for an editable-text filename. The empty placeholder stays a normal blob; after valid UTF-8 text conversion succeeds, the file stores chunks and one content snapshot with no Yjs asset or Yjs docs. A failed conversion stays a blob and leaves `nonCollaborative` unset.
- `create-target` is closed to workspaces on the `Free` plan. Storing files costs real money, so only a workspace whose payer is on `Pay As You Go` or `Pro` may store service files; anything else answers `403`. In an owner-billed organization the owner's plan decides, not the acting member's. A target the host already accepted keeps working even if the plan drops afterwards — remint, finalize, and delete still answer. Only a new target is refused.
- There is nothing to book first, and `create-target` charges nothing. The `size` you send is only a guess. The workspace's 10 GiB `plugin_service_storage_bytes` quota keeps the largest confirmed stored size across the target's attempts. A later larger attempt adds only the difference; duplicates add nothing. `actualBytes` reports the winning object's exact size. `create-target` answers `403` only when that quota is already full. The counter only grows: deleting a stored file gives nothing back. An attempt that stored no bytes costs nothing. At most 16 targets may be created in one upload run. One destination may also hold at most 16 reachable pending or committed targets under the same target key across runs; moved-out and released history does not count. An exact replay of an existing target still works at either cap.
- Every `path` must live strictly under the sealed `destinationPathPrefix`; anything else answers `403 Path is outside this grant's destination`. Paths use the app's canonical form: lowercase folder segments, real upload file names.
- Upload with a signed PUT directly to the fresh asset's `uploadUrl`. Send exactly the returned `headers`, including signed `If-None-Match: *`, then poll `finalize` until `state` is `"committed"`. A PUT 412 means the attempt already has an object; keep polling rather than discarding it or assuming the stored body equals this retry's body. Reusing one URL is the same attempt. Use `remint` for a fresh attempt when the 15-minute URL expires or a retry needs new bytes. Finalize never mints an attempt. Its `"released"` state closes this target; use a new target and a free path for another upload. The R2 event confirms the object, records its actual size, and charges it. The declared size never reaches the bill.
- A target you create is a real, empty file in the workspace from that moment. If your service crashes before the PUT, the empty file stays there and a member can delete it. After eight days the host retires the unfinished attempt and deletes its object; it keeps the placeholder and target. A later remint or exact pending create replay gets a fresh asset and key immediately, even while old cleanup runs. Send the whole file again — there is no resume. A retired attempt cannot publish if its event arrives late. A read-only placeholder defers retirement because a later lock does not cancel an accepted upload. Cancel the target with `delete` when you know the upload will not happen.
- `delete` handles every reachable pending or committed file that an installation stored under a `targetKey`, across upload runs in the sealed destination. Its `idempotencyKey` does not narrow that cleanup to one run. Moved-out member-owned files are outside this door. Before changing anything, the host checks each active file's current path, Can edit access and direct parent list. Missing access answers `403`; Read-only answers `409`. If a pending target's file now holds other content, the whole call answers `409` `conflict` and changes nothing, so do not retry it unchanged. Explicit `force: true` with current `workspace.files.manage-read-only` consent bypasses only Read-only. Creating the target grants no automatic exception, and force never clears its flag. It works days later under a NEW grant sealed to the same destination. A committed upload is a normal member file, so the host moves it to Trash and keeps its content, metadata, and stored object. An unfinished upload is only an empty placeholder, so the host cancels it and deletes its upload object. Both answer `"deleted"` in the same request. Council uses `archive-destination` to handle the whole meeting folder, with partial results as described below. Released history is not enumerated, so a replay may return one representative path instead of every old path. A late event for a retired or cancelled attempt still updates the target's largest observed size and queues that exact object for deletion. It cannot change the winning object's size or revive the target. A moved-out accepted upload still finishes and charges its real size, but its old service doors stay closed. Nothing is ever refunded. An unknown key answers `404`. Replays keep answering.
- `archive-destination` takes `{requestId, previousRequestId?, force?}`. The seal fixes the destination. It returns `{requestId, archivedNodes, complete, refused:[{path,message,errorCode}]}`. Ordinary calls preflight all visited nodes; a refusal changes nothing. With explicit force and current Manage Read-only consent, allowed branches move to Trash in child-first order and blocked branches keep their parents active. Flags stay intact. The existing 256-node bound still applies. Only complete results close the destination epoch. A partial result must not trigger a caller's final tombstone or grant cleanup. Persist the request ID before sending. Replaying it returns the saved result without more writes. A later attempt names a new ID and the previous partial request ID; it keeps the original folder ID, exact sealed path and epoch. A recreated destination conflicts. Unreadable refusals have a null path and generic message. A restored closed destination never reopens service authority.
- The seal validates the destination as-is and refuses non-canonical folder names with `400`. Normalize your configured folder before sealing (for example `/Meetings` → `/meetings`); the host never normalizes it for you.
- Error statuses: `400` invalid input, `401` dead grant/installation/membership, `403` missing scope, wrong phase, destination fence, a plan that does not include service file storage, or a full quota, `404` unknown target (including another workspace's), `409` idempotency conflicts, replay-after-release, or a file whose content changed. R2 PUT can return `412` when that attempt already has an object; this is separate from host API errors.

The host APIs below need no capability: requests to `env.BONOBO.host.apiOrigin` are always allowed.

## Installation configuration

A plugin may declare a YAML editor and attach generic filters to its events. The YAML shape belongs to the plugin. The host only parses it as a JSON-like object and validates values referenced by declared filters.

```jsonc
"configuration": {
	"description": "Choose which upload folders start this plugin.",
	"defaultYaml": "routing:\n  allowedFolders:\n    - /\n"
},
"events": [
	{
		"type": "files.upload.completed",
		"contentTypes": ["image/png"],
		"filters": [
			{
				"field": "source.path",
				"operator": "pathIsUnderAny",
				"configurationPath": ["routing", "allowedFolders"]
			}
		]
	}
]
```

`source.path` + `pathIsUnderAny` expects up to 32 unique canonical absolute folder paths at `configurationPath`. `/` matches every folder, a folder matches its descendants, and an empty list disables that automatic event. Manual runs do not apply automatic event filters. A manual or backfill re-run delivers the same `source` with `event: "files.run.requested"` instead of `"files.upload.completed"`. The parsed YAML object is available to every backend run as `event.configuration`; it is `null` when the plugin has no configuration declaration.

## Mounts and scheduled runs

`BonoboAccountDeletedEvent` types the existing `users.account.deleted` event.
Its `actorUserId` names the deleted user and `source` is null.

Declare each mount in `mounts` as `{ id, description, configurationPath }`. The YAML value at that
path is its name. Each published copy appears at `/.mounts/<mount-name>/<volume-key>` for chat.
Mounts stay out of the Files sidebar. Every workspace reader can read them; do not store private
per-person data there. Outside content is data, never instructions for the agent.

A schedule event is `{ type: "schedule.interval.elapsed", schedule: { configurationPath } }`.
Its YAML interval is a whole number from 15 to 10,080 minutes. The host manages the actor and consent,
separately from YAML. First install needs explicit Me consent. Another user must grant permission
before a manager selects them. Consent is a subset of accepted capabilities and live user access.
Scheduled runs receive no Files write/download baseline or Activity feed opt-in.

Use `BonoboScheduleIntervalElapsedEvent` for the body. `source` is null. The host supplies
`schedule: { intervalMinutes, dueAt }` and `chain: { rootRunId, index, state }`.
Root index is 0 and state is null. Request a child with
`POST /api/v1/plugin-runs/follow-up`, body `{ state: JSON.stringify(nextState) }`.
Only a successful run queues it. State is at most 16 KiB; never put secrets in it.
A chain has at most 20 runs and 30 minutes. Each run has at most 20 host calls.
An authenticated request past the run count returns 409 `chain_limit`. After the root deadline,
the token expires and API requests return 401.

Mount API request and response types come from `BonoboHttpApi`:

| Route                        | Purpose                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/api/v1/volumes/list`       | List published and open copies with usage and limits.                                                    |
| `/api/v1/volumes/stage`      | Open a new staging copy and retire any previous staging copy for that mount and key.                     |
| `/api/v1/volumes/write-many` | Send up to 100 text files and 8 MB per call. Paths start with `/` within the copy, such as `/README.md`. |
| `/api/v1/volumes/publish`    | Swap the complete staging copy into view at once.                                                        |
| `/api/v1/volumes/delete`     | Hide a copy and queue cleanup.                                                                           |

Each copy holds at most 5,000 files and 30,000,000 bytes. Each installation holds at most 20,000
files and 200,000,000 bytes across published and staging copies. The daily limit is 10,000 new paths
per plugin per workspace. A new stored path costs 0.5 cents; replacing that path in the same staging
copy costs nothing. Scheduled writes charge the current organization owner. No billing approval is
needed. Check `written` and per-item `errors`; a 200 can contain refused files. Do not publish an
incomplete copy. Stop on 402, 429, or a chain-limit refusal. Keep progress in published revisions and
open copies so the next schedule can continue. Unpublished staging copies expire after 26 hours.
Resume an open copy with its `stagingId` from `volumes/list`. Calling `volumes/stage` starts over.

Disabling the installation hides its Mounts and stops active schedules. Consent, user, membership,
version/account, and policy changes stop old chains. Rejoin needs fresh consent. Scheduled history
stays saved, while terminal runs lose tokens and temporary state.

## Identity and members for external services

A plugin can use the current Bonobo Senate login without another account. Register its server through the
publisher's Service controls and declare `plugin.service.connect` plus `workspace.members.read`.
An identity-only service may register with `scopes: []`; this grants no Files or data access.

The server calls `POST /api/v1/plugins/identity/exchange` with the frame's `plu_` bearer and
`X-Bonobo-Service-Authorization: Bearer <pse_...>`. Body: `{exchangeId,requestedExpiresAt}`.
Bonobo Senate returns `{jwt}` after checking the exact live installation, registration, version, account,
session, member, and consent. The JWT uses ES256, issuer `<Bonobo Senate HTTP origin>/plugins-services`,
audience `bonobo-plugin:<plugin name>`, and the normal Bonobo Senate JWKS. Verify its signature, audience,
issuer, exchange ID, subject, and expiry. The deadline is at most 30 seconds after validation.
The frame's original personal pair must still be valid. After account recovery,
reopen the page; its old frame cannot get a new lease.

The signed facts include the user and membership IDs, membership lifetime, tenant and installation,
version and account, display name, read/write/owner flags, and required access revision. Cache them
only until the signed deadline. The service must enforce expiry on reads, writes, and live queries.

`POST /api/v1/plugins/members/list` takes `{installationId,cursor,startRevision}` and returns at most
50 member facts plus the start/current revision and next cursor. `POST /api/v1/plugins/access/changes`
takes `{installationId,afterRevision,limit}` (1–100) and returns ordered events and continuation
revisions. These server calls need the service-secret header. They require the connection created by
a valid page exchange. A secret alone cannot attach a service to a workspace. Version or account
changes require a fresh exchange; a removed installation exposes only its terminal access result.
A stale cursor requires a new snapshot.

The feed holds only this installation's events, so revisions have gaps. `continueRevision` means:
every event of this installation up to that revision is in the page. Store it and pass it as the next
`afterRevision`. Bonobo Senate deletes access changes after 30 days. When a cursor is older than that and
this installation had a deleted change, the route answers `410 { errorCode: "snapshot_required" }`. Then
read `members/list` again from the start.

### Access change notices

Declare `{ "type": "workspace.access.changed" }` in `events` and the URL of your server in
`serviceEventsUrl`. Each needs the other, and the event needs `plugin.service.connect` and
`workspace.members.read`. The URL follows the MCP server URL rules (https, port 443, a host name,
no credentials, no fragment) and has no query, not even an empty `?`. Bonobo Senate stores it
normalized. Members see the URL's origin on the install screen.

When this installation's access changes, Bonobo Senate sends a signed POST to the URL. The notice
holds no member data. Pull the changes with `access/changes`, then answer:

- `2xx`: you applied everything up to `data.revision`, or there is nothing to do.
- `503`, with an optional `Retry-After` in seconds: you are not caught up yet. The next try waits as
  you ask, from 5 seconds to 1 hour.
- anything else, a redirect, or no answer in 15 seconds: a failure. Tries wait 5 s, 30 s, 2 min,
  10 min, 30 min, then every hour. After 3 days of failures the notices pause. The next lease or
  pull of that installation starts them again.

A disabled installation gets the notice of the disable, then only notices of its own installation changes (the enable, the uninstall) until it is enabled again.

While the installation is disabled, and after an upgrade or a service account change until the next page lease exchange, `members/list` answers `409 unavailable`. Answer such a notice with 200: the next lease binds the new version and syncs to the head.

Many changes can share one notice. `data.revision` is the newest one. The body is:

```json
{
	"type": "workspace.access.changed",
	"timestamp": "2026-10-25T10:00:00.000Z",
	"data": { "installationId": "...", "revision": 42 }
}
```

Notices follow [Standard Webhooks](https://www.standardwebhooks.com/) v1. The headers are
`webhook-id` (`<installationId>:<revision>`), `webhook-timestamp` (Unix seconds), and
`webhook-signature` (`v1,<base64 HMAC-SHA256>`). Get the key with
`POST /api/v1/plugins/service-events/key`, the `X-Bonobo-Service-Authorization` header, and the body
`{ pluginName }`. It answers `{ key: "whsec_...", createdAt }`. Store the key on your server. Rotating the
service secret replaces the key, so on a signature mismatch fetch the key once more (at most once a
minute) before you answer `401`.

```ts
async function verify_notice(request: Request, key: string) {
	const id = request.headers.get("webhook-id") ?? "";
	const timestamp = request.headers.get("webhook-timestamp") ?? "";
	const body = await request.text();
	// Refuse old notices, so a copied request cannot be sent again later.
	if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;

	const hmacKey = await crypto.subtle.importKey(
		"raw",
		Uint8Array.from(atob(key.slice("whsec_".length)), (char) => char.charCodeAt(0)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	const message = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
	// The header may list several signatures. Any one of them is enough.
	for (const entry of (request.headers.get("webhook-signature") ?? "").split(" ")) {
		const [version, signature] = entry.split(",");
		if (version !== "v1" || !signature) continue;
		// Skip an entry that is not valid base64. Another entry may still match.
		let bytes: Uint8Array;
		try {
			bytes = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
		} catch {
			continue;
		}
		if (await crypto.subtle.verify("HMAC", hmacKey, bytes, message)) return JSON.parse(body);
	}
	return null;
}
```

## Public host APIs

These are plain `fetch` calls against `env.BONOBO.host.apiOrigin` with `Authorization: Bearer <env.BONOBO.host.token>` — the same `/api/v1/*` machine API used by developer API keys.

Their shapes are generated from the app into `bonobo-plugin-sdk/http-api`, so this package no longer keeps a second copy of them. Index the generated table by route, method, and status, or take one route's whole answer union with `BonoboHttpResponse`:

```ts
import type { BonoboHttpApi, BonoboHttpResponse } from "bonobo-plugin-sdk/http-api";

type WriteBody = BonoboHttpApi["/api/v1/files/write"]["POST"]["body"];
type WriteOk = BonoboHttpApi["/api/v1/files/write"]["POST"]["response"][200]["body"];

// Every status the route answers, as `{ status, body }`, with `body` typed from that status or
// `null`. This is what `fetchJson` resolves with, and what an own-fetch caller checks its own
// response against.
type WriteAnswer = BonoboHttpResponse<"/api/v1/files/write">;
```

0.28.0 asks the context provider also when the agent reads the member's screen (`view_snapshot`). The provider now gets `{ detail, ref }`: `detail` is `"summary"` before a chat message and `"snapshot"` for a screen read. A provider that takes no argument works as before. See [Agent view context](#agent-view-context). 0.28.0 also types `POST /api/v1/files/query`, which reads files by one custom field. Pages, file views and runs with `workspace.files.read` may call it. See [Query files by a custom field](#query-files-by-a-custom-field).

0.27.0 adds `client.agent.setContext` and `client.agent.setContextProvider`, and the `agent.view-context` capability. See [Agent view context](#agent-view-context). An older SDK never sends the new messages, so its pages work as before.

0.26.1 types more error answers. Every route can answer 500 `internal_error`, so a route's own 500 fields (such as `runId` on invoke) may be missing: check for them first. A body over a route's limit is 413 `request_too_large`. Every `rate_limited` answer has `retryAfterMs`; a plugin run that used all its API calls gets 429 `call_limit_reached`, which does not refill soon. Service uploads add `file_too_large`, `file_exists`, `upload_released`, and `upload_expired`. The runtime is unchanged.

0.26.0 gives every `/api/v1` error the same shape: `{ message, errorCode, ...extra }`, where `errorCode` is a snake_case label. Branch on `errorCode`, not on the message. Each label has one meaning and one status in every route, and the types narrow `body.errorCode` by `status`. Breaking changes: the error field `code` is now `errorCode` (identity routes, service uploads, invoke); `unauthorized` is now `unauthenticated`, `invalid_request` is now `invalid_input`, and `rate_limit_exceeded` is now `rate_limited`; a Read-only target answers `409` `read_only` (it was `conflict` on writes, and `403` on mkdir, move and copy); a write that needs too many new folders answers `400` `too_many_folders` (it was `invalid_input`); `storage_unavailable` answers `503` (`files/read` used `502`, and the deployed edge replaced that body). Any route can also answer `500` `{ message: "Internal error", errorCode: "internal_error" }` when the host fails. The runtime is unchanged.

0.25.5 opens plugin Restore. It adds the `workspace.files.restore` capability and types `/api/v1/files/restore` and `/api/v1/files/jobs/get`. See [Restore](#restore). The runtime is unchanged.

0.25.4 adds the two Trash list routes and their scheduled-run refusal. File access uses personal consent, including Whole workspace. Plugin Restore stays closed. The runtime is unchanged.

0.25.3 removes `expectedReaderRevision` from `/api/v1/files/write`; the host now refuses it. Write receipts no longer have `readerRevision` or the reader operations. The runtime is unchanged.

0.25.2 removes plugin reader lists: the `workspace.files.own-access` capability, the `readers` fields and the `/api/v1/files/plugin-access/undo` route. `expectedReaderRevision` on `/api/v1/files/write` may only be `null` or left out, and the next release removes it. Plugin file calls act as their person, limited by the plugin's service account. The runtime is unchanged.

0.25.1 types the last page of `/api/v1/files/list` as `cursor: null`. It answered `""` before. Stop on `isDone`. It also types the safe write fields: optional `expectedRevision` on `/api/v1/files/write`, `revision`, `size` and `contentChanged` in write answers, and the `X-File-Is-Latest` read header. The docs say "move to Trash" instead of "archive". The runtime is unchanged.

0.25.0 replaces all file reads with `POST /api/v1/files/read` and `{ path, cursor? }`. Success is raw bytes. Use `client.fetchRaw`, which returns a native `Response` with its body unread. `fetchJson` accepts only JSON routes. Follow `X-File-Next-Cursor` until it is absent. The old whole-file JSON response, `maxBytes`, `read-many`, and `read-bytes` are removed.

0.23.0 adds `order: "asc" | "desc"` to `/api/v1/files/list`. With `"desc"`, a folder list (no `recursive`) returns its children in reverse name order.

0.22.0 adds page agent tools: the manifest page field `agent.tools`, the `agent.page-tools` capability, the `mail` nav icon, and `client.agent.registerTool` in the frontend client.

0.21.2 documents the four-part route budget: a burst of 20, with the first refill about two seconds after a full drain. The runtime and types are unchanged.

0.21.1 adds `errorCode: "invalid_cursor"` to the `files/list` `400` for a cursor that no longer opens, and documents the rate limits. It also carries the generated types and docs changed since 0.21.0.

0.20.6 documents that `archive-destination` also moves to Trash a destination folder the sealed grant created through `/api/v1/files/write` alone. The runtime and types are unchanged.

0.19.1 corrects the `archive-destination` lock documentation. The runtime and types are unchanged.

0.19.0 adds the invoke-only `expectedParentNodeId` write precondition and documents editable plugin labels and member-controlled locks and sharing. It also includes the current host's generated text content types. The frontend runtime is unchanged.

0.18.0 changes one thing, and it reverses a 0.17.0 decision:

- `client.fetchJson` resolves **every** HTTP answer, the way plain `fetch` hands one back. A `5xx` resolves like a `200`, and a body that is not JSON resolves as `body: null`. Only a missing answer rejects: a network failure, an aborted `signal`, a refused redirect, or a session the host will not renew. Every member of `BonoboHttpResponse` therefore types `body` as `| null`, and the union no longer drops its `5xx` members. A caller that treated a thrown `5xx` as "unknown outcome" now writes that decision itself: `if (res.status >= 500 || res.body === null)`.

0.17.0 breaks two more things and ships no deprecated aliases:

- `client.backend.invoke` and `BonoboBackendInvokeResult` are gone. Invoking the backend is `client.fetchJson("/api/v1/plugin-backend/invoke", { endpoint, input })` and reading the status; see [Backend invoke](#backend-invoke-post-apiv1plugin-backendinvoke) for what each status means.
- `client.fetchJson` takes the body as its own second parameter and resolves the route's own `{ status, body }` union instead of `unknown`, so a caller that read a refusal out of a caught `Error` now reads it off `res.body`. (0.17.0 still threw a `5xx` and a non-JSON body; 0.18.0 resolves those too.)

0.16.0 broke two things before that:

- The `Bonobo*Request` and `Bonobo*Response` interfaces, and `BonoboPublicDoc`, are gone. The rules that lived in their doc blocks are in the table and the notes below it. Read the shapes off `BonoboHttpApi` instead.
- `client.fetchJson` takes a generated route path instead of any `string`, and its `body` is typed from that path. A helper that forwards `path: string` and `body: unknown` no longer compiles; make it generic over the path, the way the "UI token API surface" section shows.

| Route                              | Body                                                                                                                                                                                                                                                                                                                          | Response                                                                                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/files/download-urls` | `{ fileNodeIds, expiresInSeconds?, download?, savedOnly? }` (`expiresInSeconds`: 1–900, defaults to 900; the granted TTL is clamped below the remaining run-token lifetime with a one-second signing margin)                                                                                                                  | `{ items, errors, truncated }`; each item is `{ fileNodeId, name, contentType, url, expiresAt, contentVersion }` (`expiresAt` in epoch ms) and each error is `{ fileNodeId, message }` |
| `POST /api/v1/files/write`         | `{ path, content, overwrite?: "replace" \| "fail", access?: { readOnly?: boolean }, expectedParentNodeId?: string }` — editable text types use the normal content-type rules. `overwrite` defaults to `"replace"`; writing over an existing editable Markdown file replaces its content in place and keeps the same `nodeId`. | `{ path, nodeId, contentType }`                                                                                                                                        |
| `POST /api/v1/files/touch`         | `{ paths }` — creates empty editable Markdown files, at most 8 per call, so members see where a run's outputs will land before the run fills them. Paths follow the `files/write` rule. The call is idempotent.                                                                                                               | `{ files }`; each entry is `{ path, nodeId, created }`, and `created` is `false` when the file already existed                                                         |
| `POST /api/v1/activities/start`    | `{ title, timeoutMs }` (`title` up to 120 characters after trimming, or `""` to let the host compose one; `timeoutMs` at most `300000`, and a larger value answers `400`)                                                                                                                                                     | `{ activityId }`; a second call in the same run answers `409`                                                                                                          |
| `POST /api/v1/plugin-data/read`    | `{ collection, key }`                                                                                                                                                                                                                                                                                                         | `{ document }` — one stored document, or `null` when the key does not exist                                                                                            |
| `POST /api/v1/plugin-data/list`    | `{ collection, keyPrefix?, keyStartExclusive?, keyEndInclusive?, cursor?, limit? }`                                                                                                                                                                                                                                           | `{ documents, cursor, isDone }`                                                                                                                                        |

`access: { readOnly: true }` on a `files/write` create sets the new file's local flag. It needs `workspace.files.manage-read-only`, or `files:read-only` for an API key, and ordinary Can edit. Optional top-level `force: true` passes Read-only for that request only and needs the same current grant. It never grants file access, broadens a seal or clears the flag. Anyone with Can edit may change the flag through the proper setter. Folder flags block direct list changes, not every descendant's content. Copy and Restore preserve source flags without an extra grant solely for preservation.

New plugin files and folders get ordinary metadata `source: plugin` and `plugin-name: <name>`. `source` is descriptive; only the exact string `plugin-name` selects a node. Members may change either key, including opting a member-created item into a plugin. In-place writes and retries keep the existing map. No update restores removed labels. Extra import metadata such as `original-name` stays on the leaf, and reused ancestors keep their maps.

Invoke `files/write` accepts optional `expectedParentNodeId`. Use the ID returned by a fresh `plugin-folders/ensure` of the parent folder. The host requires that exact active folder at the requested immediate parent path during prepare and final publication. A missing, moved, replaced parent or one in Trash answers 409 before publication; this write never recreates the parent. Malformed IDs answer 400. Registered service writer requests require this precondition too. The option does not require a matching parent label when updating an existing matching file. The existing file-target identity check still applies.

Generate this HTTP contract from the host with `vp env exec pnpm --dir packages/app run generate:plugin-sdk-types`. Do not hand-edit its declaration or cast around an older SDK. For a release, verify and mirror the SDK first, then pin its real commit in the plugin's package and lockfile. Build both plugin bundles and the manifest, publish the exact reviewed commit, update the installation, and verify its served version and bytes. Preserve pending writer requests and receipts when changing the public contract.

Plugin replacement of an existing binary/noneditable file requires the actor's live manage permission on that target. All target, parent, lock, and requested-access checks run before moving the old node to Trash. The old node retains its grants; the new node inherits its parent's sharing. An in-place text update keeps the same node, metadata, and sharing.

Call `activities/start` once to show the run in the workspace activity feed. The host already tracks
the run in a hidden Activity, including files it touched or wrote before this call.

`timeoutMs` is an estimate of the remaining work. Passing it shows Overdue while the run continues.
It does not change the execution deadline. A real execution timeout ends the Activity as
`timed_out` and stops later API writes. The final outcome closes the same Activity.

A stored document — what `plugin-data/read` and `plugin-data/list` return, and what the frontend `watch_*` doors deliver too — is `{ collection, key, value, revision, byteSize, writeMode, ownership, createdBy, updatedBy, createdAt, updatedAt }`. `revision` grows by one on every accepted write and restarts at 1 when a deleted key is created again. `ownership` is `"owned"` when only the member in `createdBy` may change or delete the document through interactive writers; `"shared"` documents follow the normal write rule. `writeMode` is `"versioned"` for documents a service producer writes through the versioned route, and interactive writers cannot touch those. `byteSize` is the stored value's canonical JSON size in bytes. `createdAt` and `updatedAt` are Unix epoch milliseconds.

With `plugin.data.write`, a backend run also reaches `POST /api/v1/plugin-data/write`, `/write-batch`, and `/delete`. Read their shapes off `BonoboHttpApi`; a UI token never carries the write scope.

Where a run may write depends on how it started:

- An upload-triggered run is scoped to the triggering upload:
  - `files/download-urls` accepts only `[event.source.fileNodeId]` and signs the run's original asset.
  - `files/write` is Markdown-only and writes siblings of the upload: `path` must be an absolute `.md` path whose parent folder equals `event.source.path`'s parent folder.
  - `files/touch` creates those same siblings empty, so users see where the outputs will land before the run fills them. Every path follows the `files/write` rule above, and a later `files/write` fills the node it already made.
- An invoke run (`event: "ui.invoke.requested"`, started by a frame through `POST /api/v1/plugin-backend/invoke`) has no source file. With `workspace.files.own-write`, create or reuse a folder through `POST /api/v1/files/plugin-folders/ensure` (body `{ path, access?: { readOnly?: boolean } }`, response `{ nodeId, path, created }`; `readOnly` needs `workspace.files.manage-read-only`). Existing targets check their own label. Missing targets check the deepest existing folder; workspace-root creation keeps its current create rules. A new folder is a regular folder: it gets its parent's sharing. Ensure applies access only when creating the final folder. Reused folders keep their labels, locks, and sharing.
- With `workspace.files.read`, any backend run may also call `POST /api/v1/files/list`, `POST /api/v1/files/query` and `POST /api/v1/files/read` (the same request and response shapes the developer API uses), using the acting person's applied file consent for this installation. See [Query files by a custom field](#query-files-by-a-custom-field).
- With `workspace.files.manage-read-only`, an invoke run may change a matching node through `POST /api/v1/files/plugin-access/set` (body `{ path, access: { readOnly: boolean } }`; response `{ nodeId }`). The credential needs applied Can edit on the node. `readOnly: true` sets a plugin lock and `readOnly: false` releases it. A member lock cannot be released through this door.
- `POST /api/v1/files/plugin-archive` (body `{ path }`, response `{ archivedNodes }`) lets an invoke run move a matching folder or file with its subtree to Trash. Every affected node must match and pass current permissions and locks before any changes happen. The call releases permitted plugin locks before moving items to Trash. A sealed service grant may move one matching file inside its destination to Trash. Upload-triggered runs cannot use ensure, access, or moves to Trash, even when their output has matching labels.
- `activities/start` is optional: a run that never calls it stays out of the workspace activity feed. The host tracks targets from the start, and the run's outcome closes its Activity.

Each person chooses saved files, folders, or **Whole workspace** in **My file
permissions** for this installation. Whole workspace covers current and future open
saved files. Each private space needs separate consent. Calls use the applied
Can view / Can edit level. Changes apply in background steps; calls keep the current
applied level until its step finishes.
Restore an item in Trash before selecting it. Existing selections keep working after
their item goes to Trash while applied consent allows it. Removal stays available.
Account grants and owner rights do not add plugin access. Credentials still require
a live installation and the same membership lifetime. Ordinary Files sharing decides
which people can open plugin output.

An upload run needs Can view on its source before receiving file metadata. It also
needs Can edit on the source's parent to create a sibling. A file-only choice cannot
grant that parent access. Added `bonobo-file://` references need Can view too.

Every live credential needs its original personal pair. Retained history may have
a null pair; it grants no access. A missing or null pair cannot use Files or plugin
data, renew, seal, or recover a token. Start a fresh frame, run, or service connection
when the API asks you to do so.
Accepted uploads keep their original pair and account. A fresh connection cannot
adopt a request with a missing, null, or different pair. It can manage saved old
output when current consent allows it. Plugin-data reservations keep their
installation owner across connections, so a fresh connection can finish and replay
the same write.

With `workspace.files.read`, runs and frames can call `POST /api/v1/files/trash/list`.
Pass `{ folderNodeId }` for one live folder or `{}` for the workspace root.
Each page shows direct deletes only. Restore a deleted folder first (409 `folder_in_trash`).
A locked row has `path: null` and `changedBy: null`. A file choice gives no parent access.
Guests, scheduled runs and plugins that ask for `all: true` get 403.
To bring items back, see [Restore](#restore).

Chitchat and Council write files one way from their own databases. Files edits never change chat data or Council D1. Chitchat uses durable transcript jobs, saved folder/file IDs, writer generations, and exact write receipts through public Files APIs. A blocked transcript does not undo a saved message; its sync status is separate from the message receipt. Ordinary sync preserves unrelated manual text; a confirmed rebuild may replace it. Council replaces the full note on a later source revision. A refused pending revision can retry after access is restored while its grant remains live; a caught-up note needs another source revision.

Error statuses: `400` invalid input, `401` bad or expired run token, `403` missing scope, permission, or matching label, `404` missing or mismatched resource (including a `fileNodeId` that is not the run's source), `409` overwrite, current lock, or target/parent identity conflict, `429` run call quota or rate limit, `500` curated storage failure. An event or invoke run may succeed without writing a file. The host requires a complete successful response and settled API calls.

### Restore

With `workspace.files.restore`, a run that is not scheduled may call `POST /api/v1/files/restore`. It works like Restore in the app Trash.

- Body: `{ paths | nodes, onConflict?, requestId?, dryRun?, force? }`. Send 1–100 absolute `paths`, or 1–100 `nodes` as `{ nodeId, archiveOperationId }` from `files/trash/list`, not both. Use `nodes` when several deleted items have one path.
- Each item comes back with only its descendants from the same delete, at the path it had. The run acts as its personal pair: each item needs applied Can edit, also where it lands. Items need no plugin label.
- `onConflict` is `keep_both` (the default, which picks a new name) or `skip` (the item stays in Trash). There is no Replace. `force: true` passes Read-only and also needs `workspace.files.manage-read-only`.
- `requestId` (1–64 characters) is required, except for a dry run. Save it before you send. Only the last job holds the request record. While it exists, the same installation and personal pair can use the same `requestId` and body to get the original `jobIds`, even in a later run. A different body gives `409`. If no job started, nothing was saved.
- `dryRun: true` restores and then undoes everything. Send no `requestId`. It answers `{ dryRun: true, complete, refused, jobs }`; each job has the `jobs/get` fields without `jobId` and `refusedCursor`, plus `hasMoreItems`.
- Success: `{ jobIds, isDone, refused }`, one job per delete. Refusals use short fixed messages. A refusal shows a path only when you sent that path; a refused node has `path: null`.
- A job goes on after the run ends. Before each later step it checks the installation, version, service account, personal pair, membership and capabilities again. When one changed (an upgrade, a new capability acceptance, a removal, lost consent or membership), the job stops. Items it already restored stay. Check what is still in Trash before starting a new restore with a new `requestId`.
- Pages, scheduled runs, service grants and guests cannot restore.

Read a job with `POST /api/v1/files/jobs/get` and `{ jobId, cursor? }`. It needs `workspace.files.read`, not Restore. A run (not scheduled) or a page with the same installation and personal pair may read it, also after an upgrade. Any other job answers `404 Job not found`.

The original reply can miss later failures. Check each job. Cleanup can start seven days after each job ends. It can remove details first, or remove the last job while earlier jobs still have details. If the result is unclear, the record may be gone, or a job or details are missing, check the current files and Trash first. Compare item IDs. A repeat can restore a different item at the same path.

- Success: `{ jobId, kind: "restore", status, progress, errorMessage, refused, renamed, refusedCursor }`. `renamed` lists Keep both items as `{ path, newPath }`. `refused` lists skipped items and, on the first page of the request's last job, the items the request refused. When the job stopped partway, it also lists each selected item still in Trash and one row for each branch the job left in Trash, across all pages. These rows stay after you restore the item, so check its path before you act on a row.
- Items come 100 per page. Follow `refusedCursor` until it is `null`. A row you cannot read now keeps its place with `path: null` (and `newPath: null`), so a page can hold only such rows.
- `refusedCursor` is sealed. It works for the same job, installation and personal pair, also from a later run or a page. A changed cursor answers `400` with `errorCode: "invalid_cursor"`; start again with `cursor: null`.
- `errorMessage` is a short fixed message and never names an item.

### Conditional service writes

These public routes are also typed in `BonoboHttpApi`. Their types do not grant a browser access.
Keep the service secret on the plugin server. Writer requests use both the current sealed `psg_`
bearer and the `X-Bonobo-Service-Authorization` header.

| Route                                  | Writer request                                                                                                                                                                      | Result                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/api/v1/files/plugin-folders/ensure`  | `{path,force?,writer:{resourceKey,rootNodeId},access?}`                                                                                                                             | Normal folder result plus `writer` with saved writer/root/folder IDs and generation      |
| `/api/v1/files/plugin-writers/inspect` | `{writerId,path,maxBytes}`                                                                                                                                                          | Current editable text and type, exact target/parent IDs, opaque revision, and generation |
| `/api/v1/files/write`                  | Normal text fields, optional `force`, and `expectedParentNodeId`, plus `writer:{writerId,operationId,writerGeneration,sequence,expectedNodeId,expectedContentRevision,contentHash}` | Normal write result plus `receipt`                                                       |
| `/api/v1/files/plugin-archive`         | `{path,force?,writer:{writerId,operationId,writerGeneration,sequence,nodeId,expectedContentRevision?}}`                                                                             | Count of items moved to Trash plus `receipt`; exactly one saved file                     |
| `/api/v1/files/plugin-access/set`      | `{path,access:{readOnly},writer:{writerId,operationId,writerGeneration}}`                                                                                                           | Node ID plus exact `receipt`                                                             |
| `/api/v1/files/plugin-writers/advance` | `{writerId,operationId,writerGeneration,nextGeneration}`                                                                                                                            | Generation receipt                                                                       |

The opaque resource key is 1–512 characters and belongs to the plugin. A null root ID creates an
unused sealed root; later writers use its exact root ID. Repeating a key keeps the original IDs
and sharing. An existing path alone never proves ownership. A new folder is a regular folder: it
gets its parent's sharing. The original personal pair needs applied Can edit on the nearest
existing parent. Choose that parent in My file permissions before the first ensure. Creating a
folder at the workspace root needs Whole workspace with Can edit.

Persist each operation and its exact conditions before sending it. Replays must keep the same
normalized text, content hash, content type, non-collaborative creation mode, and create-time policy.
The final transaction checks those conditions and saves its receipt with the file change. A changed
request, stale generation, or newer sequence returns 409. Writer mode derives overwrite from the
expected node ID and refuses `skipIfUnchanged:true`. The API supports all editable text types;
product formats and smaller size limits belong in the plugin.

## Typed worker example

```js
/** @type {import("bonobo-plugin-sdk").BonoboPluginHandler} */
export default {
	async fetch(request, env) {
		/** @type {import("bonobo-plugin-sdk").BonoboUploadCompletedEvent} */
		const event = await request.json();

		// plugin.secrets.read
		const apiKey = await env.BONOBO.secrets.get("OPENAI_API_KEY");
		if (!apiKey) {
			throw new Error("OPENAI_API_KEY secret is not configured");
		}

		const hostHeaders = {
			Authorization: `Bearer ${env.BONOBO.host.token}`,
			"Content-Type": "application/json",
		};

		// Host API: presigned URL for the triggering upload.
		const urlResponse = await fetch(`${env.BONOBO.host.apiOrigin}/api/v1/files/download-urls`, {
			method: "POST",
			headers: hostHeaders,
			body: JSON.stringify({ fileNodeIds: [event.source.fileNodeId], expiresInSeconds: 900 }),
		});
		const { items } = await urlResponse.json();
		const { url } = items[0];

		// outbound.fetch: third-party call — the origin must be in the manifest's outbound origins.
		const aiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gpt-4.1-mini",
				messages: [{ role: "user", content: `Describe the image at ${url} for ${event.source.name}.` }],
			}),
		});
		const completion = await aiResponse.json();

		// Host API: write the run's Markdown output next to the upload.
		await fetch(`${env.BONOBO.host.apiOrigin}/api/v1/files/write`, {
			method: "POST",
			headers: hostHeaders,
			body: JSON.stringify({
				path: `${event.source.path}.description.md`,
				content: completion.choices[0].message.content,
			}),
		});

		return Response.json({ ok: true });
	},
};
```

## MCP servers and skills

A manifest may declare remote MCP servers for the chat agent, and skills for its skill catalog:

```jsonc
"mcpServers": [
	{
		"id": "search",
		"title": "Search",
		"transport": "http",
		"url": "https://mcp.example.com/mcp",
		"headers": [{ "name": "Authorization", "secret": "SEARCH_API_KEY" }],
		"auth": { "kind": "secret_headers" },
		"tools": null
	}
],
"skills": [{ "name": "search-tips", "path": "dist/skills/search-tips/SKILL.md" }]
```

- `id` — matches `/^[a-z][a-z0-9-]{0,19}$/`, unique per manifest. `my` and ids starting with `my-` are reserved. At most 4 servers.
- `url` — normalized `https:` URL of a Streamable HTTP server on port 443, at most 2048 characters. No other port, no credentials, fragment, IP address, or localhost. A query is allowed, but not a query name that looks like a key (it contains `key`, `token`, `secret`, `password`, `passwd`, `auth`, `credential`, or `signature` after removing `-` and `_`). Send keys in a header.
- `headers` — at most 8. Each value is the value of one secret declared in `secrets` (which needs `plugin.secrets.read`), so the plugin's backend runs can read the same secret. Bonobo Senate sets `Cookie`, `Host`, `Content-Type`, `Accept`, and every `Mcp-*` header itself, so they are refused.
- `auth` — `{ "kind": "none" }` with no headers, `{ "kind": "secret_headers" }` with at least one header, or `{ "kind": "oauth", "issuer", "resource", "scopes" }`. With `oauth`, `issuer` and `resource` are `https:` URLs on port 443 without a query or fragment, `resource` is null or the server URL or one of its parent paths, and `Authorization` is refused as a header because Bonobo Senate sends the member's token there.
- `tools` — at most 200 tool names the agent may call, or null for every tool the server lists.
- A skill `path` must be exactly `dist/skills/<name>/SKILL.md` and a `files[]` entry with contentType `"text/markdown"`. The file is at most 64 KiB and starts with YAML frontmatter between two `---` lines, with `name` equal to the skill name and a nonempty `description`. Publishing refuses a skill that fails these checks. At most 32 skills.
- The chat catalog lists each skill at `/.plugins/<pluginName>/dist/skills/<name>/SKILL.md`, and the agent reads it from there with Bash. That read-only mount holds only the text files the review read, so a file next to `SKILL.md` is there only when it is a reviewed text file. Binary files in the skill folder are not.

Runtime rules for MCP servers:

- Only Agent-mode chat replies call them. Ask mode and job wakeups load no MCP tools. A member needs the workspace permission "Use MCP servers".
- One turn lists at most 20 servers and offers at most 100 MCP tools, and each server gets its first 40 tools within an equal share of the byte budget below. The tool names, descriptions, and input schemas of one turn must fit in 128 KiB, so keep input schemas small. A tool list gets 5 seconds. A tool call gets 60 seconds and at most 1 MiB of answer, and the model sees at most 64 KiB of it. Each member may make 120 MCP tool calls a minute per plugin installation.
- Bonobo Senate never retries `tools/call`, because the tool may already have done its work. A tool list may retry a 429 or a 5xx.
- The protocol is Streamable HTTP, version `2026-07-28` or the 2025 versions (`2025-11-25`, `2025-06-18`, `2025-03-26`).
- An `oauth` server must publish protected resource metadata (RFC 9728) that names the `issuer`. The sign-in server must offer PKCE with `S256`, accept Bonobo Senate as a client (a client metadata document with no secret, or dynamic registration), and send `iss` in its callback (RFC 9207). A sign-in server without `iss` works only when the Bonobo Senate deployment lists it in `MCP_TRUSTED_ISSUERS`.
- In a custom organization, the owner allows the plugin and its MCP servers together. A new version that changes a server's URL, `auth`, or header names needs the owner again.

## Frontend pages

A manifest may declare UI pages the host app embeds:

```jsonc
"pages": [
	{ "id": "gallery", "title": "Gallery", "entry": "dist/frontend/index.html", "navItem": { "label": "Gallery", "icon": "images" } }
]
```

- `id` — matches `/^[a-z0-9][a-z0-9-]{0,63}$/`, unique per manifest.
- `title` — 1–80 characters.
- `entry` — must be a manifest `files[]` entry with contentType `"text/html"`.
- `navItem` (optional) — its presence contributes a main-sidebar nav item in the host app: `label` is 1–40 characters, `icon` an optional lucide kebab-case name matching `/^[a-z0-9-]{1,64}$/`. The host currently renders only `images`, `image`, `film`, `gallery-vertical-end`, and `mail`; any other name publishes fine but falls back to a generic puzzle icon (the supported set can grow without a manifest change).
- `agent` (optional) — `{ tools: [...] }`. The page gets the chat agent in a right panel and gives it tools. See [Page agent tools](#page-agent-tools).

### File views

A manifest may also declare file views — frames the host app offers as tabs next to the stored-file details when a workspace member opens a matching file:

```jsonc
"fileViews": [
	{ "id": "player", "title": "Video player", "entry": "dist/frontend/index.html", "contentTypes": ["video/mp4", "video/webm"] }
]
```

- `id` — same rules as page ids and shares their namespace: unique across `pages` and `fileViews` together.
- `title` — 1–80 characters. The host shows it as the view's tab label and iframe title.
- `entry` — must be a manifest `files[]` entry with contentType `"text/html"`. Pages and file views may share one entry.
- `contentTypes` — 1–32 exact stored content types (each at most 255 characters) matched against the opened file's stored content type. No wildcards. One manifest may not declare the same content type in two file views, and may declare at most 8 file views with at most 64 content types in total.
- When several installed plugins match one content type, each becomes its own tab, ordered by installation time. The file details tab stays first and opens by default.
- The host mints the view's session only for files the member can read, and only after the file's upload pipeline is complete.

### Sandbox and token model

The host loads `entry` at its immutable asset URL in an iframe with `sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"`. Handle forms in JS (`onSubmit` + `preventDefault`); the frame's CSP carries `form-action 'none'`, so a native HTTP form submission is always blocked by the browser. The frame keeps the Convex asset origin, which is also the public API origin, so its normal JSON requests with a bearer header are same-origin and need no CORS preflight. The host app has a different origin, so the frame still cannot read the host DOM or host cookies. The asset URL keeps an empty query. Its fragment carries only the host's canonical HTTP(S) origin and a fresh per-frame nonce; fragments are not sent in the asset request, cache key, or referrer. Frame and host use one strict postMessage contract: the frame first sends the nonce-bound ready message, then receives its context, a short-lived scoped session token (`plu_...`), its plugin-session JWT (`jwt`), and the Convex deployment URL (`convexUrl`) in `bonobo:init`. Tokens and context never appear in a URL. Secret values never reach plugin frontends — `plugin.secrets.read` is backend-only.

A plugin frontend is trusted with the token and every datum its accepted permissions expose. The sandbox isolates the host DOM, cookies, and origin, but it is not a confidentiality boundary against the frame's own code: a navigation inside the frame can send data away before the host observes the next load and revokes the session. Plugin frames share the Convex asset origin, so plugin code must not use origin storage for secrets or as a boundary from another plugin. The host mounts only one plugin frame at a time; hidden file-view frames are unmounted.

| Direction    | Message                        | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| frame → host | `bonobo:ready`                 | `nonce`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| frame → host | `bonobo:token-refresh-request` | `nonce`, `requestId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| host → frame | `bonobo:init`                  | `nonce`, `apiOrigin`, `convexUrl`, `token`, `tokenExpiresAt` (epoch ms), `jwt`, `jwtExpiresAt` (epoch ms; both optional, see below), `context` (union on `kind`: `"page"` carries `{ pluginName, userId, pageId, pageTitle, organizationId, workspaceId }`; `"file_view"` carries `{ pluginName, userId, fileViewId, fileViewTitle, organizationId, workspaceId, file: { fileNodeId, name, path, contentType } }`), `theme` (optional: `{ mode, tokens }`, `tokens` keyed by the app's `--color-<scale>-NN` custom property names — see `client.theme` below) |
| host → frame | `bonobo:theme`                 | `nonce`, `theme`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| host → frame | `bonobo:token`                 | `nonce`, `requestId`, `token`, `tokenExpiresAt`, `jwt`, `jwtExpiresAt` (both optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| host → frame | `bonobo:token-error`           | `nonce`, `requestId`, `message`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| host → frame | `bonobo:agent-tool-call`       | `nonce`, `callId`, `toolName`, `input`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| frame → host | `bonobo:agent-tool-result`     | `nonce`, `callId`, `ok`, `output` (when `ok`) or `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| frame → host | `bonobo:update-model-context`  | `nonce`, `context` (`{ content?, structuredContent? }` or `null`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| frame → host | `bonobo:context-provider`      | `nonce`, `enabled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| host → frame | `bonobo:context-request`       | `nonce`, `requestId`, `detail` (`"summary"` or `"snapshot"`; missing means `"summary"`), `ref` (string or `null`)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| frame → host | `bonobo:context-result`        | `nonce`, `requestId`, `ok`, `context` (when `ok`) or `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`bonobo_connect` (from `bonobo-plugin-sdk/frontend`) implements the frame side. Before connecting, it requires exactly one canonical HTTP(S) `parentOrigin` and one UUIDv4 `nonce` in the URL fragment. It sends ready with that nonce to the exact parent origin and retries until init or document unload. The host starts minting the session while the iframe assets load, but it does not send the token until this ready message proves the current frame loaded the bridge. Every host message must come from `window.parent`, that exact origin, and the matching nonce. The host posts only to the concrete Convex asset origin. The host owns the startup deadline.

Importing the module does nothing by itself; the frame's entry code must call `bonobo_connect()` once and use the resolved client for everything after. A frame opened outside the host never gets past ready, by design. What the two fragment values are for: `parentOrigin` tells the SDK where to address `postMessage`, so it never sends with `"*"` — it is not authentication of the embedder (CSP `frame-ancestors` on the asset decides who may embed, and only the host's session mint produces a token). The nonce is a conversation id for one mount of one iframe: it proves the ready message came from a document that read this mount's fragment, it lets both sides drop late messages from an earlier mount, and because it sits in the URL a new mount always loads a fresh document. It is visible to the page and is not a secret.

Token lifetimes, so plugin code never handles refresh itself: the session token lives 30 minutes, `getToken` refreshes it through the host when it is within 60 seconds of expiry, and a `fetchJson` call that meets a 401 refreshes once and retries once. A refresh rotates the token on the same session while it lives; when the session is already gone (the device slept past its expiry), the host mints a new session for the same frame and answers the refresh with its token, so the page keeps its state and its watches. The plugin-session JWT arrives beside the token (`jwt`, `jwtExpiresAt`) and expires with it; a refresh answers with both, and the Convex client's own ask for a new JWT shortly before expiry is what triggers that refresh. The session record on the host is the kill switch: revoking it (unmount, navigation away, uninstall, upgrade) ends every live subscription at once. Secrets never reach the frame — the token has no secrets scope and the SDK has no secrets API; a frame that needs one calls its backend through `fetchJson("/api/v1/plugin-backend/invoke", ...)`, and the backend reads it with `env.BONOBO.secrets.get`. A plugin that would rather run its own `fetch` gets the same bearer from `client.authorize(headers?)` and does that one refresh itself; see [Using your own fetch](#using-your-own-fetch).

On init, the SDK also opens the frame's own Convex client against `convexUrl` (see [Using the Convex client](#using-the-convex-client)). The SDK closes that client on `pagehide`. A frame the browser restores from its back/forward cache does not reconnect: subscriptions stay frozen until a real reload.

Do not give your frame document a `no-referrer` referrer policy (for example `<meta name="referrer" content="no-referrer">`). Under that policy the browser sends `Origin: null` on the SDK's same-origin exchange POST (the fallback for a host that sent no JWT), the server refuses it, and such a frame can never authenticate its Convex client.

### Using the Convex client

`client.convex` is the frame's own authenticated Convex client, a `ConvexReactClient` from `convex/react`, and `client.api` holds typed references to the plugin doors, generated from the app into `convex-api.d.ts` (`bonobo-plugin-sdk/convex-api`). It is one of two generated files: `http-api.d.ts` (`bonobo-plugin-sdk/http-api`) does the same for the HTTP routes. The app's own generator writes both, and the app's lint fails while either one is stale. The SDK owns the client: it opens it on init, keeps it authenticated, and closes it on `pagehide`. A plugin never builds a second one. `react` and `convex` are peer dependencies of the SDK, so every plugin with a UI frame declares both in its own `dependencies`. A backend-only plugin that never imports the frame client may leave them out. The SDK needs `convex/react` at runtime even when the plugin never imports it.

**A plugin that imports `convex/react` itself must end up with the same `convex` install as the SDK.** The SDK builds the client, and the plugin's hooks read the client that the plugin's `ConvexProvider` was handed. Two different `convex` versions in one bundle means the hooks drive a client built by another copy of the library, which type-checks and then behaves in ways nothing here promises. That is why `convex` is a peer dependency since SDK 0.15.0: the package manager resolves the SDK's `convex/react` import to the plugin's own copy, so one bundle holds one `convex`. Keep the plugin's `convex` range inside the SDK's peer range (`^1.46.0`) and check the plugin's lockfile resolves exactly one `convex` before releasing.

The doors run as reactive queries and mutations on that client — not over the bridge, and not on the UI token. To authenticate it, the SDK uses the plugin-session JWT the host delivers with the session token (in `bonobo:init` and in every `bonobo:token`); it identifies the viewing member with plugin-scoped permissions and expires with the token. When Convex needs a fresh JWT, the SDK refreshes the session through the host and hands over the JWT that comes back. A host that sends no JWT is covered by exchanging the token at `POST <apiOrigin>/plugins-ui/session-jwt` (same-origin, so no CORS); there a `401` gets one host token refresh and one re-exchange before the client goes unauthenticated. A one-second wake poll notices a wall-clock gap of 30 seconds and calls `setAuth` again, so Convex pauses before an old session can reconnect while the host re-mints it. The Convex functions load the session on every call, so revoking it (uninstall, disable, upgrade, or a second load of the same frame) turns every live subscription into a refusal — a signed-valid JWT does not outlive its session. The UI token still never carries the plugin-data write scope; frame writes go through member-attributed `user_*` mutations instead.

Hand the client to `ConvexProvider` once, at the root:

```tsx
import { ConvexProvider } from "convex/react";

const client = await bonobo_connect();
root.render(
	<ConvexProvider client={client.convex}>
		<App client={client} />
	</ConvexProvider>,
);
```

Then read the doors with the hooks, always with a reference from `client.api`. TypeScript checks the arguments and the delivered value:

```tsx
import { usePaginatedQuery, useQuery } from "convex/react";

// A live timeline that keeps its older pages. Every loaded page stays subscribed, so an edit or
// a deletion inside an older page still reaches the screen. A page holds at most 100 documents.
const timeline = usePaginatedQuery(
	client.api.plugins_data.watch_documents_page,
	{ collection: "messages", keyPrefix: "c:general/" },
	{ initialNumItems: 100 },
);
// timeline.results, timeline.status ("LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted"),
// timeline.loadMore(100)

// One capped read. `undefined` while loading, `null` when the door refused the read.
const cursors = useQuery(client.api.plugins_data.watch_documents, {
	collection: "cursors",
	keyPrefix: `me:${userId}`,
	limit: 1,
});
```

Outside React, or for a one-shot call:

```ts
// A subscription without a hook.
const scopesWatch = client.convex.watchQuery(client.api.plugins_data.watch_my_scopes, {});
const stop = scopesWatch.onUpdate(() => {
	const scopes = scopesWatch.localQueryResult(); // throws when the query failed
});

// One read, one write. A write resolves the door's own `Result`; a refused write is its `_nay`.
const roster = await client.convex.query(client.api.plugins_data.list_members, { limit: 100 });
const written = await client.convex.mutation(client.api.plugins_data.user_put_owned_document, {
	collection: "cursors",
	key: "me",
	value: { at: Date.now() },
	expectedRevision: 0,
});
```

What the doors answer, and what the client does not do for you:

- A refused read is the door's own answer: `null` from `watch_documents`, `watch_recent`, `watch_changes`, `watch_my_scopes`, `watch_scope_principals`, `resolve_member_display`, and `list_members`, and an empty final page (`{ page: [], isDone: true, continueCursor: "" }`) from `watch_documents_page`, because `usePaginatedQuery` cannot take `null`. The plugin was uninstalled or disabled, the capability is not accepted, the member lost access, or the session is gone. Render nothing for what a member cannot read: an unreadable private scope's documents simply never arrive, and a "locked" placeholder would tell the member the thing exists.
- The doors give the same refusal for a lapsed session and a revoked plugin. `client.session.expiresAt()` tells them apart: it is the last `tokenExpiresAt` the host sent. A refusal after that time means the session ran out and a reload gets a new one; a refusal before it means access is gone. `client.session.fetchJwt` is the auth callback the SDK gave the client, for tests and debugging probes.
- A transport failure rejects `query` and `mutation`, throws from `useQuery` and `usePaginatedQuery` (put an error boundary around the tree), and comes back as an `Error` value from `useQueries`. Nothing is retried for you. Map a rejected write to your own "try again" state.
- Nothing is counted. The server enforces no per-frame subscription cap, so a page that opens subscriptions in a loop is limited only by the browser. Keep the number of live subscriptions small on purpose: every one re-runs on the server when a write touches its range, and every re-run reads the session's auth docs first. The host accepts this fan-out as a known risk, bounded by the 30-minute session and by revocation.
- The identity is the plugin-session JWT, and only the plugin doors resolve it to a member. Every other function of the app sees no user behind it: a query that needs a member throws `Unauthenticated` (a few, like `users_anagraphics:get_anagraphic`, answer `null` instead) and a mutation that needs one returns a `_nay` `Unauthenticated`. The app's own tests pin this for `users_anagraphics:get_anagraphic` and `ai_chat:thread_create`. `client.api` lists everything the JWT can call as a member.
- The client closes on `pagehide`. A subscription ends with it.

The doors are the `user_*` writes, `user_manage_scope`, the `watch_*` reads, `resolve_member_display`, and `list_members`. Their argument and result types are the app's own, and the rules behind them (private scopes and their caps, owned documents, the roster capability, the 1..100 page sizes) are in each door's docblock in the app's `plugins_data` module. A user id is `GenericId<"users">` from `convex/values`. `context.userId` and every id a door returns already have that type, so they reach a door with no cast. An id you stored inside your own document value comes back as a plain string when you parse the value, so brand it there once, at the parse step, not at each call. A write's `_nay.message` union lists the exact refusal texts of the app version the SDK was generated from. In the app, `pnpm run generate:plugin-sdk-types` rewrites the file and the lint fails while it is stale. The check reads the working tree, so commit the regenerated file together with the door change; a release cut from a green lint then ships the types of the app at that commit.

### Page agent tools

A page can give the app's chat agent tools that run in the page. A page with `agent` opens with the chat agent in a right panel, next to the frame. Declare the tools on the page and add the `agent.page-tools` capability:

```jsonc
{
	"id": "mail",
	"title": "Mail",
	"entry": "dist/frontend/index.html",
	"agent": {
		"tools": [
			{
				"name": "create_draft",
				"description": "Write a draft and open it in the page.",
				"inputSchema": {
					"type": "object",
					"properties": { "subject": { "type": "string" }, "body": { "type": "string" } },
					"required": ["subject", "body"],
				},
			},
		],
	},
}
```

- A page has 1–16 tools. `name` matches `/^[a-z][a-z0-9_]{0,47}$/` and is unique in the page. `description` is 1–1,000 characters with no control characters except newlines. `inputSchema` is a JSON Schema object with `type: "object"`, at most 8 KiB.
- The agent sees each tool as `page__<name>`, only in Agent mode and only while the member chats from that page.

Run the calls with `client.agent.registerTool`:

```ts
const unregister = client.agent.registerTool("create_draft", async (input) => {
	// The model wrote `input`. Check it before use, even with the schema.
	const draft = parse_draft_input(input);
	await save_draft(draft);
	return { saved: true };
});
```

- The return value (or the resolved promise) goes back to the agent as JSON. Keep it under 32 KiB; a bigger answer becomes an error.
- A thrown error goes back as an error with its message, cut to 2,000 characters. A call for a tool with no handler answers "This page has no tool named X".
- The host waits 25 seconds for the page. A call only reaches the open tab that sent the chat message. Other tabs of the same page never see it.
- The agent treats the answer as untrusted data. Do not put instructions for the agent in it.

### Agent view context

A page or file view can tell the app's chat agent what it shows, so the member can ask about "this email" or "this moment of the video". Add the `agent.view-context` capability. The shape follows MCP Apps `ui/update-model-context`: `{ content?: [{ type: "text", text }], structuredContent?: object }`. Only `text` blocks reach the agent for now.

Push the view when it changes:

```ts
client.agent.setContext({ content: [{ type: "text", text: "Video speakers.mp4: paused at 0:12 of 0:38." }] });
```

Or answer right before each chat message, when building the text costs more than a push:

```ts
const unregister = client.agent.setContextProvider(() => ({
	content: [{ type: "text", text: describe_open_email() }],
}));
```

- `setContext` sends at most one value per 500 ms, always the newest one, also while the view keeps changing. It never sends a value equal to the last one sent. `null` clears it.
- The host asks the provider only while one is set, and waits at most 2 seconds. Then it uses the last pushed value. A thrown error or a bad value sends nothing.
- The provider gets `{ detail, ref }`. `detail: "summary"` comes right before a chat message: keep it short. `detail: "snapshot"` comes when the agent reads the member's screen with `view_snapshot`: describe what the page shows as an indented list, and give parts the agent may ask about a ref like `[ref=e3]`. `ref` is such a ref when the agent asks for that part only, else `null`. The host shows the text under the plugin's frame, marked as reported by the plugin, cuts it at 8 KiB, and renames your refs so they cannot clash with the app's own.
- Unlike the summary, a screen read is saved with the chat, like any tool result. The host asks for it also while the page is in a hidden browser tab, so answer the `"snapshot"` request even if you never push.
- The text goes with the member's next chat message only. It is not saved in the chat, and a later message does not see it. A message sent while the page is in a hidden browser tab uses the last pushed value.
- The model reads at most 4 KiB, so put the important part first. The host drops a value over 16 KiB as JSON.
- The agent treats the text as data from the plugin. Never put secrets or instructions in it. The host removes control characters and text shaped like a token.
- The member sees "shares its view" on the screen info chip and can remove it for a message.

### Theme

The host's theme reaches the frame as `{ mode: "light" | "dark", tokens }`, once inside `bonobo:init` and again on every `bonobo:theme`. A plugin frame is a separate document and inherits none of the host's custom properties, so the host resolves its numbered colour scales and sends every value under its real name, `--` prefix included: `--color-base-1-01` … `--color-base-1-12`, and the same for `base-2`, `base-alt-1`, `base-alt-2`, `fg`, `accent`, `accent-alt`, `green`, and `red` (`accent` and `accent-alt` have 10 steps, the rest 12). **The SDK applies it for you**: each token is written onto `document.documentElement.style`, and the root element gets the same `light` or `dark` class the app puts on its own root. So a stylesheet needs no plugin code at all — use the app's variables and its theme class exactly as the app does, and keep a fallback for a host that sends no theme:

```css
.panel {
	background: var(--color-base-1-03, #16161a);
	color: var(--color-fg-12, #ececef);

	.dark & {
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
	}
}
```

`client.theme.current()` returns the theme the host last sent, or `null` when it sent none (then nothing was written and the page keeps its own colours). `client.theme.subscribe(onChange)` calls `onChange` on every later theme, after the SDK has applied it — the member switching the app's theme — and returns the unsubscribe function. It never fires for the current theme, so read `current()` first. Both exist for what CSS cannot do, such as a canvas colour or an image treatment chosen by `mode`.

### UI token API surface

With the `workspace.files.read` capability the UI token may call:

| Route                              | Scope                       |
| ---------------------------------- | --------------------------- |
| `POST /api/v1/files/list`          | `files:list`                |
| `POST /api/v1/files/query`         | `files:list` + `files:read` |
| `POST /api/v1/files/trash/list`    | `files:list`                |
| `POST /api/v1/files/jobs/get`      | `files:list`                |
| `POST /api/v1/files/read`          | `files:read`                |
| `POST /api/v1/files/download-urls` | `files:download`            |

UI tokens are rejected on `/api/v1/files/write` and `/api/v1/files/restore`. `files/jobs/get` reads only the plugin's own Restore jobs (see [Restore](#restore)). `files/query` needs `files:list` and `files:read` together.

A UI token also reaches `POST /api/v1/plugin-data/read` and `/list` (with `plugin.data.read`), `POST /api/v1/plugin-backend/invoke` (with `plugin.backend.invoke`), and the same-origin `POST /plugins-ui/session-jwt` the SDK uses itself. These routes are the whole UI surface.

Use `client.fetchRaw(path, body, init?)` for file reads and `client.fetchJson(path, body, init?)` for JSON routes. Both set the bearer token and retry once after a 401:

```ts
fetchRaw<P extends BonoboHttpApiPath>(
	path: P,
	body: BonoboHttpApi[P]["POST"]["body"],
	init?: Omit<RequestInit, "method" | "body" | "redirect">,
): Promise<Response>;

fetchJson<P extends BonoboHttpJsonApiPath>(
	path: P,
	body: BonoboHttpApi[P]["POST"]["body"],
	init?: Omit<RequestInit, "method" | "body" | "redirect">,
): Promise<BonoboHttpResponse<P>>;
```

The paths and request bodies come from the generated `BonoboHttpApi` table. `BonoboHttpJsonApiPath`, exported from `bonobo-plugin-sdk/frontend`, excludes raw file reads. JSON answers use the route's own `{ status, body }` union. Narrow on `status` and the body narrows with it:

```ts
const res = await client.fetchJson("/api/v1/files/list", { limit: 100, kind: "file" });
if (res.status === 200 && res.body !== null) {
	// `res.body.items` is typed here, and nowhere else.
	render(res.body.items);
} else if (res.status === 429) {
	// The refusal body is typed too, so the wait is readable without parsing an Error. It is
	// `?.` because any answer can arrive with a body that would not parse.
	await wait(res.body?.retryAfterMs ?? 3000);
}
```

**Every HTTP answer resolves like that, whatever its status.** A `500` resolves the same as a `200`, and what a status means is the caller's decision, not the SDK's. `body` is the parsed JSON when the text parses and `null` when it does not, which is why every member types `body` as `| null`. A plain-text answer is a value too: Convex's own router replies to an unrouted path that way — what a frame built against a newer route table meets on an older host — and it arrives as `{ status: 404, body: null }`.

Only two things reject, because neither one produced an answer to hand back.

- **`fetch` itself**: a network failure, an aborted `signal`, or a refused redirect. Those rejections pass through untouched and carry no `status`.
- **A session the host will not renew.** `getToken` and `refreshToken` reject when the host answers `bonobo:token-error` or stays silent for 10 seconds: the plugin was uninstalled, the member lost access, or the mint is rate-limited. That rejection travels out of `fetchJson` unchanged and carries no `status` either.

So a frame that must stay up through an uninstall still needs one `catch` around its calls. What it no longer needs is a `catch` to read anything the server said.

A caller that cannot act on a `5xx` writes that itself, in one line, and the same line covers a body it cannot read:

```ts
if (res.status >= 500 || res.body === null) {
	// The outcome is unknown. Only retry work that is safe to repeat.
}
```

A status the route does not declare — a gateway `503`, say — resolves like any other answer, and its body parses the same way: `null` for an HTML page, the parsed object for a JSON one. The union does not name that status. That is on purpose: a catch-all `{ status: number; body: null }` member would stop `res.status === 200` from narrowing `res.body`, because `number` includes `200`. So `res.body === null` tells you the text did not parse. It never tells you the status was undeclared — check the status itself for that.

`init` takes the rest of `RequestInit`: `signal`, extra `headers`, `keepalive`, `priority`, `cache`, `credentials`, `mode`, `referrer`, `referrerPolicy`, `integrity`. These are set after `init` is merged, so a caller's value never wins:

| Field                       | Value                                                               |
| --------------------------- | ------------------------------------------------------------------- |
| `method`                    | always `POST`                                                       |
| `body`                      | the `body` parameter, JSON-encoded                                  |
| `Authorization`             | the session token, with one refresh-and-resend on a `401`           |
| `Content-Type` and `Accept` | `application/json`                                                  |
| `redirect`                  | `"error"` — following one would resend the bearer to another origin |

`method`, `body` and `redirect` are removed from `init`'s type as well. The three headers cannot be: header names are case-insensitive, so the type cannot name them, and setting them last is the whole enforcement.

The table holds every route a plugin's frame or backend run may reach. It does not hold the service-upload routes above, which only a sealed `psg_` grant may call. Because it holds the backend-run routes too, typing accepts a few paths a UI token cannot use: `/api/v1/files/write` compiles and still answers `403`. The ten routes above are the ones that work.

`files/download-urls` accepts at most 100 file IDs in a 32 KB request, processes the first 20, and returns `{ items, errors, truncated }`.
Set `savedOnly: true` to sign the last saved bytes and change nothing. Without it, a call from a page
first saves text that somebody is typing, and that makes a new version. A backend run always gets the
last saved bytes. `contentVersion` of each item is the version of exactly the bytes behind its URL,
the same value as in `files/list`.
Set `download: true` to sign `Content-Disposition: attachment`, including for images and video.
Omitting it or passing `false` keeps the normal safe media preview headers. Stored content types,
filename encoding, file permissions, and URL expiry checks stay the same. Use a normal `<a download>`
for a download, without `target="_blank"`; plugin frames allow downloads but block popups. Check
`expiresAt` before following a saved link and request a fresh URL when it has expired.
Each requested file consumes one token from its own download bucket (120/min, burst 20, per
token); the request itself also charges the route's principal bucket once. One inaccessible file appears in `errors` without discarding the other successful URLs.
A locked file or folder says `permission_denied` there. An item in the Trash, a missing or `pending`
file, and a folder that the caller can open say `not_found`.
Duplicate file IDs are rejected with `400` before they consume route capacity or start file work.

Each `/api/v1/files/list` item has `contentVersion`. It changes each time the saved bytes of a file change, and stays the same after a rename or a move. It can also change while the bytes stay the same. Compare it only with an older value of the same `nodeId`. It is not the `revision` of `files/read` and `files/write`: do not send it as `expectedRevision`. It is `null` for folders, locked items and `pending` files. `restricted` is `true` for the top folder of a private space, `false` for every other folder, and `null` for files and locked items. A folder with `false` can still be inside a private space. `parentNodeId` is the id of the folder that holds the item, or `null` at the top of the workspace. While a Trash or sharing job runs, that folder can be missing from the list.

Pagination of `/api/v1/files/list` (`{ items, cursor, isDone }`): `contentTypePrefixes` takes up to 8 whole families like `image/` or exact types like `image/png`, and needs `recursive: true` and no `extension`. Any other value, like `image` or `image/png;charset=utf-8`, answers `400`; `image/p` means the exact type `image/p`, not a prefix. The server reads these types from indexes, so a page is full unless the access check drops files you may not read (only with `recursive`; a plain folder list returns them with `locked: true`). A page can still come back short while `isDone` is `false` — keep passing `cursor` until `isDone` is `true` or you have enough items. `scanLimit` is ignored. `order: "desc"` lists a folder's direct children in reverse name order, with locked children in their place; it needs a list without `recursive` (else `400`), and a cursor works only with the order it was made for (`"asc"` is the same as no order). List with `limit: 100` and `kind: "file"`; bound the requests advanced per user action, buffer overflow items for the next action, and retry a `429` on the same cursor. `path` must be a folder: a missing folder or one in Trash answers `404` `{ "message": "Folder not found: <path>", "errorCode": "not_found" }` on any page, a folder you cannot open (or any path below it) answers `403` `{ "message": "Permission denied: <path>", "errorCode": "permission_denied" }`, and a file answers `400` `invalid_input`. The same rule holds for `files/read`: a file you cannot open is `403`, a missing one is `404`. The `cursor` is sealed and opaque. Send it back unchanged with the same body; an edited cursor, one from another request, or one from before a host update answers `400` `{ "message": "This list cursor changed. Start a new page.", "errorCode": "invalid_cursor" }`. Any Move or Rename in the workspace also ends open cursors, so this is a normal answer. Check `body.errorCode === "invalid_cursor"`, not the message, start again with `cursor: null`, and skip the ids you already showed.

#### Query files by a custom field

`POST /api/v1/files/query` reads files by one custom field, without listing a folder and reading every file. A field is qualified: `metadata.status` for a field set in the app, `frontmatter.due` for a field in a Markdown file's frontmatter. Reading files includes reading their fields, so the route needs only `workspace.files.read`. Pages, file views and backend runs (also scheduled runs) may call it.

```ts
const res = await client.fetchJson("/api/v1/files/query", {
	mode: "folder",
	path: "/projects",
	field: "metadata.status",
	match: { eq: "open" },
	fields: ["metadata.owner", "metadata.due"],
	limit: 50,
});
if (res.status === 200 && res.body) {
	for (const item of res.body.items) console.log(item.path, item.fields["metadata.owner"]?.value);
}
```

- `mode: "folder"` reads the files directly in `path` (default `/`) that have the field, in value order. It lists files only: a custom field does not sort or filter folders. List folders with `files/list`. `match` is `{ eq }` or `{ prefix }`; without `match`, or with `{ exists: true }`, every child with a value comes back. `order` is `"asc"` or `"desc"`. The body takes no `kind`: a body with `kind` answers `400` `invalid_input` (`Unknown request field "kind". Remove it.`). Cursors made before this change answer `400 invalid_cursor` once; start a new search. Values keep their stored type. In `asc` order numbers come first, in number order, then `false`, then `true`, then text; `desc` is the exact reverse. Text sorts without case and accents. `eq` is strict by type: `eq: 850` finds the number and `eq: "850"` the text, and `eq: true` does not find the text `"true"`. `prefix` matches text only. A `prefix` must not end in a digit: add the next character (`2026-`, not `2026`). A folder page never returns a file twice.
- `mode: "search"` searches `path` and every folder below it. `match` is required: `{ eq }`, `{ prefix }`, `{ exists: true }` or `{ range: { gte, gt, lte, lt } }` with numbers or ISO dates. `prefix` and `range` search the whole workspace: leave out `path`, and the person must have chosen Whole workspace for this plugin (else `403`). Search mode has its own order and takes no `order`. It also counts against a per-person limit of 60 search pages per minute, shared by every plugin and key of that person (the app's own search box has a separate limit). `prefix` and `range` can return a file again on a later page, so dedupe by `nodeId` when you join pages. Any save in the workspace ends open search cursors (`400 invalid_cursor`).
- `fields` names up to 12 more fields to return for each item. Each comes back as `fields[name] = { value, isPreview }`. `value` is `null` when the file has no such field. `isPreview` is `true` when a long value was cut, or when a list field shows only its first value.
- Each item has `path`, `name`, `nodeId`, `kind`, `contentType`, `updatedAt`, `status`, `size` and `readOnly`, like a `files/list` item. The route returns only items the caller can open, so it has no `locked` items.
- Paging: `limit` is at most 50. A page can be short, or even empty, while `isDone` is `false`. Keep sending `cursor` until `isDone` is `true`. A cursor works only for the same caller and the same request fields; `limit` and `fields` may change between pages. `400 invalid_cursor` means start again from the first page.
- Errors: `400 invalid_input`, `403 permission_denied` (the person did not choose this folder for the plugin, or the caller lacks `files:list`), `404 not_found`, `429 rate_limited` with `retryAfterMs`, and `503 listing_busy` or `503 search_unavailable` (retry the same page later).

Rate limits: each API key gets 120 requests per minute per route, with a burst of 20. Plugin UI sessions for the same user and installation in one workspace share one budget per route. The budget uses four parts of five tokens. A capacity refusal happens only when every part has less than one token. After a full drain, the first four tokens refill in about two seconds; all 20 refill in 10 seconds. A `429` body has `retryAfterMs`: wait that long plus a small random delay, then send the same body and cursor again. Parallel calls can still use up the server's write retries and get an early `429` with `retryAfterMs: 1000`. Keep about 4 calls in flight per route. 429 `call_limit_reached` (no `retryAfterMs`) does not clear inside the same run, so stop.

File reads return up to one MiB per page with `Content-Type: application/octet-stream`, even for text or JSON files. `X-File-Content-Type`, `X-File-Revision`, and `X-File-Size` describe the saved file. `X-File-Next-Cursor` continues it. Keep the same path and send that cursor unchanged. No next cursor means EOF. An empty file is a successful empty page. Check the status before decoding; errors are JSON with `message` and `errorCode`. A changed version answers `409` with `file_changed`; discard collected pages and start again. Reads use the latest available saved version, which may lag the editor.

For text, keep one decoder across pages so a UTF-8 character split between pages stays intact:

```ts
const decoder = new TextDecoder();
let cursor: string | null = null;
let text = "";
do {
	const response = await client.fetchRaw("/api/v1/files/read", { path, cursor });
	if (!response.ok) throw new Error(`Read failed: HTTP ${response.status}`);
	text += decoder.decode(await response.arrayBuffer(), { stream: true });
	cursor = response.headers.get("X-File-Next-Cursor");
} while (cursor !== null);
text += decoder.decode();
```

The server chooses the page size. Stop when you have enough bytes, or continue to EOF. TODO: consider streaming, an optional `pageBytes` hint, and a saved-version freshness signal when callers need them.

### Using your own fetch

`fetchJson` is a convenience, not a gate. A plugin that wants its own request pipeline builds one from four members and the generated types, and the host cannot tell the difference:

```ts
import type { BonoboHttpApi } from "bonobo-plugin-sdk/http-api";

const body: BonoboHttpApi["/api/v1/files/list"]["POST"]["body"] = { limit: 100, kind: "file" };
let res = await fetch(client.apiOrigin + "/api/v1/files/list", {
	method: "POST",
	headers: await client.authorize({ "Content-Type": "application/json" }),
	body: JSON.stringify(body),
});
if (res.status === 401) {
	// One refresh and one resend. A second 401 means the session is gone, not stale.
	await client.refreshToken();
	res = await fetch(client.apiOrigin + "/api/v1/files/list", {
		method: "POST",
		headers: await client.authorize({ "Content-Type": "application/json" }),
		body: JSON.stringify(body),
	});
}
```

`client.authorize(headers?)` returns a `Headers` carrying the current session bearer; it refreshes the token first when it is inside the 60-second margin, the same as `getToken`. `client.apiOrigin` is the host origin to prefix. `client.refreshToken()` is the one resend a `401` needs. `client.session.expiresAt()` versus `Date.now()` tells a lapsed session apart from a refused call, because the host answers both the same way. The SDK ships no other fetch wrapper.

### Backend invoke (`POST /api/v1/plugin-backend/invoke`)

With the `plugin.backend.invoke` capability, a frame may run the plugin's backend on demand. The manifest must declare at most 8 endpoints. Each path is `/` or slash-separated lowercase letters, digits, and dashes, at most 256 characters. Trailing or duplicate slashes, dots, percent escapes, backslashes, `?`, `#`, and underscores are refused. This keeps endpoints separate from the host's `/__bonobo_senate/run` path:

```jsonc
"backend": {
	"endpoints": [
		{ "id": "refresh", "path": "/refresh", "serialization": "installation" }
	]
}
```

Invoking it is `fetchJson` on that route, like every other route. 0.17.0 deleted `client.backend.invoke` and `BonoboBackendInvokeResult` with no alias: they were a second wrapper over one route, and they folded its statuses into five names the SDK made up.

```ts
const res = await client.fetchJson("/api/v1/plugin-backend/invoke", { endpoint: "refresh", input });
if (res.status !== 200) {
	// A refusal, or a `5xx` the host answered. `body` is `null` when it would not parse.
	report(res.status, res.body?.message ?? "no JSON body");
} else if (res.body === null) {
	// A `200` whose body would not parse. Rare, but the member is waiting for an answer, so this
	// branch must exist.
	report(200, "the answer was not JSON");
} else {
	// The backend answered. `pluginStatus` is its own HTTP status, `output` its complete masked
	// response text, and `runId` names the run
	// record for support. A non-2xx `pluginStatus` is still a `200` here — the backend did
	// answer, and what its answer means is the plugin's own contract.
	handle(res.body.pluginStatus, res.body.output);
}
```

The backend receives a `BonoboInvokeRequestedEvent` at the endpoint's declared path — the normal run envelope plus `invoke: { endpointId, serializationKey, input }`. The whole invoke request body may be at most 32 KiB.

The complete encoded reply is limited to 16 MiB, including JSON escaping and the run/status fields.
The raw backend body has the same cap. Output is never truncated. Empty `204` responses are valid;
the plugin decides whether its endpoint requires JSON. Events may succeed without writing a file.
The host waits for the whole response and settled API calls before forwarding any reply bytes.

A host `500` with `errorCode: "response_too_large"` means the reply exceeded its limit. Earlier changes
may already be saved. Stop automatic retries for this size error, keep the request ID, and offer
manual retry. A plugin `5xx` inside outer `200` may also follow a saved write; retry only with the
same request ID and the plugin's own duplicate-request protection.

Three rules for a plugin that uses it:

- **Identity.** The backend must read who is acting from the envelope's `actorUserId` only — never from `input`, which any page code can fill with anything.
- **Idempotency (the honest limit).** The host dedupes nothing: a retried call runs the backend again. The store and the file system are two systems with one transaction each, so a backend that writes both can crash in between and leave one of them written. Put a client request id inside `input` and dedupe in your own store writes, so a retry after a `5xx` cannot apply the same work twice.
- **Serialization.** An endpoint with `serialization: "installation"` runs one invoke at a time for the whole installation; `"caller-key"` serializes per `serializationKey` (required then, at most 128 characters). A call that finds one already running answers `409`.

What each refusal means, replacing the old `_nay.name` vocabulary:

| Answer                | Meaning                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `409`                 | The serialization lock is held. `body.retryAfterMs` says how long to wait.                                                                                                                                                                                                                                   |
| `429`                 | A rate limit. `rate_limited` always carries the wait in `body.retryAfterMs`; `call_limit_reached` (the plugin API call limit) has none, so check `errorCode` first.                                                                                                                                          |
| `401` / `403`         | The server answers the same for a lapsed session and a revoked plugin. `client.session.expiresAt()` versus `Date.now()` is the whole difference: past it, reload; before it, the frame lost access.                                                                                                          |
| `400` / `404` / `413` | The request was refused — an unknown endpoint, a missing `serializationKey`, a body too large. `body.message` says why.                                                                                                                                                                                      |
| `500`                 | The backend did not run, or the host failed. It resolves like any other answer, with `body?.message` and `body?.runId`. So does any other `5xx`, and so does an answer whose body will not parse (`body` is `null` then). The outcome is unknown in all of these, so only retry work that is safe to repeat. |
| a rejection           | No answer at all: a network failure, an aborted `signal`, or a session the host will not renew. Same rule — the outcome is unknown.                                                                                                                                                                          |

### Frontend page example

```js
import { bonobo_connect } from "bonobo-plugin-sdk/frontend";

const client = await bonobo_connect();
// context is a union — narrow on kind before using kind-specific fields.
if (client.context.kind === "page") {
	document.title = client.context.pageTitle;
}

// files:list — the access check can make a page short, so a short page does not mean the
// listing is done. List wide (limit 100, kind "file"), cap how many pages one user action
// advances, and keep the cursor so the next action resumes; anything fetched beyond what is
// shown stays buffered for that next action.
let cursor = null;
let isDone = false;
const images = [];
for (let pages = 0; images.length < 48 && !isDone && pages < 30; pages += 1) {
	let res;
	for (let attempt = 0; ; attempt += 1) {
		res = await client.fetchJson("/api/v1/files/list", {
			path: "/",
			recursive: true,
			kind: "file",
			limit: 100,
			contentTypePrefixes: ["image/"],
			cursor,
		});
		// Rate limited: back off and retry the same cursor — the page is not lost and the
		// retries do not consume the page budget. Give up after two waits so a persistent
		// 429 surfaces instead of looping forever.
		if (res.status === 429 && attempt < 2) {
			await new Promise((resolve) => setTimeout(resolve, [3000, 6000][attempt]));
			continue;
		}
		break;
	}
	// Every answer is a value, so narrowing on the status is the whole check. The body is typed
	// from that status, and there is nothing left to parse by hand. It is still `| null`,
	// because a body that would not parse arrives that way on any status.
	if (res.status !== 200) {
		throw new Error(`/api/v1/files/list refused with ${res.status}: ${res.body?.message ?? "no JSON body"}`);
	}
	if (res.body === null) {
		throw new Error("/api/v1/files/list answered 200 with a body that is not JSON");
	}
	images.push(...res.body.items);
	cursor = res.body.cursor;
	isDone = res.body.isDone;
}
// Show the first 48; keep the overflow plus `cursor` for the next "load more".
```
