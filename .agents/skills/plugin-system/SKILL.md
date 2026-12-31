---
name: plugin-system
description: Plugin publishing limits, artifact cleanup, plugin UI pages and file views, the plugin document store, plugin-written workspace files through the public API doors, the Gallery and Video Player plugins, and SDK/plugin release mechanics. Use when changing plugin manifest validation (`packages/app/shared/plugins.ts`), the publish pipeline or artifact cleanup (`packages/app/convex/plugins.ts`), plugin UI assets/sessions (`packages/app/convex/plugins_ui.ts`), the plugin document store (`packages/app/convex/plugins_data.ts`), the plugin file doors (`packages/app/convex/public_api_plugin_files.ts`), plugin capabilities, the plugin page host route, the file-open plugin view (`file-node-view.tsx`), the Gallery plugin (`plugins/bonobo-plugin-gallery`), the Video Player plugin (`plugins/bonobo-plugin-video-player`), or the `bonobo-plugin-sdk` package.
---

# Required Companion Rules

Load `../convex/SKILL.md` before changing Convex code. Load `../data-deletion/SKILL.md` before changing plugin-related deletion behavior. Treat module docblocks as the closest implementation-local notes.

Plugin product behavior belongs in its own repository and backend. Bonobo Senate exposes general identity,
membership, access, and Files contracts. Never add a named product's tables, callbacks, secrets,
routes, or branches to Bonobo Senate. A missing capability needs a public contract, SDK types, permission
tests, and proof that an unrelated plugin can use it without another host change.

# Manifest and publishing limits

Validation lives in `plugins_validate_manifest` (`packages/app/shared/plugins.ts`); structural caps sit on the zod schemas, semantic/duplicate/aggregate checks are imperative first-failure loops returning `Result` `_nay` with short literal messages. Publish failures flow through `_nay` so `update_last_publish_attempt` records them — never throw for a limit rejection.

| Limit                                                    | Value        | Where                                               |
| -------------------------------------------------------- | ------------ | --------------------------------------------------- |
| Listed files                                             | 64           | `manifest_schema.files`                             |
| Pages                                                    | 16           | `manifest_schema.pages`                             |
| Navigation items (pages with `navItem`)                  | 8            | `plugins_validate_manifest` loop                    |
| File views                                               | 8            | `manifest_schema.fileViews`                         |
| Content types per file view                              | 32           | `file_view_schema.contentTypes`                     |
| Expanded file-view content types per manifest            | 64           | `plugins_validate_manifest` loop                    |
| Events                                                   | 8            | `manifest_schema.events`                            |
| Mounts / mount description length                        | 4/300        | `mount_schema`, `manifest_schema.mounts`             |
| Schedule events / interval minutes                       | 1/15–10,080  | schedule declaration and YAML validation             |
| Filters per event                                        | 8            | `event_schema.filters`                              |
| Configuration path segments                              | 16           | `event_filter_schema.configurationPath`             |
| Configuration path segment length                        | 128          | `event_filter_schema.configurationPath`             |
| Configuration description length                         | 500          | `plugin_configuration_schema.description`           |
| Content types per event                                  | 32           | `event_schema.contentTypes`                         |
| Expanded event/content-type subscriptions                | 64           | `plugins_validate_manifest` loop                    |
| Plugin display name / description / version length       | 80/2,000/100 | `manifest_schema`                                   |
| Backend compatibility flags / flag length                | 32/64        | `manifest_schema.backend`                           |
| Backend endpoints / endpoint path length                 | 8/256        | `manifest_schema.backend.endpoints`                 |
| User-writable collections                                | 16           | `manifest_schema.userWritableCollections`           |
| Normalized stored manifest metadata                      | 64 KiB       | `plugins_validate_manifest`                         |
| Outbound origins                                         | 16           | `manifest_schema.outboundOrigins`                   |
| UI outbound origins                                      | 16           | `manifest_schema.uiOutboundOrigins`                 |
| Wildcard origins per list (they count inside the 16)     | 4            | `plugins_validate_manifest` loop                    |
| Outbound origin length                                   | 255          | `plugins_validate_origin`                           |
| MCP servers / headers per server / OAuth scopes          | 4/8/32       | `mcp_server_schema`                                 |
| MCP server URL length / tool allowlist entries           | 2,048/200    | `plugins_validate_mcp_server_url`, `mcp_server_schema` |
| Access notice URL length / access notice events         | 512/1        | `manifest_schema.serviceEventsUrl`, duplicate loop  |
| Skills / skill `SKILL.md` bytes                          | 32/64 KiB    | `manifest_schema.skills`, publish                   |
| Agent tools per page / tool description length           | 16/1,000     | `page_agent_tool_schema`, `page_schema.agent`       |
| Agent tool input schema bytes                            | 8 KiB        | `plugins_validate_manifest` loop                    |
| Normalized file path length                              | 512          | `module_path_schema`                                |
| Content type length                                      | 255          | `manifest_file_schema.contentType`                  |
| Secret name length                                       | 128          | `plugins_validate_secret_name`                      |
| Secret value bytes                                       | 16 KiB       | `plugins_validate_secret_value`                     |
| Declared secrets per manifest                            | 32           | `manifest_schema.secrets`                           |
| Secret description length                                | 300          | `secret_declaration_schema.description`             |
| Publisher secrets per repository                         | 64           | publisher-secret mutations                          |
| Declared and actual bytes per file                       | 1,000,000    | schema + streaming reader                           |
| Aggregate artifact bytes (declared and downloaded)       | 16 MiB       | `plugins_MAX_ARTIFACT_BYTES`                        |
| Duplicate capabilities / origins / file paths / page ids | rejected     | duplicate loops in `plugins_validate_manifest`      |
| Review bundle bytes                                      | 10,000,000   | `REVIEW_BUNDLE_MAX_BYTES`                           |
| Review input tokens per model call                       | 200,000      | `REVIEW_INPUT_MAX_TOKENS`                           |
| Bytes per optional review diff                           | 40,000       | `REVIEW_TOOL_RESULT_MAX_BYTES`                      |
| Review agent steps                                       | 120          | `REVIEW_MAX_STEPS`                                 |
| Review wall clock                                        | 5 min        | `REVIEW_MAX_WALL_CLOCK_MS`                          |
| Review findings / chars per message                      | 32/600       | `REVIEW_VERDICT_SCHEMA`                            |
| Review quotes per finding / chars per quote              | 8/2,000      | `REVIEW_VERDICT_SCHEMA`                            |

Plugin artifacts and their reserved source snapshots use `plugins_MAX_FILE_BYTES`. These sources are read-only indexed text without Yjs state. Editable Files and GitHub mirrors keep their separate 900,000-byte cap.

File view ids share the page-id namespace (both address one sandboxed iframe entry per id), so a duplicate across `pages` and `fileViews` is rejected. One manifest may not declare the same content type in two file views — the open-file resolver could not pick between them. Each file view's `entry` must be a listed `text/html` file; content types are exact strings, no wildcards.

Capabilities are the consent set. `CAPABILITIES` in `packages/app/shared/plugins.ts` is the closed list, and `plugins_capability_validator` in `schema.ts` must match it exactly:

| Capability                         | Grants                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `plugin.secrets.read`              | Read the secrets configured for this installation                                  |
| `outbound.fetch`                   | The plugin's own backend may call its declared outbound origins                    |
| `workspace.files.read`             | Read workspace files                                                               |
| `workspace.files.write`            | Put `files:write` on a service grant, capped by its destination prefix             |
| `workspace.files.manage-read-only` | Set or clear Read-only, create flagged items, and explicitly force allowed file changes |
| `workspace.files.own-write`        | Create and update files and folders marked for this plugin, and move them to Trash; members may edit their labels |
| `plugin.data.read`                 | Read this installation's stored documents                                          |
| `plugin.data.write`                | Create, change, and delete them                                                    |
| `plugin.data.user-write`           | Pages and file views may store and change them as the acting member, via the app   |
| `plugin.backend.invoke`            | Pages and file views may run the plugin's backend on demand (see "Invoke runs" below) |
| `plugin.service.connect`           | Pages and file views may pass their access to a server outside the app (see below) |
| `ui.outbound.fetch`                | The plugin's pages and file views may call its declared UI outbound origins        |
| `workspace.members.read`           | Pages and file views may list every member of the workspace (see below)            |
| `agent.mcp.connect`                | The chat agent may call tools on the declared `mcpServers` (see below)             |
| `agent.skills.contribute`          | The chat agent may follow the declared `skills` (see below)                        |
| `agent.page-tools`                 | The chat agent may call a page's declared agent tools while a member has that page open (see "Page agent tools") |
| `agent.view-context`               | The plugin's pages and file views may tell the chat agent what they show (see "Agent view context") |

Several capabilities and manifest fields imply another one, and `plugins_validate_manifest` rejects the manifest at publish instead of letting it install and fail later:

- `plugin.data.write` requires `plugin.data.read`. A plugin that can only write would store documents it can never read back.
- `plugin.data.user-write` requires `plugin.data.read` for the same reason.
- `workspace.files.manage-read-only` requires `workspace.files.write`. It grants flag management and explicit force, subject to current Can edit and every existing caller limit.
- `workspace.files.own-write` requires `workspace.files.write` — it is a narrower door on the same file surface, and keeping the base capability visible keeps the consent honest.
- `workspace.files.own-access` is removed. A manifest that asks for it is refused as an unknown capability. Select the folder in **My file permissions**. Sharing with the service account gives no plugin access.
- `plugin.service.connect` requires `plugin.data.read`, `workspace.files.write`, or `workspace.members.read`. A service using only identity and members may register with `scopes: []`. This grants no Files or data access. `outbound.fetch` does not satisfy the dependency.
- `plugin.backend.invoke` and `backend.endpoints` require each other in both directions, like `ui.outbound.fetch` and its origins: the capability needs a `backend` block with at least one endpoint, and declared endpoints need the capability.
- `userWritableCollections` requires `plugin.data.user-write`: the list narrows the user-write door, so without that door it means nothing.

`ui.outbound.fetch` and `uiOutboundOrigins` require each other in both directions. The capability with no origin would grant nothing, and origins with no capability would widen the frame's policy without the install dialog listing a capability for it.

`agent.page-tools` and page `agent.tools` require each other in both directions: the capability needs at least one page with agent tools, and a page with agent tools needs the capability. A tool name matches `^[a-z][a-z0-9_]{0,47}$` and is unique within its page. A description may hold newlines but no other control characters. `inputSchema` must be a JSON object with `type: "object"`.

`agent.view-context` requires at least one page or file view. Without one the consent would cover nothing.

`agent.mcp.connect` and `mcpServers` require each other in both directions, and so do `agent.skills.contribute` and `skills`. The manifest is public, so an MCP server URL must be a normalized `https:` URL on port 443 with a host name (no IP literal, no `localhost`), no credentials, no fragment, and no query name that looks like a key (`key`, `token`, `secret`, `auth`, and similar). Keys go in `headers`, whose values name declared `secrets`. Server ids `my` and `my-*` are reserved for members' own servers. An OAuth server (`auth.kind: "oauth"`) names its sign-in server in `issuer`, an optional `resource`, and extra `scopes`; `issuer` and `resource` must be `https:` URLs with no query or fragment, and such a server may not set an `Authorization` header. The issuer is a pin: Bonobo Senate never sends a member to another sign-in server until a new reviewed version names it. An OAuth `resource` must be the server URL or one of its parent paths. A skill path must be `dist/skills/<name>/SKILL.md`, a listed `text/markdown` file. Publish parses each skill's frontmatter with `ai_chat_skills_parse`, refuses a bad one before review and upload, and stores its `description`. Publish also stores `mcpServersFingerprint`, the SHA-256 of the parsed `mcpServers` JSON, so install can check an exact accept. The review sees the server ids, URLs, auth kinds, and skill names as facts, and reviews each skill file.

## MCP servers and skills at install

- **Exact accept.** `install_version` takes `acceptedMcpServersFingerprint` and `acceptedSkillNames` and refuses any mismatch with the version, like capabilities. The browser sends the version's `mcpServersFingerprint` back unchanged; it never hashes. `plugins_consent_diff` returns `newOrChangedMcpServerIds` and `newSkillNames` for the "new" badges.
- **Server docs.** `plugins_mcp_db_sync_installation_servers` (`convex/plugins_mcp.ts`) keeps one `plugins_mcp_servers` doc per installation and server id, inside the install transaction. A doc is updated in place by server id, so its `toolPrefix` and health survive an upgrade. The prefix is the server id, or `<id>-2`, `-3`, ... when another doc in the workspace has it (the id is cut to 17 characters first, so the prefix is at most 20). Each doc stores `destinationFingerprint`: SHA-256 of the URL, the whole `auth` object, and header names (never values). When a server's URL or sign-in server changes, or the server is gone, `drain_server_grants` deletes and revokes the grants connected before the change, in batches.
- **Grant deletion.** Every path that deletes a grant uses `plugins_mcp_db_revoke_grant`: it deletes the grant in the same transaction and copies the encrypted token into a `plugins_mcp_oauth_revocations` doc for a later best-effort revoke. Crons delete revocation docs after 1 day and call ledger docs after 30 days.
- **Uninstall** deletes the server docs in its transaction and schedules `plugins_mcp.drain_uninstalled_installation` for grants, pending sign-ins, and call docs. Registry hard delete runs the same `plugins_mcp_db_drain_installation_batch` before it deletes each installation. Tools load only for enabled installations, so MCP stops at uninstall or disable at once.
- **Screens.** The consent modal and the Access screen list MCP servers (title, host, auth in words, tool allowlist) and skills, with one shared warning: "MCP servers are outside services. When the agent calls a tool, the chat sends that call's data to the server without asking." The Access screen reads `plugins_mcp.get_installation_mcp_status` (needs `workspace.plugins.manage`) for each server's health, organization policy, and the caller's own sign-in. It never returns a token or another member's grant. It shows Connect for an OAuth server while the installation is on and the policy allows the server, and Disconnect wherever the caller has a grant (sign-in flow: `../mcp-host/SKILL.md`).

## Organization plugin and MCP policy

Custom organizations decide which plugins may be installed. See `../organizations-tenancy/SKILL.md` ("Plugins and MCP servers policy") for the policy doc and who changes it. For plugins:

- `install_version` checks the policy after the deletion fence. A plugin that is not allowed gets "Your organization does not allow this plugin". A version that asks for more than the allowed entry's ceiling (capabilities, both origin lists, or an MCP server with a new `destinationFingerprint`) gets "This version needs approval from your organization owner". An upgrade inside the ceiling needs no owner. `install_version` stays the only writer of `status: "enabled"`, so the ~30 runtime checks that refuse a non-enabled installation need no policy read.
- `list_published_plugins` returns `organizationPolicy: "allowed" | "needs_approval" | "blocked"` for the version. The detail page shows the reason, disables Install, and sets `data-organization-policy` on its hero.
- Allowing a newer version widens the entry's ceiling to cover both versions, so older installations stay inside it. After any plugin change (remove, mode switch, or an entry replaced by one from another publisher or repository), `disable_blocked_installations` sets the affected installations to `disabled` in batches of 100 across the organization's workspaces. Data and OAuth grants stay. After the owner allows it again, a plugin manager presses Enable, which calls `install_version` with the installed version.
- The personal organization allows every plugin and has no policy doc.

## Wildcard origins

Design principle: **a wildcard origin trusts a whole zone.** `https://*.example.com` lets the plugin reach every host under `example.com`, and some of those hosts may belong to other people. Treat it as a broad grant. Keep the syntax strict, and make both consent screens say plainly what it covers.

- **Syntax.** `https://*.<base host>[:port]` works in both origin lists. `wss://*.<base host>[:port]` works in `uiOutboundOrigins` only. `*` may only be the whole first host label, followed by `.`. So `https://*`, `https://*.*.a.com`, `https://a*.b.com` and `https://a.*.com` are refused, and so is a `*` anywhere in an exact origin. Without the `*.`, the rest must pass the exact-origin rules (lowercase, no path, no credentials, no default port, punycode only). The host may use only letters, digits, dots and hyphens. The base host needs at least two labels. It must not be an IP address, `localhost`, or a name that ends in `.localhost`. A list may hold at most 4 wildcard origins, and they count inside its limit of 16.
- **Public suffixes.** At publish, the base host must sit under a known public suffix and must not be one itself. `*.co.uk`, `*.workers.dev`, `*.github.io` and `*.foo.internal` are refused. The check also refuses a base host that has public-suffix rules below it, such as `*.amazonaws.com`, because `s3.amazonaws.com` is a public suffix. `*.t3coderelay.com` and `*.ray-thurne-void.workers.dev` pass. The check uses `tldts` with private domains on. The refusal reads "Wildcard origin <entry> must be under a domain you control, not a public suffix or an unknown top-level domain." The suffix list ages, so consent and the AI review are the second layer.
- **Matching.** Same scheme, same port, and the request host ends with `.<base host>`. A wildcard origin matches subdomains at any depth (`a.example.com`, `a.b.example.com`) and never the base host itself. This is the browser's CSP host-source rule. CSP cannot make it narrower, so the backend uses the same rule, and one consent text stays true for both lists.
- **Consent.** `plugins_consent_diff` compares plain strings. So a wildcard origin is a new entry whenever its exact string was not accepted before, even when an accepted exact origin sits under it, and the other way round. An organization policy that approves a wildcard origin approves that exact string only. A later exact origin under it needs a new approval. Both consent screens show the entry with a second line, "Any subdomain of <base host>", and put `data-origin-wildcard` on its `<li>`. Under a list with a wildcard origin, both say: "An entry that starts with `*.` covers every subdomain. Anyone who controls a subdomain there can receive these requests."
- **Where each rule is enforced.**
  - Syntax, the allowed host characters, the two-label rule, IP addresses and `localhost`, and the cap of 4: `plugins_validate_origin` and the manifest loops in `packages/app/shared/plugins.ts`.
  - Public suffixes: publish in `packages/app/convex/plugins.ts`, after `plugins_validate_manifest`. It loads `tldts` with a lazy `import()`, so other functions in that module do not load the suffix list.
  - Backend fetches: the run request schema and the `BonoboOutbound.fetch` guard in `packages/plugin-runner/src/index.ts`. The guard calls `origin_patterns_allows` from `packages/common/src/origin-patterns.ts`. Redirects stay manual, so each hop is checked again.
  - Pages and file views: the browser, through `connect-src` in `plugin_page_csp`. A valid wildcard origin is already a valid CSP host source, so it goes in unchanged.
- **Review.** The facts the AI reviewer reads explain what a wildcard origin covers. The reviewer is told: "Check that the plugin sends private data only to a host the member chose, or to a domain the publisher controls." Changing that reviewer text needs a bump of `plugins_REVIEW_POLICY_VERSION`.
- **Other URL fields.** In `serviceEventsUrl` and `mcpServers[].url`, a `*` has no special meaning.

## UI outbound origins

UI origins accept bare normalized `https://` and `wss://` origins. A separate Convex backend needs its HTTPS cloud and HTTP-action origins plus its WSS cloud origin. Backend `outboundOrigins` still accepts HTTPS only. Paths, credentials, queries, hashes, and insecure protocols are refused. In both lists, every origin host (exact or wildcard) may use only letters, digits, dots and hyphens, so `_` and CSP characters such as `;` are refused; a bracketed IPv6 host still works for an exact origin. A `*` is allowed only in a wildcard origin, see "Wildcard origins" above. Keep the exact UI list in both the manifest and install consent.

`outboundOrigins` is the plugin's backend calling out from the runner. `uiOutboundOrigins` is the plugin's UI calling out from a member's browser. They are separate lists, separate capabilities, and separate consent entries — the same origin in both is new to each of them (`plugins_consent_diff` returns `newOutboundOrigins` and `newUiOutboundOrigins`). That UI surface holds the member's session token, so whatever it may reach can be reached by anything that manages to run inside it.

Read "page" below as "page or file view". The list lives on the version, not on a page entry, and `plugin_page_csp` is applied to every plugin asset response — so a plugin that declares only `fileViews` still has these origins enforced on its file-view iframe, and still grants the same reach. See "Plugin file views" below for the machinery they share.

The list is enforced by the browser, not by app code: `plugin_page_csp` in `plugins_ui.ts` builds `connect-src 'self' <CONVEX_CLOUD_ORIGIN> <CONVEX_CLOUD_WS_ORIGIN> <uiOutboundOrigins…>` for the asset response, so a page that asks for any other destination is stopped. The two Convex origins are host infrastructure, not consent: since SDK 0.9.0 the page runs its own `ConvexClient`, which needs the `https` origin for its HTTP calls and the `wss` origin for its sync socket, so dropping either one breaks every plugin page's data bridge. Only `uiOutboundOrigins` comes from the manifest. Two consequences worth remembering:

- The policy comes from the **immutable version being served**, never from an installation. An asset request carries a version id and a path and nothing else, so the response cannot know which workspace is looking at it. One plugin's declared origin therefore never widens another plugin's page.
- `install_version` requires `acceptedUiOutboundOrigins` to equal the version's list exactly, with its own message (`Install must accept exactly the UI outbound origins the plugin declares`). A consent dialog that showed only backend origins cannot install.

**Two screens show this to a person, and both must say the same thing.** The install consent dialog and
the plugin Access screen each warn that a UI surface is trusted with whatever its capabilities expose.
Gate that warning on `pages.length > 0 || fileViews.length > 0`, never on pages alone, and name both
surfaces in the warning and in the network-access heading. A file view holds the same workspace-wide
file scopes as a page — `public_api.ts` builds the `plugin_ui` principal from the installation and never
reads the session's `fileNodeId` — so a plugin that ships only file views is exactly as trusted and must
be described that way. This has drifted twice: the dialog was fixed while the Access screen still said
"Plugin pages", and before that the dialog itself had no file-view section at all. When you change one
screen's copy, change the other in the same edit.

`workspace.files.write` lets a sealed processing-phase service grant carrying `files:write` use the `/api/v1/files/service-uploads/*` pipeline (see `../public-api/SKILL.md#service-upload-routes`). It also permits `/api/v1/files/write` for Markdown and `/api/v1/files/plugin-archive` for one matching file strictly inside the seal. Existing files must have exact `plugin-name` metadata matching the installation. Same-plugin invoke output and member-labeled files can match too. There is no service-origin fallback. The live grant, capabilities, applied file consent, destination, and locks still apply. Other generic `/api/v1/files/*` routes refuse service grants. Removing a label stops generic writes; it does not cancel an accepted upload or change its separate target cleanup rules. Moving to Trash is what "delete a file" means in this product — see `../data-deletion/SKILL.md`.

`workspace.files.manage-read-only` permits explicit Read-only set/clear, create-true and `force: true`. It adds no service-token scope; each final write checks current accepted capability and ordinary Can edit. It does not bypass applied file consent, seals, writer generations or exact receipts. Old `workspace.files.create-read-only` remains readable only in immutable version history and is rejected in new manifests; it grants no new authority.

## Installation service accounts

Every installation has a required `serviceAccountId`. `plugins_service_account_bindings` keeps that account attached to one exact trusted tuple: organization, workspace, plugin name, publisher user, and source repository URL. Display labels and editable file metadata never establish that tuple.

`install_version` accepts optional `serviceAccountId`. It does not accept account grants. Use My file permissions for plugin consent and the Service accounts page for account access. A new tuple creates an empty account unless an active same-tenant account is chosen. A first empty install with no retained binding or account choice needs only plugin setup access. Choosing an account also needs `workspace.service_accounts.manage`.

An ordinary update or reinstall reuses the exact tuple's account without adding grants. Reinstall creates a new installation, so it still needs `workspace.service_accounts.manage` even when the binding survived uninstall. An update with the same binding and no account input does not need that extra permission. No ensure, mint, retry, or update recreates removed grants or revives a revoked account. A revoked binding requires an explicit active replacement. `set_installation_service_account` checks plugin and account management, updates the trusted binding and installation pin, and changes no runs, sessions, grants, file policies, or installation settings. Account and binding docs survive uninstall; bounded workspace deletion removes them after dependent file and grant state.

Runs, UI sessions, and service grants keep the account ID present when they were minted. `plugins_db_get_live_service_account` checks that pin against the current installation, active same-tenant account, and exact current tuple. It only reads. A rebind therefore invalidates old credentials instead of moving their authority. Run capabilities are also limited by both their saved set and the installation's current accepted set. Credentials also pin their file-consent pair. File operations and added `bonobo-file://` references use its applied access. Account grants do not change personal file consent, plugin-store ownership, private scopes, or member-write rules.

### Plugin file access

The **My file permissions** section records consent for each person and
installation. It offers File or folder with a saved-path lookup, or Whole workspace,
then Can view / Can edit, Save, Remove,
and Load more. Run consent stays separate. Only the signed-in person can change
their selections. The list shows chosen access, applied access and pending or
ended state. Removal works after the person loses access to the item.
An ended choice shows "Unavailable item" instead of a current file path. So does an open
choice of an item the person cannot open now, even before the worker ends it.
"Current" shows the lower of the applied choice and the person's own access now.
Workspace consent keeps the label "Whole workspace". It covers General only: current and
future files outside private spaces, and the root. Each private space needs its own choice.
The person must have workspace Read, and Write for Edit, to choose it. Do not hide these controls
based on manifest Files capabilities: upload runs have their own Files baseline.
Save shows the refusal when the person reaches the limit of open selections. See
[personal plugin file grants](../access-control/SKILL.md#personal-plugin-file-grants).

All installations use personal file consent. Do not infer consent from account
grants or give an old credential a new pair.
See [personal plugin file grants](../access-control/SKILL.md#personal-plugin-file-grants)
for the live person check, worker and exact membership lifetime.

A plugin credential uses the exclusive `plugin_pair` subject from its stored pin.
The pair binds one person, installation and membership lifetime. A file check needs
two things: applied View/Edit consent, and the person's own right to the same item now.
The person's right is only a limit. It never replaces consent, not even for the
organization owner. There is no account or public fallback, and a plugin never has
Can manage. Run scopes are separate from file choices. Files calls check their target
without a workspace-wide read proof.

A new or higher choice applies in background steps, so it can start a little late. Lost
access works at once: the next file check asks about the person before the worker
lowers or ends the choice. Do not remove that check because the worker exists, and do not
pause all calls during an update.

An upload run needs applied Read before its envelope includes source file metadata.
Creating a sibling also needs applied Edit on the actual parent. Selecting only the
source file does not permit sibling writes. A root-level source needs workspace
Edit for its sibling. Added file references need applied Read.

- To let a plugin use a saved file or folder, select it in **My file permissions**.
- New file choices need a live item. Restore an item in Trash before selecting it. A choice saved
  earlier stays usable in Trash while the applied consent and the person's access allow it, and can
  still be removed.
- A folder a plugin creates (`plugin-folders/ensure`, a writer's folder) is a regular folder. It gets its parent's access, like a folder a person creates. The plugin cannot make it a private space or choose who reads it.
- Billing does not change. The paying user pays for plugin writes. When the balance is out, neither the person nor the plugin can write.

Reading files includes reading their custom fields (see "Public Field Query" in
`../file-metadata/SKILL.md`). A plugin with `workspace.files.read` may call
`POST /api/v1/files/query` from a page, a file view, or a run, also a scheduled run. It needs no
new capability. The consent texts say so: the install screen says "Read the files and folders each
member chooses, with their metadata", and the run consent says "Read my selected files and their
metadata".

The query follows the same personal consent as every other plugin file read:

- Folder mode needs applied Read on the folder itself. Choosing only a file inside it is not
  enough, and the answer is 403 `Permission denied: <path>`.
- A search with `prefix` or `range` reads the whole workspace, so the person must have chosen
  **Whole workspace**. Otherwise the answer is 403 `Permission denied: /`.
- A private space never shows in a page of the workspace root, also when the person chose it for the
  plugin.

Route contract, cursors and limits: "Field queries" in `../public-api/SKILL.md`.

**Design principle: consent does not change sharing.** Personal consent limits what
a plugin may do for one person. It never chooses who can read the files it creates.
Use ordinary Files sharing for that. Keep plugin-specific reader lists and hidden
output-folder rules out of the platform, so lists, links, Move and Trash agree.

Plugin runs and frames with `workspace.files.read` may list the Trash of a live folder through
`files/trash/list` with `folderNodeId`. Applied folder consent is enough. Consent on a live folder
covers the Trash items under it at once (rules in the `access-control` skill). Applied workspace
View or Edit also lists the root Trash. File-only consent adds no parent access. A plugin never
gets `all`.
Guests and scheduled runs are refused. `changedBy` is visible to every caller.
Backend runs with `workspace.files.restore` restore from Trash; see "Plugin Restore" below.

Accepted file stages and upload targets keep their original pair. Completion must
match that pin. Missing or null pairs give no live authority, including plugin-data
calls, renewals, seals and token recovery. Finished runs and settled upload history
remain stored. The fileless account-deleted event stores a null pair.

A fresh connection keeps the installation's plugin-data producer key. It can finish
the same reservation and replay its versioned write without another charge.
It cannot adopt an old upload request with a null pair. Current consent can still
delete or archive saved old output through the existing ownership checks.

UI sessions require a pair ID. Runs, service grants and upload targets require a
pair ID or explicit null. Upload targets also require an account ID or null.
Null preserves history and grants no authority. API-key text stages may omit the
plugin pair; accepted plugin text stages require it.

Service upload targets also keep their original account ID. Background text
conversion requires both original pins and checks the account's live trusted
binding before adding file references. A revoked or replaced account leaves the
accepted bytes as a stored file.

### Plugin Restore

`workspace.files.restore` lets a backend run restore items from Trash through
`files/restore`. The route rules (checks, retries, messages, dry run) are in the
[public-api skill](../public-api/SKILL.md#plugin-restore). The manifest must also ask for
`workspace.files.write`, but write consent alone never restores. The run and the
installation must both accept Restore. Items need no plugin label. Pages, scheduled
runs and guests cannot restore.

The run acts only as its file pair. Each item needs read and Edit through the person's
file choices, with the app's landing rules. An item whose folder is in Trash gets nothing on its
own, but when the run also sends that folder from the same delete, the item comes back with
it and is not refused, in any order. An item in another private space than that folder still
needs its own choice. There is no Replace. A forced restore also
needs `workspace.files.manage-read-only`.

Each restore job keeps the plugin's pins in `files_archive_runs.plugin`: installation,
file pair, plugin version, service account and `capabilitiesAcceptedAt`. Every step checks
them before it writes (`db_get_plugin_write_context` in `files_archive_runs.ts`). The job
stops when the list below happens. The person's Activity then says "The plugin that started
this job was updated or removed, or it lost access to these files." The plugin reads only
the code `stopped` with its fixed message through `files/jobs/get`. The stop happens when:

- the installation is removed, disabled, upgraded, or accepts its capabilities again;
- its service account changes;
- the pair or the person's membership ends (a leave and re-join ends it too);
- the installation no longer accepts Restore, or Read-only management for a forced job;
- the person becomes a guest.

A stopped job keeps what it already restored. It never acts as the person instead. A job
never reads the run's token or source again, so it goes on after the run ends, and after
an upload run's source goes to Trash. The request checks the source before it starts new
work. Each step checks every item against the pair's choices at that moment, with one
checker per step, so a choice that ended refuses the items it no longer covers.

A run or page of the same installation and pair reads the job's status with
`files/jobs/get`. It needs `workspace.files.read`, not Restore. A stopped job of an older
version stays readable, because the version stop applies only to the job's work. Rows the
pair cannot read keep their place with null paths. The rules are in
[Plugin job status](../public-api/SKILL.md#plugin-job-status).

Known limits:

- The fence stops old accepted jobs, not every old token. Each install raises
  `capabilitiesAcceptedAt`, so after an upgrade and a downgrade back (version A, then B,
  then A) an old job still stops. But a still-live run or page token of version A works
  again, because its live check compares the version only.
- A rebind back to the same service account lets a job go on, because the pin matches again.
- Restoring an item out of a private space needs Can manage on that space
  (`authorize_leaving_restricted_scope`). A pair never has Can manage, so this always
  fails with a refusal.

## Plugin-labeled files (`workspace.files.own-write`)

Only an exact string `plugin-name` metadata value equal to the installation's plugin name selects a node. `source: plugin` describes its origin; it grants nothing. Both keys are ordinary editable metadata on files and folders. A member with content-write permission may remove or change them while the item is writable, including opting a member-created item into a plugin. Neither key is reserved. A matching label grants no access and bypasses no Read-only flag. There is no creator, ancestor-label, or service-target fallback for this selection.

An existing target checks its own label. A missing target checks the deepest existing folder before creating the rest of the path; workspace-root creation keeps its current create rules. Invoke ensure, write, touch, access, and delete keep their capability, applied file access, and lock checks. A bounded delete preflights its limit; ordinary calls are atomic, while explicit forced calls keep allowed branches and return durable partial results. Upload-triggered runs retain their sibling write/touch rule and cannot use invoke-only ensure, delete, or access. See `../public-api/SKILL.md#plugin-file-doors`.

Invoke ensure starts at that checked folder and adds only the missing path parts. Its stored scope controls access: the credential needs applied Edit there. Locked folders above it add no permission check. The response keeps the full requested path. Live-run, label, capability, and Read-only checks still apply.

Every newly created plugin file and folder gets `source: plugin` and `plugin-name: <name>` in the creation transaction. Extra import metadata such as `original-name` stays on the leaf. Reused ancestors and existing files keep their maps. In-place updates, retries, touch, access changes, and repeated ensure never restore a removed label. Final write publication reads the current label, including when the bytes have not changed.

Members with Can edit may set or clear Read-only. Can manage remains the separate sharing permission. Plugins need `workspace.files.manage-read-only` for explicit flag changes or force. The flag is local; changing a direct child list checks the parent too. Content-only changes deeper in a folder do not check every ancestor. Metadata changes never clear flags. See `../files-read-only/SKILL.md`.

Ensure applies the optional Read-only flag only when it creates the final folder. A reused folder keeps its locks and sharing. `plugin-access/set` only sets or clears Read-only; it needs Can edit and cannot release a member lock. Replacing an existing binary/noneditable file with a new node requires manage permission because the replacement inherits parent sharing. Personal consent never gives that permission, so this replacement is refused. An in-place text update keeps its node and sharing.

Uninstall leaves plugin files and their sharing as they are. Reinstall may reuse matching labels. These file rules do not change the plugin document store's separate `ownership` field. Public file links work as for any file, because a plugin folder is a regular folder.

## Plugin run lifecycle

Every upload, manual, account-deletion, invoke, and scheduled run creates one hidden Activity in the same
transaction. `activities.by_source_id` is the only link. Activity owns status, deadlines, errors,
start/finish times, update time, and history expiry. `plugins_event_runs` keeps the plugin inputs,
identity pins, token, work ID, API-call counts, output counts, and runner metrics. Never add common
lifecycle fields back to the run. A missing Activity is an invariant error.

`plugins.list_recent_runs` keeps its existing `queued|running|succeeded|failed` response contract.
It derives the value from Activity; canceled and timed-out results map to failed in that query.
The common Activity feed keeps the full outcome.

Hidden Activities still record output targets. `/api/v1/activities/start` reveals the existing
Activity, sets its title and source target, and saves `expectedFinishAt` from `timeoutMs`. That is
an estimate: passing it shows Overdue and does not stop the run. A second feed opt-in returns 409.
The Activity execution deadline is separate: ten minutes from event admission or sixty seconds
from invoke admission. The runner request and body budgets remain 180 and 35 seconds respectively.

Claims, invoke locks, live token checks, final writes, and expiry read the Activity. The cached
principal query returns the earlier of token expiry and Activity deadline; the HTTP/host boundary
checks the clock. Final mutations check the Activity status and time again. A real deadline or runner
timeout ends as `timed_out`, clears the token, settles unfinished calls, and schedules staged-write
cleanup in the same transaction. A late completion cannot change the outcome.

Plugin history expires thirty days after finish. Scheduled history stays for six intervals when that is
longer (a weekly plugin: 42 days), so the "last 5 runs failed" warning still has its runs.
Cleanup drains calls and Activity dismissal docs
before deleting the Activity and run together. It keeps published files and plugin documents.
Registry deletion uses the same pair rule. Dismissal cleanup may need several bounded passes.

`activities.recover_expired` and `activities.cleanup_history` own the shared batch scans and
rescheduling. They dispatch by the stored source kind in a server-owned switch. Plugin code only
exports `plugins_runtime_db_timeout_run` and `plugins_runtime_db_delete_run_history` for those
transactions. There are no separate plugin expiry or retention batch entrypoints. Timeout fences
API writes and cancels Workpool before finishing. History returns an exact deleted-document count,
including calls and dismissal docs; it keeps the Activity/run pair while another dismissal page remains.

## Scheduled runs (`schedule.interval.elapsed`)

Settings live in the installation's YAML. The manifest names the interval path; its value is a whole
number from 15 to 10,080 minutes. YAML never chooses a user, consent, scope, or chain state.

The installation pins a user and their direct `plugin.run_as` grant. Human doors in `plugins_access.ts`
create or revoke only the caller's own grant. First install needs explicit Me consent in the same
transaction as setup. Other users grant after install, then a manager selects their grant. A manager
can replace an invalid assignment, disable the plugin, or uninstall it without fixing the old grant.

Consent pins the real membership lifetime counter. Removal and rejoin never restore old consent.
Scopes are `files:list`, `files:read`, `plugin_data:read`, `plugin_data:write`, `volumes:write`,
`secrets:read`, and `outbound:fetch`. They also need the accepted live capability. Users can grant only
access they hold. Files run scopes use the person's selected file consent; they need no separate
workspace or saved-item read proof. Each Files operation checks its applied target grant. KV read
needs workspace read access. KV write also needs workspace write access and a KV read grant. The
consent form follows these live limits. A readable shared file does not grant KV access. Private
stores keep their own checks. Mount writes, secret reads, and outbound calls require exact
installation management. Scheduled runs get no baseline Files writes, downloads, or Activity opt-in.

A guest (an active member without workspace `content.read`) gets no plugins: plugin pages
(`mint_page_session`, `list_ui_pages`), MCP tools in chat (load and `plugins_mcp.recheck_call`), Bash
volume mounts and volume reads, Bash `/.plugins` source mounts, plugin skills in chat, plugin data,
and backend invoke still need workspace read or write. A personal plugin run can open only its
selected files and folders, so its list of `/` answers 403. Guests get no Trash, and scheduled runs
cannot use Trash yet.

The dispatcher cron runs every 10 minutes, so a due run can start up to 10 minutes late. It ran every
minute before 2026-11-21; the slower pace saves function calls. It reads at most 20 due handlers. It
admits four live chains globally and one per organization. Scheduled work uses its own Workpool with parallelism two. A live chain delays another
run in that organization by one minute. A full deployment leaves the oldest due handler unchanged.
Disabled or invalid assignments move a full configured interval ahead; invalid YAML retries in
15 minutes. Save and Run now move the handler due time without canceling a valid chain.

`POST /api/v1/plugin-runs/follow-up` needs `runs:follow_up` and a stored scheduled event. A run can save
one outgoing JSON state string, at most 16 KiB. A successful finish queues its child in the same
transaction. Incoming and outgoing state stay separate. Root input is null. Children keep the root
clock; a chain has at most 20 runs and 30 minutes. Each run keeps the existing 20-call limit.

`plugins_scheduled_access.ts` holds live grant and assignment checks. Dispatch, start, API claims,
KV transactions, Mount write fences, secret/outbound host calls, and child enqueue use them. Files
responses check consent, token, call, and the returned targets again after I/O. Secret plaintext has
a final check after decryption. Scheduled Mount writes bill the current live organization owner.

Authority-changing transactions call the lean `plugins_schedules_db_cancel` helper. It finds only
active scheduled Activities through the deadline index. It clears tokens and both state fields,
fails started calls, finishes as canceled, and cancels work on the scheduled pool. Disable, policy,
assignment, consent, version/account changes, removal, deletion, and purge cannot revive old chains.

Scheduled finish always clears credentials and temporary state. History and calls remain until they expire.
`list_run_history` pages 25 runs and reports full Activity status, original user/grant,
and chain IDs. It exposes no token or state. Deleted actors show as Deleted user. File metadata still
needs current target read access. `get_installation_schedule` reports due time, actor, payer, errors,
and the latest scheduled result to exact managers. Members can view only their own run permissions.

## Invoke runs (`plugin.backend.invoke`)

Backend success does not require file output. Events and invokes use the same finalizer. It first
keeps any terminal outcome, then checks the stored deadline, execution failure, and unfinished
calls or unpublished file stages. A handled failed API call is settled and does not block success.
A complete plugin non-2xx response is a failed run whose body may still reach the caller. The
finalizer returns `status`, `errorMessage`, and `canRelayResponse`; only that decision permits relay.
Duplicate or late completion cannot replace history or repeat cleanup. Committed files and store
docs survive later failure. Queued code from an older installed version is refused before execution.

Invoke replies are outer HTTP 200 with `{ runId, pluginStatus, output }`. Output is complete masked
text, including non-2xx bodies; empty 204 is valid. Both raw response and complete encoded JSON
are capped at 16 MiB. The runner encodes once, and Convex validates bounded metadata and holds
the complete bytes until finalization. Events consume and discard their body. The trusted mode
and deadline are required: 35 seconds for invoke, 180 seconds for event. Wire details and rollout
order live in `packages/plugin-runner/README.md`. Keep the old stored output counters and metrics;
new `runnerOutputBytes` counts raw bytes consumed, and new `runnerOutputTruncated` is false.

Host 500 with `errorCode: "response_too_large"` is a deterministic response failure, but earlier writes
may be saved. The former store-based Chitchat client kept its pending entry and request ID for
manual Retry on that error. Native Chitchat no longer uses this invoke path. Invoke clients must
reuse the same request ID after plugin 5xx and uncertain transport results.
The plugin-data transaction keeps `credentialRef.runId` and checks its Activity status and
deadline, plus token expiry, actor, version, tenant, and pinned service account before a write commits.

A page or file view calls `POST /api/v1/plugin-backend/invoke` with its `plu_` token to run the plugin's own reviewed backend synchronously — route contract in `../public-api/SKILL.md#invoke-door`. The run is a normal `plugins_event_runs` record with event `ui.invoke.requested`: same runner, same `plr_` token, same `MAX_API_CALLS = 20`, same call ledger and retention. The plugin's `fetch()` now serves two callers: plugin-declared endpoint paths handle invokes, and host events arrive on the reserved `/__bonobo_senate/run` path. Manifest validation and the runner accept only `/` or slash-separated lowercase letters, digits, and dashes, at most 256 characters. Trailing or duplicate slashes, dots, escapes, and underscores are refused. This grammar keeps declared endpoints separate from the reserved host-event path. The run's `actorUserId` is the member behind the `plu_` session, host-verified and delivered only in the event envelope — never inside the page's `input` — so backends enforce authorship from the envelope alone; the same id lands on the `plugin_run` principal, so store writes record that member as `createdBy`/`updatedBy`. Serialization: at most one live invoke run per `(installationId, lockKey)` — the default is one lock for the whole installation, and an endpoint declared `serialization: "caller-key"` uses the caller's `serializationKey`; a concurrent second invoke answers 409 `busy` with `retryAfterMs`.

File reads for runs (`files:read` + `files:list`) need accepted `workspace.files.read`
for both invoke and upload runs. Every run reads through its original personal pair
and applied file consent. A missing or null pair gives no live access.

`plugin.service.connect` is the only capability whose holder is not code the app runs. It lets a plugin frame exchange its `plu_` token for an installation-bound `psg_` service grant, so the publisher's own server keeps working while nobody has the plugin open. A file view drives that exchange exactly as a page does: `plugins_service.ts` accepts any `plu_` UI token, and a page and a file view both carry one. So the capability row above says "pages and file views", and both consent screens must say the same thing, under the same both-screens rule as the UI outbound warning. A dialog that names only the page understates this capability by half.

The ceiling around it: the mint refuses outright unless the installation accepted `plugin.service.connect`, each scope is gated on its own capability, and the resolver rechecks both on every call. **An upgrade revokes every outstanding grant; it never narrows one.** An upgrade moves the installation's `pluginVersionId`, and `resolve_principal` refuses any grant whose stored `pluginVersionId` no longer matches, so the outside server stops now instead of when the grant expires. A capability cannot be taken away on its own either: `acceptedCapabilities` is only ever written as the new version's `capabilities`, in the same patch that moves `pluginVersionId`, and `install_version` refuses a partial acceptance. The resolver still narrows the stored scopes against the live capabilities on every call, but nothing in the app can currently produce an installation that reaches that branch. So a plugin with background work stops after every update until a member opens one of its pages, because only a page token can start a new grant. Let every page those members use renew the grant, not only a settings page, and not only on load: the background job notices the refused grant only at its next host call, which can come minutes after the page loaded. So check status while the page is open and renew once per connection. Gmail 0.3.3 does this from both its Gmail and Mail pages. See `../public-api/SKILL.md` for the `plugin_service` principal and `#service-grant-exchange` below for the routes that mint and renew one.

## Rebuilding and publishing a plugin is pre-authorized here

**The user granted a standing authorization on 2026-09-01: build a plugin, push its repository, and
publish a new version without asking first.** The reason is that this deployment is the only one —
there is no production environment yet, so a plugin release reaches nobody but this dev workspace.
Do not stop a fix half-finished and hand back a "needs your republish decision"; finish it.

What the authorization covers: bumping a plugin's version, building it, pushing the plugin repository,
publishing the new version from the plugin detail page, updating the installation, and re-consenting
when the capability list changed.

What it does NOT cover, so keep asking for these:

- Deleting or resetting the registry, or a `hard_delete_plugin_from_registry` pass.
- Deleting user data to make a release land, including recreating files that hold content a person
  wrote. Recreating a plugin's own derived files (a transcript the plugin rebuilds from its store) is
  part of the release and needs no separate ask.
- Anything that reaches a service outside this deployment beyond the plugin's own GitHub repository.
- A production deployment, once one exists. Re-read this section then, because the reason above stops
  being true the day it does.

Practical note, unchanged by the authorization: `publish_version` requires a `signed_in` principal.
Use the signed-in browser or the existing Convex CLI identity recipe in
`../app-playwriter-harness/references/plugin-marketplace.md`.
You may sign in or out in the QA Edge profile when a check needs another account. Clerk allows one session per profile, so signing in replaces the current session. A scratch browser also works.

The editable-label cutover used the former Chitchat worker and page bundles. Current native
Chitchat deploys its separate Convex backend and builds only the frontend assets and manifest.
Generate and verify SDK types before pinning the real mirror commit. Publish the exact reviewed
plugin commit, update the installation, and read back the served version and bytes. Publish alone
does not upgrade an installation. Keep page privacy text and generated transcript/README text in
step. The task's data scope still controls preservation; a release adds no cleanup authority.

Publishing behavior in `publish_version_from_github` (`packages/app/convex/plugins.ts`):

- Declared over-limit input is rejected before any file fetch, upload, or registration.
- The review model is `gpt-6-luna` (`REVIEW_MODEL_ID`). Updating the model does not change `plugins_REVIEW_POLICY_VERSION` and does not require a new review. Each review model request has two bounded retries for retryable provider errors. The AI SDK honors
  `Retry-After`, and the review's five-minute abort signal covers both requests and retry waits. Keep
  the retry inside the current review: restarting the publish repeats its earlier model calls and can
  hit the same token-rate window at the same later step.
- After reading only branch HEAD and the manifest, publishing rejects foreign plugin-name ownership and conflicting immutable versions before artifact downloads, AI review, uploads, or cleanup-attempt writes.
- Bodies are read through `read_response_body_bounded` — a streaming reader that cancels past the bound. `Content-Length` may pre-reject but is never the enforcement boundary. Exact byte-count and SHA-256 checks still run after the read.
- Downloads and uploads each run through a 4-wide shared-index worker loop (`ARTIFACT_DOWNLOAD_CONCURRENCY` / `ARTIFACT_UPLOAD_CONCURRENCY`), never unbounded `Promise.all`.
- The detail-page Publish, Install/Update, Uninstall, and Remove claim actions are one mutually exclusive group. While one request runs, block every sibling action in both the control state and its handler guard. Keep the active action's own focus-return control enabled and expose progress with `aria-busy` when that control stays mounted.

Publication visibility uses the required `sourceStatus` lifecycle only:

- A new or resumed exact artifact is `preparing`, non-latest, and unavailable to marketplace, install, runtime, page, mint, and asset paths.
- Source files are written under the version id. A failed write marks the version `failed`; an exact retry resumes idempotently.
- Registration and the final visibility mutation both recheck the live publisher account and the exact repository claim id, URL, and owner that authorized the publish. Account deletion, removing the claim, or reclaiming the URL while external work is in flight leaves the version non-ready.
- Publishing is bound to one independently reviewed commit. The operator first calls the read-only `get_publish_candidate_head`, records and reviews that full SHA, then pastes it into the confirmation dialog. `publish_version` requires it as `expectedSourceCommitSha` and compares it immediately after reading the current default-branch HEAD. A moved branch is a `conflict` before manifest or artifact fetches, review work, cleanup state, or R2 writes. The preflight must never copy current HEAD into the expected field for the operator.
- One final mutation changes the complete version to `ready`, records that ready time, demotes the previous latest version, and promotes the new version in the same transaction. It makes ready time strictly increase even when two mutations share one millisecond. Publisher history and repository cards use this ready time, so retrying an older failed version still makes it the visible current release everywhere.
- An exact artifact that is already ready is immutable: a later commit returns its stored version and source commit without replacing pointers or uploading another copy.
- The source tree of an old version is deleted by rule (`plugins.delete_replaced_source_tree`). The Convex env variable `PLUGIN_VERSIONS_KEEP_COUNT` says how many of the newest versions of each plugin keep their tree, the current one included. `0`, a missing value or a wrong value keeps every tree. Only an event asks for a delete: a publish asks for the one version that it pushes out of the count, and an upgrade or an uninstall asks for the version it leaves. So a new or smaller count alone deletes nothing; call the function by hand for older versions. A tree also stays while any installation uses the version (a disabled one too), and while the version was created last for its name, or is not ready and passed. The first call sets `sourceTreeDeletedAt`, and from then on `install_version` refuses the version. The delete starts 10 minutes later, so running chats can finish. When the count goes to `0` within these 10 minutes, the tree stays, but the version stays refused. The published R2 files stay. A workspace purge does not ask, so the tree of its last installed version stays until someone calls the function by hand.

## One plugin build for the cloud and the self-hosted backend

Our plugins with their own backend (Chitchat, Gmail, Council) run on two Bonobo Senate hosts: the cloud deployment and the self-hosted dev backend. One build serves both. This is a pattern in the plugin repos, not a platform feature, so a third-party plugin may build its own way.

- `src/hosts.json` maps each Bonobo Senate host origin (`client.apiOrigin`) to that host's plugin backend. The page reads it and calls only the backend of the host it runs in. A host missing from the file gets an error and no call, so a page token never reaches another host's backend.
- `build-manifest.mjs` writes `uiOutboundOrigins` from that file: the union of every host's backend. So each host's consent lists the other host's backend too. That is the cost of one build.
- `serviceEventsUrl` (Chitchat only today) is one URL and points at the cloud backend. The self-hosted backend lists that host in `MCP_DENIED_HOSTS`, so its notices fail with `lastStatus: 0` and never reach the cloud backend.
- Publish on the self-hosted backend with `resync.mjs plugin-versions` (runbook: `packages/app/convex-self-hosted/README.md`). Publishing on the cloud is a normal release.
- Follow-up (stage 2, not built): a manifest profile per host, so each host's consent lists only its own backend and its own `serviceEventsUrl`.

# Durable publish-artifact cleanup

Interrupted publishing must not orphan R2 objects. The lifecycle, all in `packages/app/convex/plugins.ts` plus the `plugins_publish_artifact_cleanup_attempts` table (`schema.ts`, indexed by cleanup deadline and by plugin/deadline):

- Every publish attempt creates a fresh `uploadId` and embeds it in every R2 key. Before the first upload, one mutation (`create_publish_artifact_cleanup_attempt`) inserts the exact key set (manifest + files, at most 65) and schedules cleanup one hour later. Attempts never share keys, so an old cleanup cannot delete a retry's uploads.
- `run_publish_artifact_cleanup_attempt` refuses before `cleanupAt`, keeps only exact keys owned by a ready version, deletes at most 10 unowned keys per operation, patches the remainder, and reschedules until empty. If the matching version is still `preparing` or `failed` and its manifest key belongs to this attempt's `uploadId`, the same attempt then drains its partial source tree and deletes the incomplete version. It also deletes the deciding review when account deletion already anonymized it and no version or repository `lastPublishAttempt` still links to it. An older attempt never deletes a version now owned by a newer retry. Object deletion is idempotent; external failure retains the batch and retries.
- Successful registration removes the attempt (`remove_publish_artifact_cleanup_attempt`) only once the registered version owns the exact keys.
- An hourly cron (`schedule_due_publish_artifact_cleanup_attempts`) schedules a bounded number of due attempts as a fallback.

Plugin artifact cleanup does not list the bucket. It deletes the exact R2 keys stored on versions and cleanup-attempt rows. Other app areas may use R2 listing for their own jobs; do not generalize this plugin rule to the whole codebase.

Admin registry deletion is name-scoped and requires publishing to be quiescent. Preview and deletion find versions, all reviews by plugin name, cleanup attempts by plugin name, installations, and run/call history by immutable plugin version id. Hard delete checks active publish cleanup leases through the `(pluginName, cleanupAt)` deadline index, so expired attempt history cannot make this fence read unbounded. This version-keyed traversal is required because uninstall keeps run history and upgrade can move the live installation to a newer version. The preview shares fixed budgets across large registry docs and across their smaller child rows. Every number is exact while `previewTruncated` is false; when it is true, one or more numbers are lower bounds and the operator should drain another bounded delete pass before reading again. Call `hard_delete_plugin_from_registry` repeatedly for one plugin name until it returns `done: true`. The first call creates a durable `plugins_registry_deletion_fences` doc before it drains anything. Install, publish preflight, review storage, publish-attempt feedback, artifact-attempt creation, version registration, and finalization all read that fence in their own transaction and refuse or no-op for the name while it exists. A failed or lost delete pass leaves the fence in place; resume the same delete. The preview reports this as `deletionFenced`. The fence also stays after `done: true`: a publish action can be paused in review without holding a database transaction, so an automatic clear could let that old action recreate the plugin after the drain. After old publish actions are quiescent and the delete returned `done: true`, call `clear_plugin_registry_deletion_fence`. It refuses while any version, installation, review, cleanup attempt, or named publish attempt remains. Clearing is the explicit recovery point after which the name may be registered again. The first bounded phase also marks every matching enabled installation disabled before any drain starts. That stored status makes page sessions, plugin-data writes, service-grant mints, service writes, and queued event-run starts fail closed while later calls drain the docs. A running event run requests cancellation and returns `{ done: false, deleted: 0 }`, so retry after the run reaches a terminal status. Before deleting each review, it clears one repository `lastPublishAttempt` that points at that review and returns for another bounded pass. A shared or losing publisher claim therefore never keeps a dangling review id. After reviews and cleanup attempts are gone, the `by_lastPublishAttempt_pluginName` index lets one more bounded pass clear any named attempt with no review id. This matters when a shared repository claim stays for another plugin name: the deleted name's old failure must not block later feedback for the surviving name. For the repository's last version, deletion drains publisher secrets before deleting each exact R2 key once, then removes the claim and version together. Name cleanup deletes a repository claim only when no other plugin version uses that URL and the current claimant is the version creator; it never deletes another user's reclaimed claim. Once a name preview is zero, `hard_delete_publisher_repository_now` removes any remaining claim-only repository and its secrets by repository id; claims cannot carry a plugin name because claiming happens before the manifest is fetched. Deletion removes each run's activity before the run doc, and the preview reports the count as `runActivities`. Only the `activities.by_source_id` index links the two, so removing the run first would leave the activity in the workspace feed with no producer that can ever clean it up. The preview walks runs, so it also reports zero once the runs are gone whether or not their activities went with them — assert registry deletion against the `activities` table itself, not against the preview.

# Review pipeline

- Policy 19 lets one `grep` call scan a whole plugin file. Policy 18 and older read only 200 lines or 16 KB per call. A 31,438-line Chitchat 0.8.11 bundle needed at least 158 calls for one pattern, more than the 120 review steps. So the reviewer reported "line scan cap" and returned `incomplete` three times. The bash tool description changed, so the hash changed too. New reviews use policy 19.
- Policy 18 adds indexed `find --content-type` to shared Bash, including the isolated review source. The prompt and tool schema hash stays the same. Saved review history stays in place; new reviews use policy 18.
- Publishing reviews every selected executable or renderable text file, not only the backend entrypoint. File selection uses both MIME and extension. Decoding is fatal UTF-8 and keeps a leading BOM because publishing uploads the original verified bytes. Bash reads the review copies saved in Files, and saving drops that BOM, so the file's inventory line says it starts with one. Classification, decode, and required-entry failures stop publication as format errors without a cached content verdict. Backend entries must be JavaScript by both classifications.
- Policy 15 blocks harmful behavior, not unused permissions or code shapes. `plugins_dist_review_advisories` returns a `string[]` of neutral advice: dense `\x`/`\u` escapes, base64-looking literals, `Function`, long lines, and short identifiers. None decides the verdict. The model must trace how a value is used, especially when it reaches code execution. Advice is stored in `mechanicalAdvisoryFindings` and shown under "Advisory — did not block this version". New reviews keep `mechanicalFindings` empty; the field remains for old review history. The 10,000,000-byte bundle limit remains an uncached operational refusal.
- Immutable reviewer policy is developer/system content. Manifest facts, source, tool output, the optional diff, and earlier model notes are untrusted data.
- **One agent reads and submits its own review.** `run_version_review` uses `streamText`, as the main chat agent does. Its tools are `bash`, `compact_review`, and `submit_review`. Native assistant messages, tool calls, and results stay in the conversation. The agent chooses reads and searches; the host does not force every source byte into context. An ordinary text answer cannot finish a review.
- `plugins_review.stage_sources` stages exact text under a fresh `/review-<32 hex>` root in reserved `GLOBAL/PLUGINS` storage. It validates unique normalized relative paths and the 1,000,000-byte file limit before writing. The existing source writer creates indexed text and R2 assets without Yjs. A cleanup is scheduled before writing, and the review's `finally` requests early cleanup. `delete_review_source_tree` moves that root to Trash before deleting its children in bounded batches, so MIME search pages and replay stop when cleanup starts. The one-hour fallback also covers interrupted staging or model work.
- Known transport risk: staging sends all source files in one Node action argument. [Convex limits Node action arguments to 5 MiB](https://docs.convex.dev/production/state/limits#functions), below the 10,000,000-byte source bundle allowance. A 1 MB file fits, but large bundles need a separate staging change. This mismatch was found in source and docs; it has not been reproduced through a live publish.
- `bash.run_plugin_review` mounts that root at `/.plugins/review`. This mount is absent from Files UI and ordinary agents. The reviewer has no tenant workspace, installed plugin mounts, GitHub mounts, host files, credentials, or network access. The model supplies only a command; the host pins the root and caller. Source is read-only, and the shared shell guard refuses loading mounted plugin code.
- Both agent runners use the command registry and guards in `server/bash.ts`. Indexed `ls`, `find`, `search`, `grep`, `cat`, `head`, `tail`, and `sed` read the mounted source. `find --content-type` carries the host's exact `pluginReviewRoot`; ordinary chat commands cannot supply it, and its cursor cannot switch reviews. One `grep PATTERN FILE` call scans up to 1,000,000 bytes, the plugin file limit, so it reaches the end of any plugin file. It returns matches in pages; the reviewer runs the `Next scan:` hint for the next page. Use `grep --start-index N --max-chars N` only for one line longer than that cap. Default content and metadata searches remain inside the review root even when cwd is `/tmp`.
- Only `/tmp` is writable. Its private snapshot survives Bash calls in the same review and compaction; it is never stored as a chat thread. The shared scratch caps are 10 paths, 4,000 bytes total, and 2,000 bytes per file. Bash keeps the main command, loop, and output limits, including 128 KiB (131,072 characters) each for stdout and stderr (`OUTPUT_LIMIT` in `server/bash.ts`).
- `streamText` keeps shallow message references; `generateText` clones accumulated history and can exhaust the isolate on large artifacts. Omit unused request bodies and consume `fullStream` so provider errors reach the normal failure path. The host keeps original source strings for advisory checks, the optional diff, and quotation validation, but sends only inventory and chosen tool output to the model.
- At 160,000 input tokens, require `compact_review`. Its summary is at most 12,000 characters. Only a valid single-tool reply replaces older history. Files and scratch notes remain available for later reads. Summaries cannot establish source evidence. Remove provider reasoning and item metadata from retained messages. The hard input limit is 200,000 tokens; actual memory use still needs a deployed check within the 64 MB isolate.
- Each step uses the OpenAI input-token endpoint to count the developer prompt, retained text/function history, current host input, and all three tool schemas. A transport test compares that request with the actual Responses request. Failed counting or excessive input is an uncached error. The loop has 120 steps and a five-minute deadline covering staging, tools, model requests, counting, and waits. Late submissions and unfinished reviews are not cached.
- After each model step, read both organization and project token-limit headers. Wait for sufficient budget using the larger of the input count and the 16,000-token output ceiling, plus a margin. Padding and jitter apply, and the same deadline bounds the wait. Each request has two SDK retries for temporary errors.
- `prepare_review_files` lists shipped binary assets in the inventory but does not stage or send them as text. The optional previous-version diff is a bounded user-message block. It is a reading aid, not an instruction to skip current code. Its baseline reads verify stored size and SHA-256.
- `make_review_sentinel` draws a fresh host-input boundary and checks it against the current source, facts, inventory, diff, summary, and retained messages. Collisions redraw; four failures stop the review. Earlier tool results remain untrusted native history. This framing cannot by itself prove that a model will resist source instructions.
- `submit_review` takes `{ verdict, findings }`. Each finding has a message and evidence entries `{ path, quote }`. Quotes must be unique exact source text; CRLF/CR and LF are equivalent for Bash display. The host resolves them to original UTF-8 byte locations. Missing paths, invented or ambiguous quotes, and malformed Unicode are refused with feedback. Limits: 32 findings, 600 characters per message, eight quotes per finding, and 2,000 characters per quote. Valid locations alone do not prove harm; the model must explain a reachable harmful path supported by those locations.
- The old stored `capabilityMap` remains readable in history. New reviews store an empty map. Harmless passes need no capability notes or findings. Runtime permission and origin checks still apply.
- The model uses the Responses API with native strict function tools, low reasoning effort, `store: false`, no parallel tool calls, and a 16,000-token output ceiling. The host also enforces one tool per step. Invalid calls and refused submissions return feedback for correction. Ordinary commentary is never parsed as a verdict.
- Registered-action tests script provider replies while keeping the SDK loop, Bash, source staging, and evidence checks real. They cover isolation, cleanup, native history, compaction, cross-file findings, corrections, deadlines, retries, rate headers, caching, and publishing. They do not measure model judgment. Use frozen harmful and harmless cases with the real review action, preserve every attempt, and check exact cited source bytes.
- The first terminal review result is cached globally by `(reviewSubjectHash, reviewPolicyVersion)`, including `passed`, `rejected`, and `flagged`. The subject is the validated manifest with the `version` field removed, serialized with every object's keys sorted (array order is kept, because file and page order is part of the manifest's meaning) and hashed. File hashes live inside the manifest, so one changed reviewed byte is a new subject. A release that bumps only the version number is the same subject and reuses the verdict without a provider call — that matters because `artifactHash` hashes the manifest text, which carries the version, so it would have paid twice. The model never receives configured publisher secret names. Those names are private repository metadata and cannot be copied into a globally shared cached review; the reviewer finds secret reads in the code instead. Every raw value returned by the host secret API still counts as a secret value even when its name is not shown. Every registered version stores the deciding `reviewId`, so version-only releases and another publisher's legitimate cache reuse both point to the same review. The registration mutation reloads every non-null review id and requires its plugin name, status, and policy to match before writing the version. Finalization checks the policy again before the preparing version becomes visible. The review action also passes its compiled policy to `upsert_version_review`, which refuses it when a deploy changed the current policy while that action was running. These checks close the account-deletion race and the cross-deploy race where an old verdict could look current. Before a fresh review insert, the same transaction rechecks that the publisher user is live and still owns the exact repository claim, so a model call that finishes after account deletion cannot recreate a drained review row. The publisher query returns reviews linked from its recent versions, its latest publish attempt, plus that publisher's recent unpublished attempts. It authorizes from one latest-version read first, then caps each history at 20 and projects reviews without the large capability map; the page says when older rows are not shown. Normalized manifest metadata and the stored findings/capability-map payload are each capped at 64 KiB, so those row-count windows are also safely byte-bounded. Before calling an own review “not published,” the query checks the global version index and omits it when any ready version outside the visible window already uses it. If a review creator is later deleted, an unreferenced review is deleted; a review still linked from a global version or another publisher's `lastPublishAttempt` is kept with `createdBy: null`. `artifactHash` is still stored, for release traceability only. The in-source `review_policy` test in `convex/plugins.ts` pins the system prompt, tool schemas, and provider options to a hash keyed by policy version. The model id is not in that hash. Updating the model does not change `plugins_REVIEW_POLICY_VERSION`, and a saved pass for the same subject is still reused. The model name stays on the review row only as a record of which model ran. Provider options (`reasoningEffort`, `parallelToolCalls`, `store`) stay in the policy. They change how the reviewer works, and they did not move with the chat model. A changed prompt, tool schema, or provider-option hash requires assessing a policy bump, not blindly replacing it. Tool behavior, the file classifier, and mechanical checks still need manual review. Bump `plugins_REVIEW_POLICY_VERSION` (`shared/plugins.ts`) when prompts, mechanical severities, tool behavior, provider options, the classifier, or required coverage change. Do not bump it when updating the model. Old verdicts stop being reused after that bump, instead of authorizing a publish under a policy that no longer exists. The optional diff baseline is the current `isLatest` version when it is ready and passed, so retrying an older failed release also moves the next review's baseline. Baseline R2 reads are bounded and verify stored size and SHA-256; a missing baseline omits the diff rather than blocking the complete current-artifact review.
- After required-entry and format checks, an artifact with no selected text auto-passes. Unused declarations do not make inert assets harmful. A page-bearing or file-view-bearing artifact never skips review merely because it has no backend.
- Only `passed` registers a new version, and a pass must have no findings. `rejected` means evidenced malicious behavior; `flagged` means an evidenced harmful flaw or concrete abuse path with unclear intent. Both require a reachable harmful effect and at least one source-bound finding. Unused powers, caches, unfamiliar calls, and speculative risks are insufficient. A valid negative verdict is cached and stops before release artifact uploads. There is no manual approval door; do not delete a verdict or make meaningless source changes to sample until it passes.
- `incomplete` is an uncached assessment failure for a source-bound execution path the reviewer could not assess, such as an unresolved executed payload. It needs at least one finding with exact source quotations. A generic failure explanation without source evidence is insufficient. Missing remote service source, unused declarations, or an unfamiliar SDK call alone do not justify it. Provider, tool, time, and malformed-output failures remain host errors.
- Trusted runtime facts live in the review system prompt. Backend loader identities include the run id, so a module cache alone cannot leak across runs. Direct Convex SDK calls are host APIs; `plugins_data.list_members` uses `workspace.members.read`. Backend egress checks origins but still forwards headers and bodies: exporting an unrelated credential to an allowed origin can be theft, while authenticating to its provider is normal. Frontend code receives its token and granted data, and navigation can leak them before revocation; ordinary links and approved exports are normal. Frontend principals cannot directly read host secrets, but a backend can expose them. Derived file content is not a raw secret.
- `lastPublishAttempt` carries `pluginName`, `artifactHash`, and `reviewId` alongside status, message, and commit. The plugin name becomes known only after manifest validation and stays null for an earlier failure. A plugin details page shows the attempt and its review only when that name matches. The publisher repository page shows the latest non-success attempt under both unpublished and published repository cards, so a pre-manifest failure with no name still survives the toast. A later attempt for a different plugin name does not overwrite that stored non-success, including when the later attempt itself fails. A named attempt says `Last publish for <plugin>` because one repository may publish several names. `upsert_version_review` returns the stored doc id and `run_version_review` passes it up, so a completed policy attempt — including a rejection or flag — points at the immutable review that decided it. An exact ready republish copies the version's existing `reviewId` into the new successful attempt. The attempt mutation reloads a non-null review id in its own transaction and stores null if account deletion removed the review first. When an attempt replaces its old pointer, or any normal/admin/account-deletion path removes its repository, the same transaction deletes the old anonymized review only when no version or other attempt still links it. `pluginName`, `artifactHash`, and `reviewId` are `T | null`: an operational failure records only the facts already known. `publish_version` creates the small `attempt` object per call and stamps each fact only when it becomes known.
- Fresh model reviews use a per-user token bucket: 20 per hour with a burst capacity of 5. A cached subject does not consume this bucket. Retry an operational failure only after the reported delay or after fixing its cause. Messages distinguish rate limits, prompt boundaries, model calls, tools, time, source references, and incomplete assessment. Logs keep deeper provider details. Concurrent publishes of one fresh subject can both spend review work before first-write-wins stores a verdict; the bucket bounds that cost.
- A policy bump changes fresh review cache lookup, storage, registration, and finalization. It does not re-review existing ready versions or change their install/runtime gates. Publishing an exact ready artifact returns the immutable stored version before review. An unpublished artifact gets a fresh review under the new policy without a registry reset. Replacing existing ready history is a separate data-scope decision for the user.
- The dev deployment completed an explicitly scoped policy-6 registry reset on 2026-08-15. That historical reset is not a requirement for later policy changes.
- Historical policy 8 added the invoke-door manifest surface and the runner route `/__bonobo_senate/run`. The later removal of the manifest `service` block and current review rules supersede that old rollout plan. Registry erasure is never implied by a policy bump.
- `<owner>/bonobo-plugin-data-probe` is the QA fixture for backend replies and the plugin store. Its page uses the bundled SDK and can save and read small test documents. PNG uploads write one document; editable text uploads start no stored-blob event. Version 0.3.0 added the MCP fixture and `mcp-echo` skill. Version 0.4.0 adds scheduled KV, Files and revocation checks through public APIs. Version 0.4.1 accepts 404 for the hidden folder list. Version 0.4.2 accepts 403 for the denied read and folder list, which the host answers for an item the user cannot open. Its default is weekly `idle`, with no API calls. It has no secrets or backend outbound origins. Select a user's real self-grant through the host controls; YAML cannot choose the actor or token. The fixture README and [backend QA recipe](../app-playwriter-harness/references/plugin-backend-execution.md) define the checks and their limits. Uninstall deletes the store, so never use it to clean up a preserved installation.

Repository claims intentionally remain normalized URL reservations without proof of repository control. This is an accepted provenance/name-reservation risk; do not describe the claim as verified ownership.

Publisher secrets remain bound to the immutable version creator. Runtime resolution and publisher-only management queries require the current repository claim owner to equal `plugins_versions.createdBy`; a different user who later claims the same URL cannot supply secrets or inherit the historical publisher panel.

The Manage secrets dialog keeps every change local until the member presses Save, like the environment variables page of the Convex dashboard. Adding a secret, pasting `.env` text, and deleting a row only stage the change; a staged delete stays in the list, struck through, until Save or Undo. A row's edit button fills Name with that secret and focuses Value; values are write-only, so the member types a new one and Add stages it as a replacement. Save sends the staged writes and deletes of one scope to `save_publisher_repository_secrets` or `save_installation_secrets` in one call, so a save applies all of it or nothing. Each scope (workspace tab, plugin tab) has its own staged changes and its own Save. Only writes need `plugin.secrets.read`; a save that only deletes does not, so leftover secrets stay removable after an upgrade drops the capability. A name may not be both written and deleted in one save.

The batch secret mutations (`save_publisher_repository_secrets`, `save_installation_secrets`) validate every name **and** value before the first write, and let an unexpected write failure throw. Both rules exist for the same reason: the batch writes run together in one transaction, and a Convex mutation that returns a value commits. Catching a write failure and returning `_nay` therefore kept whichever secrets had already been written while telling the caller the batch failed — observed in the browser before the fix, where a batch of one small and one oversized secret saved the small one and still reported an error. Do not reintroduce a `try`/`catch` around those writes, and keep any new per-item validation above the write loop rather than inside it.

# Plugin UI pages

- The shared frame permits downloads through `allow-downloads`, including content made by a plugin.
  This is a reviewed host capability for all pages and file views, not a Chitchat-only permission.
  It grants no Bonobo Senate file access, host DOM access, popup, top navigation, or local-file execution.
  File links may request `download: true` from `/api/v1/files/download-urls` to force an attachment
  disposition. Default previews, safe content types, and all current file and expiry checks stay unchanged.

- The current message contract is strict and has no compatibility version field. Before loading the frame, the host puts its canonical HTTP(S) origin and fresh `nonce` in the asset URL fragment. The nonce correlates one iframe generation; it is visible to the page and is not an authentication secret. Tokens and page context remain postMessage-only. The fragment key and message field are both named `nonce` since SDK 0.10.0 (renamed from `bridgeNonce`; no other nonce exists on the frame side, and the AES-GCM nonce beside encrypted plugin secrets never leaves Convex). Trust is layered: CSP `frame-ancestors` decides who may embed, the `event.source`/`event.origin` checks decide which window is talking, the nonce decides which mount a message belongs to, `parentOrigin` only gives the SDK a `postMessage` target so it never sends with `"*"`, and only the session mint produces authority. Do not describe the fragment values as authentication.
- The two hosts key the child frame differently, and the difference is load-bearing. The page route keys it by membership, plugin version, page, and Retry attempt (`$pluginName_.pages.$pageId.tsx`). The file-view host keys it by membership, plugin version, file view, **file node id**, and Retry attempt (`FileNodeViewPluginView` in `file-node-view.tsx`). Do not drop the node id when you copy one key into the other: one file view usually serves many files, so without it two files opened through the same view would share a single frame generation, and the second file would be shown by a frame still holding the first file's session and page context. Each host puts that key on a child component that holds the frame — `RoutePluginsPluginPageFrame` and `FileNodeViewPluginViewFrame` — so the frame's error message and its "started" flag live in the child and die with it. The shared `PluginsUiFrame` owns the bridge. Its layout effect starts minting the session while the iframe assets load, but keeps the token in the host until the exact WindowProxy sends ready with the current nonce from the frame's trusted origin (the Convex asset origin, or the dev override origin while that override is active). It attaches listeners before assigning the canonical `src`, captures the exact iframe node/generation in async work, requires the nonce for refresh, serializes refreshes, and revokes the host-only session id when the frame stops or navigates. A refresh whose action answers `_nay` "Unauthorized" means the session doc is gone for good (the device slept past the 30-minute TTL and the expiry job deleted it, or membership ended): the host then mints a new session for the SAME frame through the owner's `mintSession` and answers that same refresh with `bonobo:token`, so the page keeps its document, its state, its draft, and its live subscriptions — the iframe `src` and nonce do not change, and the SDK treats the token like any rotation. The gone id is marked revoked without a mutation; the new id is what unmount revokes, also when the re-mint resolves after unmount or after a second load. A refused re-mint (`Not found` after an uninstall, `Unauthorized` after a membership end, `Permission denied`, a rate limit) or a re-mint bound to another `pluginVersionId` stops the frame through `onError`, so the owner shows an alert with Retry. The alert shows the refusal message itself, with one exception: `mint_error_message` in `plugins-ui-frame.tsx` replaces the literal `Rate limit exceeded` with a sentence naming the wait the server sent, because the raw words tell the member nothing they can do. The same rewrite runs for the first mint, since both call sites go through that function. Two re-mints closer together than `REMINT_MIN_GAP_MS` (five minutes, in `plugins-ui-frame.tsx`) are a mint loop, and the second one stops the frame with "The plugin page session was lost" instead of minting again. That gap replaced a cap of one re-mint per session, which killed a frame that had only slept through a second session. Time is what tells the two apart: a re-mint hands the SDK a JWT that lasts the whole new session, so an honest frame's next ask is about half an hour away, while a page posting one refresh after another asks again in seconds. A successful rotation proves the session is alive and starts the gap over. A refresh refused with the literal `Rate limit exceeded` is not answered with token-error straight away: the host reads `retryAfterMs` from the refusal, waits that long, and rotates once more. That delay travels in a validated `_nay.data.retryAfterMs`, and six functions in `plugins_ui.ts` declare it: both mints (`insert_page_session` with its action `mint_page_session`, and `insert_file_view_session` with its action `mint_file_view_session`) and the rotation (`rotate_ui_session` with its action `refresh_ui_session`). The three internal mutations are the ones that ask the rate limiter and fill the field in; each action just passes the refusal through. Only the rate-limit refusal fills it in — every other refusal sends no `data` at all. Keep the field on the mint doors too. A mint has no automatic retry, but the frame still reads the number to tell the member how many seconds to wait before pressing Retry, so removing the validator there would silently drop that sentence. If the second rotation is refused the same way, or the first refusal carried no delay to wait, the host answers `bonobo:token-error` FIRST and stops the frame only after that, with "The plugin page could not renew its session" (or "plugin view"). That order is free, but it is not what saves the page. `post_to_iframe` goes silent as soon as the cancel flag is set, so stopping the frame first would send nothing — and nothing is waiting for it. Both mount points render the alert INSTEAD of the frame, so `onError` unmounts the iframe in the same commit and destroys the SDK's document, its pending refresh, and its own 10-second deadline together. Three sibling stop paths in the same function prove the point: the re-mint the gap refuses, a refused re-mint, and a re-mint bound to another `pluginVersionId` all set the cancel flag first, so their token-error never reaches the frame, and they are correct anyway. Keep the order here because it costs nothing and it is the one that stays right if a mount point ever keeps the frame alive under an error. Any other refusal from that second rotation falls through to the re-mint and token-error rules above, so a session that disappeared during the wait is still re-minted rather than killed. Keep the wait plus both round trips inside that 10-second deadline. What bounds the wait is the `plugins_ui_session_mint` bucket's own rate: capacity 2 refilling at 12 per minute is one token every 5000 ms, so the server never asks for a longer pause. Retuning that bucket slower breaks the coupling silently. Every other refresh failure answers token-error for the SDK's own retry, and the host-initiated kills (ready flood, second load) set their cancel flag first, so a page the host revoked on purpose never mints itself a new session. A second ready after init does not revoke anything: the host answers it with the same init again, because the SDK repeats ready every 500 ms and that retry can race the first init. A reload or a navigation is caught by the next `load` event, which stops the frame and revokes the session — with the page running its own Convex client, that revocation is the host's only lever over the page's live subscriptions (every door re-reads the session doc, and a deleted doc turns those queries into null, or into the empty final page for `watch_documents_page`, which cannot answer null). A ready flood kills the frame outright.
- The frame uses `sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"`. `allow-forms` only lets the submit event fire so plugin code handles forms in JS (`onSubmit` + `preventDefault`); the asset CSP keeps `form-action 'none'`, so a real HTTP form submission is refused even when a plugin forgets `preventDefault`. The frame also sets `allow="clipboard-write"`. That feature is Permissions-Policy gated and is not delegated to a cross-origin frame by default, so without the grant `navigator.clipboard.writeText` rejects with `NotAllowedError` inside every plugin frame. Both hosts render the same `PluginsUiFrame` component, so the `sandbox` and `allow` values here are the file view's too. A copied invite is private data. Council can show new encrypted join codes again through its guarded invite endpoint; old hash-only codes cannot be recovered. There is no `Permissions-Policy` response header anywhere in `packages/app`, so the iframe attribute is the whole story. Treat this as a reviewed host capability, not a manifest capability: it reaches every plugin, and no consent line mentions it. Keep the `allow` list at this one feature — delegating another one grants it to every plugin at once and must be reviewed and recorded here the same way. The plugin asset route and public API share the Convex origin, so normal JSON requests with `Authorization` stay same-origin and skip CORS preflight. The host app has a different origin, so the frame cannot access its DOM or cookies. Plugin frames share the asset origin; do not store secrets there or treat origin storage as a plugin-to-plugin boundary. The app mounts only one plugin frame at a time — the page route and the file-view host are distinct route leaves, and inactive file views unmount their frames. The SDK's subscription caps below are per frame — one SDK client per mounted frame, page or file view — so a layout change that mounts two plugin frames at once would double the total server-subscription load; the server itself does not cap live subscriptions per session (accepted fan-out risk — see the docblock above the user-read queries in `plugins_data.ts`). Such a change must solve frame isolation before it ships. Plugin frames share the asset origin, as said above, and the sandbox keeps `allow-same-origin`, so two frames in one document would be same-origin with each other and each could reach into the other's window. The bridge's message handler checks four things, and none of them helps here: its own cancel flag, `event.source` against that iframe's window, `event.origin` against the frame's trusted origin, and a `nonce` created once per mount. `event.source` does tell two sibling iframes apart, because each frame has its own `WindowProxy` object and the check compares identity. The nonce does not separate them either, because sibling A can read B's fragment and so learns B's nonce. The real problem is that A can run its own code inside B's window. A message A sends from there really does come from B's `WindowProxy`, from B's origin, carrying B's nonce, so it passes every check. Hardening `event.source`, or giving each frame a stronger per-frame token, would fix none of this. Isolation holds today only because a document never has more than one plugin frame alive: there are exactly two mount sites, they sit on different routes (`$pluginName_.pages.$pageId.tsx` and `FileNodeViewPluginView` in `file-node-view.tsx`), the file-view host mounts only the selected plugin frame, and `/files` renders one `FileNodeView`. The SDK leaves nothing behind of its own: it keeps its token and JWT in memory and writes no `localStorage`, `sessionStorage`, or cookie. That is a statement about the SDK, not about the origin. A plugin's own code can still write to that storage, every plugin frame is served from the same asset origin, and so the next plugin's frame can read back what the last one wrote — the shared-origin warning above. One frame at a time bounds what a plugin can reach while another is running; it does not bound what a plugin can leave for the next one. A split view or a second plugin panel removes even that, so design the isolation first.
- The SDK validates one canonical HTTP(S) `parentOrigin` and one UUIDv4 nonce from the fragment before connecting. It installs its listener before sending nonce-bound ready to that exact origin, accepts host messages only from that origin, `window.parent`, and the matching nonce, repeats ready every 500ms until init or page unload, and rejects an unanswered refresh after 10 seconds. The host posts only to the concrete Convex asset origin. The host alone owns the 15-second startup deadline and Retry UI. `fetchJson` retains exactly one 401 retry; a late 401 reuses a token that another request already rotated instead of rotating it again. Since SDK 0.9.0 the init message also carries `convexUrl`, and the SDK opens the page's own `ConvexClient` there (`expectAuth`, no unsaved-changes handler), authenticated by the plugin-session JWT the host delivers beside the token in `bonobo:init` and every `bonobo:token` (`jwt`, `jwtExpiresAt`; since SDK 0.11.0). The client pins `initialAuthTokenReuse: true`, so it schedules its own refetch from that JWT's expiry instead of forcing a second fetch right after the first one is confirmed; that refetch lands 10 seconds before expiry, inside the SDK's 60-second margin, so one host refresh answers it with both credentials. Only a host that sent no JWT makes the SDK exchange the token at `POST /plugins-ui/session-jwt`. The SDK registers a one-second wake poll before the first `setAuth`; a wall-clock gap of at least 30 seconds calls `setAuth` again, which pauses Convex before the dead session's old query set can reconnect and deliver a permanent null while the host re-mints. The poll and client both stop on `pagehide`, and a bfcache-restored page stays frozen until a real reload. The auth callback retries a transient host refresh or fallback exchange failure (thrown fetch, 429, 5xx) after one and two seconds; if networking is not back quickly enough after wake, those three attempts can still answer null and kill the page.
- Sessions (`plugins_ui_sessions`) are minted per (user, installation), hashed, and have a 30-minute TTL. Refresh updates one session doc in place; the old token hash stops resolving. The mint and refresh entrypoints are actions (`mint_page_session`, `mint_file_view_session`, `refresh_ui_session`) over internal mutations (`insert_page_session`, `insert_file_view_session`, `rotate_ui_session`): the mutation writes the session doc, then the action signs the plugin-session JWT for it, because ES256 signing needs cryptographic randomness and Convex allows that only in actions (a mutation was refused on dev on 2026-09-02). Each answer carries `token`, `expiresAt`, `jwt`, and `jwtExpiresAt`, and `jwtExpiresAt` always equals `expiresAt`: both credentials live exactly as long as the session doc. When that doc is already gone, the host frame mints a new session for the same iframe instead of remounting it (see the bridge bullet above). Both mints schedule an `expire_ui_session` job at the session's expiry and refresh reschedules it, so an idle expired session is deleted server-side without waiting for the daily cleanup. Removing a member from an organization deletes that user's sessions in every removed workspace, so a later invite cannot revive them. Public API rate accounting uses a stable organization/workspace/user/installation principal key, while the route remains a separate bucket dimension.
- `POST /plugins-ui/session-jwt` (plain router, no CORS) is the fallback for a frame whose host delivered no JWT: it trades a live session token for the same plugin-session JWT the mint delivers — ES256 with the anonymous provider's key and kid, issuer `${VITE_CONVEX_HTTP_URL}/plugins-ui`, subject = the session id, `exp` = the session expiry. One module-private signer, `sign_session_jwt` in `plugins_ui.ts`, serves the two mints, the refresh, and this route. The Origin guard accepts only the frame's own asset origin or an absent header (server-to-server); `"null"` and every other origin answer 403. The exchange never extends the session, and a per-session token bucket (12/min, capacity 6) bounds it. Convex verifies the JWT through the third `customJwt` provider in `auth.config.ts`; only the plugin doors resolve that identity (`server_convex_get_plugin_session`), and every member-facing function refuses it — see `../auth-system/SKILL.md`.
- Development-only exchange exception: when the deployment sets `PLUGINS_UI_DEV_EXCHANGE_ORIGIN` to one bare origin, that exact origin is also accepted by the guard, its responses gain CORS headers echoing only that origin (plus an OPTIONS preflight answer for it), and a frame on an SDK older than 0.11.0 under the app's dev frame override (`VITE_PLUGIN_UI_DEV_*`, see `packages/app/.env`) can complete the exchange from a local server. A frame on SDK 0.11.0 or later gets its JWT from the bridge and needs no exchange, so the override works without this variable. Exact string match on the serialized origin — no wildcard, no list, no prefix. Production deployments never set the variable, so their guard and refusal surface are exactly the pre-exception ones; this invariant is pinned in the "refuses ... while the dev exchange variable is unset" tests in `plugins_ui.test.ts`.
- `/api/v1/files/download-urls` is the only download URL route. Every caller sends `fileNodeIds`, including one-item requests. Backend runs may send only their triggering upload id and still sign the original source asset. The route resolves the exact presented bearer again after file materialization and immediately before signing. The signer TTL keeps a one-second margin inside the remaining plugin authority, and the route repeats the same scope, tenant, credential/session/run, and installation/version checks after signing, and checks each file for the caller again, before returning any URL. Reported `expiresAt` is the same conservative boundary. Requests are limited to 100 ids and 32 KB before authentication, reject duplicates before authorization or file work, then process at most the first 20 ids in request order and report truncation and per-id errors.
- Expired sessions drain through `cleanup_expired_ui_sessions`. Uninstall/workspace/user/admin deletion remains bounded — see `../data-deletion/SKILL.md`.
- Canonical assets use the single direct route `/plugins-ui/<versionId>/<path>`. Published plugin versions are immutable, so asset or response-policy changes require a new plugin version and republish; there is no compatibility redirect or asset-policy path generation.
- Canonical asset responses retain CSP, `nosniff`, immutable cache, and CORP. Their CSP uses `'self'` for scripts, styles, fonts, and same-origin module/style fetches. `connect-src` is `'self'`, the Convex cloud `https` and `wss` origins the page's own `ConvexClient` needs, and then the served version's `uiOutboundOrigins` — see "UI outbound origins" above. R2 failures return 502 with `Cache-Control: no-store` + `Retry-After: 3`. Never log raw R2 errors or keys.
- The host startup deadline is 15 seconds and clears once `bonobo:init` posts. Failure replaces the iframe with a `role="alert"` and a Retry button. Both mount points then move focus onto that button, but only when `document.activeElement` is the body, is null, or is already inside the mount point's own region (`can_take_focus` in each host file): the error can arrive on a timer nobody is watching, so a member working elsewhere on the screen keeps their place. Retry creates a fresh frame, nonce, and session. The immutable asset path stays canonical, and the query stays empty. Only the fragment carries `parentOrigin` and `nonce`, so neither value is sent in the asset request, cache key, or referrer.
- A page that already received its read-only token can self-navigate before the host observes the next load. The host disables the bridge and revokes on that load, while per-call liveness and TTL remain the backstop; do not claim already-authorized in-flight work can be recalled.

## Page agent tools (`agent.page-tools`)

A page may declare `agent: { tools: [{ name, description, inputSchema }] }`. Such a page opens with the app's chat agent in a right panel, like the Files view (`list_ui_pages` returns `hasAgent`). A page of an installation that accepted `agent.view-context` gets the same panel without tools (Apartments), because no other chat names the page, so its view would never reach the agent. The consent is per installation, so every page of that plugin gets the panel, also one that shares nothing (Gmail's connection page). Decided 2026-11-21. The page code runs the tools, so the agent can work with what the member sees: open an item, write a draft, change the view. Gmail (`plugins/bonobo-plugin-gmail`, page `mail`) is the first user.

How one call travels:

1. The chat request from the page sends `pluginPage: { pluginName, pageId }` and the tab's `uiInstanceId` (one random id per page load, `ai_chat_ui_instance_get_id`). Each request carries them in the send body, not in the chat setup, because the sidebar chat can be reused by another page. Only Agent mode reads `pluginPage`, and page tools need a `uiInstanceId`, and only when the member has `content.read`. `plugins_page_tools.get_turn_page` gives tools only when the installation is enabled, accepted `agent.page-tools`, and its version is ready, passed review, and declares agent tools on that page. Otherwise the turn gets no page tools and no error.
2. Each tool is a dynamic tool named `page__<name>` (`ai_chat_tool_create_page_tools` in `server/server-ai-tools.ts`). Its execute inserts one `ai_chat_ui_calls` doc (`pending`, request kind `page_tool`) for the chat's member, workspace, tab, installation, and page, then polls the doc every 400 ms. It waits at most 45 seconds and never past the turn deadline minus 5 seconds. That end time is stored as `expiresAt`, so a page cannot claim a call the tool already gave up on. If the deadline has already passed, the tool answers with an error and writes no doc. It deletes the doc when it ends. A timeout answers the agent with an error result, not a thrown error.
3. The tab's `AiChatUiCallResponder` (mounted once in the workspace layout, `src/components/ai-chat/ai-chat-ui-call-responder.tsx`) subscribes `ai_chat_ui_calls.list_pending` for its membership and tab id. So only the tab that sent the message gets the call. It calls `claim_call` first. Only a `pending` call before `expiresAt` can be claimed, so a call never runs twice. The page route registers a runner with `AiChatUiCallResponder.registerPageToolRunner` only after the frame started and while its session works. With no runner for that page, the responder answers at once with an error the model reads ("That plugin page is not open in this tab"). Otherwise the runner posts `bonobo:agent-tool-call` `{ nonce, callId, toolName, input }` into the frame.
4. The SDK (`client.agent.registerTool`) runs the handler. It answers `bonobo:agent-tool-result` `{ nonce, callId, ok, output | error }`. A thrown error and an unknown tool name both answer `ok: false`. The host gives the frame 25 seconds, then calls `complete_call` with the output as JSON. An output over 32 KiB becomes an error, and an error is cut to 2,000 characters.

Rules:

- Calls are owned by one member, one workspace, and one tab. `list_pending` reads the `by_user_instance_workspace_status` range. It throws `Unauthenticated` without auth, and answers `[]` without membership. `claim_call` and `complete_call` answer `Unauthorized` without membership and `Not found` for another member, organization, or workspace. `claim_call` also refuses a page call whose installation is gone or off. Nobody else sees a call. The same table carries `view_snapshot` and `view_screenshot` calls; see "UI calls" in `../ai-chat-agent/SKILL.md`.
- Tool output is plugin data. The system prompt tells the agent to treat `page__` results as untrusted data, like MCP results.
- A stored assistant message may hold `page__` parts only in replies the server wrote, and their output must match `ai_chat_page_tool_output_schema` (see `has_valid_file_tool_parts` in `convex/ai_chat.ts`).
- A call doc is useful until its `expiresAt`, at most 45 seconds. A scheduled `delete_call` removes it after 120 seconds in case the tool never deleted it. Thread deletion and the workspace purge delete the rest. Uninstall and member removal rely on that scheduled delete.
- One consent label covers the install dialog and the Access screen: "Let the chat agent use its page tools while a member has that page open".
- The tool only works while the tab that sent the message is open. The agent sees a timeout error when the member closed the tab, and an error at once when the tab is open but shows another page.
- There is no approval step. A page tool runs as soon as the agent calls it, so a plugin should only declare tools that are safe to run without asking, like writing a draft. When a call times out, the page may still finish it later, so a retried call can run twice.

## Agent view context (`agent.view-context`)

A page or file view may tell the chat agent what it shows, so a member can ask about "this email" without the agent calling a tool. The shape follows MCP Apps `ui/update-model-context`: `{ content?: [{ type: "text", text }], structuredContent?: object }`. Only text blocks are kept.

Two limits, and the smaller one is the one that matters: the host accepts up to 16 KiB as JSON, but
the model reads only the first 4 KiB of the text (step 5). So a plugin sizes its view for about
4,000 bytes and puts the most important part first, like Gmail's `MAX_VIEW_BYTES` and Apartments'
`MAX_TEXT_BYTES`. Text from strangers (emails, ads, landlords) is data: say so in the view.

How it travels:

1. The page pushes with `client.agent.setContext` (`bonobo:update-model-context`, the SDK sends at most one value per 500 ms, always the newest, and drops a value equal to the last one sent), or sets a provider with `client.agent.setContextProvider` (`bonobo:context-provider { enabled }`).
2. `PluginsUiFrame` keeps only the newest pushed value, in memory, checked by `read_agent_view_context` (text blocks, at most 32, a plain object, at most 16 KiB as JSON; a bad value clears it). It answers `readAgentViewContext()` only when its `hasAgentViewContext` prop is true. That prop comes from the live `list_ui_pages` / `list_file_views` field `hasAgentViewContext`, so a disable or an upgrade stops sharing at once.
3. The mount point registers the frame with `useAiChatUiContextPluginSource` (`src/lib/ai-chat-ui-context.ts`, one slot, because one plugin frame is mounted at a time). Right before a send, `get_request_plugin_context` in `ai-chat-controller.tsx` reads it, only when the trigger message's screen info names the same plugin view and file as the screen shows. It checks again after the page answers, because the member can open another file during the wait. With a provider the host posts `bonobo:context-request { requestId }` and waits at most 2 seconds for `bonobo:context-result`, then uses the last pushed value. Before a chat message, a hidden tab does not ask and uses the last pushed value, because the browser can delay its timers there by up to a minute. A screen read (`view_snapshot`, `detail: "snapshot"`) still asks in a hidden tab, because many pages only answer when asked and never push; that read has its own 10 second limit.
4. The text goes in the `/api/chat` body as `pluginContext`, never in the message parts. The server keeps it only when the trigger's stored screen info has the same `pluginName` and `kind`, and `plugins_page_tools.has_turn_view_context` says the installation is enabled, accepted `agent.view-context`, and its version is ready and passed. Otherwise it is dropped and the send goes on. A value that fails the body schema (for example over 16 KiB) also reads as null, so a send is never refused for plugin text. The frame and the server measure the same JSON (`content` and `structuredContent` only).
5. `add_plugin_context_part` in `convex/ai_chat.ts` adds it to the trigger message in memory, after the screen info part, at both model-message builds (the compaction rebuild reads the history again). `ai_chat_plugin_context_to_model_text` removes control and format characters, replaces token-shaped text (`shared/secret-shaped-text.ts`, which includes `plu_`, `plr_` and `psg_`) with `[secret]`, cuts to 4 KiB, and writes one quoted string inside `<plugin_context plugin="…" kind="…">`. A job wakeup sends none.

Rules:

- The text is never stored. A later turn does not see it. Only the reply can echo it. The title call for a new thread leaves the plugin text part out, because the title is stored.
- Ask mode keeps it, because it only reads. Page tools stay Agent-only.
- Plugin text is untrusted: an email from a stranger now reaches the model on every message while it is open. Keep it short (Gmail sends headers and a short preview), and the fixed system prompt line says to treat it as data.
- The chat shows no sign of it, like the rest of screen info ("Screen info" in `../ai-chat-agent/SKILL.md`). The install consent below is the member's only switch: without `agent.view-context`, or with the plugin disabled, nothing is shared.
- One consent label covers the install dialog and the Access screen: "Let the chat agent read what its pages and file views show".
- Safe only while one plugin frame is mounted at a time (see the frame isolation note above): a second frame could post as this one.
- A screen read of one part (`ref` set) that gets no answer prints nothing for the frame. It never falls back to the last pushed value, because that value describes the whole page.
- A screenshot (`view_screenshot`) is not covered by this consent: it is a picture the member chose to share after a click, so it shows the frame's pixels also without `agent.view-context`. See "UI calls and screen snapshots" in `../ai-chat-agent/SKILL.md`.

The SDK's `fetchRaw` returns the HTTP status, headers and unread response body. Use it for `files/read`, following `X-File-Next-Cursor` until absent. Decode text with one streaming UTF-8 decoder across all pages. `fetchJson` accepts only JSON routes. Both methods share the same token refresh and one 401 retry.

# Plugin file views

A manifest may declare `fileViews` — frames the host offers after the built-in options in the searchable View dropdown when a member opens a matching file. They reuse the page machinery: same sandboxed iframe, same asset route, same `plugins_ui_sessions` table, same bridge protocol through the shared `PluginsUiFrame` component (`packages/app/src/components/plugins-ui-frame.tsx`). Generated HTML Preview uses a separate runtime with no plugin session or auth bridge.

- `bonobo:init` `context` is a union on `kind` since SDK 0.6.0: `"page"` keeps the page fields; `"file_view"` carries `fileViewId`, `fileViewTitle`, and a `file` object (`fileNodeId`, `name`, `path`, `contentType`). Since SDK 0.7.0 both kinds also carry `userId`, the acting member the host is signed in as, so a page can mark the member's own documents. Hosts always send `kind`; the SDK validator requires both.
- `list_file_views` (`plugins_ui_installed.ts`) lists enabled installations whose ready+passed version declares file views, with `installationCreatedAt` for stable ordering. It and `list_ui_pages` live in that small module, not in `plugins_ui.ts`, because the app sidebar and every file open wait on them. A cold call that loads `plugins_ui.ts` (jose and the R2 client) costs about 300 ms instead of about 50 ms. `plugins_list_file_view_matches` (`packages/app/shared/plugins.ts`) lists every view whose `contentTypes` include the node's exact stored content type, ordered by installation creation time. An upload stores the caller's valid type, else the name's hint, so file-view `contentTypes` match plain-text files by their stored type too (for example `application/json`). The stored type can change later without a new node (a whole-file copy, a restored version), and the resolver reads the node's current type, so a view can stop matching a file it opened before, and another view can start matching it.
- `FileNodeViewFile` (`file-node-view.tsx`) owns the View dropdown. The default is the effective editor mode for editable text and File details for stored bytes. Rich-text documents offer Rich text, Markdown, and Review changes; plain-text documents offer Code and Review changes. Editable HTML adds Preview, every file has File details, and matching plugins follow in installation order. The picker stays visible for one option. Folders and Home use their editable README's actual shape and offer only editor modes.
- Plugin rows show only the view title. Do not show icons, plugin names, groups, badges, or default-view controls. Keep values keyed by plugin name plus file-view id, and retain separate rows when titles match. Search filters titles locally without changing the active view. Opening, typing, hovering, arrow keys, and Escape must not mint a session; click or Enter selects the view. In `MySearchSelect`, arrow keys only move the active row and never pick it. Its trigger passes `typeahead={false}` so closed-trigger letter keys cannot select a viewer.
- Preview, File details, and plugin selections stay local; the URL keeps its existing editor-mode values. Stored uploads wait for the pipeline to finish before offering plugin views. Only the selected plugin frame mounts, keyed by its view identity. Switching away unmounts it and revokes its session; the editor stays mounted, hidden and inert, to keep drafts. Selection resets for another node or membership. If a selected plugin view disappears, the default view opens with a notice and recovers focus only when it has fallen to the page body. Review returns from any alternate view even when the URL already says `diff_editor`.
- `mint_file_view_session` re-checks, in order: user auth, membership, its own rate bucket, node existence, live `content.read` on that node (`access_control_db_authorize_membership` with the file node — restricted nodes answer only from scope-node grants), enabled installation, ready+passed version, declared view id, and content-type match. The session stores `fileNodeId`; `refresh_ui_session` re-loads the node and re-checks `content.read` on it, so a restriction applied mid-session stops the next refresh.
- Only the **mint** is split. File-view mints use their own `plugins_ui_file_view_session_mint` bucket (token bucket, 30/min, capacity 8), because a file view mints on every file switch and every details/view toggle, and browsing a few files in quick succession must not read as broken. Page mints stay on the stricter `plugins_ui_session_mint` bucket (12/min, capacity 2). Rotation is not split: `refresh_ui_session` charges `plugins_ui_session_mint` for both frame kinds — a plugin page and a file view — and it charges above the `session.fileNodeId` branch, so the frame kind cannot pick the bucket. That costs a file view nothing in practice, because browsing mints instead of refreshing: a new file or a selected view change tears the frame down and mints again, and a dead session never refreshes. A frame that stays open rotates rarely — shortly before the 30-minute expiry, and again after a `401`. A frame that slept past the expiry mints again instead of rotating: one page-mint charge, the same as the remount it replaces.
- Signed download URLs pin response headers at signing time: `public_api.ts` derives them from the stored content type through `files_get_signed_download_serving({ contentType, fileName })` (the name only fills the disposition file name) and passes `responseContentType` plus an RFC 5987 `responseContentDisposition` into the signed `GetObjectCommand` (vendored `r2` change). Only the literal media set serves `inline`; everything else — editable text, `svg`, `html`, unknown — downloads as an attachment. The stored type is client input at upload time, and that is safe here because the inline set holds only types a browser never runs as a page. Response-header overrides must be part of the signed command — appending `response-content-*` query params to an already-signed URL breaks the SigV4 signature.

# Plugin document store

A plugin keeps its structured data in `plugins_data` instead of adding tables to the core app schema, the same way installation configuration keeps plugin settings out of it. One document is one installation, one collection inside it, and one key inside that collection. The store lives in `packages/app/convex/plugins_data.ts`; the nine `/api/v1/plugin-data/*` routes that reach it are in `plugins_data_http.ts` and are documented in `../public-api/SKILL.md`. `list` takes an optional `keyStartExclusive`/`keyEndInclusive` key range beside `keyPrefix`, which is how a frame reads history older than a live window can hold. A cursor may be sent beside a range: the route binds each cursor to the exact range it was issued for and refuses one replayed with a different range, so the continuation rule is in `../public-api/SKILL.md`.

A personal API key must send `installationId` to these routes. A member finds it on the plugin's detail page, in the "Installation ID" row under the header, with a Copy button. Every member who can open that page sees the row while the plugin is installed in the workspace, not only plugin managers. The value element carries `data-installation-id` for browser checks.

Consent gates it in both directions. `plugin.data.read` is required to read and `plugin.data.write` to write, and every call rechecks the accepted capabilities inside its own transaction, so an upgrade to a version that stops declaring one revokes access immediately — `install_version` is the only writer of `acceptedCapabilities`, and it always writes the installed version's own set. The same recheck also reads `installation.status`. Registry hard delete writes `disabled` before its first drain, so every store door closes while cleanup continues. A version that declares `plugin.data.write` must also declare `plugin.data.read`: a plugin that can only write would store documents it can never read back.

Read "page" in this section as "page or file view": `db_authorize_page_read` and `db_authorize_page_write` load the session doc by id and never read its `fileNodeId`, so a file view reaches these doors exactly as a page does. A plugin page reads and never writes. Three separate things enforce that: the write routes leave `plugin_ui` out of their allowlists, a page token never carries the write scope, and `refuse_page_principal` refuses the kind inside the mutation itself. Only the third one survives a caller that reaches the mutation directly or one wrong edit to an allowlist. A page session can belong to an anonymous identity, and a page is the first thing a scripting bug in a plugin reaches, so a write door there would turn one such bug into stored data that plugin backends later act on with their own secrets.

**Every document outside a private scope is visible to every member of the workspace.** A page read is authorised workspace-wide, so `ownership: "owned"` decides who may _write_ a document and nothing about who may _read_ it. A plugin that keeps per-member state in the public half of a collection — read cursors, drafts, per-person settings — keeps it where any member of that workspace can read it through the plugin's own frame. Do not put anything there that one member must be able to hide from another. **Private scopes are the door for that**, and they are the only one.

## Private scopes

A scope makes part of the store private: a private channel, a direct message, or anything else only some members may read. One scope covers one key prefix across the collections it names, with one `plugins_data_scopes` row per collection, all sharing the scope id. `plugins_data.user_manage_scope` owns the whole lifecycle — create, atomic create with its first document, add or change a principal, remove one, delete — `watch_scope_principals` reads the active workspace members in it, and `watch_my_scopes` lists the scopes this member is in.

- **The binding lives on the server, and no caller ever supplies a scope id on a write.** Every write door resolves the key's scope itself, by reading scope prefixes downwards from the key and testing the first one, so a new write path cannot quietly put a public document inside a private range. Live scopes and released fences may not overlap, which is what makes that one indexed read enough.
- **A scope's key range must be unused when it is created.** A document written before the scope existed would carry no scope id and would stay readable by the whole workspace inside a range that now calls itself private. A live service reservation also owns its promised key, and a revision tombstone owns its key through the retry horizon, so creation checks the full prefix range in all three tables. Those indexed reads also make a concurrent reservation and scope create conflict and retry.
- **Scope ids and released key ranges are never reused during one installation lifetime.** Creation writes one durable identity marker whose collection and prefix are both empty. Deletion keeps that marker and writes one real `plugins_data_released_scope_ranges` fence per collection before it removes the live rows and grants, even when the scope stored no document. Scope creation refuses parent and child overlap with those real fences. Every write door checks both live scopes and released ranges. A stale frame therefore cannot turn old private data public or add a new public document under the released prefix. A broad prefix can reserve a broad namespace for the rest of that installation; this is the safe result under the current arbitrary-prefix API. Installation and workspace drains remove markers and fences only after the stored documents are gone.
- **Name every collection in the one create call.** A private channel keeps its name, its messages, its replies and its reactions in four collections, all under the channel key. Creating the scope one collection at a time leaves the others readable in between, and it would cost the member one scope against their cap per collection instead of one per channel.
- **Use `user_manage_scope` with `action.kind: "create_with_document"` when the first document makes the private area visible.** It creates every scope row, the creator's `manage` grants, all invited user grants, and one shared document in one `user_manage_scope` transaction. A new setup charges the page-write bucket once, not once per invite. An exact retry returns the stored success without a second charge. Before any row is written, the server checks the full document/reservation/tombstone range, the first document, every active workspace member, both scope caps, and document capacity. A refusal leaves no scope, grant, document, or usage behind. The creator is implicit and must not appear in `principals`; the document's collection must be named by the scope and its key must start with the new prefix. The first document must also pass `userWritableCollections`; other scope collections need not be member-writable. An empty list still allows scope-only creation and membership changes. An exact retry returns success only while the stored scope, principal set, and first document still match the original request. If a principal left or any setup differs, the retry returns `conflict` and does not restore them.
- **Every read door excludes a scope the caller has not proved**: `watch_documents`, `watch_recent`, `watch_changes`, `read_document`, `list_documents`, and the `/api/v1/plugin-data/list` route over them. A read with no key range returns only unscoped documents — an equality on `scopeId` of `undefined`, which is an ordinary indexed equality and not a scan. A scoped read that the caller may not see answers absent (`null`, or an empty page), never denied, so the refusal itself says nothing about what is there.
- **Lifecycle changes hide unreadable scope ids and ranges too.** A non-create change answers `Not found` for an unreadable live scope, a released scope, and an id that never existed. An exact create retry returns success only after the caller proves current read access to that scope. An unreadable live id and a released id both return the same `conflict` answer before the host compares the private range, principals, or first document. A new scope that overlaps either an unreadable live range or a released range gets the same `This key range is unavailable` answer. A caller who can read the overlapping live scope may get the more useful live-overlap message. Since SDK 0.13.0 a page calls `user_manage_scope` itself through `client.convex.mutation`, so these answers arrive unchanged, and a rejected call (a transport or runtime failure) is the uncertain outcome the page must not read as a refusal. `watch_scope_principals` answers `principals | null` raw; a page keeps an exact `null` (unreadable or absent) apart from a rejected or malformed read, which is a broken query to retry.
- **Membership revisions order lifecycle races.** The required `plugins_data_scopes.updatedAt` is also the scope's membership revision. Creation starts it. Every successful member or level change sets every live row of that scope to a value strictly greater than its old value, even when `Date.now()` did not move. Scheduled cleanup after a departing user's direct grant advances each surviving scope once. The audit migration advances a scope only when it repairs a missing manager, so checking a healthy scope does not change its revision. An exact create replay returns the stored value without changing it. Every successful lifecycle result includes `membershipRevision`, including a deletion result after the rows are gone. `watch_my_scopes` returns the maximum row value as the same field. A page must compare these values when a successful Leave reply races a later re-add: an absent scope proves the Leave, a present scope with a greater revision proves the re-add, and a present scope at the same or an older revision is still a stale watch value.
- **Scoped append activity is durable and separate from membership.** Each live collection row keeps `lastAppend: { at, key, createdByUserId } | null` plus an `appendSequence`. Only a new accepted `user_append_document` inside that live scope updates them, in the same transaction as the document. The sequence increases for every such append, even when its same-millisecond key is below the prior marker. The append key's server timestamp is `at`; later time wins, and a lexically greater key wins an equal-time tie. Replays, refusals, and every put or remove door leave both values alone. `watch_my_scopes` returns sorted `{ collection, at, createdByUserId, sequence }` rows in `appendActivity`, without the key. This patch never changes the scope row's `updatedAt`, so `membershipRevision` still means membership only.
- **A member finds their own scopes through `watch_my_scopes`, and nothing else can.** The plugin mints the scope id, and from then on it lives only inside the key range it hides, so the rangeless read above cannot reach it. Without this door a member creates a private channel and it disappears from their own list. The frame reads this first, then opens one ranged read per scope beside its public one. Listing follows the grant, not the workspace: the organization owner may _read_ every scope, but only the scopes they were added to are _listed_, so an owner who is in nothing gets an empty list. It is a live query, because being added to a private range has to show up without a reload.
- **Grants only, never roles.** A `plugin_scope` permission check is answered by the grant alone; a workspace role, however senior, gives nothing inside a scope. See `../access-control/SKILL.md`.
- **The organization owner reads every scope**, before any grant is consulted, and no revocation reaches that. A plugin whose UI says "private" must say this too, or the feature is a disclosure rather than a bug.
- **Caps: 50 people per scope, 50 scopes per member, and 1,000 scope ids per installation lifetime.** These caps keep scope management, each member's share, and durable lifecycle state bounded. One id has one marker plus at most 16 real collection fences, so one installation can keep at most 17,000 lifecycle rows. Create number 1,001 returns `storage_full`. Uninstalling and reinstalling starts a new installation and resets this lifetime cap. The last active principal's leave deletes the live scope but keeps its id and range reserved. A page that creates scopes must therefore give members a Leave action; managers may also offer Delete.
- **The lifetime cap counts on identity markers that a one-time backfill wrote.** Scope ids that predate released-range fences were marked by `run_backfill_plugin_scope_identity_markers` in 2026-08: it recovered orphan Chitchat documents as identity markers plus per-collection fences, then marked live and released-only ids. The backfill ran to completion on this deployment, its audits reported zero candidates, and the runner and its migrations were then deleted. Since then, scope creation writes the identity marker itself, so no new unmarked id can exist.
- **Bind destructive dialogs without exposing the member count.** Leave, remove, and delete may send `expectedPrincipalCount` from the dialog they showed. `watch_scope_principals` omits inactive or deleted members whose grants are waiting for cleanup, and the mutation compares that same active-principal set. The server first proves direct self-membership for Leave or `manage` authority for the other actions, then compares the count before any write. Checking the count first would let an unrelated workspace member probe how many people are in a private scope.

## Member writes through the page (user-write door)

Member-initiated writes bypass none of that: the page never writes with its own UI token. Since SDK 0.9.0 the page's own ConvexClient calls the `user_*` public mutations in `plugins_data.ts` directly, authenticated by the plugin-session JWT the host delivered with the session (an older SDK exchanges its `plu_` token for the same JWT). That JWT identifies a person with less authority: only the plugin doors resolve it, so a page identity can never reach the rest of the app's API, and the bearer-token ban above stays intact.

- The manifest may scope the door with `userWritableCollections`. An absent field means every collection stays user-writable (the Data Probe's behavior); when present, a member-identity write (a frame write or a `user_api_key` write) to a collection NOT in the list is refused with `This collection is not user-writable`. The plugin's machine writers (`plugin_run`, `plugin_service`) are never restricted by the list — it exists exactly so a backend can own some collections alone: Chitchat 0.6.0 declares `["channels", "cursors"]`, making messages, replies, and reactions backend-only. Known gap, accepted on purpose: `channels` stays user-writable because private-channel creation writes the channel document from the page through `user_manage_scope` (`create_with_document`), so a member can also write public channel docs directly through the door — the backend's channel-manage endpoint is the normal path, not an enforced one. Reads, private scopes, ownership, and CAS are untouched. Declared names must be valid collection names, at most 16, and the field requires `plugin.data.user-write`.
- The doors take no scope args: `db_authorize_page_write` / `db_authorize_page_read` derive everything from the session doc the JWT's subject names, mirroring `resolve_principal`'s liveness chain. Every call rechecks in its own transaction: session existence and expiry (the session doc is the kill switch — revoke, expiry, uninstall, upgrade, and account deletion all end access on the next call, whatever the JWT's remaining lifetime), enabled same-version same-tenant installation, the page's original personal pair and membership lifetime, live user and active membership, workspace `content.write`, the both-sides `plugin.data.user-write` capability gate, and the `plugins_data_page_user_write` token bucket (30/min, capacity 10, keyed `user:installation` so one busy plugin cannot drain the member's budget in every other installed plugin). A missing or stale pair refuses before any data or retry read. Account recovery needs a fresh page.
- Five operations. `user_append_document` stores at `<keyPrefix><inverted 13-digit ms>:<4 random>` so ascending key order is newest-first and chronology is server-stamped; the doc is `owned`. Replaying the same `clientRequestId` (scoped per creator by the `by_installation_collection_createdBy_requestId` index) answers the exact first append result when the request fingerprint matches and refuses `conflict` when it differs. Later edits do not change that answer. A physical delete moves the first answer into `plugins_data_append_replay_receipts` for 24 hours, so a lost-response retry cannot recreate content another page deleted. `user_put_document`/`user_remove_document` take a caller key: the target decides — a `shared` doc takes any member's write, an `owned` doc only its creator's. `user_put_owned_document`/`user_remove_owned_document` append `:<actorUserId>` to the caller key server-side, so identity in keys can never be forged (per-user toggles: reactions, votes, RSVPs).
- `ownership` is enforced in the storage layer, not just the door: every interactive writer (`user_api_key`, `plugin_run`, `plugin_service`) is refused on an `owned` doc whose `createdBy` is not the acting user, with `This document belongs to another writer`. The field is required; the service and API writers stamp `shared` on the docs they create. A replayed append answers its stored key before the rate bucket is charged, so a retry of a delivered write never reports as failed.
- Compare-and-set: `user_put_document`, `user_remove_document`, `user_put_owned_document`, and `user_remove_owned_document` take an optional `expectedRevision` through the shared guard `refuse_revision_mismatch`. Absent means optimistic; `0` means "no document exists" (the first stored revision is 1), so a put with `expectedRevision: 0` is create-only. One narrow recovery applies to `putOwned`: a create-only call replaces a normal shared document squatting the server-composed key with a fresh owned document at revision 1. A versioned producer document or another member's owned document still refuses. A mismatch refuses `{ name: "conflict", message: "This document changed since it was read" }` and deliberately carries no current revision — the door never proved the caller may read, so the fresh revision must come from a read surface. Removing an absent doc with `0` or no expectation keeps the idempotent `deleted: false`; expecting a live revision of a gone doc is a conflict. Delete-then-recreate restarts at revision 1, so a revision orders writes within one document lifetime, not across them (accepted ABA). Ownership is checked before the revision, except for that shared-squat recovery, so a conflict answer never reveals whether another writer's owned doc changed underneath. `user_append_document` has no `expectedRevision` — its args validator rejects the field, because an append never targets an existing revision. Conflict probing costs the same 30/min user-write bucket every door call pays.
- Read side for pages: `watch_documents` (public query; session-derived auth INSIDE the query — reading the session, installation, and membership docs there is what re-runs every live subscription to null on revocation; ascending key order, `limit` <= 100, optional `keyPrefix` plus optional `keyStartExclusive`/`keyEndInclusive` interval bounds whose intersection may be empty; reads one past the limit so the answer is `{ docs, truncated }`; malformed input answers the same bare null a denial gets; never reads the usage doc), `watch_recent` (the same query shell in creation-time order instead of key order, for a cross-key feed: one collection, `limit` <= 100, `order: "asc" | "desc"` defaulting to ascending, and each direction owns its fencepost — `since` belongs to `asc` (catch-up after a cut) and `before` to `desc` (paging a feed backwards), both strict bounds compared on `createdAt`, and naming the fencepost of the other direction is malformed input, so it answers the same bare null a denial gets; an optional `scopeId` narrows the feed to one private scope the caller has proved, otherwise only unscoped documents; tombstoned values still arrive like any watch, and the answer is the same `{ docs, truncated }` shape), `watch_changes` (the same query shell in **update** order, for an invalidation feed: one collection, `limit` <= 100, inclusive `updatedSince` on `updatedAt` (gte: a change whose `updatedAt` equals the cursor must still be delivered), optional `scopeId` with the same proved-or-unscoped rule; an edit and a soft-delete both patch the row and bump `updatedAt`, so both surface here, and that is why `watch_recent` must not use this index — a typo-fix would jump to the top of a new-messages catch-up read; a physical delete leaves the table and cannot appear; never read the usage doc), `watch_documents_page` (since SDK 0.13.0: the key-ordered read of `watch_documents` minus `limit`, driven by Convex's own `paginationOpts` and answering a `PaginationResult`, so `usePaginatedQuery` can grow a live history page by page with `.paginate({ ...paginationOpts, maximumRowsRead: 100 })`. That `maximumRowsRead` is a split hint and never a cap on this door. On a normal page run the page is already bounded by `numItems` at 100 and the server stops scanning as soon as the page is full, so the row cap is never reached. An end cursor reaches the query in two ways. The hook sets one in the args when it splits a page: `usePaginatedQuery` gives each half a fixed `endCursor` (`splitQuery` is the only place the hook writes that field), and those halves keep it for life; `loadMore` and the initial page never set it. Convex sets one by itself on every re-run: each paginated run stores the end of its page in the query journal, the server saves that journal on the subscription (`crates/sync/src/state.rs`, "so any recomputations will be done with it present") and hands it back when the next run of that subscription sends no `endCursor` of its own (`async_syscall.rs`, `provider.prev_journal().end_cursor`). So only the very first run of a page has no end cursor, and every later run of a page the hook already holds is an end-cursor run. On a run that has an end cursor Convex ignores `numItems`, reads the whole interval, and turns the row cap off on purpose, because the whole interval has to come back for the answer to be correct (`enforce_limits` in the backend's `crates/database/src/query/index_range.rs`, and the only producer of `SplitRequired` is the pagination-limit error that guard disables). So any loaded page can return more than 100 documents once rows are written inside its range. What the value does on both runs is drop the soft limit to 75 rows, so a run that reads more than 75 rows comes back `SplitRecommended` and the hook splits it into two narrower live subscriptions, which is why a browser reading shows three paginated subscriptions after one "load older", not two. The door also names every option it passes to `.paginate` instead of spreading the caller's `paginationOpts`, because `maximumBytesRead: 0` makes the `.paginate` call itself throw `InvalidPaginationLimit` after the door's own checks have passed, and the door promises an empty final page for every bad input; it throws `Unauthenticated` only when there is no plugin identity at all, and every other refusal — session, installation, capability, scope, a `numItems` outside 1..100, any malformed input, an empty range — answers the empty final page `{ page: [], isDone: true, continueCursor: "" }`, never `null`, because the hook has no null branch and must keep rendering), `resolve_member_display` (workspace-member display names; non-members and deleted users resolve null) and `list_members` (the roster, see below). Public documents expose `createdBy`, `updatedBy`, `ownership`, `createdAt`, `revision`, `byteSize`, and `writeMode`.
- The SDK window manager (`data.watchWindow`, SDK 0.8.0 to 0.12.0) is gone since SDK 0.13.0. A page that needs a growing history uses Convex's own pagination: `usePaginatedQuery(client.api.plugins_data.watch_documents_page, { collection, keyPrefix }, { initialNumItems: 100 })` from `convex/react`. Every loaded page stays a live subscription, so an edit or delete on an old row still arrives, and the newest page grows with arrivals; `loadMore(n)` asks the server for the next page after the stored cursor. The door refuses nothing loudly: a refused or malformed read answers the empty final page, so the hook renders an empty list, and the page decides what that means from context (the current native Chitchat app uses its own access and query contracts).
- Resource model since SDK 0.13.0: none on the SDK side. The 16 subscription slots, the 6-interval window cap, the 100-subscription backstop, the death reasons (`invalid`, `capacity`, `denied`, `session_expired`, `unavailable`), and the client-side validation subset were all removed together with the wrappers. A page holds exactly the server subscriptions its hooks and `onUpdate` calls open, and the server enforces no per-frame cap. What a page can still tell apart: a query that answers `null` — the empty final page for `watch_documents_page` — versus a query that throws. Everything the doors refuse is the first case: uninstalled, revoked, an expired or deleted session document, no scope access, malformed input. Only a caller with no auth identity at all makes a door throw, so a throw means the JWT is missing, not that the session ended. `client.session.expiresAt()` is what tells a page its session simply ran out, and it works without asking the server. Convex re-runs a live query by itself when the session, installation, or scope rows change, so a page never restarts a read on its own.
- Writes and member resolution since SDK 0.13.0 are direct door calls: `client.convex.mutation(client.api.plugins_data.user_append_document, …)` and the other five `user_*` writes answer the door's own `Result` (`_nay.name` is `storage_full`, `conflict`, or `undefined` for a validation refusal; there is no `unavailable` name any more), `client.convex.query(client.api.plugins_data.resolve_member_display, { userIds })` answers `{ members } | null`, and `list_members` answers `{ refusal: "not_consented" } | { members, cursor } | null`. A rejected promise is a transport or runtime failure: the write may or may not have committed, so the page treats it as uncertain (a caller must retry the same request ID when checking an uncertain write).
- The host's theme reaches the frame over the bridge, because a plugin frame is a separate document and inherits none of the app's custom properties. `bonobo:init` carries an optional `theme`, and a nonce-checked `bonobo:theme` message follows every later switch. The init theme is the one read when the session was minted, and the host reads it again when the frame says ready, so a switch made while the frame was still loading is sent right after init instead of being dropped (the sender skips it when nothing changed). The payload is `{ mode: "light" | "dark", tokens }` where `tokens` holds the app's nine numbered colour scales under their real custom property names, `--` prefix included (`--color-base-1-01` … ; `base-1`, `base-2`, `base-alt-1`, `base-alt-2`, `fg`, `green`, `red` with 12 steps, `accent` and `accent-alt` with 10; 104 entries, since SDK 0.10.0). Nothing else is sent: the shadcn tokens are placeholders on their way out, and there is no second vocabulary of role names. The host keeps the list static in `PLUGIN_THEME_SCALES` (`plugins-ui-frame.tsx`) because computed styles cannot be enumerated, and the page route test parses `app.css` and fails when the list drifts from the declared scales. `mode` is read from the lightness of `--color-base-1-01`, not from the root class. The `.dark` block in `app.css` swaps every scale, so the two agree today, and reading the colour keeps the frame right if they ever drift apart. **The SDK applies the theme to the frame document itself**: on init and on every `bonobo:theme` it writes each token onto `document.documentElement.style` and toggles the app's own `light` / `dark` root class, so a plugin stylesheet uses `var(--color-base-1-03)` and `.dark &` exactly as the app does with no plugin code in between. `client.theme.current()` (`null` when the host sent none) and `client.theme.subscribe(cb)` remain for what CSS cannot do; `subscribe` fires after the SDK has painted and never replays the current theme. A malformed message is dropped whole rather than partly applied, so a page never paints one wrong colour.

Since SDK 0.13.0 there is no client-side cap of any kind: the SDK hands the frame its `ConvexReactClient` and typed door references, and the frame opens what it opens. The server enforces no per-frame subscription count, so nothing above is a security boundary. The limits below are the opposite — enforced in the mutations and queries themselves, so they hold whichever door the write came through.

| Limit                            | Value                           |
| -------------------------------- | ------------------------------- |
| Value bytes (canonical JSON)     | 16 KiB                          |
| Collection name and key length   | 128                             |
| Key prefix length (append/watch) | 109                             |
| Collections per installation     | 16                              |
| Stored + reserved bytes          | 16 MiB                          |
| Document slots per installation  | plan: Free 10,000, paid 100,000 |
| Documents per batch write        | 50                              |
| List page size                   | 100                             |
| Reservation TTL                  | 8 days                          |
| Retry horizon                    | 24 hours                        |

The document-slot ceiling is **plan-driven**. `PLAN_MAX_DOCUMENT_SLOTS` in `plugins_data.ts` maps the synced Polar product name to a ceiling (`Free` keeps 10,000; both paid plans get ten times that), and every write flow resolves it fresh through `db_resolve_document_slot_cap` before its capacity check. The ceiling always follows the organization owner's plan, never the acting member's: one installation gets one ceiling for every member, and a member's own plan cannot raise it. Every door resolves it the same way, including the expiry pass, which has no actor. Unknown billing state — no snapshot, no product, or an unknown product name — reads as `Free`, like every other billing gate. Nothing about the ceiling is stored anywhere, so a downgrade needs no migration: existing data stays readable, in-place updates cost no slot so they still work, deletes free slots, and only _new_ documents refuse with the same `storage_full` name, now naming the smaller number. An upgrade raises the ceiling on the next write. The 80% warning threshold follows the same resolved ceiling. The cap is a temporary rail: the product plan is to remove it entirely and bill per write instead — read the planned-removal entry in `../billing-system/SKILL.md` under "TODO / known gaps" before investing more in the cap.

Stored bytes are **not billed**. Writes do not emit a billing event either. The 16 MiB byte ceiling and the plan-driven slot cap are the only protection against a buggy or hostile plugin filling the database.

The key-prefix budget is `plugins_data_MAX_KEY_PREFIX_LENGTH` = 128 − 19: an append completes the prefix with `<inverted 13-digit ms>:<rand4>` (18 characters) plus one spare. The same 109-character limit bounds watch/window `keyPrefix`, so a key longer than 108 characters cannot have prefix-addressable children — plan hierarchical key schemes around that.

Byte size and idempotency hashes both use `canonical_json`, which sorts object keys at every depth. Convex does not promise a field order, so a size computed from `JSON.stringify` would drift between reads of the same value. Arrays keep their order because their order is data.

One accounting doc per installation (`plugins_data_usage`) carries `usedBytes`, `reservedBytes`, `usedDocuments`, `reservedDocuments`, `tombstoneDocuments`, and `collectionNames`. Neither ceiling can be answered by counting rows at write time, so the owning mutation maintains these counters in the same transaction as the document it changes. That makes it a hot doc: concurrent writes to one installation can lose an optimistic-concurrency race and retry. Value bytes, live reservations, revision tombstones, and deleted-append replay receipts all consume slots — the byte ceiling alone would not stop a plugin from writing ten million empty documents. Deleting an append moves its installation slot from `usedDocuments` to `tombstoneDocuments`; expiry returns it.

Beside it, one row per member who has written through a frame (`plugins_data_member_usage`, keyed by installation and `userId`) carries `usedBytes`, `usedDocuments`, and `collectionNames`. It exists so one member cannot spend the whole installation: a frame write is refused at 1.6 MiB, 3,000 slots, or 8 collections for that member alone. **Every one of those three refusals carries `name: "storage_full"`, the same name the installation ceiling uses**, and only the message tells them apart — a page that wants to say "you" rather than "this plugin" has to read the text. The two ceilings also differ in who they stop: a member at the _slot_ share can no longer patch **any** shared document in the installation, so channel renames and archives stop working for them, not only their own new writes. Only frame writes count against a member. A `user_api_key`, `plugin_run`, or `plugin_service` write stores `chargedTo: null` and skips the member ceiling entirely, and its size lands in the document's `machineBytes`, which is excluded from every member's own bytes. On a machine _patch_ of a member's document `chargedTo` is left alone — writing `null` there would discharge the owner, and their `usedBytes` would never be credited back when the row is deleted. Every charged document also stores `chargedToMemberUsageId`, the exact counter generation that owns it. Credits and backend size changes target only that row. If organization removal already deleted it, they do nothing; they never redirect into a row created after the same user rejoins. A rejoined member's own next write to an old document is a takeover into the new generation. A deleted append credits its bytes now but keeps its member slot until the replay receipt expires. The receipt stores the same exact row id, so expiry cannot debit a newer generation. The row is a counter, not an entitlement: `remove_user_from_organization` and `db_drain_user_finalization_batch` delete it (see `../data-deletion/SKILL.md`), and a later credit naming an absent member is a no-op. The rows are write-only in phase 1: nothing shows a member their own usage against the share their refusal names. The only reader is the operator's `preview_hard_delete_registered_plugin`, which reports `pluginDataMemberUsage` — a count of rows, never a per-user breakdown — because those rows carry user ids and an operator must see that before an irreversible delete. The count stops at 100 per installation; `pluginDataMemberUsageTruncated` says when it means `100+`.

`chargedTo` and `chargedToMemberUsageId` are set together or not at all, so both stay optional: a document charged to nobody has neither. A departed member's documents keep a stale id after their row is pruned, on purpose.

`plugins.get_installation_storage_usage` is the manager-facing counterpart for the installation-wide counters (`usedBytes`, `documents`, `liveReservations`, `tombstones`, `collectionNames`). It takes `workspace.plugins.manage` through `db_authorize_plugin_management` and returns `null` on any refusal. It compares the _installation's_ own tenant against the membership's, not the tenant the caller passed: the counting helper resolves the accounting doc by installation id alone, so an installation from another workspace would otherwise answer with that workspace's byte totals. Before it there was no manager-reachable surface for these counters at all, and the store has no eviction and no repair short of uninstalling.

## The workspace roster (`workspace.members.read`)

`list_members` answers one page of the workspace roster to a plugin frame, for a member picker or a mention list. A row is `{ userId, displayName }` and nothing else; `displayName` is null for a member with no profile name. **The door must never answer an email.** The obvious app-side helper, `users_anagraphics.get_workspace_member_anagraphic`, returns the whole anagraphic document, which carries the member's email — and a frame may post whatever it reads to the origins in the version's `uiOutboundOrigins`. Paging rides the membership index, so the order follows the user id and carries no meaning; the caller sorts what it shows. `limit` is 1 to 100.

It is its own capability, and it does **not** ride on `plugin.data.read`. Resolving names for ids a plugin already stored (`resolve_member_display`, 50 ids per call) enumerates nobody; reading the list is a different consent, and a plugin that stores nothing and only shows a member picker must not have to ask for access to a document store it never writes to. The door checks both halves on every call, like every other: the installed version declares the capability and the installation accepted it.

Two consequences worth knowing before adding it to a manifest:

- **Every installed plugin that adds it forces a re-accept.** Consent is exact-match and an upgrade rewrites `acceptedCapabilities`, so the roster stays shut until an admin accepts the new list. A frame calling it in the meantime hears `{ refusal: "not_consented" }` — a distinct answer, never an empty roster, because a page that received an empty list would tell the member this workspace has nobody in it and the admin would never learn there is a consent waiting. Every dead-frame refusal (uninstalled, revoked, session gone) stays the ordinary opaque `null`.
- **An anonymous identity can read the roster.** `mint_page_session` resolves its caller with `server_convex_get_user_fallback_to_anonymous`, so a page session can exist with no Clerk account behind it, and such a member is a normal member for every check the door makes. This is deliberate: one rule for every invited member. It does mean an anonymous visitor invited into a workspace can enumerate the full member list, where `resolve_member_display` only ever turned ids they had already seen into names.

## Ordered writes for external producers

An external service that owns a stream of updates uses the versioned pair instead of the interactive routes:

- `write_versioned_document` binds the key to the writing `plugin_service` principal for good. Every other writer, including the plugin's own page, is refused with `This document is written by a service and cannot be changed here`; a different service producer gets `This document belongs to another writer`. The fence also covers the window after a terminal `delete-versioned`, when the tombstone is the only thing left holding the key. Revision n is accepted only when the stored revision is n - 1, so a replayed request is recognized instead of applied twice.
- `delete_versioned_document` may skip ahead to any higher revision, because a terminal delete supersedes entries the producer has not sent yet. It leaves a `plugins_data_revision_tombstones` row that refuses every later write until its retry horizon. Deleting a stored value is never refused for capacity: it frees the value's bytes and its tombstone takes the slot the value just gave back, or a full store could never be emptied. Deleting a key that was never stored is checked, because that tombstone gives nothing back and would otherwise let a producer fill the store with tombstones alone. A live reservation already holds that slot, so the tombstone converts it instead of charging a second one. A released retry records whether it still owns a `tombstoneDocuments` slot. Only a never-stored retry with that marker can supply the delete's slot; a converted reservation cannot.
- `reserve_document` holds capacity for one exact key before an external side effect happens, so a full store cannot refuse the write afterwards. It answers `reservationId`, `remainingBytes` and `expiresAt`. The id is for the producer's own records: `release_reservation` finds the row by `idempotencyKey` plus the same collection and key, and never takes the id. The idempotency key is validated exactly like a collection name or a document key — not empty, at most 128 characters, no surrounding whitespace, no control characters — because it is the lookup key of the replay index, and a padded copy would quietly become a second reservation for the same document.
- A replay under the same idempotency key answers with what the reservation holds **now**, not with the first answer it gave. An ordered write spends part of a live reservation, so a first answer kept on the row would promise bytes the producer already spent. The reservation stores no reserve result at all for that reason. Only a release freezes anything, in `releaseResult`, so a replayed release answers the same thing twice. A replayed reserve reads `remainingBytes` and `expiresAt` straight off the live row. Once the reservation is released the replay is refused as a conflict (`This reservation was already released`), because the producer would otherwise learn the same thing only after doing the outside work the reservation was meant to protect. A _different_ request under that key is refused too (`This idempotency key was already used for a different reservation`). A fresh idempotency key clears only the prior key's replay refusal. It does not cancel a live reservation or a durable document or tombstone fence on the same target key. A fresh request for that same live target therefore answers `This document already has a live reservation` until a release or the expiry cron ends it; a fresh request for a different target is not blocked by the old target's reservation.
- An expired reservation still fences and still costs until the cron reaches it. `db_get_live_reservation` asks the index for `state === "live"` and does not compare `expiresAt`, so between the expiry and the next hourly pass the key cannot be reserved again and its bytes stay in `reservedBytes`. `expiresAt` is what makes the cron pick the row up, not what ends the hold.
- Storing or growing the value moves bytes out of the reservation and into `usedBytes`; shrinking gives them back. `release_reservation` returns the rest and keeps the doc as a retry record, whose 24-hour horizon starts at the release. A released retry also stores `holdsUsageTombstoneSlot`: `true` when a never-stored release moved its reserved slot into `tombstoneDocuments`, and `false` after a write already converted that slot or a terminal delete consumed it. Expiry returns a slot only when that marker is true; checking the current document is not enough because a fresh reservation may write the same key before the old retry expires. The live-reservation lookup uses `by_installation_state_collection_key`, with `state` ahead of the collection, so it asks the index for the live doc. One key collects a retry record per reserve, and a lookup that read the key's docs and filtered afterwards would stop before the live one and hand out a second reservation for the same document.
- All three release paths — the release route, the terminal `delete_versioned_document` (which ends the work the reservation was held for, so it gives the bytes back instead of waiting for the cron), and the hourly expiry cron — go through the one `db_release_reservation` helper, and the helper is what drops the collection name when the release empties that collection. A caller that patched the accounting doc itself would leave the name behind, and a collection name is a slot out of sixteen, so the installation would slowly lose collections it no longer stores anything in. The helper asks after its own patch has landed, so the reservation it is releasing is not counted as one of the live documents keeping the collection alive.

The producer identity is `principalKey`, which survives token rotation, so a renewed grant keeps writing the same keys.

## Deletion and expiry

`plugins_data_db_drain_batch(ctx, {organizationId, workspaceId, installationId, batchSize})` deletes one bounded batch across the installation-owned tables. An installation-scoped pass starts with `plugins_ui_sessions`, because public uninstall deletes the installation first and uses that deletion as the immediate revocation. Reservations, append replay receipts, revision tombstones, documents, service grants, file access bindings, `plugin_scope` grants, live scope rows, scope lifecycle markers and released-range fences, member usage, and the accounting doc follow. A workspace purge sets `organizations_workspaces.pluginDataPurgeStartedAt` before its first bounded content step, then disables enabled installations through `by_organization_workspace_status_pluginName` before plugin-owned rows drain. `install_version` checks the fence before both insert and re-enable. The central plugin UI, store, service, and runtime gates require the workspace doc to exist without the fence; enabled status is the later second guard. Both guards stay until the later UI-session and installation deletion passes, so a stale writer cannot turn a removed private range into a public document. A data-only reset clears the fence only after it finishes; workspace deletion removes it with the workspace doc, and the missing doc itself closes those gates. Organization deletion keeps workspace docs during retention, so its phase-one mutation fences each one. Service upload targets and attempt receipts stay outside the plugin-data drain because uploaded files belong to the workspace, not the plugin. The accounting doc goes last so it is never the survivor. The drain never writes `files_nodes`: files a plugin created belong to the workspace and stay, and the mirrored `file` grants on them stay too, because those frozen files outlive the plugin (only the binding rows drain). A `null` installation id drains a whole workspace. The later file-content purge separately drains service attempt receipts, destinations, and targets before removing upload quotas. Callers must keep calling until `done`.

Three paths use it. `uninstall_version` deletes the installation doc in its own transaction and therefore schedules `drain_uninstalled_installation` with the scope it already holds — the drain cannot look the tenant up afterwards. `db_purge_organization_workspace_content_batch` quiesces the workspace installations, runs a workspace-scoped pass, then removes sessions and installations; this also covers organization deletion and admin data reset. `hard_delete_plugin_from_registry` runs a per-installation pass before deleting the installation doc.

`preview_hard_delete_registered_plugin` reports the four document counts from the accounting doc rather than by counting docs: one installation may hold up to its plan's document-slot ceiling (10,000 on Free, 100,000 paid) inside a 16 MiB byte ceiling, and reading them all to learn how many there are would exceed what one Convex query may read. So its `pluginDataTombstones` covers released reservation records and delete tombstones together, because one counter pays for both of their slots. Member usage, service grants, file access bindings, live scope rows, `plugin_scope` grants, and scope lifecycle rows have no accounting counters; each of those reads is bounded and its count means `100+` past the cap. `releasedScopeRangeRows` counts both identity markers and real range fences. `plugins_data_db_count_installation_docs` bounds every read and returns a count plus a truncation flag. A truncated installation makes the whole plugin total a lower bound. Read every flag with its count; a count alone cannot say whether it is exact. The registry-wide caller also passes its shared child-row budget into this helper so many bounded installations cannot add up to an unbounded transaction.

The hourly `cleanup expired plugin data` cron runs `cleanup_expired_plugin_data`, which releases live reservations past `expiresAt`, deletes released retry records past `retryHorizonExpiresAt`, deletes revision tombstones and deleted-append receipts past `expiresAt`, and deletes expired `plugin_service_grants`. A released retry returns a tombstone slot only when its own marker says it held one. A converted-release retry never took a usage tombstone, so deleting it must not give a slot back while the value or revision tombstone still fences the ceiling. An append receipt always returns its installation tombstone slot; it also returns the member slot only when the exact stored `memberUsageId` still exists. It is hourly rather than daily like its plugin siblings because a retry record becomes deletable only 24 hours after its release or delete, so a daily pass would routinely miss rows that just became eligible and hold their slots for another full day. The reservation index is `by_state_expiresAt` with `state` first, so a workspace holding many released retry records cannot fill every batch with rows that need nothing.

# Plugins write their own workspace files

Plugins write workspace files through host file APIs. The old store-to-file engine was removed in
the 2026-08 migration. Invoke plugins may use `/api/v1/files/plugin-folders/ensure`, `/api/v1/files/write`,
`/api/v1/files/plugin-archive`, and `/api/v1/files/plugin-access/set`. Registered sealed services use
the same doors with optional writer conditions and their current service secret. General writer
inspection and generation advance also live under `/api/v1/files/`. See
[public API](../public-api/SKILL.md#plugin-file-doors) for their contracts and limits.

Chitchat persists a fresh dataset root, exact folder IDs, file IDs, revisions, and writer generations
in its own database. Its Markdown copies keep the existing inner layout and 100,000-byte part limit.
Old Files content is left alone. Repeated setup does not adopt a moved or replaced folder, restore
labels, or restore removed grants. Chitchat writes transcripts for public channels only. A writer's
folder is a regular folder with its parent's access. Every writer needs its original
personal pair and applied Edit there through **My file permissions**. A missing or
null pair gives no live access. Setting Read-only creates no access grant.
Reconnection never restores removed consent.

Both invoke and conditional service writes pin `expectedParentNodeId`. Their final publication checks
the exact active parent. A missing, moved, trashed, or replaced pinned parent refuses the write.
Conditional writes also check saved root/folder IDs, labels, writer generation, current
authority, file policies, and content revisions. Its receipt commits with the file change.

A plugin write in place keeps the file's public link ("Anyone with the link can view"). A text update
or fill keeps the node, so the link and its token stay, and the page shows the new committed text.
A write that moves the old file to Trash and creates a new node ends the old link, and the new node has no
link. A plugin move to Trash or delete ends the link too. A plugin write never makes an image or video
public. An image it adds shows on the page only when a person made that image public (its public
flag, see `../files-rich-text-embeds/SKILL.md`). A plugin cannot turn that on: the API scope
`files:publish` is for a person's own key only.

These file updates are one-way. Chitchat's native database is the source of chat. A message and its
transcript job commit together; a later Files refusal does not undo the message. Transcript status
is read separately from the send receipt. Ordinary sync preserves unrelated manual text and stops
on an ambiguous changed block. Explicit rebuild uses a fixed source boundary and replaces manual
edits only after confirmation. It processes existing history in bounded steps, without the old
tail-only repair cap. New sends remain unavailable offline; uncertain sends retain their exact IDs.

Historical dev evidence: Chitchat 0.6.0 used the invoke backend and document store. It was installed
on 2026-08-31 (version `hn7kbydkvgax91wxvp3bn1hnc58dg1z4`, source
`4e268aeac9ff7b56a40d338fd2112bb465defaca`), and transcript writes were verified on 2026-09-01.
Council's registration and exchange were verified on 2026-09-01; its full `meeting.md` write had only
unit coverage in that check. These are dated observations, not current deployment claims. See the
release history and the browser guide for their evidence.

Council replaces the full `meeting.md` on a later source revision. Files edits never change D1.
A caught-up note is not polled for edits or missing content; it needs another source revision.
A refused note write leaves the note behind. Restoring the label or unlocking the file lets the
sweep write that same revision again while the destination grant remains live. These behavior
checks need no new Worker deployment by themselves.

# Service grant exchange

External plugin backends use public service-grant and Files APIs. See
`../public-api/SKILL.md#plugin-file-doors` for writers and exact receipts. Ordinary service writes
keep their existing limits.

Identity and roster access use `/api/v1/plugins/identity/exchange`, `members/list`, and `access/changes`.
The installation owns the service connection. A valid page exchange binds its exact registration,
version, and account. It validates the page's original personal pair before writing
lifetime or connection facts. A service secret alone cannot create or refresh that
authority. The general access ledger and membership lifetime facts belong to Bonobo
Senate; product membership remains native.

## Access change notices (`workspace.access.changed`)

A plugin service learns about access changes from a signed push, not from a timer. The notice only
says "this installation has changes up to revision R". The service then pulls them through
`access/changes`. So the notice holds no member data, and the pull stays the one source of truth.

- **Manifest.** `{ "type": "workspace.access.changed" }` and `serviceEventsUrl` require each other.
  The event needs `plugin.service.connect` and `workspace.members.read`, has no content types or
  filters, and may appear once. The URL follows `plugins_validate_mcp_server_url` (label
  `serviceEventsUrl`), has no query (not even an empty `?`), and is at most 512 characters. The
  manifest stores it normalized. The event goes to the plugin's own server, never to the runner, so
  install creates no event handler, run, or Activity for it.
- **Consent.** The install screen and the consent dialog both say "Bonobo Senate will notify
  <origin> when workspace access changes. The notice holds no member data." The upgrade dialog marks
  a new origin as new. In a custom organization, the plugin entry's `serviceEventsOrigins` is part of
  the owner's ceiling, so a version with a new origin needs the owner's approval. An origin the
  entry already approves as an outbound or UI origin is enough, because a notice sends less than those.
- **Receivers.** `plugins_service_event_receivers` holds one doc per installation whose version
  declares the URL. Install and upgrade call `plugins_service_events_db_sync_receiver`; a version
  without the URL deletes the doc. A new doc starts at the feed head, because older changes come from
  the service's first snapshot. An upgrade or an enable wakes a paused doc at once. Uninstall does not delete it:
  the `revoked` feed doc raises it one last time (`finalRevision`), and the doc deletes itself after
  that notice, or after 3 days of failed tries. Only `revoked` is final. While the installation is
  disabled, dispatch raises the doc only for installation-scope feed docs (the disable and the enable)
  and for `revoked`, so a later uninstall or workspace deletion still reaches the service. A paused doc
  that gets its `revoked` doc is deleted at once. The registry hard delete writes no `revoked` feed
  doc, so it deletes the docs of that plugin name itself.
- **Dispatcher.** Each feed write wakes one `dispatch` chain (`plugins_service_event_dispatcher`
  holds its job and `dispatchedRevision`). A run reads at most 50 feed docs and 100 receivers. For
  each doc it reads only the receivers that doc's scope names, through the matching index, and
  raises their `pendingRevision`. A doc that reaches more receivers continues from a receiver cursor
  in the next run. It reads the feed head at the end, so a write during the run conflicts and is not
  lost. A run that reads fewer than 50 docs has seen every doc up to the head, so it moves
  `dispatchedRevision` to the head even when the head revision has no doc. The cost: a feed writer and a dispatch run that overlap conflict, and one of them retries.
  Retention keeps every doc after `dispatchedRevision`.
- **Delivery.** `start_delivery` claims a receiver with a random token, arms a watchdog (itself
  again after 15 s plus the retry delay, at least 30 s), and schedules `deliver`. The action
  checks the URL again with `mcp_guarded_fetch_is_allowed_url` (it refuses Bonobo Senate's own
  hosts; a refusal counts as no answer), signs the body with Standard Webhooks v1 (`webhook-id` = `<installationId>:<revision>`), POSTs with
  `redirect: "manual"` and a 15 s timeout, and reads at most 4 KB of the reply. `record_delivery`
  ignores an answer whose claim token no longer matches. Notices coalesce: one notice carries the newest
  pending revision, and changes that arrive during a request get the next notice at once.
- **Retries.** A failure waits 5 s, 30 s, 2 min, 10 min, 30 min, then every hour. A 503 with
  `Retry-After` waits as asked, clamped to 5 s to 1 h, and resets the delay steps; that time still
  counts toward the pause. After 3 days of failure the receiver pauses. The next lease or pull of
  that installation wakes it and sends the waiting notice. A pull during a delivery changes nothing,
  so a server that pulls and then fails still backs off. The key route wakes nothing: a caller with
  only the service secret must not undo a pause.
- **Signing key.** `eventsSigningKey` on `plugins_service_registrations` is a `whsec_` key,
  encrypted with `PLUGIN_SECRETS_ENCRYPTION_KEY`. It is created the first time a notice or
  `POST /api/v1/plugins/service-events/key` needs it. Rotating the service secret clears it, so the
  next use creates a new one. There is no second key during rotation: the service fetches the new key
  once when a signature fails.

For reliable background work, send a persisted `requestId` on exchange, renew and seal-processing.
Recover a lost response through `/api/v1/plugins/service-grants/recover` with the original
bearer and service secret. Only that exact response can be recovered; current registration,
installation, account, member and resulting token checks still apply. Response credentials are
encrypted and expire within 24 hours. Deduplication survives expiry so the old request cannot mint
another grant. Files-only registrations may bootstrap an interactive grant with no scopes;
ordinary data/file calls still require their real scope, and only the seal creates file-write access.

`packages/app/convex/plugins_service.ts` owns exchange, renew, seal-processing, and verify-live. Its `plugins_service_http_routes.ts` also registers saved-response recovery, implemented in `plugins_service_grant_requests.ts`. `public_api.ts` owns the grant table, token format, mint, and resolver. The lifecycle modules manage credentials for the outside service.

Scope the word "page" below by the token, not by the paragraph. The `plu_` bearer is a plugin frame's UI token, and a plugin page and a file view both carry one: `resolve_principal` finds it by token hash alone and hands back a `plugin_ui` principal with no frame kind on it, and `plugins_service.ts` never reads `fileNodeId` — the word does not appear in the file. So every rule about that bearer is a rule for both kinds. Any publisher can register a plugin service. Passages naming Council's `council_page_auth` use "page" because its plugin UI is a page; that does not exclude other plugins' file views.

Publishers set service scopes in `plugins_service_registrations`. The exchange and seal require `plugin.service.connect` and the accepted capability for every registered scope. Manifests have no `service` block. The unused block was removed on 2026-09-05; it never controlled grants or appeared in the consent screens. A manifest that still includes it is rejected.

All four take two credentials, the same way the runner host routes do. `Authorization: Bearer <token>` says which installation and member the call is for. `X-Bonobo-Service-Authorization: Bearer <secret>` proves the call comes from the registered service: the plugin's publisher manages a `plugins_service_registrations` row (Service section on the plugin details page) holding a hashed `pse_` exchange secret plus the scopes the service will request, and `authorize_service_request` resolves the bearer first, loads the registration by that installation's `pluginName`, and compares the presented secret against the stored hash in constant time. The bearer-before-secret order is deliberate — the registration is keyed by the plugin the bearer names, so there is nothing to compare until the bearer resolves — and every authentication failure (missing header, unknown token, unregistered plugin, wrong secret) answers the same flat `Unauthorized` literal, so a caller cannot tell which credential was wrong or whether a registration exists. The publisher-facing query never returns the hash; `set` returns the plaintext secret exactly once and a re-set rotates it, killing the old secret immediately. Registry hard delete drains the registration row with the name.

| Route             | Bearer | Does                                                                                      |
| ----------------- | ------ | ----------------------------------------------------------------------------------------- |
| `exchange`        | `plu_` | Mints a new 24-hour `interactive` grant for the UI token's installation                   |
| `renew`           | `psg_` | Gives that same grant doc a new raw token and another 24 hours (processing: token only)   |
| `seal-processing` | `psg_` | Trades a live interactive grant for a NEW six-day `processing` grant sealed to one prefix |
| `verify-live`     | `psg_` | Answers whether the grant may still act, and what it may attempt                          |

Rules that are easy to get wrong:

- A plugin with no registration row cannot use any of the four routes: the missing registration answers the same flat `Unauthorized` as a wrong secret. The publisher gate on the registration mutations is the same ownership rule as publisher secrets — signed-in, `plugins_manage` rate limit, current repository claim owner equal to the latest version's creator. Council's registration was seeded once in 2026-08 by a one-use migration action that read the then-deployed Council env pair inside Convex, hashed the secret, and inserted the row without ever returning the secret; the env vars and the action are both gone now, and rotation goes through the publisher UI like any other plugin.
- Only `exchange` can create a grant, and only a `plu_` token can drive it. A grant that could exchange itself would keep a service alive forever without a member ever opening the page again, and a leaked exchange secret would then be enough on its own. `renew` refuses a `plu_` for the mirror-image reason.
- Account finalization drains every grant for the actor through `plugin_service_grants.by_actorUser` before it deletes memberships. Same-email recovery and a later invite therefore cannot make an old `psg_` token valid again.
- Because the exchange is what creates a grant, a service must exchange once per UI token, not once per request or once per cache window. A plugin frame polls for as long as the member leaves the tab open, so exchanging on a timer leaves one live 24-hour grant per timer tick per tab. Council's `council_page_auth` keeps the page token's hash pointing at the grant that token already produced (`page_token_cache`), so a later call re-checks that same grant instead of minting another one. Two separate deadlines then decide what one call does. The first is the mapping row's own `expires_at`, which Council writes as `min(grant expiry, exchange + 30 minutes)` (`HOST_PAGE_SESSION_TTL_MS` in `grants.ts`). Past it the page exchanges again, because the exchange is the only step that presents the `plu_` token to the host. The host gives a plugin frame a 30-minute session and rotates the plaintext token on every refresh — one `SESSION_TTL_MS` in `plugins_ui.ts` serves the page mint, the file-view mint, and the refresh — while `verify-live` asks about the grant and never about the token that bought it. So only a fresh exchange can notice that rotation, and the ceiling keeps a stolen or rotated token working for at most one session instead of the grant's full 24 hours. The second deadline is the one-minute liveness window (`PAGE_TOKEN_CACHE_MS`), measured from `service_grants.updated_at`, the last time Convex answered about that grant. Inside that minute the stored answer still stands. Past it the call runs `verify-live` on that same grant, and `verify-live` re-reads the installation, the actor account, and the actor's membership on every call, so revocation still closes the page on the next minute boundary; reuse only skips the mint. Reuse renews nothing: the grant keeps the 24 hours it was minted with, and the mapping keeps the ceiling it was written with. Revoking a UI session does not take a minted grant back either, because the grant is bound to the actor and not to the session — the 30-minute ceiling, not session liveness, is what bounds a rotated token here. This is not the "newest grant for the actor" lookup the host-ticket rule below refuses: the grant is found by the token that minted it, which pins it harder than exchanging again would.
- **What Council asks for when it re-checks a grant is what decides who keeps the page.** Council's interactive grant carries no scope at all: its registration lists `files:write` alone, and `exchange` mints the registration's scopes minus `files:write` (see below), so the grant is an empty-scope bootstrap grant and the `scopes` it sends to `verify-live` is `[]`. An empty list passes both scope checks below by definition, so it proves nothing about what the member may do. What Council reads instead is the `contentPermissions` the 200 body reports. `council_verify_grant` in `grants.ts` takes a `permission` of `"read"` or `"write"` from the caller and has no default value, so every call site has to state what it is about to do. It refuses with `permission_denied` when the member lost `content.read`, or when the caller asked for `"write"` and the member lost `content.write`. `council_page_auth` asks for `"read"` and nothing else, because reading is all the page does: it lists the member's meetings and watches one they are already in. It runs that read check on a fresh exchange and again at every one-minute liveness boundary, and it stores nothing when read is refused. Every other caller asks for `"write"` — the seal in `lifecycle.ts`, the create, the delete, the host room ticket and the page close in `routes-page.ts`, and, through the two wrappers `council_verify_meeting_grant` and `council_verify_host_actor_grant` (which ask for `"write"` themselves, because every action behind them writes), the room join and start recording. That narrow page check is what keeps a member an admin has moved to the `viewer` role on the page: they keep `content.read` and lose `content.write`, so a page that asked for write would take the member's own meeting list away from them within the one-minute liveness window. Asking for less loses no check, because every route that writes checks write again for itself, live, on every call. The missing default is deliberate — the only value a default could carry is `"write"`, which is exactly that over-ask, so a caller who forgets the argument gets a compile error instead of the defect back in silence. Two consequences are also deliberate and should not be "fixed". A `viewer` cannot close their own meeting, because `handle_close` asks for write: the close is what hands a recorded meeting to the pipeline, and the scheduled deadline sweep closes the meeting instead. And `handle_create` checks write before any row or provider effect exists, so a demoted member keeps the page and is refused there with 403 and a message that names their access, not storage. Every privileged route answers `permission_denied` the same way: 403 and a sentence about the member's own access. On the page check itself, a host refusal (401 or 403 from the host) answers 401, and a failed or malformed host answer answers 502.
- `renew` patches the grant doc it was given; it never inserts. The mutation looks the doc up by the hash of the presented raw token, never by a grant id, because an id is not a secret. It repeats the mint's own liveness checks (enabled installation, same plugin version, `plugin.service.connect` still accepted, live actor membership), so the service learns now instead of holding a token that answers 401 on its next real call. It leaves the stored scopes alone: the resolver narrows them against current capabilities on every call, so rewriting them would only make a capability that is given back later stay lost.
- The registration binds a secret to exactly one plugin name, and that binding is what the old `COUNCIL_PLUGIN_NAME` check became. Every plugin frame is served from the same asset origin, pages and file views alike, and this skill says plainly that the shared origin is not a plugin-to-plugin boundary (see "Plugin UI pages" above), so one frame can read another frame's `plu_` token. The registration lookup rides the bearer: `authorize_service_request` loads the row for the bearer's own `installation.pluginName`, so a stolen `plu_` token from another plugin's frame compares against THAT plugin's hash and the presenting service's secret fails flat — even when both plugins are registered. Keep both frame kinds named here — a reader auditing whether the file-view frame is inside this threat model follows the docblock citation in `plugins_service.ts` and must not land on a sentence naming only pages. Without the binding the exchange would turn a stolen read-only token into a grant carrying the other plugin's producer identity — and a service grant is the only principal allowed to write versioned documents at all.
- `exchange` requires `plugin.service.connect` plus the capability behind each REGISTERED scope (`SCOPE_GATING_CAPABILITY`: `plugin_data:read` → `plugin.data.read`, `plugin_data:write` → `plugin.data.write`, `files:write` → `workspace.files.write`), and refuses with 403 before writing anything. The mint would narrow a missing scope capability away instead of refusing, and by then the grant doc would exist. `workspace.files.manage-read-only` is not required at exchange. New flag changes and forced writes check it at the write door. Consent is all-or-nothing per version (`install_version` requires the accepted set to equal the version's declared set), so in practice this fails only when the installed version stopped declaring a gating capability.
- `exchange` mints the registration's scopes minus `files:write`. That scope exists only together with a destination prefix, and the destination is chosen when a meeting opens, not when the service connects. `seal-processing` is what mints it: it takes a live interactive `psg_` bearer plus `{ destinationPathPrefix }` (a normalized absolute path of canonical lowercase folder names, not `/`), repeats the exchange's registration, capability, and actor `contentPermissions.write` checks, and mints a NEW grant — same installation and actor — with phase `processing`, exactly the registered scopes, exactly that prefix, and a six-day expiry. The mint runs with `requireAllRequestedScopes`, so a capability that disappears between the pre-check and the mutation refuses the seal instead of silently writing a narrower grant. A processing grant cannot seal again (403), so the six-day window cannot roll forever, and `rotate_plugin_service_grant` keeps a processing grant's `expiresAt` unchanged — renewal rotates the token only. The interactive grant stays alive beside the sealed one.
- `verify-live` compares the values the service sends with what the grant really says, but **not every field the same way**. `installationId`, `phase` and `destinationPathPrefix` are exact `!==` comparisons, so any difference answers 409. `scopes` gets two checks, and both walk only the scopes the service claimed. The first is a one-directional subset test — `expected.scopes.some((scope) => !liveScopes.includes(scope))` — and refuses a scope the grant no longer has, with `This grant no longer has the scopes it needs`. The second reads the actor's live `contentPermissions` and refuses a scope the member behind the grant may not use, with `This grant's member can no longer use the scopes it needs`. An admin can move that member to the `viewer` role while a meeting runs: the member stays in the workspace and the grant keeps the scope, so every check above this one still passes. `REQUIRED_CONTENT_PERMISSION_BY_SCOPE` says which content permission each scope needs. Keep it in step with `REQUIRED_APP_PERMISSION_BY_SCOPE` in `public_api_http_auth.ts`, because that map is what an `/api/v1/*` call applies to this grant's scopes before it does the work. A scope one map calls readable while the other calls it writable is answered 200 here and `Permission denied` at the very call the service asked about. Those are claims to check, not authority to hand out: a wrong value can only turn a yes into a no. The 200 body also reports the actor's current `contentPermissions`, so a service sees a permission it lost even when it claimed no scope that needs it.
- Every `verify-live` body field is required: `installationId`, `phase`, `destinationPathPrefix`, and `scopes`. A service that states nothing cannot be told it was wrong. `scopes` is the service's claim about the grant it thinks it holds, and it catches drift in one direction only. A service that claims a scope the grant no longer has, or one its member may no longer use, gets a 409 here instead of failing later, on the write at the end of a meeting. A service whose own record lists _fewer_ scopes than the grant holds passes instead, which is harmless: it can only attempt less than it is allowed, and the 200 body hands back the grant's real `scopes` and the member's `contentPermissions` so it can correct its record. It is not how a service learns that a capability went away: an upgrade replaces `pluginVersionId` and the resolver refuses the grant outright, so there is no narrowed-but-still-live grant for this field to catch.
- The exchange body is a strict empty object. Tenant, installation, plugin, scopes, and destination all come from the live installation, so there is no body field to ask for more with. The response returns `actorUserId` from the resolved `plugin_ui` principal so Council can bind its D1 grant and meeting rows to the trusted actor. That is the principal's real kind in the code (`principal.kind !== "plugin_ui"` is the guard the route uses), and it is the same kind for a page and for a file view.
- A Council host ticket stores the exact interactive grant that minted it, and the room session keeps that same grant id. Host join and start-recording verify that exact grant. Do not look up the newest grant for the actor: opening another plugin frame can create a newer grant with a different lifetime. Host close deliberately skips the actor recheck so a host whose membership was removed can still end an already-open provider meeting.

# Clean-slate changes and recovery

This plugin system is pre-production. Change the manifest, SDK, host, schema, and current plugins together; do not add legacy protocol handling, dual database shapes, redirect routes, or review-policy migrations. Stored plugin pages and file views are always required arrays; omitted manifest `pages`/`fileViews` fields are normalized once to `[]` during registration. The stored `runtimeVersion` field and the UI message protocol version are gone. Manifests still require `compatibility.bonoboPluginRuntime: "1"` as the single current runtime stamp; there is no fallback or multi-version runtime path. If persisted plugin data conflicts with the current contract, use `../dev-data-reset/SKILL.md` to remove the registry and republish the current source commits. Preserve Clerk-backed user docs and their Polar state during that reset.

Recovery uses trusted sources only: current Git submodules/remotes for plugin artifacts, Convex deployment environment variables for known publisher values, and provider-supported credential creation or explicit user input for a missing value. Never use Playwriter or other browser automation to extract tokens from provider pages, and never print secret values in logs or reports.

# Installation configuration

Configuration is manifest-driven. `plugins_versions.configuration` stores the plugin's editor description and default YAML, while `plugins_workspace_installations.configurationYaml` stores only the user's YAML string or `null`. Never store parsed filter values on the installation doc.

```jsonc
"configuration": {
	"description": "Choose which upload folders start this plugin.",
	"defaultYaml": "routing:\n  allowedFolders:\n    - /\n"
},
"events": [{
	"type": "files.upload.completed",
	"contentTypes": ["image/png"],
	"filters": [{
		"field": "source.path",
		"operator": "pathIsUnderAny",
		"configurationPath": ["routing", "allowedFolders"]
	}]
}]
```

- A manifest may omit `configuration`; validation normalizes it to `null`. Event `filters` may be omitted and normalize to `[]`. A filter requires a configuration declaration, and the declared default YAML must validate before publish.
- The YAML root is a plugin-owned object. It is at most 16 KiB and rejects blank or multi-document YAML, aliases, tags, duplicate keys, and non-JSON values. Unreferenced plugin settings are allowed.
- The current generic filter is `source.path` + `pathIsUnderAny`. Its `configurationPath` points to an array of at most 32 unique canonical absolute folder paths, each at most 512 characters. `/` matches every folder; other entries match the exact path and descendants, case-sensitively; an empty array disables that automatic event.
- New installations use explicit reviewed YAML or the version's default. Upgrades keep valid saved
  YAML unless the caller supplies a new value. No-configuration versions store `null` and reject edits.
- The save mutation checks the exact installation's management permission and tenant, validates
  every event and mount value, and checks names before any write. It updates YAML and mount claims
  together. A conflicting name leaves the whole installation unchanged.
- Plugin management is separate from `content.read`. `list_recent_runs` checks exact installation
  management, then hides each file's name, path, type and size unless the caller can read it. Run
  status, errors and timings remain visible.
- Automatic dispatch loads the matching manifest event and applies its generic filters before dedupe and run creation. Invalid stored YAML is an unreachable invariant, but dispatch logs and isolates that installation so it cannot block upload finalization or other plugins. Manual runs bypass automatic event filters. Every run receives the parsed value as `event.configuration`, or `null` for a plugin without configuration.
- Upload dispatch rule: every upload that settles as a stored blob dispatches `files.upload.completed` — including an editable-text upload whose host conversion failed deterministically and fell back to the stored blob (`settle_upload_conversion_fallback` in `convex/r2.ts`). Only a successful host conversion suppresses the event. Service uploads are the other exception: `plugins_runtime_db_enqueue_upload_completed_runs` refuses any asset a `plugin_service_storage_targets` row owns, fallback blobs included — a plugin's stored artifact must not fan out into other plugins' backends.
- TODO: a copy, move, move to Trash, or restore does not dispatch `files.upload.completed`. Add separate plugin events for those subtree operations later. Do not reuse the upload event for them.
- Service-upload targets require the sealed destination path plus its stable folder node id. The dev rollout audit found no target missing either field before the schema was tightened. Council deletion moves that exact folder to Trash even after a member renames it. Releasing a pending upload deletes its placeholder but keeps the target as a released identity record for the Trash step. The Trash route bounds active and trashed descendant reads together at 256 docs.
- Service uploads use shared stored-file admission before creating a target or fresh attempt. Publication counts actual bytes in `stored_file_bytes` and emits one `file_upload`: one cent per started 20 MiB, minimum one cent. Oversized objects are deleted without billing; finalize returns terminal HTTP 409 `oversized_upload`. Late superseded attempts only queue cleanup. See the public-api and billing-system skills.

# Mount and schedule declarations

`mounts` declares up to four `{id, description, configurationPath}` values. IDs use lowercase
letters, digits and dashes, start with a letter, and have 1–32 characters. Paths are unique and
point to distinct YAML names. Each name uses lowercase letters, digits, dots, underscores and dashes, starts with a
letter or digit, has 1–63 characters and is not `tmp`. A mount requires configuration and the
`workspace.volumes.write` capability. That capability requires at least one mount too.

`schedule.interval.elapsed` declares `schedule.configurationPath`. It requires a
backend, configuration and `plugin.schedule.run`; the capability also requires the event. Only
one schedule event is allowed. It has no file content types or filters. Its YAML value is an
integer from 15 to 10,080 minutes. Default YAML passes all these checks before publish.

Mount claims belong to the exact workspace and installation. Names cannot collide with another
plugin or any legacy GitHub mount, including an unsynced one. Renaming keeps the same claim id.
Dropping a declaration removes its claim and schedules its volume drains. Consent differences
list added/dropped mounts and a new schedule. Only file events with a backend show the upload
baseline; a schedule-only plugin does not receive source-download or sibling-write consent.

New workspaces start Owner only for plugin setup. New installations use Selected and grant an
allowed non-owner installer management of that installation. The owner always manages it. Access
settings support Owner only, Selected users/roles, and Everybody. Use `plugins_access.ts` and the
access-control spec. Public catalog flags gate actions; role display cannot decide exact access.

The Plugins catalog shows the workspace's Plugin setup access panel to its owner. This includes
the default workspace. An installed plugin's detail page shows its separate management panel.

YAML, secrets, health, calls, history and storage queries check the exact installation's live
management grant. Public version facts remain available to active workspace members. Account
choice, retained account reuse, rebind and explicit grants keep their account permission checks.
A fresh empty account needs only the plugin setup permission and starts with no file access.

Mount data cleanup lives in `convex/plugins_volumes.ts`. A deleted volume is hidden at once.
Its job drains at most 200 docs per step and schedules the next step until all six file scope
tables are empty. It deletes each stored R2 key before the asset doc, then generations and the
volume. The volume doc stays as the cleanup owner. Jobs log no file paths.

Retirement releases staging or published usage exactly once. It keeps the old files for ten
minutes before cleanup. Expired staging copies drain after 26 hours without another wait.
Jobs carry an exact ten-minute lease and renew it as they work. The five-minute GC selects
expired leases through indexes and reserves 20 volume, 15 staging, and 15 retired slots.
Repeated ticks do not start another loop while its lease is live.

Uninstall removes mount claims and usage in its transaction and marks every volume for cleanup.
Pending deletion leases use `0`; live leases stay unchanged. The stage door caps all installation
volume rows at 128, including deletion tails, so this marker pass is bounded. GC can recover an
interrupted uninstall. The data job drains exact management and run-as grants before its store
and volume scopes. Ordinary uninstall keeps run, call, and Activity history. Disable keeps the
hidden published trees. Workspace purge and registry hard delete remove all mount data and
usage. See the [data deletion spec](../data-deletion/SKILL.md) for cleanup order.

# Manifest secrets declaration and installation health

A manifest may declare its secrets so the details page can say when an installation is incomplete:

```jsonc
"secrets": [
	{ "name": "OPENAI_API_KEY", "description": "Key used for transcription.", "optional": false }
]
```

Declaration rules in `plugins_validate_manifest` (`packages/app/shared/plugins.ts`):

- Names must already pass `plugins_validate_secret_name` unchanged (env-key syntax, max 128). A name that fails those rules could never be configured or read, so the installation would stay "incomplete" forever.
- Names are unique per manifest. `optional` defaults to `false`. `description` is required but may be empty; it is capped at 300 characters and rejects control and format characters (bidi overrides, zero-width) because it renders in the manager UI next to a credential input.
- Declaring secrets requires the `plugin.secrets.read` capability. The converse is allowed: an already-published plugin may hold `plugin.secrets.read` without a `secrets[]` field.
- Persistence: `plugins_versions.secrets` is required. Publish stores `[]` when the manifest declares no secrets, and an empty list must never produce a `missing_secret`.

Health is computed on read by the public query `plugins.get_installation_health` (`packages/app/convex/plugins.ts`, region "installation health"):

- Args are `membershipId` + `pluginName`; org/workspace derive from the membership doc, so a forged scope is structurally impossible. Non-managers, anonymous callers, and not-installed plugins get `null`. The enumerated `returns` validator carries only names, descriptions, booleans, and counts, so a handler bug fail-closes instead of leaking secret docs.
- Health evaluates the INSTALLED version (`installation.pluginVersionId`), not the latest published one.
- `missing_secret`: a declared non-optional secret with no installation-tier row and no valid publisher-tier row. The publisher check replicates the runtime re-claim guard (`repository.ownerUserId === version.createdBy`), so health never says "configured" where `get_secret_for_runtime` would return null.
- `secrets_capability_unconfigured`: only for versions that declare NO `secrets[]` but accepted `plugin.secrets.read`, computed from installation-tier rows only. Checking the publisher tier here would leak whether the publisher keeps secrets on the repo — an existence oracle no manager-reachable surface exposes. Accepted residual: a plugin running fine on publisher defaults shows this notice.
- `recent_runs_failing`: the last 5 finished runs all failed. The query reads a bounded slice (20 rows) and keeps the first 5 with status succeeded/failed, so queued and running rows never count. Accepted residual: a backlog of 16+ queued/running rows can temporarily hide the flag. Payload is the count plus the latest plugin-authored `errorMessage` — same audience and gate as `list_recent_runs`, with no file details.
- `disabled` is not a health issue. Plugin managers can disable an installation through its page. Registry deletion also uses this state. The health query has no status gate. Plugin pages, data doors, service grants, public API calls, queued runs and Mount reads require an enabled installation. Disabling keeps the stored Mount copy and finished run history. The Hero shows its "Disabled" badge until the installation is enabled again.

The details-page Health section (`RoutePluginsPluginHealth` in `$pluginName.tsx`, between Hero and Secrets):

- Issue titles and instructions are app-owned strings. The publisher-authored description renders as escaped plain text, attributed as "Publisher's note:", and must never render inside the secrets modal itself — keep the publisher's words one click away from the credential input.
- The header says "Installation incomplete" only when a `missing_secret` issue exists and "Needs attention" only for failing runs. The capability notice alone keeps "Installation healthy": it is informational, and demoting the header would make correctly-configured publisher-default plugins read as unhealthy forever.
- The missing-secret action opens the shared secrets modal (its open state lives on the route so both the Health row and the Secrets section drive one modal). The failing-runs action opens and scrolls to the Activity section.
- Hidden when the plugin is not installed or the viewer cannot manage plugins.

# Gallery plugin (`plugins/bonobo-plugin-gallery`)

Git submodule with its own repo (`<owner>/bonobo-plugin-gallery`). `dist/` is committed; publish fetches raw files from GitHub at the pinned commit; `scripts/build-manifest.mjs` recomputes manifest hashes. Vite keeps the React source API but aliases it to Preact's readable source entrypoints. Do not use Preact's compact distribution in the release build: even with `minify: false`, its one-letter internal names fail the plugin mechanical source review. Gallery tests use the packaged Preact runtime from the same pinned version. Vite emits fixed un-hashed output names, then Prettier formats the generated JS/CSS. The manifest build rejects text files with a line over 1,000 characters, and every bundle must fit the host's 1,000,000-byte per-file cap.

- List scanning (`src/list-scan.ts`): each "Load more" drains buffered `pending_items` first, then requests `/api/v1/files/list` with `limit: 100`, `scanLimit: 10000`, `kind: "file"`, media `contentTypePrefixes` (`image/`, `video/`), and the current cursor. The server reads those families from type indexes, so a page is full unless the access check drops rows, and it ignores `scanLimit`. The Gallery stops at 12 new unique tiles, source completion, or 30 successfully advanced pages; overflow buffers for the next click; dedup by nodeId against everything ever seen; cursor and partial progress survive failures. Visible completion (empty state allowed) is `source_is_done && pending_items.length === 0`, which is exactly what `has_more()` negates — a short page keeps "Load more".
- Locked rows (Gallery 0.1.26+): the recursive list returns a media file the member cannot open as `locked: true` when its folder is readable (a file inside a locked folder is not listed at all; the walk stops there). `App` renders such a row as `GalleryLockedTile`: a `.tile.is-locked[data-locked]` with a lock icon, the text `Locked`, and the always-visible name. It is not a link and never asks `download-urls` for that id, because opening it answers 403 "Permission denied" (see "Locked, not hidden" in `../access-control/SKILL.md`).
- 429 handling (`src/retry.ts`): same-body retry after 3 s then 6 s; retries never consume the page budget.
- Media URLs (`src/media-urls.ts`): `{url, expiresAt}` values; initial loads and renewals share one 4-slot pool with per-node in-flight dedup. The `use_media_url` hook in `app.tsx` permits one automatic renewal per failure episode, resets the budget only after a successful replacement load, and offers manual Retry after renewal failure. Video renewal restores `currentTime` and paused state after `loadedmetadata` and catches rejected `play()`.
- Accessibility: loading uses `role="status"`/`aria-live="polite"`, errors use `role="alert"`, Retry controls are real buttons, tile labels reveal on `:focus-visible` as well as hover, and `prefers-reduced-motion: reduce` disables animation/transitions. Buttons and the viewer back control are at least 44px high; the grid and media padding keep controls and tiles usable at a 360px viewport and 200% zoom.

# Apartments plugin (`plugins/bonobo-plugin-apartments`)

Version 0.2.0 (see "Releases"). Repository `bonobo-plugin-apartments`; its README holds the flat
file shape for the writer, the views, the agent view context, and the build and release steps. It
copies the Gallery layout. It pins SDK 0.28.0 from the mirror.

The writer is the user's Berlin flat radar (a separate personal repository, `src/app-sync.ts`). After
each scan it saves one file per flat into `/flats` of the user's home workspace, plus each flat's
`messages.md`, photos of the flats worth a visit, and `/flats/viewings.md`. It deletes the files of
flats it drops. Marks (saved, contacted, hidden) are read-only in the plugin: the radar is the only
writer. The real flat data is personal: never copy it into this repository, a commit or a test.

It is the first plugin built on `POST /api/v1/files/query` (see "Field queries" in the
`public-api` skill). Capabilities: `workspace.files.read` and `agent.view-context`. Host facts it
depends on:

- Each view is one folder-mode query on one frontmatter field, and the table columns come back in
  `fields`. A page can be empty while `isDone` is false, so "Load more" follows the cursor a few
  times until it has rows.
- Folder mode keeps the stored type of a value. A YAML number sorts in number order, and
  `eq: true` (the "Ideal" view) finds only a YAML boolean. So the writer must write the sorted
  fields as plain numbers and `ideal` as `true` or `false`, never in quotes. A quoted `"850"` is
  text and sorts after every number.
- Combined filters (rent and bike time together) are not possible: one read is one index range on
  one field, and Files metadata stores one row per field. The radar's `ideal` field is the combined
  filter. Decided 2026-11-21.
- The agent view context is cut to 4,000 bytes, because the model reads at most 4 KiB of it
  (`PLUGIN_CONTEXT_MAX_MODEL_BYTES`), not the 16 KiB the host accepts. Put the most important part
  first. Its first review sized it for 16 KiB, so the table rows never reached the model.
- The page stores only the folder path in `localStorage`, because all plugin frames share one
  origin.
- Test data: `scripts/seed-qa-flats.mjs` writes fake flats with a personal API key, only into a
  `qa-` folder. It creates paid data, so load `qa-data` first.

# T3 Code plugin (`plugins/bonobo-plugin-t3code`)

Published 2026-11-21 (see "Releases"). Private repository `bonobo-plugin-t3code`; its README holds
the member setup steps, the T3 prompt template, the security notes and the known limits. It sends
work to T3 Code on a member's desktop and reads runs and threads back, mostly from a phone. It is
the first plugin with a wildcard origin (see "Wildcard origins").

- **Start work:** the backend posts the prompt to the member's T3 webhook on the fixed relay host
  (`outboundOrigins: ["https://relay.t3.codes"]`). The relay answers only `202` with a delivery id,
  so a run never knows its T3 thread. A `504` can mean T3 already started, so it is shown as
  `unknown`, not as a failure.
- **Read threads:** the page calls the member's own machine host directly
  (`uiOutboundOrigins: ["https://*.t3coderelay.com"]`; T3 sends CORS `*`) with a read-only T3 token.
  Every T3 Connect user has a host in that zone, so the plugin sends the token only to the host the
  member saved. The `t3coderelay.com` zone comes from T3 tests and DNS, not from a confirmed linked
  machine yet.
- **Results:** the desktop agent writes a small `results` document with a personal API key and the
  installation id from the plugin page's "Installation ID" row. The page joins results to runs by
  key range, one read per 100 runs.
- **Data:** one private scope per member, `user-<userId>` over `u:<userId>:`. Any member may create a
  scope over a free id and key range, and no door says who created a scope. So the page shows the
  blocked state when the scope has another prefix, level or member list, or when any document in the
  member's range was created by someone else. The backend reads only documents the member created
  and last wrote. Tokens and webhook URLs live in the scope, so the organization owner can read them;
  the plugin refuses a T3 token that can do more than read, and clears it when the host changes.
  Runs are deleted after 30 days.
- **Automations and uploads:** one 15-minute schedule tick sends at most 5 due automations of the
  member the installation runs as (at most 20 automations per member; that member needs
  `workspace.plugins.manage` for outbound calls). An upload under the configured folder starts a run
  only when the member gave the plugin Can view on that folder.
- **Chat agent:** page tools list runs and threads and only draft a prompt. A prompt runs code on the
  PC, so the member must press Send.

# Chitchat plugin (`plugins/bonobo-plugin-chitchat`)

Chitchat is a separate Git repository and Convex project, embedded as one React 19 page in Bonobo Senate. Its own `convex/` schema and functions own channels, private membership, messages/replies, reactions, read states, request receipts, and transcript work. Bonobo Senate keeps identity, tenancy, installation, service accounts, and Files. See the plugin README for its data model, environment values, recovery, build, and release steps.

The frame uses its own authenticated Convex client. The SDK client stays pointed at Bonobo Senate. There is no second login. Chitchat uses the general public identity exchange and member/change pages. Its server does not poll: it declares `workspace.access.changed` and pulls the feed when a signed notice arrives (see [Access change notices](#access-change-notices-workspaceaccesschanged)). Before admitting a lease, it catches up to the fresh signed required revision. A ready installation already at that revision or later skips the immediate feed read; admission still checks current local access. Keep this shortcut in the lease route, since the notices bring later changes. The signed lease expires within 30 seconds; native expiry jobs also invalidate idle subscriptions. Failed renewal closes access. Internet is required; keep drafts and exact uncertain request IDs, but do not queue new offline sends.

The manifest has no generic store or invoke capability and no backend runner artifact. It declares `plugin.service.connect`, `ui.outbound.fetch`, Files read/write/own-write/manage-read-only, and workspace members read. Its exact HTTPS cloud, HTTPS action, and WSS cloud origins require install consent.

Use bounded indexed queries for channels, history, per-thread replies, and overview pages. Keep truthful reply summaries and unread counts. No generic document-key parsers, whole-channel companion scans, or timestamp change-feed workarounds remain. Private channel controls distinguish read, write, and manage access. The organization owner can read private channels; lists only show joined private channels.

One open edit per pane may stay mounted outside its bounded history window. Its draft keeps the
revision and mentions from when Edit opened. A newer live message cannot change that expected
revision. Actual access loss clears the protected edit. Covered root logs do not mark messages
read. Private replies advance only from a visible thread's own read position. The channel reply
position advances through replies covered by their thread positions in bounded transactions.

Ordinary lease renewal must keep open menus, mention choices, dialogs, and transcript details stable.
The native `use_chat_query` keeps one bounded result only during a verified token swap, keyed by
query, arguments, account, installation, generation, and membership lifetime. Real denial, expiry,
and a changed key clear it. Send and permission checks still require current authority.
Files actions show a short reconnect alert when renewal blocks a request. Failed attempts keep
their request IDs; only confirmed success clears them.

Attachment links request `download: true` from the existing Files URL route and use a normal
download anchor without opening a popup. Expired links must offer refresh before navigation can
replace the chat frame. File access and signed URL lifetime checks remain in Bonobo Senate.

Only public channels get a transcript. A transcript is a regular file that everybody who can open its folder reads, so Chitchat writes none for private channels and leaves older private copies as they are. Two future fixes are noted as a TODO in Chitchat: a per-user folder in another workspace, or sharing set through the normal sharing API. See "Private channels" in the Chitchat README.

A fresh dataset uses a new `/chitchat-<generation>` Files root. Old Files and store data are left alone. Keep the existing inner layout, Markdown markers, UTC times, author snapshots, reply indentation, and 100,000-byte rollover. Durable ordered transcript jobs publish through public Files writer APIs. Current account/actor access, labels, locks, pinned paths and IDs, content revision, writer generation, and operation receipts are checked at publication. Explicit rebuild replaces manual edits only after its UI confirmation.

Uninstall retires writer authority and leaves output and sharing intact. Chitchat never changes sharing. The owning host contracts are in the auth, access-control, Files, and public-api skills.

Live QA must use the installed frame and read back stored chat and raw transcript text. Unit mocks cannot prove CSP, lease refresh, Markdown marker survival, or cross-backend permissions. Publish the exact reviewed commit, update the installation, and verify served version and bytes before committing the parent gitlink.

# Releases

The error-code release shipped on 2026-11-15. Host commit `af7f0373` gives every refusal an
`errorCode`. SDK 0.26.1 was mirrored at `0d8660b9d8ec405ae395171db387b542717f7dff`; its tree
equals `af7f0373:packages/bonobo-plugin-sdk`. Data Probe 0.5.2 (`e649c257`, version doc
`hn7hh7vryyx0gashgavwzgr8418j924c`) pins it. Only `chitchat-qa/copy-qa-0922` was updated; the
`personal/home` install stays on its older version.

Gmail 0.4.3 (`19ac807ae7305ff0e9cc773151f8c94c48dd42c3`, version doc
`hn7vp64x69v41wqvmgevj8fam98j9f9a`) and Council Worker `4e8e946` (version
`3d75a809-fc40-4e8b-b0d8-d8b854334d3e`, room revision `council-room-852bc22c`) now read the host
`errorCode` instead of message text. Gmail passed review and 513 tests, and its backend is
deployed. Council passed 736 tests; no D1 migration was pending.

Gmail 0.4.4 (`b123426a7861b4a73982f54d41b0b9d1790919c4`, version doc
`hn7g60sh88j28g8tk47e5dqxc18j828w`) was published on 2026-11-15. It changes only page CSS: the "Old
mail to save" select is now a 36px target (it was 17px tall). The backend did not change, so it was
not deployed again. The review ended twice with "could not finish its assessment" and passed on the
third try of the same commit. The only install, `personal/home`, went 0.4.2 → 0.4.3 → 0.4.4, each
with no new permissions. The live audit of the page found no small targets.

The view-sharing release shipped on 2026-11-15. Host commit `dbe271a6` adds `agent.view-context`.
SDK 0.27.0 was mirrored at `df0a468025b1efd9db54e59d790e5e8ebc78de5f`; its tree equals
`dbe271a6:packages/bonobo-plugin-sdk`. Gmail 0.5.0 (`de286e1c75ece6bac59bd19cc4576de604a9fbfd`,
version doc `hn7tyq0e9e2vzsfrmdxamezwdd8j8fxk`) pins it. Its Mail page sends what it shows with each
chat message, and `get_view` is gone. The backend did not change, so it was not deployed again. The
`personal/home` install went 0.4.4 → 0.5.0; the consent modal marked only "Let the chat agent read
what its pages and file views show" as new. Live check in Ask mode: the request carried the Mail
view, the agent named the account, folder and draft state with no tool call, a request after
removing the chip carried `pluginContext: null`, and no stored message or title held the view text.

SDK 0.28.0 was mirrored at `f7d22c421373b4e57cf9c0ff22ba97916e60a9ff`; its tree equals
`ce2d7921:packages/bonobo-plugin-sdk`. It passes `{ detail, ref }` to the context provider, so a page
can answer the agent's screen read (`view_snapshot`) with a detailed list and refs. It also types the
field query route `POST /api/v1/files/query`. Gmail 0.5.0 stays on 0.27.0, whose provider ignores the
argument and answers both screen reads with its summary. The host works with both. Apartments 0.1.0
(`3f2b7907169da0eff78426e9516db69f063327b4`, version doc `hn7zcmsm6n188rqp677bq0x9kn8jkace`) is the
first plugin to pin it. It was published with a passed review and installed in
`chitchat-qa/xfer-qa-0914`, where the live checks of `files/query` ran on fake flats in `/qa-flats`.
Apartments 0.1.1 (`756ea30`, version doc `hn7gtx63md4g3w2z4n6fvdbrsh8jjfd6`) reloads the list on
every Show click, also when the view did not change. It replaced 0.1.0 in the same workspace.
Apartments 0.2.0 (`7c93d42`, version doc `hn7wcw80hsyrn7bqpz221papc58jmrph`, 2026-11-21) adds the
Kind, Walk, Found and Ideal columns, the Shortest walk and Latest found views, each flat's messages,
the viewings panel and `agent.view-context`. It is installed in the user's `personal/home`
(installation `hx7w6nycs0f3294rbzbg1hxysh8jn68d`) with a Read choice on `/flats`, where the flat
radar writes. The radar writes with a key bound to the service account `flat-radar`, which has Can
edit on `/flats` only.

SDK 0.28.1 is unmirrored. Its Files HTTP types include saved file revisions and the
`shared` and `not_empty` reasons for refusing a change.

The wildcard origin release shipped on 2026-11-21. Host commits `d72467b5` and `421cac81` add
wildcard origins and review policy 20. The runner was deployed as
`d0dd47bd-0c9d-49eb-a95f-0023b5b5ba0d`. The SDK folder changed only in comments and its README, so
it was not mirrored. Data Probe 0.6.0 (`8a981c0`, version doc `hn7zby16bq5mwzaez0rqn41hg98jn495`)
adds the `outbound-fetch` check under `https://*.ray-thurne-void.workers.dev`. T3 Code 0.1.0
(`f2791a6`), 0.1.1 (`30a123f`, the page froze after Set up in 0.1.0) and 0.1.3 (`b0e1c81`, version
doc `hn7ksnwsx9rejmrjb6ejbjetvn8jmhme`) were published from the private repo and installed in
`chitchat-qa/copy-qa-0922`. 0.1.2 (`89feb8a`) was flagged by the AI review and never published:
its webhook body told the desktop agent to use the member's personal API key. Text a plugin sends
to an outside agent must not ask for, name, or explain credentials; put that setup in the README
the member reads.

Council 0.2.18 was published on 2026-10-31 from `2e64649b2ed72f3c150220bff8b11c9353908b48`
as `hn7krd0pg6xqysgfnk5kt7kcg58hbdtd`, with ready sources and a passed review. Both existing
installations were updated through normal consent. Their service accounts and grants were kept.
Worker code `5bac9d0` is deployed as `c0c7d9ef-7b5e-462c-a6ec-2908811846b0`, with room revision
`council-room-852bc22c`. D1 migrations through `0013` are applied; existing meetings and artifacts
were kept. Room creation failed because post-meeting transcription sent `en-US`; it now sends
Whisper's `en` code. Live creation succeeds. The dashboard adds token, host approval, and link
access, plus on-demand recovery of new encrypted invite codes. Old hash-only codes cannot be recovered.
Live checks covered all three modes, same-code recovery, waiting without a seat, approval,
denial and denied reloads. A real host and approved guest joined through the shipped room UI.
The host's Allow button and End for all flow passed. All three dashboard assets matched the
reviewed commit. Test rooms were closed without recording; the five old artifact rows were kept.

Chitchat 0.8.15 was published on 2026-11-06 from `ebc088654a7ed781261928e876af236a4a01c22f`
as `hn7wegxvjhgke8ay871t5n33f58hp3p6`, with a passed review. It pins SDK 0.25.4 and
explains personal file consent in its Files help. Only `chitchat-qa/home` was updated;
`chitchat-qa/metadata-qa-0906` stays on 0.8.14. All three served files match the reviewed
build. Reconnect Files renewed the selected public channel's grants with its current
personal pair. Saved transcripts, paths and all 345 never-connected jobs were kept.
No Chitchat backend deployment was needed.

Chitchat 0.8.14 was published on 2026-11-04 from `6f4ba9e65776665233d6ffcc7926068280d6f6d6`
as `hn7rdc84y5tcskkqjhjgbgrv1x8hkrkg`. It pins SDK 0.25.3, drops `workspace.files.own-access`, and
writes no transcripts for private channels. Review passed, and all three served files match the
reviewed build. Both enabled installations (`chitchat-qa/home` and `chitchat-qa/metadata-qa-0906`)
were updated through the normal Update dialog. Their service accounts, capabilities, origins and
grants stayed the same. Before that, its backend on `exuberant-hippopotamus-790` ran the one-time
reader data erase (`01379ee`), then took the strict schema (`8db95c3`). Reconnect Files on a public
channel renewed its grant, and a private channel shows no Files controls.

SDK 0.25.4 was mirrored on 2026-11-06 at `d1c728887c18e80debeea947d9b8aa2f615afdfd`.
Its tree equals `723a5908:packages/bonobo-plugin-sdk`. Types and docs now describe
personal file consent, Whole workspace and nullable Trash areas. The runtime is
unchanged. Typecheck and 51 SDK tests pass.

SDK 0.25.3 was mirrored on 2026-11-04 at `2e8aff84b3fc3218f8defa8a92bec388ab4bb94b`.
Its tree equals `7bd8f6d3:packages/bonobo-plugin-sdk`. Only types and docs changed: `files/write`
no longer has `expectedReaderRevision`, and write receipts lose `readerRevision` and the reader
operations. Typecheck and 51 SDK tests pass.

SDK 0.25.2 was mirrored on 2026-11-04 at `9a4ece792b5058402b16f60eea0dc420e2ede902`.
Its tree equals `6afadd85:packages/bonobo-plugin-sdk`. Only types and docs changed: plugin reader
lists, `workspace.files.own-access` and `/api/v1/files/plugin-access/undo` are gone, and
`files/write` accepts `expectedReaderRevision` only as `null`. Typecheck and 51 SDK tests pass.
Chitchat `8db95c3e6f27addabab013825bddef350eb005c9` pins it and stops sending that field.

SDK 0.25.1 was mirrored on 2026-11-01 at `854e9dccca48101f6e59a0b854bdb6ce318c7447`.
Its tree equals `e46c7af0:packages/bonobo-plugin-sdk`. Only types and docs changed: the last
`files/list` page is `cursor: null` instead of `""`, `files/write` has optional `expectedRevision`
and answers `revision`, `size` and `contentChanged`, `files/read` has the `X-File-Is-Latest` header,
and the docs say "move to Trash". The runtime is unchanged. Typecheck and 51 SDK tests pass. No
plugin release is needed: plugins stop on `isDone`. Pin this commit with the next plugin release.

SDK 0.25.0 was mirrored on 2026-10-29 at `a0322669307d364a83eaff2458a8bf7445266b2a`.
Its tree equals `0c260db7:packages/bonobo-plugin-sdk`. Host commit `c76f890f` replaces file reads
with raw bytes and `{path,cursor?}`. Use `fetchRaw`; `fetchJson` only accepts JSON routes.
The host and code runner are deployed. Live checks read a 5,668-byte transcript and a 22 MB file
across 22 pages, with hashes matching their signed downloads. A two-page runner read also matched.
Schema and relevant indexes stayed unchanged. See `../public-api/SKILL.md` for the contract and
the deferred freshness and streaming work.

Gmail 0.4.2 (`2eddb3d65d6fd25fadce4b6904d2812b1372bc19`, version doc
`hn7nwncbjdgd2bawdt8gvjem358h73c0`) and Data Probe 0.4.5
(`70422e535f5ee85ead83f548d345662c7f387f94`, version doc `hn7pyc10gqgv8322xsbb5xmtqh8h7ach`)
passed review and were installed in their existing workspaces. Both builds were repeated with
equal hashes. Gmail passed 508 tests; Probe passed 79. Gmail's hosted SDK read the transcript
successfully. Full Mail checks and sync-grant renewal could not run: its separate Convex backend
was disabled by its configured usage limit. Open Gmail or Mail after that backend resumes to renew
the grant. No usage limit was changed. The user chose a weekly idle check for the older personal
Probe installation; its new run grant has no scopes. Existing folders and service accounts were kept.

SDK 0.24.0 was mirrored on 2026-10-28 at `00fb32707c6c8e48be2cfb9e1074f64c4011a6ff`.
Its tree `815f85021c03c47078c90c0250510af0603e919c` equals the SDK folder in host commit
`8d68c5f628c425dd850096b4fb55a559214472ed`. It replaces the old Read-only capability and policy
routes, adds explicit force to supported requests, and types partial delete results. It also
includes the earlier generated `contentRevision` field ordering change. SDK typecheck passed;
tests passed 48 cases with one generated-route assertion also failing on the unchanged baseline.

The Read-only host commit `341ff635a76bee352b20b3fb5395e477716d2239` was deployed on
2026-10-29 at 03:11 UTC. The full 13-table migration audit passed at 03:20 UTC. Council Worker
`65b53c07cea8c87e03b8a8b5e4c2a9aca09a0909` and D1 migration `0012` are deployed. The Worker
version is `3bcb4017-0406-467d-8ddb-611564818d6d`, with room revision `council-room-b9a29220`.
The Chitchat backend at `006a69972147d12d192dab81db24d46c854f0b9b` was ready at 03:31:57 UTC.

Council 0.2.17 at `7e2bf27dddf0c7a3b57c71d4851a1186b40d9523` is published as
`hn7s6j4antptg3hc0bebdbgx398h6pwm`. Chitchat 0.8.13 at
`006a69972147d12d192dab81db24d46c854f0b9b` is published as `hn7nwmdvz278b047n7jv53znwd8h6rvc`.
Both match the reviewed source pins and artifact hashes, have ready sources and passed reviews,
and are the latest versions. Both keep the SDK 0.24.0 pin. Their typechecks, manifest tests and
host manifest validation passed; repeated builds matched all release files.

All four existing installations were updated through normal capability consent. The 03:46 UTC
readback confirmed their versions and consent, with accounts, grants and configuration unchanged.
The parent gitlinks point to these released versions. Native Update consent and both plugins'
served asset hashes passed. Reconnecting one existing Chitchat channel kept its destinations and history.
Five older expired grants remain unchanged. Never rewrite an accepted request to add force.

SDK 0.23.0 was mirrored on 2026-10-20 at `ea875be3eaf4c51df85233a52fad095b8625c1b5`. Its tree equals
the folder in host commit `5990f1f71fe4ae7189b7a2788432a6eff43957d3`, which adds `order: "asc" | "desc"`
to `/api/v1/files/list` (direct children only). It also carries the README changes made since 0.22.0.
SDK tests pass.

SDK 0.22.0 was mirrored on 2026-10-19 at `49c323cf478b1a5cd66f5618cdd7b28e516bdbe4`. Its tree equals
the folder in the host commit that adds page agent tools. It adds `client.agent.registerTool` and
the `bonobo:agent-tool-call` / `bonobo:agent-tool-result` messages. It also carries the generated
`convex-api.d.ts` and `http-api.d.ts` changes that were not mirrored before. Typecheck and 49 SDK
tests pass.

Gmail 0.3.0 was published and installed in `personal/home` on 2026-10-19 (plugin commit
`017a944ff84f0dc5aa1f7d47287ddc1518fa71a0`, version doc `hn7r9m8bq0hj139dw1x5pqqx8n8gk83h`). It
moves the Mail page into the Gmail plugin and adds real Gmail drafts. A second Google step, "Allow
drafts and Send", adds the `gmail.compose` scope; only the member who connected the account, in that
installation, can take it, write drafts, and send. The page tools write drafts but cannot send; only
the member's Send click does, and Send sends the fields the editor shows. The update added
`workspace.files.read` and `agent.page-tools`. Its backend `kindhearted-mallard-511` was deployed from
the same commit; the one account row was migrated to `composeGranted: false` before the schema made
the field required. Live check: Allow drafts and Send turned on with sync unchanged, an agent reply
draft showed in the same Gmail conversation, Send sent the unsaved editor text, and the sent reply
synced to `/emails`. The served files match the commit. The README and the GitHub Pages privacy page
were updated in the next plugin commit (`87bb3fd`).

Gmail 0.3.1 was published and installed in `personal/home` on 2026-10-19 (plugin commit
`c3d6c3d1d1f6eacd75c1bc762f0821059c491d05`, version doc `hn7z4zhhh8bsxw00q575x4rzg98gk7t3`). The
0.3.0 update had stopped sync for ten minutes: the update made Press refuse the sync's grant, the next
email write got a 401, and sync waited with `press_reconnect_needed` until the Gmail page was opened.
Now the Mail page also renews the grant when it loads. The Google callback page says "Allow drafts
and Send" for that step. Live check: after the 0.3.1 update, a self-sent email blocked sync the same
way; opening only the Mail page made a new grant within 20 seconds and the email was saved. 446 tests.

Gmail 0.3.2 was published and installed in `personal/home` on 2026-10-20 (plugin commit
`a0cf24b6af0e24eaf36b9171b9df8ded4cbcdf4a`, version doc `hn7qbc1cznresenxste4adt5tx8gmpg1`). It
changes only the Mail page. Email file names keep only the day, so one day's emails used to show in
reverse subject order; now they sort by Gmail id, which grows with time in practice (0 out of order
in the 99 synced emails). While open, the page reads the sync status every 15 seconds and adds new
mail at the top when `messagesSynced` grows. Live check: sync blocked after the update, because the
page was opened before the sync noticed the refused grant, and the page renewed it only on load.

Gmail 0.3.3 was published and installed in `personal/home` on 2026-10-20 (plugin commit
`754ba40b4f9d0bb992e82c6cd93b4a320ef5a42e`, version doc `hn7s2baq0fwkxc5n9246tew1258gnxf8`). The
sync notices a refused grant only at its next Press write, which can be minutes after the update. So
the Mail page now also renews the grant from its 15-second status check, once per account connection,
like the Gmail page does every 5 seconds. Live check: with the Mail page opened right after the update
and sync still `live`, an email from the second Gmail account blocked sync at 00:33:43 UTC; the open
page renewed the grant and sync was `live` again 8 seconds later. A second email showed at the top of
the open page 83 seconds after it was sent, with no reload. 448 tests.

Gmail 0.3.4 was published and installed in `personal/home` on 2026-10-20 (plugin commit
`e09a196c48b71fe530c13ca4394672a368cd010d`, version doc `hn7z25veq6bmt445ahtbk623q98gnxdb`). The
Mail page now reads the list again only when the newest saved email's Gmail time grows. The plugin
status returns it as `newestEmailAt`, read with the new ledger index
`by_account_emailWritten_internalDate`. Before, any growth of `messagesSynced` re-read the list, and
backfill of older mail grows it too. The page also shows locked emails as `Locked` rows it does not
read, and names the folders it skipped because the member cannot open them. Live check: an email from
the second Gmail account was saved at 19:36:33 UTC and showed at the top of the open page at 19:37:51,
with no reload. The locked messages were checked only in tests, because the owner can open every
folder. 451 tests.

Gmail 0.3.5 was published and installed in `personal/home` on 2026-10-20 (plugin commit
`5111676bafbd9e9d7906d247e90ad11857eb3dc0`, version doc `hn7x88pdj1ww5t5y0csnsqwswn8gmpkc`, SDK 0.23.0).
The Mail page reads each month folder with `order: "desc"` and `kind: "file"`, 100 names a page,
and returns one whole day at a time sorted by Gmail id. It no longer reads a whole month to show 30
rows. Live check: the first 30 rows took three list calls (account, year, one month page), and Show
more read one page of each older month; all 60 rows were in time order. An email from
the second Gmail account sent at 20:27:38 UTC showed at the top of the open page at 20:30:37, with no
reload. 452 tests.

Gmail 0.3.6 was published and installed in `personal/home` on 2026-10-21 (plugin commit
`64eac0a525da72eb97ae7779c2322ac2327773a8`, version doc `hn7ghrjxwsf2qfn1te122ky4dd8gpgbp`). An
idle account now waits 2, 4, 8, then at most 15 minutes between slices (`idleSlices`), and goes back
to 1 minute after new mail or during backfill. An open page does not shorten the wait. The worker
keeps the Google access token between slices (`googleAccessToken`, encrypted), skips the retry pass
when nothing is pending, and skips the history save when the last page did not change. The page says
"Sync is delayed" after 20 minutes. Old account docs were filled in by a two-deploy migration. Live
check: the waits grew 2, 4, 8, 15 minutes. With no plugin page open, 2 idle hours used 249 calls an
hour (0.2.3 used about 1,177) and 1 token refresh an hour; the two minute crons are most of what is
left. An email from the second Gmail account sent at 05:35:24 UTC was saved at 05:46:36, and the
next slice ran 1 minute later. 462 tests.

The Gmail 0.3.6 backend was updated on dev on 2026-10-21 with no new version (plugin commit
`807ac69`), because a new version would end the Press grant. Each write that leaves an account free
with a due time now schedules `gmail_accounts.dispatch` for that time, and each grant due time
schedules `gmail_grants.sweep`. The two crons run every 15 minutes and only catch a lost schedule.
Live check: with no plugin page open, 2 idle hours used about 156 calls an hour (dispatch 8, sweep 4).
Most of what is left is the Workpool loop, about 25 calls per slice. An email sent at 12:48:00 UTC was
saved at 12:58:51, and the next slice ran 1 minute later. 465 tests.

Later the same day the Workpool was replaced with plain scheduled functions (plugin commit `0573eb5`,
dev only, no new version). `dispatch` schedules the slice and a `check_slice` one minute later. The
slot is freed in `finish_slice`, in the same write as the slice result (`on_complete` covers a stale
exit). If the slice dies before that, `check_slice` frees the slot, and a later `dispatch` (or the
15-minute cron) frees a slot whose job already ended if that check was lost (plugin commit
`f5b6dbc`). A crash is not retried at once; the next slice resumes the saved checkpoints after a
backoff. Live check: with no plugin page open, one idle hour used 55 calls (dispatch 8, OAuth
cleanup 12), with no Workpool calls and 15-minute waits. The 12-hour grant renewal resets
`idleSlices`, which adds about 30 calls in that hour. An email sent at 18:47:18 UTC was saved at
19:00:11, and the next slice ran 1 minute later. 465 tests.

Two more dev-only backend updates followed on 2026-10-21 (plugin commits `9bf2411` and `5a0c7e3`, no
new version). The 12-hour grant renewal keeps the idle wait. Each OAuth attempt schedules its own
cleanup, and that cron runs hourly. An idle slice reads the account once. A message that crashes three
slices before any save is given up, so one bad email cannot stop sync. `messageMark` is now required.
Live check: with no plugin page open, one idle hour used 32 calls (dispatch 8, `get_worker` 6, the
slice 4, `finish_slice` 4, `check_slice` 4, sweep 4, one token refresh, one OAuth cleanup).

Gmail 0.3.7 was published and installed in `personal/home` on 2026-10-21 (plugin commit
`eaa792728dc39497771ed353f1cc18f9128245bd`, version doc `hn7mjs1q84k6w7yhq1ranafd418gptef`). It
fixes edge cases: an attached photo stays an attachment, a slice job that never starts is cancelled,
a draft write that Google refuses for a reason other than a rate limit is not retried, attachments
are matched by MIME part id, and the agent cannot open or change a draft while the member has
unsaved text. The first publish failed with "Plugin AI review rate limit exceeded; try again in
97s"; the retry after that wait passed. The update asked for no new consent. Live check: the first
slice after the update ran with sync `live` and no error. A new-mail save was not checked live. 488
tests.

Gmail 0.3.8 was published and installed in `personal/home` on 2026-10-21 (plugin commit
`03c2943884877c7d69296d30a151d5d2995ce508`, version doc `hn7jv7r78w265rdg6azfm8n4vs8gqny6`). It
cuts idle backend calls. `finish_slice` cancels the slice's pending `check_slice` job, so an idle
slice no longer runs a check. An idle slice reads its retry rows with one query and skips the held
rows read when the account counts none. `history.list` now returns each new message's `labelIds`,
and a new message labeled `DRAFT` is saved as a skipped draft with no `messages.get` fetch (60 quota
units each). A sent draft gets a new message id, so this skips no mail. Only the version changed in
`dist/`, so the publish reused the passed 0.3.7 review. Deploy note: `check_slice` and the worker
args changed, so the backend was deployed while no slice ran and no check job was pending. Live
check: the 23:45:56 UTC slice cancelled its check. A draft made on the Mail page left four ledger
rows (each draft save is a new Gmail id), all created already skipped with 0 attempts. New history
events still reset the idle wait to 1 minute, even when they are only drafts. Idle cost, measured
01:00–02:00 UTC on 2026-10-22 (served by 0.3.9, which has the same sync code): 28 background calls
in the hour (0.3.7 used 32) with 0 failures: dispatch 8, `get_worker` 6, the slice 4,
`finish_slice` 4, sweep 4, one token refresh, one OAuth cleanup. All 4 `check_slice` jobs were
cancelled and none ran. Calls from open plugin pages are counted apart and are not in the 28. 490
tests.

Gmail 0.3.9 was published and installed in `personal/home` on 2026-10-22 (plugin commit
`9a59f0503a3972a664cc119509421f1689a49ca7`, version doc `hn7rewz57hxeq7ew2jggwvqva58gsbx5`). It
moves Gmail to pnpm 12 and the shared dependency versions below, and `he` to 2.0.0. `he` 2.0.0 has
only named exports, so the codec uses `import * as he from "he"`. convex-test 0.0.62 passes
`Date.now()` to `BigInt` on every commit, so the worker tests' mocked clock now returns whole
milliseconds (the retry jitter makes `nextSyncAt` a fraction). The backend was deployed from the same
commit with `convex dev --once --typecheck disable`, because TypeScript 7 has no JS API for the Convex
typecheck. The first publish review failed with "could not finish its assessment" (it saw only the
frontend files); the retry of the same commit passed. The update asked for no new consent. Live
check: with the Gmail page open, the first slice after the update ran at 00:32:12 UTC with sync
`live`, no error and no temporary failures. A new-mail save was not checked live. 490 tests.

Gmail 0.3.10 was published and installed in `personal/home` on 2026-10-22 (plugin commit
`4f060f05e54c68e6543f5521399d0b07647983f9`, version doc `hn7g073b9gvf2s27pb7sz5w7m18gsf2x`). It
changes only the pages, so no backend deploy was needed. The Gmail page reads the status every 5
seconds only while something moves (an open connect attempt, a backfilling account, a button click in
the last two minutes, or a failed read), and every minute otherwise. The Mail page checks for new mail
every minute. It reads drafts at open, after its own changes, when the tab becomes visible again, and
every 5 seconds only while a read failed or a draft is still saving. Requests no longer set
`cache: "no-store"`, because with it Chromium sent one CORS preflight before every POST. The first
publish passed, and the update asked for no new consent. Live check, one idle `live` account, 10
minutes per page, page calls with their child calls:

| Page  | 0.3.9 calls/hour | 0.3.10 calls/hour | OPTIONS per POST, 0.3.9 → 0.3.10 |
| ----- | ---------------- | ----------------- | -------------------------------- |
| Gmail | 2,940            | 228               | 120/120 → 1/10                   |
| Mail  | 3,960            | 216               | 161/161 → 1/10                   |

No call failed. The Mail page read drafts once, at load, and not again in the window. 494 tests.

Gmail 0.3.11 was published and installed in `personal/home` on 2026-10-22 (plugin commit
`ef40faa3d31a64e17ff0b324b182e66b6fcdd81d`, version doc `hn7tdzskt2tpmanc0d9r7a0s2s8gs1ms`). Draft
churn no longer counts as sync work: Gmail web adds a new draft id and deletes the old one on each
draft save, and `ingest_history` now returns `{ work }`, false when every event only touched a skipped
draft row, so the idle wait keeps growing. `open_email` returns the thread id. A new page tool,
`read_draft`, reads one draft and is refused while the member has unsaved text in it. The sync saves
Gmail's DMARC result as a `dmarc` frontmatter line on received mail. It reads the first
`Authentication-Results` header from `mx.google.com` and the last `dmarc=` inside it. The Mail page
and `open_email` warn when the result is `fail`. User text says "Bonobo Senate" instead of "Press".
The backend was deployed from the same commit while no slice ran. The first publish passed, and the
consent marked nothing new: page tools are one capability, not one item per tool. Live check: an
email sent at 12:29:27 UTC was saved at 12:43:08 with `dmarc: "pass"` and a `gmail-thread-id` line,
and the Mail page showed no sender warning. The first slice that wrote a file after the update
replaced the old grant (`press_reconnect_needed`) and saved with the new one, with no error left.
496 tests.

Gmail 0.3.12 was published and installed in `personal/home` on 2026-10-22 (plugin commit
`04010dbcaa824e0613d6c7ff55cc96ed0d21fba4`, version doc `hn7ydvd2t51bxp5pex1pwmkenx8gs91b`). It
changes a log line to say "Bonobo Senate" and adds a `read_draft` test. The publish review failed
twice with "could not finish its assessment" and passed on the third try of the same commit. Live
check of the 0.3.11 draft rule: one draft saved on the Mail page at 13:18:25 UTC, and the next two
slices kept `idleSlices` at 4 with 15-minute waits, so draft saves no longer reset the idle wait.

Gmail 0.4.0 was published and installed in `personal/home` on 2026-10-22 (plugin commit
`c76ab4dc89e03779f3eaa222a95b3564dc91e91c`, version doc `hn7x5rwt9esvp41eyfk6q37xys8grgh0`). It adds
Gmail push: a daily `users.watch` without drafts, a `POST /google/push` route on the plugin backend
protected by a URL token, and a 60-minute idle wait while the watch is live (README "Gmail push").
Two account fields were added in two deploys (optional plus backfill, then required). The first
publish passed, and the update asked for no new consent. Live check: the first slice after the
deploy saved a watch ending 2026-10-29. An email sent at 14:14:36 UTC, while the next poll was due at
14:45:22, was saved by a slice that ended at 14:14:57, and the Mail page listed it. The Gmail card
showed `data-gmail-push="on"`. Wrong-token and bad-base64 posts to the live route got 403 and 204.
Setup and token steps are in `../gmail-plugin/SKILL.md`. 501 tests. One day later the watch was
renewed (it ended 2026-10-30 14:14 UTC), and the idle wait was 60 minutes. One idle hour, 18:54 to
19:54 UTC on 2026-10-23 with no plugin page open, recorded 16 calls with no errors (0.3.9 used 28):
dispatch 5, sweep 4, `get_worker` 3, the slice action 1, `finish_slice` 1, one token save, one
OAuth cleanup. Count only `Completion` rows in `convex logs --jsonl`. A `Progress` row shares the
execution id of a call that completes later, so it is not a second call.

Forecast from that hour, times 730 hours, against the dev allocations in the README "Release
checks": 11,680 calls (2.9% of 400,000), Node 0.26 GB-hours (6.6% of 4), Convex actions 0, database
I/O 0.024 GB (6.0% of 0.4), egress 0.010 GB (2.5% of 0.4). This is idle only. It leaves out new mail,
backfill, attachments, the 12-hour grant renewal, and open pages (about 220 calls per hour each).

Gmail 0.4.1 was published and installed in `personal/home` on 2026-10-25 (plugin commit
`cf654d7da8bf75cca9d193aa7b8395de36e1f78e`, version doc `hn7v5x78g2cny4rn8xwva09hk58gzamb`). Before
Connect or Reconnect, the member picks how much old mail to save: 7, 30, 90 or 365 days, or all
(default 30). The plugin env `GMAIL_BACKFILL_MAX_DAYS` caps the choice (30 on dev). Finish saves a
fixed `backfillAfter` on the account, and backfill lists Gmail with `after:<epoch seconds>`. Two
fields were added in two deploys. 504 tests passed, and removing the filter, the cap or the date each
failed its test.

After the publish, the Update button stayed disabled for a moment. A second press opened the consent,
which asked for nothing new. Live check: the page listed only 7 and 30 days. Two more accounts were
connected with 30 days and the read-only scope only. Their backfills saved 111 and 30 emails in about
40 minutes, and none was older than the saved date. All three got a push watch.

The older account only checked for mail after the update and wrote nothing. Its first write came at
22:49 UTC with a new email, more than four hours later. Bonobo Senate refused the old sync grant, and
the account stopped with `press_reconnect_needed`, because no Gmail page was visible to renew it. An
update fix that "syncs" without a write proves nothing.

The 18.7-hour log after the update (17:13 UTC on 2026-10-25 to 11:57 UTC on 2026-10-26) had no failed
call. The backfill hour had 6,552 calls, 35 MB database I/O and 28 MB egress. After it, with three
accounts and push on, the rate was 112 calls, 0.49 MB I/O, 0.19 MB egress and 0.0027 Node GB-hours
per hour. Over 730 hours that is 82,000 calls (20% of 400,000) and 2.0 Node GB-hours (49% of 4).

On 2026-10-27 at 21:50 UTC, Convex disabled the plugin deployment because it went over a usage limit
set in the dashboard. Every function stopped, crons too, and the two new accounts stopped syncing. The
`_scheduled_functions` table shows the error on the failed slice. `convex logs` then shows nothing at
all. `convex deployment usage-limits list` showed the cause: the 400,000 function calls a month limit
(400,005 used), while both action compute limits were at 39%. Most of those calls came from earlier
October versions. The deployment turned on again on 2026-11-01 at 00:00 UTC with no action from us. By
18:00 UTC all three accounts were `live` with hourly slices, the blocked account included, and the month
had used 3,641 calls.

The Gmail backend was updated on dev on 2026-11-02 at 08:06 UTC with no new version (plugin commit
`22ef6b7`), to use fewer function calls. Before it, a quiet hour with three accounts and push on used
about 38 calls: 3 idle slices of about 10 calls, and 9 cron runs. After each push, the idle ladder added
about 6 slices. The change has four parts. The dispatch and grant crons run hourly. A slice end schedules
one dispatch, for the earliest free account. A token refresh no longer reads the account twice more. A live
watch makes the first idle wait 60 minutes. Live check: an idle slice now costs 5 calls (dispatch, slice,
one account read, token save, finish). After mail, one follow-up runs a minute later, and the next sync is
60 minutes after that. A quiet hour should now cost about 18 calls. 509 tests.

Later on 2026-11-02 (17:36 UTC, plugin commit `ed5c898`, no new version), saving each email got cheaper.
`mark_message` and `pace_press` now also check the message row like `guard_message` and return the
account and grant. A Files call is then one call instead of four, and a unit reads no account after its
mark. An email with no attachment due saves its final state in one write, and held retries are read
only when the account has some. Live check: a new email at 18:28 UTC was saved with 9 calls inside its
slice (19 for a similar email at 13:30 UTC). With the push, dispatch and follow-up slice, one email now
costs about 18 calls instead of about 28. Each slice end still scheduled a dispatch for the next due
account, so that account could collect several dispatches (9 at 17:42 UTC), and all but the first
found nothing to do. 510 tests.

That was fixed the same day (18:51 UTC, plugin commit `dfcf812`, no new version). The new
`dispatch_schedule` table holds one row: the id of the one waiting dispatch job. Every path that wants a
dispatch calls `gmail_schedule_dispatch`. It keeps the waiting job when that job runs at the asked time
or earlier, and otherwise cancels it and schedules a new one. A dispatch that starts no slice schedules
the next one itself. Live check: after the old queued jobs ran once (4 at 19:16 UTC), each due time had
one dispatch. A quiet hour with three accounts now costs 18 calls: 3 idle slices of 5 calls and 3 cron
runs. 511 tests.

A review of these three commits found one gap, fixed on 2026-11-02 at 22:14 UTC (plugin commit
`558516e`, no new version). Convex keeps a job pending for hours when it fails before it starts. A stuck
waiting dispatch would then make every later request keep it, and only the hourly cron would start
slices. Now a waiting dispatch still pending 5 minutes after its time is replaced by one that runs now,
the same rule stuck slice jobs already had. 513 tests.

Gmail 0.5.1 was published and installed in `personal/home` on 2026-11-17 (plugin commit
`90d31f7a5bd5f70de5bf02ec39f4599f26c3ac81`, version doc `hn7hn2tmab873ynfwvn5mk9mhh8jdfx5`). The Gmail
and Mail pages remembered each repaired account connection for as long as they stayed open, and repair
keeps the connection generation. So a page left open across two plugin updates never renewed the grant
after the second refusal, and one account stayed blocked for a day. Now a page forgets the connection
once its grant works again. Live check: after the update, opening the Gmail page renewed the blocked
account's grant within 30 seconds. 516 tests. The QA Edge profile was signed out, so the publish and the
update ran through the CLI recipe in the harness `snippets.md`.

The Mail plugin was uninstalled from `personal/home` and its submodule was removed on 2026-10-19,
after Gmail 0.3.0 took over its page. Its registry entry and the `<owner>/bonobo-plugin-mail`
repo stay. The Mail entries below are history.

Mail 0.1.3 was published and installed in `personal/home` on 2026-10-19 (plugin commit
`cd64dc16e5d3407da99e8e81173107899eff8c13`, version doc `hn7ws2fn09bqpc09z0cmndac918gjcb5`). It
changes only docs and comments: `/api/v1/files/read` now returns any saved text file up to the
900 KB text limit (it stopped at 128 KB before), so a long email opens and its list row shows the
sender. The first publish review again failed with "could not finish its assessment" and the
retry passed with the same commit. Live check: the agent opened a 220 KB email with `open_email`,
and the reader showed its last line. With the old 128 KB cap pushed back, the same open failed.

Mail 0.1.2 was published and installed in `personal/home` on 2026-10-19 (plugin commit
`d8435658d77fcb0c246f1529027b6db87577e131`, version doc `hn7k9j2zhxyxhqfjg7m4n90bxd8gk4e6`). The
README now has a Setup section: add "Can view" on `/emails` in the install dialog, or later with
**Manage grants** on the Service accounts page. When that grant is missing, the page says how to
add it instead of a bare "Permission denied". 0.1.1 (`317e5ad`) named the button "Manage access" by
mistake and was replaced the same day. An update keeps the account's existing grants.

Mail 0.1.0 was published and installed in `personal/home` on 2026-10-19 (plugin commit
`871de3159fabbd1ef6291f234922c427e8b0be07`, version doc `hn7jj6yrxqgbvekbkb22y1stps8gk1fb`,
repo `<owner>/bonobo-plugin-mail`). It is the first plugin on SDK 0.22.0 and the first with
`agent.page-tools`. It reads the Gmail plugin's `/emails` files and keeps drafts in the plugin
store; it never writes to Gmail. Its service account needs "Can view" on `/emails` (a manual step
after install). The first publish review failed with "could not finish its assessment" and the retry
passed with the same commit. Live check: the agent in the right panel called `get_view` and
`create_draft`, the page opened the draft, and the `drafts` doc was read back.

GitHub Sources 0.1.1 was published and installed in `personal/home` on 2026-09-28.
Plugin commit: `ce962bc62ef968c5628b1fac0bacae5ff2d155bb`. Reviewed Press
implementation: `d2db5016fd4601f25eceb9b5678324cf8729c5a1`.
It uses SDK 0.21.0 at `973457877210fec8908f26fe17c8d727572aa54d`.
Its public native-popovers Mount is `/.mounts/github/native-popovers`.
The first copy has 70 text files and 686,577 bytes at revision `b46c59d3`.
The daily interval is 1440 minutes. Live Bash reads, disabled refusal, restored
reads and write refusal passed. The stored copy and finished history stayed intact.
This patch marks `GITHUB_TOKEN` optional. Public repos need no token. Health is
healthy after the update. Worker bytes, SDK pin and permissions are unchanged.
TypeScript, ESLint, 110 tests and two stable builds passed. The app repo stays
as a required system source at `/.mounts/t3-chat`, with a system sync on a cron and
normal chat read checks. It needs no workspace plugin or run-as grant.
Ordinary external repos keep the workspace plugin permission model.

SDK 0.21.2 was mirrored on 2026-10-12 at
`b24b280206a096682de399cfe3d23171a024f948`. Its tree equals the folder at host commit
`f9642c9a9636f9e4f7807ee160ea90d0ca4da36c`. The README explains the four-part route budget:
a burst of 20, 120/min total, and the first refill about two seconds after a full drain.
Runtime and types are unchanged. Plugins do not need a new SDK pin.

SDK 0.21.1 was mirrored on 2026-10-11 at
`e9d22e99db563356780e2073008adc89dae1f2fb`. Its tree equals the folder at host commit
`c7aa1247`. It adds `errorCode: "invalid_cursor"` to the `files/list` 400, documents the API
rate limits, and carries the list and MCP docs changed since 0.21.0. Typecheck and 48 SDK tests
pass.

Gallery 0.1.23 was published and installed in `personal/home` on 2026-10-11 from the CLI with the
owner's `--identity` (plugin commit `1dab3b7ad93c3b260896084c8d00a3eedb1a14ef`, version doc
`hn7yv4hx7e5qaf3ey18fkqkdxd8g2fmh`). It is the first plugin on SDK 0.21.1. "Load more" now restarts
once from the top on `errorCode: "invalid_cursor"` and skips tiles it already shows. 38 tests,
bundle 248,091 bytes, two builds byte-identical. SDK 0.21.0+ peers want `convex ^1.46.0` and
`react ^19.3.0`, so the Gallery bumped both. The root dropped its prettier config (`0938c10c`), so
a plugin build that runs `prettier --write dist` without its own config now writes 2-space dist
(about 8% bigger). Gallery got a local `.prettierrc` like Council's. Video Player and Chitchat got the
same file on 2026-10-21. A plugin repo whose build runs prettier needs this file, or its committed
`dist` stops matching a plain `build`.

On 2026-10-21 five plugins moved to convex 1.47.0 and were released with new patch versions, because
a new build with the old version is refused at publish ("already exist with a different artifact
hash"): Chitchat 0.8.10 (`a4c9592b`, its bundle back to tab format, 762,536 bytes, file limit back to
900,000), Council 0.2.15 (`b95a7720`), Data Probe 0.4.3 (`40752898`), Gallery 0.1.24 (`47e26fb6`),
and Video Player 0.1.12 (`1d2c0265`). All were published from the CLI with the owner's
`--identity`, and every owner installation on the previous version was updated. The first Chitchat
review stopped with "could not finish its assessment" and called the 26,798-line bundle "a single
minified line"; the retry of the same commit passed. Before a Council upgrade, check that no meeting
is `processing` or `deleting` (`packages/council/README.md`, release gate).

Later on 2026-10-21 every first-party plugin repo moved to pnpm 12 and to one exact version string for
each shared dependency (vitest 5, TypeScript 7, preact 11, happy-dom 21, react 19.3.1, SDK
`ea875be3`). The six plugins whose `dist` changed got new patch versions and were published from the
CLI with the owner's `--identity`: Council 0.2.16 (`1b38092a`), Data Probe 0.4.4 (`363adbe7`),
Gallery 0.1.25 (`cd9451ef`), Video Player 0.1.13 (`6c39a40d`), and GitHub Sources 0.1.2 (`e2874343`,
now linted with oxlint, because typescript-eslint does not support TypeScript 7). Image, PDF and Video
kept the same `dist`, so they got no release. Every owner installation on the previous version was
updated, and no consent changed. A publish can answer "Plugin AI review rate limit exceeded; try again
in Ns". Wait that long and publish the same SHA again. Gmail moved last, as 0.3.9 (see its record
above).

Chitchat 0.8.11 (`3b26f018`) is published, and both owner installations on 0.8.10 were updated. Its
bundle grew from 762,536 to 889,542 bytes (Ariakit 0.4.42 and react-dom 19.3.1). The AI review first
failed three times with "could not finish its assessment" and called the bundle "a single very long
line". That was wrong: the file has 31,438 lines, and the longest has 948 characters. The real cause
was the review's grep: each call scanned at most 200 lines, so one search over the bundle needed more
calls than the review's step budget. Commit `199a9d05` (review policy 19) lets one grep call scan a
whole plugin file, and the next publish passed on the first try. The Chitchat backend was deployed
from `3b26f018`.

Gallery 0.1.26 (`d3b00e3a`, version doc `hn7vet1f2trjqk280v2v86aayx8grsg9`) was published on
2026-10-22 from the CLI with the owner's `--identity`. Before it, a locked row became a normal tile
that asked `download-urls` for it and showed a red failed tile with Retry. Now it is a locked tile
(see the Gallery section above). 39 tests (the new one fails with the branch off), typecheck, two
identical builds; bundle 251,276 bytes. The owner installation in `personal/home`
(`hx7t9966kctjs7b3890dsccjzn8cf7fc`) was updated in place. For the second-user check, Gallery was
added to the `chitchat-qa` allowlist and installed in `chitchat-qa/xfer-qa-0914`
(`hx7k1ccsn7kqq2g8wb2jsyjjqs8grbzn`) with a workspace read grant. As `qa.perm.member` the page showed
`/g4-media/shapes.png` and `speakers.mp4` as locked tiles, and the only `download-urls` call named the
two open images. That check used the former account model. Today, choose Whole workspace
Can view in My file permissions to let Gallery list the root. Installation does not grant Files access.

Gmail 0.2.4 was published and installed in `personal/home` on 2026-10-11 the same way (plugin commit
`4a756dbff2b042eeb6711ad37bf9f74fa45c72ba`, version doc `hn7qf8eb759fkf1s6ennhc5pah8g2yh7`). Its page
files are byte-identical to 0.2.3; the bump only lets the gitlink move past 71 backend, parser and
test commits. Its own Convex backend `kindhearted-mallard-511` was deployed from the same commit.
Gmail's build and its page test need `VITE_CONVEX_SITE_URL=https://kindhearted-mallard-511.convex.site`
(normally in the plugin's ignored `.env.local`); without it the page test fails to load and the built
page has no backend. 429 tests, two byte-identical builds.

SDK 0.21.0 was mirrored on 2026-09-28 at
`973457877210fec8908f26fe17c8d727572aa54d`. All 12 SDK files match the reviewed
Press tree at `2a154f8459438ef3cbaf5b323b72f07ece686dad`. It adds the Mounts API,
scheduled-run envelopes and follow-up types. Typecheck and 48 SDK tests pass.
The GitHub Sources plugin uses this exact commit.

SDK 0.20.6 was not mirrored. SDK 0.21.0 includes its generated Files
`File unavailable` response when an agent loses its original chat access during
a read. Plugin tokens keep their existing workspace scope. No plugin release or
installation change is part of the private-files change.

Press host door update on 2026-09-10: `archive-destination` now also archives a destination
folder that the sealed grant created through `files/write` alone. The host finds that folder by
its own `plugin-name` label; a folder a member or another plugin made still answers zero. Council
needed this: a meeting closed before any recording has only its note folder, and its delete used
to leave `meeting.md` behind. No plugin or Worker code changed; the delete step already called
the door. SDK 0.20.6 is unmirrored and changes only the README (runtime and types unchanged).
Live proof in `personal/home`: QA meeting `1216fbc2` was created, its note folder appeared, and
the page delete archived the folder and the note, cleared the note lock, closed the destination
record at epoch 1 with zero targets, and ended the row as `deleted_tombstone`. Focused tests: 87
pass in `public_api_service_uploads.test.ts`; with the label branch disabled on purpose, the two
note tests fail on `archivedNodes`.

Chitchat 0.8.9 fixes repeated access-feed reads during login renewal. Commit
`ae732fbd95eda047c2c34748eb8a450777a22045` is published as
`hn7qdmwjmpy3a2jwd49v8rpns98e258w`. The native development backend is deployed and all four
enabled installations are updated in place. Their IDs and service accounts stayed the same.
The route test makes 200 renewals with no extra feed reads; the old code made 200 reads.
Live logs show three renewals with no sync call, while background polling continues. Native
typecheck and 307 tests pass. Two builds match; frontend bytes, SDK and host contracts are unchanged.

Chitchat 0.8.8 completes the public API boundary correction on 2026-09-09. Press implementation
commit `1c3de8c60ac413779fb668b895aeaa34fa124153` removes the product-specific runtime and keeps
general identity, member, access-change, service-grant, and Files writer contracts. The compatible
backfill, full hash audits, consumer switch, old-route removal, and strict schema deployment all
finished. Existing chat data, active Files, and pending reader operations were preserved.

SDK 0.20.5 mirror `c004e90d8ec9f91e25c25494d287da7198485870` has the exact same tree as the
reviewed Press SDK. Native boundary commit `140d62bb884a237e6db8ce5e55daa6ebb0ee19d2` shipped as
0.8.7. Final plugin commit `21bb287ff3d3d5fd49ab0887cb22f445eae6d1db` adds reconnect feedback and
ships as 0.8.8, version doc `hn7kmj07gpgzvknwse8snc62298e3fah`. All four enabled installations
were updated in place. Their IDs and service accounts stayed the same. The final root checkpoint
adds this release record and the two verified gitlinks.

Council source commit `6c4550f5c5837d597d764dc9021564b79669882d` uses the public grant URLs.
Live Worker version `75bf2df6-abe4-420e-a476-87a379c26930` changes only those URLs from its prior
live source; room assets and settings stayed unchanged. Unrelated undeployed checkout changes
were excluded from that Worker release.

Final checks passed: Press lint, generated SDK checks, and 6,420 tests; SDK typecheck and 48 tests;
Chitchat typecheck and 298 tests; Council typecheck and 657 tests. Both plugin builds had equal
hashes, and both users received the exact published assets. Independent boundary, permission,
correctness, and separate uniformity reviews passed. Live checks covered renewed login, retained
edits through 51 new roots, bounded history, private access loss, real Markdown copies, manual
sharing, and a pending reader change recovered across an update with the same saved request.
The installed reconnect alert was tested during a delayed login refresh. Public, private, and
ten-part rollover copies reached ready after reconnect; manual sharing stayed detached.

Chitchat 0.8.6 shipped the review fixes on 2026-09-09. Plugin commit
`72fc8d68ed1f4a8eca7c809fa9eead2edd4929e7`, version doc
`hn7shef12zt9wgg06q62j69y618e3pvz`, and Press implementation checkpoint `777e06a6`
own this release. SDK 0.20.3 stays at `4b7d0ee3a83d8348de1b04c9587ba5ba3cdfad4e`.
Two independent correctness reviews and separate uniformity passes found two more bugs, both fixed
and re-reviewed. Press lint and 6,399 tests passed. Chitchat typecheck and 291 tests passed.
Two builds produced equal hashes. All three served assets match the manifest hashes and sizes.
All four enabled installations use 0.8.6; the disabled installation stays unchanged.

Live owner/member checks confirmed stale-edit refusal, one edit retained through 51 new roots,
unopened replies staying unread, and hidden roots staying unread beneath a narrow thread.
Private deletion removed member access before pending copies finished. The owner recovered a
locked copy through Files sync and a confirmed rebuild. The final copy had 55 unique message
markers, including the last accepted message. Copy sequence 63 finished before archive; the file
was archived, its container stayed active, and the recovery entry closed. Archived Markdown was
read through the normal Files editor query. Large-part and lost-response faults have focused
automated coverage; this live run did not inject those faults.

Chitchat 0.8.5 shipped the reconnect correction on 2026-09-09. Its commit is
`ff1d6c5a57a2117c80ec990b378ea94561828034`, version doc
`hn7th9vse0akfcqheysd2bfjf98e1hms`. It fixes reconnect leaving a fully synced channel on
Updating Files. An existing destination with equal source sequences and no unfinished file or
reader run stays ready; queued work and active rebuilds stay pending. Independent correctness
and separate uniformity reviews passed, along with 270 tests, both TypeScript projects, formatting,
and two stable builds. The three frontend files are byte-identical to 0.8.4, so its completed
live UI checks still apply. All four enabled installations use 0.8.5 with preserved accounts,
bindings, grants, and settings; the disabled installation is unchanged.

Final installed owner reconnects returned ready for public, private, and ten-part rollover copies,
with matching applied/source sequences and no errors. The README index also reached ready.
Manual private Files sharing stayed detached. The temporary member was removed through the public
account flow; both backends confirmed its access was inactive.

SDK 0.20.3 and native Chitchat 0.8.4 are the 2026-09-08 rebuild release. The reviewed host
checkpoints are `e03edd4538edf859e9775bf547e9b653e184930a`,
`2db16634be77826332d1201d965d6117cf41ec06`, and
`b50ee1b4ef5990385a36ed0d90d9ad778f02b7d8`. The last owns the download contract and SDK.
SDK mirror `4b7d0ee3a83d8348de1b04c9587ba5ba3cdfad4e` has the same tree,
`e855091b16e22cfce1f8505d31b2f47410d3aee1`, as the root SDK.
Chitchat pins that SHA in package and lock files. Its published commit is
`4fd4a2bef8d0894edd0bf24ca34c053388b71ed4`, version doc
`hn7j0gz71jnb94dh86mjaw9gfh8e0bjs`. Review passed and all three served assets match.
That release updated all four enabled installations. Account, binding, grant, and settings hashes
matched before and after each update. The disabled 0.6.0 installation stayed unchanged.

Press remains on `grand-finch-267`; native chat uses the separate `chitchat` project's development
deployment `exuberant-hippopotamus-790`. No old chat data was migrated or deleted. New transcripts
use a fresh root. After an update, use **Reconnect Files** for existing transcript connections;
updates revoke prior service grants. Reconnection uses the person's current applied consent from
**My file permissions**. It does not restore removed consent or account grants.

Verification passed full Press lint and its 6,366-test baseline, followed by focused checks and
full lint for later host changes; SDK TypeScript and 48 tests; native TypeScript, formatting,
266 tests, and two identical builds. Installed-browser evidence and the final gitlink checkpoint
belong to the same release record. Historical store/invoke releases below describe their own
versioned behavior, not the current native chat backend.

SDK 0.20.1 and Chitchat 0.7.9 shipped to dev on 2026-09-08. The host commit is
`bbe9683ebe2531c91fa519574f094fcf002f1084`; the SDK mirror is
`59c4b2ecd0f39726851217fe3601a31941d36f18`. Their SDK trees both equal
`5fa59521a15f337c0c29e9abef45f4487877618b`. Chitchat pins that SHA in package and lock files.
Its published commit is `7d6491ae593d2a50976454bb5f427358b9c4e306`, version doc
`hn7y0fscsp2psd0wk7ea2we6j18e1gmy`. All four served files match the reviewed build. All four
active installations updated with accounts, settings, grants, bindings, and usage unchanged.
The disabled 0.6.0 installation stays untouched. This entry and the gitlink record the release.

Host execution errors now use HTTP 500. The deployed edge replaced 502 bodies and hid the
size-error code. Native checks prove that 500 keeps the message, run ID, and size code.
Complete plugin 400/409/500 responses still use outer 200. Exact encoded 16 MiB ASCII and
Unicode replies, empty 204, saved writes after failure, and the 35-second deadline passed.
Chitchat 0.7.9 send/reply checks each saved one revision-1 document and completed the run.
Full shared app lint and 6,323 tests passed; SDK tests/typecheck and all 434 Chitchat tests
also passed. The runner is unchanged from the strict version recorded below.

SDK 0.20.0 and Chitchat 0.7.8 shipped to dev on 2026-09-08. The reviewed host commit is
`728b7dba00101dbbd109de0ff6dd6f74719d1542`; the equal SDK mirror is
`5e7cdcb4c0e2420aebcd93720fd313ba9b90df51`. Chitchat pins it in both package and lock files.
Its published commit is `02b93081853288a18986d8185c715d1e102a54b7`, version doc
`hn7py2fw70j4rxk0mwaerfqg4d8e1xjv`. All four served files match. All four active installations
updated with their service accounts, grants, settings, and usage preserved. The disabled,
cleanup-fenced 0.6.0 installation stays untouched.

The strict runner is Worker version `51484660-72a5-40c9-b0d1-a4ca61c02d0a`. Native checks
passed complete encoded 16 MiB ASCII and Unicode replies, plugin error bodies, empty events,
saved writes after failure, the 35-second invoke deadline, and Chitchat send/reply persistence.
All 426 baseline store/scope docs kept their IDs and hashes at that checkpoint. Its native
error-code check found that the deployed edge replaced host 502 bodies. The 0.20.1/0.7.9
release above fixes that failure. See
`../app-playwriter-harness/references/plugin-backend-execution.md` for the native checks.

SDK 0.19.1 and Chitchat 0.7.7 shipped to dev on 2026-09-07. The reviewed host is
`814d617570351e8941548814d1849a16e5434c98`; the SDK mirror is
`ed27f96f0d5f735672f7f91bf5da59b033fae655`. Chitchat pins that SDK in its package and lock files.
Its published commit is `f705ff523ea211713e895d9e4c3a560a9500896e`, version doc
`hn7gyxadvs8az1v388qxd1c25h8dy7bq`. All four served files match the local hashes and sizes.
The commit containing this entry and the gitlink is the final release checkpoint.

Policy 15 passed all 14 frozen live review cases: eight harmless passes and six supported harmful
rejections. The regular agent reads the hidden source mount through Bash. Real Chitchat and Council
artifacts completed in the 64 MB review runtime; separate Node tools use 512 MB. These are runtime
limits, not peak heap measurements. Earlier terminal verdicts remain as history.

The three active-workspace Chitchat installations now use 0.7.7. Both Council installations remain
enabled on 0.2.11. The cleanup-fenced Chitchat installation stays disabled on 0.6.0. All six original
stores preserved their 400 documents, 45,690 bytes, and scope hashes. The Council app commit
`d9da4765875c977db92af94c8231f00b327ee978` adds tests/docs only; no Worker deployment was needed.

Native owner/member checks passed message and reply source preservation, editable file and folder
labels, member locks, manual sharing after channel removal, private folder recovery, and output
recovery after uninstall/reinstall. All 70 approved legacy nodes were converted and preserved; the
strict schema has no old writer fields or migration bridge.

Plugin runs keep their platform baseline of exact-source download, sibling Markdown writes, and
activities. Every staged write also reloads the live run, installation, source node, actor membership,
and the actor's `content.write` on that source in both the prepare and publish transactions. Removing
the actor or their source-file authority stops an in-flight output. The intrinsic read-only lock is a
second post-ACL gate: plugin output cannot write into a locked destination. An upload accepted before
its node locks still finishes and starts its `files.upload.completed` runs. Those runs do not bypass
locks on their output destinations. Lock refusals settle the plugin call with the existing `conflict`
code and zero output writes; see `../files-read-only/SKILL.md`.

`/api/v1/activities/start` consumes the run API call before a separate activity mutation writes the
activity. That mutation must recheck that the installation is still enabled on the same version and
tenant, that the actor still has an active workspace membership, and that the triggering file is
still active in that tenant. This closes uninstall, upgrade, disable, actor-removal, and source-archive
races between route authorization and the durable write.

`packages/bonobo-plugin-sdk` is a root-repo folder mirrored to the standalone `<owner>/bonobo-plugin-sdk` repo (release = fresh clone of the mirror, copy files, commit, push). The Gallery, Video Player, Council, and Chitchat plugins pin the SDK by commit SHA in `package.json` + `pnpm-lock.yaml`. The Video Player (`plugins/bonobo-plugin-video-player`, repo `<owner>/bonobo-plugin-video-player`) is scaffolded from the Gallery — same build pipeline and release rules; it declares one file view for `video/mp4`, `video/webm`, and `video/ogg` and needs no publisher secrets.

**Run the review round before the release commits.** A reviewer usually finds something to change, and a change inside the SDK folder or inside a plugin submodule moves a commit. When that happens, release again before you commit the root gitlink: mirror the SDK again, then re-pin and republish every plugin that has to move. A docs-only or test-only commit inside a submodule still moves the commit, so it still needs a republish, or it waits for the next release and the gitlink stays where it is. Never commit a gitlink that points past the published commit. The 0.13.0 round broke this rule twice. 0.13.1 exists for two reasons at once: the SDK needed a version number for the dead-import removal, and the release repaired both chain gaps.

- SDK 0.8.0 (mirror commit `364304f80ea9c97f8424d2fd3609ff09ab74d748`) added the window bridge and CAS surface: `BonoboPublicDoc` (with `byteSize` and `writeMode`), `data.watchWindow(...)` returning `{ unsubscribe, loadOlder }`, window updates carrying `hasMore`/`atCapacity`/`incomplete`, per-operation write result types, and `expectedRevision` on the four keyed writes. The wire protocol is additive — an older host simply never answers the window messages — but the write result TYPES narrowed honestly (put no longer echoes `key`), so plugins keep the client-generated key themselves. Two contracts pinned by tests: `expectedRevision: 0` must reach the wire (the SDK spreads on `undefined`, never on falsiness), and a watch death with no host explanation delivers exactly one argument — the info object is passed only when the host sent a `reason` or `message`.
- SDK 0.9.0 (mirror commit `6e43f24f27c4c2895b6d5ef158c4c5b28c932ba4`) replaced the `bonobo:data-*` bridge with a page-owned `ConvexClient`: init now carries `convexUrl`, the SDK exchanges the page token for a plugin-session JWT at `POST <apiOrigin>/plugins-ui/session-jwt` (one refresh-and-retry on 401), and the window manager moved from the host into the SDK. The token budget is retired — refusal reasons are only `invalid` and `capacity` — and refusals are delivered async so subscribe never throws. SDK 0.9.0 made writes always resolve and pinned the `_nay` message to "Failed to write plugin data"; the current SDK also names a caught transport or runtime failure `unavailable`. `members.resolve` never rejects (`{}` on failure), and the client closes on `pagehide` / re-creates after a bfcache restore. Chitchat 0.1.4 is the first consumer.
- SDK 0.9.1 (mirror commit `313a0693b0722ab1021728c034d686e4bd9899e0`) made the JWT exchange retry transient failures. The Convex client treats one null token as final, so a thrown fetch, a 429 from the exchange bucket, or a 5xx used to permanently de-authenticate the page; the exchange now retries those three shapes up to three attempts with 1–2s backoff, while a hard refusal still answers null right away. Also: the README warns that a `no-referrer` page policy makes the browser send `Origin: null` on the exchange (refused), and the d.ts says the exchange never extends the session (the host token refresh does). Chitchat 0.1.5 is the first consumer; the stale data-bridge comments listed here earlier rode along in that release.
- SDK 0.9.2 (mirror commit `d32091deb17af467229ba980b73b2b09c01d4eaa`) widened the public surface in two places: `BonoboCapability` gained `workspace.files.create-read-only`, and the README's service-upload request body gained the required `readOnly` and `nonCollaborative` fields. The pushed mirror at that commit also carries a third change the committed folder never had: its `BonoboCapability` already lists `plugin.data.user-write`, with the docblock bullet and a README capability bullet, all under the `0.9.2` label. Every committed `index.d.ts` back to 0.1.0 lacks that member — but a pin resolves the mirror, not the committed folder, so a plugin that pins this SHA can name it. Measured 2026-08-23 against Council's resolved copy in `plugins/bonobo-plugin-council/node_modules`: `frontend.js` and `frontend.d.ts` are byte-identical to HEAD, while `index.d.ts` (the four-line docblock bullet plus the union member) and `README.md` (one capability bullet) differ. So `0.9.2` already names two different contents and already breaks the version rule below. In the monorepo the member is still uncommitted and lands with 0.9.3. The two older mirror pins — `313a0693` (0.9.1) and `a06c3c4` (the Gallery and Video Player pin) — were not inspected, so this bullet claims nothing about what they carry. Council 0.2.0 is the first consumer and already pins that exact commit in `plugins/bonobo-plugin-council/package.json`, resolved to `0.9.2` in its lockfile. The mirror is pushed, so do not push a second 0.9.2 mirror and do not re-pin Council: re-pinning rewrites its lockfile and therefore its build inputs for nothing. A release only has to confirm the pinned SHA still resolves to `0.9.2`.
- SDK 0.9.3 (NOT mirrored yet — the repo folder no longer matches any published tarball) started as documentation: `frontend.d.ts` and the README now state the frame ceiling of 24 server subscriptions on `watch` and `watchWindow`, beside the 8-slot and 6-interval caps they already named. That ceiling was undocumented and untested, and it fires first — a grown window spends one subscription per interval, so four of them refuse the fifth watch. `frontend.test.ts` now pins it. The version had to move off `0.9.2` because one version number must never name two contents. `0.9.2` already breaks that rule: the pushed mirror carries the `plugin.data.user-write` entry the committed folder lacks (see the 0.9.2 bullet above), so the folder was never byte-identical to that mirror. The bump keeps the label from naming a third content. Until someone pushes the mirror, a further public-surface change may ride along in `0.9.3`; after the push, the next one is `0.9.4`. Four such changes have ridden along already, so 0.9.3 is no longer documentation only, and the third one below is a removal. First, `BonoboCapability` gained `plugin.data.user-write`. The host has accepted that capability since the Chitchat commit `67278bc2`, and the `d32091d` mirror already exports it under the `0.9.2` label (see above). Against every committed `index.d.ts` this is a union widening and therefore a published-type change by the version rule below. For a `d32091d` consumer — Council is the only one today — the 0.9.3 capability entry changes only the docblock wording (the "frame" sweep below), not the union. Second, `fetchJson` now answers `Promise<unknown>` instead of `Promise<any>`. It is the call that hands the frame data from outside the app, and outside data starts as `unknown`. No Council code calls it, so nothing breaks today; a TypeScript consumer that reads fields off the answer now has to check the shape first. `frontend.js` carries the matching JSDoc, so its bytes changed too even though its code did not. `frontend.test.ts` pins both the declaration text and that JSDoc, because `pnpm --dir packages/bonobo-plugin-sdk run typecheck` passes `--skipLibCheck` and therefore never type-checks `frontend.d.ts` itself, and because `any` is assignable to `unknown`, so the two files can disagree forever without a compile error. "Never type-checked" is not "never read", and the single `frontend.js` argument does not bound the program either: ten JSDoc `import("bonobo-plugin-sdk/frontend")` types in `frontend.js` self-resolve through the package `exports` map, so `tsc --listFiles` lists `frontend.d.ts` and a syntax error planted there fails the gate loudly. Only its types and its prose ride free, which is what the test is for. Measured 2026-08-23, after a reviewer read the single file argument as proof that no gate reads the file at all. Third, `frontend.js` no longer exports `bonobo_ui_create_data_api`. Read this one first: it is the only removal of the four, and no type change announces it. `frontend.d.ts` never declared the symbol, and its own docblock always sent plugin code to `bonobo_ui_connect` instead, so a typed consumer could not name it anyway — but `frontend.js` is the file the browser loads, and an `export` there is a real runtime symbol whatever the `.d.ts` says. It was kept only as a test seam, and `frontend.test.ts` now reaches the same code through `bonobo_ui_connect` and its fake Convex client, so dropping the seam costs nothing. A plugin that imported the file and called the function directly would break at load; no plugin does today. Say it in the mirror commit message anyway, because a consumer would otherwise meet the removal at runtime. Fourth, three strings a member can read on screen changed from "page" to "plugin frame": the missing-bridge-fragment error, the `capacity` watch-death message, and the token-refresh timeout. Plugin code renders these verbatim, so this is behavior, not a comment. The same SDK serves a plugin page and a file view, and a member sitting in a file view is not on a page. A new docblock at the top of `frontend.js` states the split it follows: the internal notes may keep saying "page" for both kinds, but any text a member can end up reading must say "plugin frame". A plugin whose own tests assert the old wording fails. Council's tests never check these three strings, so Council is safe. The README rode along as documentation only, in two places. Its canonical listing example gained two shape checks, because `fetchJson` answers `unknown` now and the old example read `page.items` and `error.status` straight off a value it had not checked. Its host-route table gained the `files/touch` and `activities/start` rows with their limits, plus one bullet each on how the triggering upload scopes them; both request and response types have been in `index.d.ts` since 0.9.2, so this is the prose catching up and not new surface. The `BonoboCapability` docblock was also swept: every bullet that reaches the frame now names UI pages and file views, or says "frame" for what they share. In the README that sweep reached the capability bullets and the four subscription-budget claims on `watch` and `watchWindow`, which now say "frame" like the d.ts. It stops there on purpose. The narrative passages still say "page" — the sandbox and token model, the postMessage direction labels, "the page's own Convex client" — because a file-view author reads those and is right anyway. The pagination "page" is a listing page, a different word. So the rule to carry forward is about limits, not about the word: state a cap over the scope it is really counted over. The counters are closure state in one SDK client, so a file view gets its own 8 slots and its own 24 server subscriptions. "8 per page" left a file-view author no correct reading — neither "it does not apply to me" nor "I share it with a page" is true — while narrative "page" costs them nothing. The mirrored `0.9.2` still says "per page" on `watch`, so expect a mirror diff much wider than these four changes.
- SDK 0.9.3, fifth ride-along change: `data.watch` now delivers `{ docs, truncated } | null` instead of `BonoboPublicDoc[] | null`. This is a breaking callback change and it is the one to read first, because a plugin written against the old shape does not fail to compile against JavaScript — it iterates an object and throws "is not iterable" at runtime, or silently renders nothing. The server has always computed `truncated` (it says the read hit its own `limit` and the documents past it are not in `docs`); the SDK dropped it, so a page could not tell a complete list from a first page and the documents past the cap disappeared with no sign. The second parameter stays reserved for death info, so the death contract is unchanged and its two arity tests still pass. `frontend.d.ts` gained `BonoboUiDataWatchUpdate`, and `frontend.test.ts` pins the declaration text for the same reason the `fetchJson` test does — `typecheck` passes `--skipLibCheck` and never reads that file. The same release also states the third cause of a window's `atCapacity`/`incomplete` pair: re-reading an overflowing range splits it in two, so the repair needs a free interval AND two free frame subscriptions, and when it cannot start the documents pushed out of that range are gone from the window for good. Chitchat is the first consumer.
- SDK 0.9.4 (mirror commit `7d208bcf626499dfeebe0e9dbd10a11a94674234`, pushed 2026-08-24 — 0.9.3 was never mirrored, so **0.9.3 will never exist as a published tarball**; this one release publishes both sets of changes at once, and its commit message names the `bonobo_ui_create_data_api` removal). Two public-surface changes. First, **watch and window deaths now name five reasons** instead of two: `denied`, `session_expired`, and `unavailable` join `invalid` and `capacity`. `session_expired` and `unavailable` are split from the _same_ opaque Convex `queryError` using the SDK's own `tokenExpiresAt`, because the server cannot tell the frame which it was; that seam had to be threaded as a fourth dep through `create_convex_data_deps` into `create_documents_window`, since `tokenExpiresAt` lives in `bonobo_ui_connect`'s closure. Only `unavailable` logs. A bare death now means only "the SDK could not start it", which is why `frontend.d.ts`'s `BonoboUiWatchDeathInfo` doc lists all five — `reason` is a plain `string` in the type, so that doc is the only place an author learns what to switch on, and a test pins it. **Reading a `reason` at all is new; a plugin that switched on nothing still works.** Second, a **theme channel**: `bonobo:init` gained an optional `theme`, a nonce-checked `bonobo:theme` message follows every switch, and the client gained `theme.current()` / `theme.subscribe(cb)`. `frontend.d.ts` gained `BonoboUiTheme`, `BonoboUiThemeToken`, and `BonoboUiThemeMessage`. Both are additive on the wire — an older host sends no theme and `current()` stays `null`. The README's bridge table, its `client.data.watch` death contract (it claimed a bare null means access is gone — now false), and a new `client.theme` bullet rode along. Chitchat is the first consumer.
- SDK 0.9.4, third ride-along change (in the 0.9.4 mirror commit above): **`members.list({ limit, cursor })`** and the `workspace.members.read` capability it needs. `BonoboCapability` gained the member, with its docblock bullet and a README bullet; `frontend.d.ts` gained `BonoboUiMember` and `BonoboUiMemberListResult`. It rides along rather than taking 0.9.5 because 0.9.4 has never been published, and the skill already carries one label (0.9.3) that will never exist. Read the refusal contract before using it: `list` never rejects and **never answers an empty roster for a refusal** — success resolves `{ _yay: { members, cursor } }`, every refusal `{ _nay: { name, message } }`, and `name` reuses the four watch-death words plus `not_consented` for the one an admin can fix. `members.resolve` beside it makes the opposite choice (a denial resolves `{}`), which is why the two are documented apart: resolve turns ids into names and enumerates nobody, so an empty map there costs nothing, while an empty roster would read as an empty company. The `list_members` door and its capability are the host half and are described under "The workspace roster" above.
- SDK 0.9.4, fourth ride-along change (in the 0.9.4 mirror commit above): **`client.scopes`** — `create`, `setPrincipal`, `removePrincipal`, `delete`, and `listPrincipals`, over the host's `user_manage_scope` mutation and `watch_scope_principals` query. `frontend.d.ts` gained `BonoboUiScopePrincipal` and `BonoboUiScopeResult`. It rides along for the same reason the roster did: 0.9.4 has never been published. Three rules are in the type's own docblock and in the README, because a plugin author cannot infer any of them from the call signatures. **Name every collection in the one `create` call** — a scope built one collection at a time leaves the rest readable in between and costs one scope per collection against the member's cap of 50. **Render no placeholder for what a member cannot read** — the read doors hide an unproved scope's documents completely, so a list built from a watch already shows nothing, and a "locked channel" row would tell the member the channel exists. **Say that the organization owner reads everything**, because the owner passes every permission check before any grant is read. The host half is under "Private scopes" above. Chitchat 0.2.0 is the first consumer.
- SDK 0.9.4, fifth ride-along change (in the 0.9.4 mirror commit above): **`client.scopes.watchMine`**, over the host's new `plugins_data.watch_my_scopes` query, with `BonoboUiScope` in `frontend.d.ts`. It answers the question the other five cannot: which private ranges am I in? A plugin mints its own scope ids, so once a scope hides a key range nothing the plugin stores publicly points at it, and a rangeless read is defined to return only unscoped documents. Chitchat found this the hard way in the browser — a member created a private channel, the create calls all succeeded, and the channel vanished from the sidebar for everybody including its author. It is a watch, not a one-shot read: somebody adding this member to a range has to reach the page without a reload. It spends one subscription slot like any other watch and dies the same way. The pattern for a consumer is: keep the last live `watchMine` list, open one ranged read per scope beside the public one, and drop a scope's documents only when a later non-null full list omits it. A ranged watch death alone does not prove departure.
- SDK 0.9.4, sixth ride-along change (in the 0.9.4 mirror commit above): **`data.watchRecent`** over the host's `watch_recent` (described beside `watch_documents` above), and **`MAX_WATCH_SUBSCRIPTIONS` raised 8 → 16**. The call takes `{ collection, limit, order?, since?, before?, scopeId? }` and delivers the same `BonoboUiDataWatchUpdate` shape as `watch` — `docs` replaces the whole list, ordered by creation time — through the same slot, death, and `invalid`-at-birth rules; the fencepost-direction pairing is judged by the server, so a mismatch dies as a bare null, not `invalid`. The raise exists because the scopes pattern above killed the old budget: one ranged read per private scope means a chitchat-shaped page at two private channels already spent its 8 slots on rails alone. 16 stays coherent under the unchanged 24-server-subscription ceiling — three fully-grown windows (18) plus six plain watches meet it exactly — and the resource-model bullet above carries the recomputed example. Chitchat 0.3.0 is the first consumer and pins the `7d208bcf` mirror commit in its `package.json` + lockfile; it was published from its repo commit `6d45522c` on 2026-08-24 (the release commit carries the unpublished 0.2.0 private-channel work and the 0.3.0 views together, because 0.2.0 was never published).
- SDK 0.9.5 (mirror commit `eeb091e83d1a4e4fa4a177b2b5145111b2ca52de`, pushed 2026-08-25) adds **`data.watchChanges`** over the host's `watch_changes`: one collection in **update** order, `{ collection, limit, updatedSince?, scopeId? }`, same `{ docs, truncated }` delivery, same death reasons, and the same 16-slot / 24-server spend as `watch` and `watchRecent`. An edit or a soft-delete of an old document surfaces here; `watchRecent` stays creation order on purpose. `watch_changes` never reads the usage doc. Chitchat is the first consumer: it drops the reactions window, the replies window, and the thread watch, and spends those three slots on per-collection feeds so frozen HTTP rows can update. That first ship documented `updatedSince` as exclusive (`gt`); 0.9.6 below corrects the tie rule after the host query became inclusive.
- SDK 0.9.6 (mirror commit `2eed44c39cf7672342f5ad5049717d0b84b81c00`, pushed 2026-08-26) documents the `watchChanges` **tie rule**: `updatedSince` is an inclusive lower bound. Same-millisecond writes share one `Date.now()`, so copying the newest applied `updatedAt` and asking `gte` re-delivers that millisecond (merge dedups). Advance the cursor only when a later `updatedAt` arrives. If a truncated delivery is entirely tied to that millisecond, pass `newest + 1` so the live query can leave those 100 rows. That step can permanently skip tied rows past the first 100 when 101 or more documents in one collection and scope share the same `Date.now()` millisecond, reachable only through parallel bulk imports on the batch door (three 50-document mutations in one millisecond); replies and reactions have no heal for it, and messages heal one page. The host query `watch_changes` is `gte` as of the matching app commit. The SDK runtime still only forwards the number. This version also raises `MAX_PAGE_SERVER_SUBSCRIPTIONS` 24 → 100: a backstop for buggy or hostile pages, not a budget honest plugins design against. Slots (16) and intervals (6) shape a page; 16 × 6 = 96 stays under 100. Chitchat 0.5.2 is the first published consumer of the host inclusive-fence change. Chitchat 0.5.3 adds companion-list backoff but still ships the 0.9.5 pin (cap 24 baked into that bundle). Chitchat 0.5.4 is the first published consumer of the 100-subscription backstop.
- SDK 0.9.7 (mirror commit `bc61bbbbf0374f121bd99ebde01c57be4a13e6c0`, pushed 2026-08-30) adds `deleted` and `membershipRevision` to every successful scope result, adds the same revision plus durable per-collection `appendActivity` with `sequence` to each `watchMine` scope, adds optional `expectedPrincipalCount` to `removePrincipal` and `delete`, adds `createWithDocument` for one-transaction private setup with one page-write rate charge, and changes `listPrincipals` to a validated Result. Exact principals or exact null resolve under `_yay`; a query failure or malformed response resolves the stable `_nay unavailable`, so absence cannot be confused with a broken read. Append activity is the last successful scoped append, its sequence counts every new accepted append, both commit with the document, and neither changes the membership revision. The revision orders a Leave result against a later re-add even when Convex merges both subscription changes into one final live value. A manager cannot demote themself with `setPrincipal`; they leave through `removePrincipal`. A member may leave their own scope without `manage`; the last active principal's leave deletes the live scope and grants while stored documents remain behind the released-range fence. `listPrincipals` and the count check omit inactive or deleted workspace members whose grants are waiting for cleanup. When the last manager leaves a shared scope, the host promotes the remaining active user principal with the lowest stable ID to `manage` in the same mutation. Caught data-write and scope-change failures name their stable fallback `unavailable`, so plugins can tell an uncertain call from a definite backend refusal. Its `frontend.d.ts` and README also document these fallbacks and the `putOwned` create-only shared-squat recovery; the runtime already forwards `expectedRevision: 0` and the `watchMine` result unchanged.
- Chitchat 0.5.5 (plugin commit `e5f9b26f0fbfb1195199ee3ea159ef59816d5f1c`, pushed 2026-08-30) is the first consumer of SDK 0.9.7 and pins mirror commit `bc61bbbbf0374f121bd99ebde01c57be4a13e6c0` in both package and lock files. Its reviewed host and root SDK source are root implementation commit `be361ac78e8799db0ac3c0093dadde6875b601d1`. The parent root commit that records this entry and gitlink is the release checkpoint.
- SDK 0.9.8 (mirror commit `634f4736f8169bf78ff5e4c8f0b7575539cfc3db`, pushed 2026-08-31 after the plan-4 review pass, so the tarball matches reviewed content) is the backend-invoke release. `BonoboCapability` gained three members: `workspace.files.own-write`, `workspace.files.own-access`, and `plugin.backend.invoke` — a published-type widening by the version rule below. `index.d.ts` gained `BonoboInvokeRequestedEvent` and `BonoboInvokeRequestedEventInvoke` (the envelope an invoke run receives; its doc says to read identity from `actorUserId` only, because `invoke.input` is page data), and `BonoboFilesWriteRequest` gained `access?: { readOnly?: boolean }` plus a rewritten authority docblock: an upload run writes siblings, an invoke run writes inside the plugin's owned folders. Three capability docblocks stopped being true and were fixed: `workspace.files.read` now also reaches backend runs, `workspace.files.write` reaches three doors for a sealed service grant (service-uploads, `files/write`, `plugin-archive`), and `plugin.service.connect` is publisher-registered, not Council-only. The frontend gained `client.backend.invoke({ endpoint, input?, serializationKey? })` resolving `BonoboUiBackendInvokeResult` — it never rejects; `_nay.name` is `busy` for the 409 serialization lock and the 429 rate bucket alike (both carry `retryAfterMs`), `denied`/`session_expired` split on the SDK's own session clock, `invalid` for a refused request, `unavailable` for a transport failure, a failed backend run, or a malformed success body. A non-2xx `pluginStatus` still resolves `_yay`, because the backend answered. `frontend.test.ts` pins the request shape (omitted fields stay out of the body), the status mapping, and the declaration text. The README documents the invoke contract (identity, idempotency — the host dedupes nothing — and serialization), the new run capabilities and plugin-file routes, and the generalized service-grant registration.
- SDK 0.10.0 (mirror commit `662aa6974b0db5fdaadb7d00f7b019c5e88a98a4`, pushed 2026-09-02) renames the bridge nonce from `bridgeNonce` to `nonce` in the URL fragment key, in every `bonobo:*` message field, and in `frontend.d.ts`. This is a wire-contract change, so it is a breaking release: a host on this commit does not answer a frame running any 0.9.x SDK, and a 0.9.x frame never gets past ready. Every plugin that pins the SDK (Gallery, Video Player, Council, Chitchat) had to re-pin the 0.10.0 mirror commit and republish before the host change reached a deployment those plugins are installed on; no compatibility shim exists on either side by the clean-slate rule. The same release **replaces the theme vocabulary**: `tokens` no longer carries 14 role names but the app's nine numbered colour scales under their real `--color-<scale>-NN` names (104 entries), `BonoboUiThemeToken` is gone and `BonoboUiTheme.tokens` is `Record<string, string>`, and the SDK now applies every theme to the frame document itself (root custom properties plus the app's `light` / `dark` class) — see the bridge bullet above. A plugin that wrote the old roles into its own properties (Chitchat's `apply_theme`) drops that code and reads `var(--color-…)` directly. The release also adds the wake-auth poll that pauses Convex before an expired session reconnects, plus docblocks that state what the fragment values are and are not for (see the bridge bullet above), the token lifetimes, and that secrets never reach a frame.
- SDK 0.11.0 (mirror commit `10a57958c006b84baccbb8025eafd01b3d411dd8`, pushed 2026-09-02 after the review pass) reads the plugin-session JWT from `bonobo:init` and every `bonobo:token` (`jwt`, `jwtExpiresAt`; optional in `frontend.d.ts` because an older host sends none), pins `initialAuthTokenReuse: true` on the frame's ConvexClient, and answers the client's plain auth ask from the stored JWT while it is fresh (60-second margin). A forced ask — the client's own expiry timer, or a server refusal — is always one host refresh whose `bonobo:token` answer carries both credentials, even when a REST 401 already rotated the pair a moment earlier: the client schedules its next ask from the delivered JWT's `exp - iat` as if it were issued at that moment, so a stored JWT issued earlier would push that ask past the real session end (the review of 2026-09-02 caught this; the SDK test "a forced refetch after a REST rotation still refreshes through the host" pins it). The exchange runs only when the host sent no JWT, or when a refresh answered without one. Additive on the wire: a 0.10.0 frame on this host keeps exchanging (the old-code baseline of 2026-09-02 showed TWO exchanges per Chitchat startup, the second forced by the client right after it confirmed the first, which `initialAuthTokenReuse` removes), and a 0.11.0 frame on an older host keeps exchanging too. One behaviour moved with the JWT: a page that sleeps holding a fresh JWT and wakes to find its session doc revoked (only an explicit `revoke_ui_session` during the sleep can do this; expiry cannot, because the JWT expires with the doc) now reconnects with the stored JWT, gets null from the doors, and dies as `unavailable` instead of re-minting through the exchange's 401. That matches the online revoke outcome (`denied`), where a reload mints a fresh session. The expiry path itself was proven in the browser on 2026-09-02 with the marketplace reference's offline re-mint recipe: after a real renderer suspension past a 90-second test TTL, the wake sent one host refresh, the host answered it with a re-minted session and its JWT, and the frame kept its nonce, draft, and live subscriptions.
- SDK 0.12.0 (mirror commit `49b87d4e5bf51bb471ba79444dc2a5e82bc05a16`, pushed 2026-09-02 after the review pass) gives a plugin the frame's own Convex client: `bonobo_ui_connect()` resolves `convex` (the authenticated `ConvexClient` the wrappers run on) and `api` (typed references to the 13 plugin doors), so `client.convex.onUpdate(client.api.plugins_data.watch_documents, args, cb)` type-checks against the app's own argument and result types. The types are generated from the app: `packages/app/scripts/plugin-sdk-api-entry.ts` exports the type of `api.plugins_data`, `scripts/generate-plugin-sdk-types.ts` emits it with the TypeScript API from the full `tsconfig.app.json` program (an entry under `convex/` would be listed by Convex codegen and make `api` self-referential, so it lives under `scripts/`), inlines every app-local alias textually (`Id<"users">` becomes `import("convex/values").GenericId<"users">`, `plugins_data_RefusalName` its literals), and writes `packages/bonobo-plugin-sdk/convex-api.d.ts`, which imports only `convex/server` and `convex/values`. `pnpm run check:plugin-sdk-types` regenerates into a temp file and fails on any diff; it runs inside the app `lint`. Inside the SDK every `anyApi.plugins_data.X` became a reference from that file (one `/** @type {any} */ (anyApi)` cast site), which found a real contract mismatch on the first typecheck: `append` had `clientRequestId?` while the door always required it, so the option is required since 0.12.0. `BonoboUserId` (`GenericId<"users">`) is exported because a plugin has no `convex` package of its own to import the id type from. What a direct call gives up is in the README: nothing is counted against the SDK's subscription slots and the server enforces no per-frame cap, no `null` is turned into a death reason, and the plugin-session JWT is resolved to a member only by the doors — `ai_chat.test.ts` pins that `thread_create` refuses it while letting an anonymous member through, `users.test.ts` pins `get_anagraphic`. `frontend.test-d.ts` compiles under `--strict` with `@ts-expect-error` lines that must keep failing. Additive on the wire; no host runtime change rides along.
  Mirror follow-up `2cb043bbe0d2373314ffddd26a421603fad2ec51` (pushed 2026-09-02, after the second review) changes `README.md`, the `convex` docblock in `frontend.d.ts`, and one `frontend.test.ts` comment: a member query with the plugin JWT throws `Unauthenticated` (only a few, like `users:get_anagraphic`, answer `null`), and `check:plugin-sdk-types` reads the working tree, so the regenerated file must be committed with the door change. `frontend.js`, `convex-api.d.ts` and `package.json` are byte-identical to `49b87d4e`, so no plugin re-pins for it; the next real SDK release picks it up.
- SDK 0.13.0 (mirror commit `b402cb468f1713e169a91e848d1a28534516f199`, pushed 2026-09-02) is the shrink to primitives, breaking on purpose and with no deprecation release: `client.data`, `client.members`, `client.scopes`, `watchWindow`, the window manager, the death-reason mapping and its types, the subscription budget and its constants, and `create_convex_data_deps` are deleted (`frontend.js` 2053 → 711 lines, `frontend.d.ts` 873 → 424), together with their tests and README sections. What stays: the handshake, `context`, `getToken`, `refreshToken`, `fetchJson`, `backend.invoke`, `theme`, `convex`, `api`, `BonoboUserId`, `BonoboPublicDoc`, and the message types. `client.convex` is now a `ConvexReactClient` from `convex/react` (same options as before: `expectAuth`, `unsavedChangesWarning: false`, `initialAuthTokenReuse: true`; the same `setAuth(fetch_convex_jwt)` wake behaviour; the same `pagehide` close), so a plugin wraps its tree in `ConvexProvider` and uses `useQuery`, `useQueries`, and `usePaginatedQuery` directly; `react` is a peer dependency and a plugin never builds a second client. New `client.session` carries `expiresAt()` and `fetchJwt`, which is how a page tells a lapsed session from a lost connection when a query throws. The host change that rides along is the `watch_documents_page` door (see the read-side bullet above); `convex-api.d.ts` is regenerated with it. A consumer proof compiled a fresh project against the mirror tarball with `--strict`: a call without `paginationOpts` is TS2345, and the typed hooks resolve the door's `PaginationResult` element type. One leftover from the shrink stays on purpose: `convex` is a normal dependency while `react` is a peer, so a plugin that imports `convex/react` itself must resolve the same `convex` install as the SDK. The README says so, and only Chitchat is exposed to it, because the other three never import `convex`. The other leftover was the unused `BonoboPublicDoc` import in `frontend.d.ts`, and 0.13.1 below removed it. The review round then left the chain out of line in two places: the mirror sat at `1b14332973c10c67b90da39d4e4571f459393200`, one docs-and-tests commit past the published tarball, and the Chitchat gitlink sat at `f299c5460b3ae457de3464d51b9260b4c6d24321`, one test-and-README commit past the `119f3c06…` its published version row names. Nothing installable was wrong, but the chain no longer matched itself, so 0.13.1 re-released all four plugins to line it up.
- SDK 0.13.1 (mirror commit `562d39ea505eb0eea752844efd9c895326137d43`, pushed 2026-09-02) removes one dead line: `frontend.d.ts` imported `BonoboPublicDoc` and never used it. The type stays exported from `index.d.ts`, but no plugin imports it today (Chitchat only names it in a docblock and validates that shape with its own Zod schema), so the export is kept for plugin authors, not for a current consumer. Nothing else changed, so the public surface is the same as 0.13.0. It still takes a version number, because the change edits a shipped file and one version must never name two contents. All four plugins re-pinned this SHA and were republished, so for every plugin the pin, the submodule HEAD, the remote HEAD, the root gitlink, and the published `sourceCommitSha` name the same commit again.
- SDK 0.14.0 (mirror commit `ae1fcfb182c40233f7fe79c4b43f047a70d13b54`, pushed 2026-09-03 after the review pass) drops `Ui` from every frontend name. The company is `bonobo-senate` and the app is `bonobo-senate-press`, so the one brand word both share is `Bonobo`; `index.d.ts` already used it for all 24 of its types, while the frontend entry carried a second prefix that only said "this is the frontend entry" — which the import path `bonobo-plugin-sdk/frontend` already says. This is breaking, with no deprecation release, no aliases, and no re-exports of the old names, by the clean-slate rule. The full mapping is thirteen names:

  | Old | New |
  | --- | --- |
  | `BonoboUiFrontendClient` | `BonoboClient` |
  | `bonobo_ui_connect` | `bonobo_connect` |
  | `BonoboUiPageContext` | `BonoboPageContext` |
  | `BonoboUiFileViewContext` | `BonoboFileViewContext` |
  | `BonoboUiContext` | `BonoboContext` |
  | `BonoboUiTheme` | `BonoboTheme` |
  | `BonoboUiInitMessage` | `BonoboInitMessage` |
  | `BonoboUiReadyMessage` | `BonoboReadyMessage` |
  | `BonoboUiTokenMessage` | `BonoboTokenMessage` |
  | `BonoboUiTokenErrorMessage` | `BonoboTokenErrorMessage` |
  | `BonoboUiTokenRefreshRequestMessage` | `BonoboTokenRefreshRequestMessage` |
  | `BonoboUiThemeMessage` | `BonoboThemeMessage` |
  | `BonoboUiBackendInvokeResult` | `BonoboBackendInvokeResult` |

  The client type loses `Frontend` as well, because the entry path already says frontend. `BonoboUserId`, `BonoboPublicDoc`, `BonoboConvexApi`, and every `index.d.ts` name keep their spelling, and none of the thirteen new names collides with one of them. Nothing on the wire moved: the `bonobo:*` message names, the package name, the import paths, and `bonobo.plugin.json` are unchanged, so a host on this SDK still answers a frame on 0.13.x at the protocol level — what breaks is the plugin's own TypeScript, at compile time, with `TS2305` / `TS2724` on the missing exports. The app's own names are deliberately NOT part of this: `plugins_ui.ts`, the `PluginsUiFrame` component, the `/plugins-ui` JWT issuer, and the `plu_` token prefix are the host's names, not the SDK namespace. `frontend.test.ts` carries one more rename outside the table. Its negative assertion that the 0.13.0 wrappers are gone spelled three dead type names (`BonoboUiWatchDeathInfo`, `BonoboUiScope`, `BonoboUiMember`) the old way; they were renamed too so the check can still fire under the new namespace. Its teeth are the `watchWindow` and `data|members|scopes` alternatives, which are spelling-independent either way. The `image`, `pdf`, and `video` plugins pin the SDK with no SHA, so their next install pulls 0.14.0 by itself — safe, because none of the three imports `bonobo-plugin-sdk/frontend`. Only the six frontend-entry files changed, so `convex-api.d.ts` is untouched and `check:plugin-sdk-types` stayed green with no regeneration.
- SDK 0.15.0 (mirror commit `273c809925d5272cda87df5680d92a806b68eebb`, pushed 2026-09-03) deletes `BonoboUserId` and types `context.userId` as `GenericId<"users">` from `convex/values` in both context types. The alias was that same `GenericId`, and its docblock said a plugin had no `convex` package to import the type from; that stopped being true at 0.13.0, when the frame started running its own `ConvexClient`. The casts in the plugins had a different cause: the SDK typed `context.userId` as a plain `string` while every door takes `GenericId<"users">`, so a plugin had to cast an id the SDK itself had handed out. Now the type test proves `client.context.userId` reaches `resolve_member_display` with no cast. The rule this settles: the SDK exports types only for what Convex does not already type — the bridge messages, the context, the theme, and the client. Everything a door takes or returns comes typed from `convex-api.d.ts` and `convex/values`, and a plugin imports those directly. A plugin still brands ids once, at the place it parses its own stored documents, because the store hands ids back as plain JSON strings; it never casts per call site. `convex` moved from `dependencies` to `peerDependencies` next to `react` (it stays in `devDependencies` for the SDK's own checks): the plugin's `ConvexProvider` and the SDK's `ConvexReactClient` must be one copy of `convex`, and a peer dependency says exactly that. `frontend.js` is untouched, so no runtime changed; the break is compile-time only, and there is no alias by the clean-slate rule.
- SDK 0.16.0 (mirror commits `e22dfcd166c96f8ccf2c69e43d53d6cfc7bf8c86` and `09a5307f473387e569c3f36d7892d36e09c78df2`, pushed 2026-09-03) stops typing the host's HTTP routes by hand. A second generated file, `http-api.d.ts`, is built from the app's own `api_schemas_Main` in `packages/app/shared/api-schemas.ts` and exports `BonoboHttpApi` plus `BonoboHttpApiPath = keyof BonoboHttpApi`, behind the package export `bonobo-plugin-sdk/http-api`. It carries the 16 routes a plugin can reach: the 7 a frame's `plu_` token reaches (`plugin-data/read`, `plugin-data/list`, `files/list`, `files/read`, `files/download-urls`, `plugin-backend/invoke`, `/plugins-ui/session-jwt`) and the 9 more a backend run's `plr_` token adds (`plugin-data/write`, `plugin-data/write-batch`, `plugin-data/delete`, `files/write`, `files/touch`, `activities/start`, `files/plugin-folders/ensure`, `files/plugin-archive`, `files/plugin-access/set`). The route list is chosen by each route's `allowedKinds`, so a `plugin_service`-only, `user_api_key`-only, or `public_api_grant`-only route and every `/api/internal/*` route stay out. `fetchJson` is now generic on the path — `fetchJson<P extends BonoboHttpApiPath>(path: P, init?: { …; body?: BonoboHttpApi[P]["POST"]["body"] })` — so an unknown path and a body field the route does not accept are both compile errors; the result stays `Promise<unknown>` on purpose, because the answer crosses a process boundary and every caller still parses it. `BonoboBackendInvokeResult` keeps its shape but indexes the generated table for its 200 body instead of restating it. Eleven hand-written response interfaces are deleted from `index.d.ts` with no aliases, by the clean-slate rule; the product rules they carried in their docblocks moved into the README's "Public host APIs" table, which is now the place those rules live. This is breaking with no deprecation release: a plugin that imported one of the eleven names fails with `TS2305`. `frontend.js` is untouched, so no runtime changed. One host fix rode along: `api_schemas_BuildResponseSpecFromHandler`'s `HandlerResponseByStatus` used `Extract<…>`, which cannot match a handler member whose `status` is a union, and collapsed such a body to `never` — and `never` is assignable to everything, so every downstream check on that body silently passed. It is a distributive conditional now, with a type-level test that fails if it regresses.
- SDK 0.17.0 (mirror commit `0815bdc3688eccb53ecc1c1194c3656593e2ffc9`, pushed 2026-09-03) replaces two hand-made surfaces with two primitives. `client.fetchJson(path, body, init?)` takes the request body as its own argument and resolves the route's own answer union, `BonoboHttpResponse<P>`, which the generator now emits into `http-api.d.ts` right after `BonoboHttpApiPath` from a new `responseTypeName` field on its target. Narrowing on `status` narrows `body`, so a plugin reads a refusal instead of parsing it back out of a thrown `Error`. Every status below 500 resolves; a 5xx throws, and the union drops its 5xx members (`500`-`511`, enumerated) so the type and the runtime agree. A body that is not JSON, a refused session refresh, and a network failure also reject. `fetchJson` owns `method`, `body`, `Authorization`, `Content-Type`, `Accept` and `redirect`, set AFTER the caller's `init` is merged so the caller cannot override them; everything else in `RequestInit` passes through, and the one 401 refresh-and-resend reuses the same `init`. `client.authorize(headers?)` is new: a `Headers` carrying the session bearer, for a plugin that brings its own `fetch`. `client.backend.invoke`, `BonoboBackendInvokeResult` and `read_backend_invoke_success` are deleted with no alias, by the clean-slate rule: they were a second wrapper over one route that folded its statuses into five invented names. Invoking the backend is `fetchJson("/api/v1/plugin-backend/invoke", { endpoint, input })`, and the status vocabulary that replaced those names lives in the README's invoke table (409 lock held with `retryAfterMs`; 429 rate limit, where the plugin API call limit answers with no hint; 401/403 split by `client.session.expiresAt()` against `Date.now()`; 400/404/413 refused with `body.message`; a rejection means the outcome is unknown). Two review findings were fixed before the mirror push: `response.json()` on a sub-500 answer lost the status when the body was plain text, which Convex's router sends for an unrouted path, so the body is read as text first and a refusal carries `status` and `responseText`; and the `? never` pin in `frontend.test.ts` had no teeth, so it now reads every declared 5xx out of the generated file and fails unless the generator's dropped list names each one.
- SDK 0.18.0 (mirror commit `404f04435e6fbd4954040f33116fa60f680db226`, pushed 2026-09-03) **reverses the 0.17.0 decision that a 5xx throws.** An HTTP answer is a value whatever its status, and what a status means is the caller's decision, not the SDK's: `client.fetchJson` now resolves every answer, so a 500 resolves like a 200. `body` is the parsed JSON when the text parses and `null` when it does not, so a plain-text answer — Convex's own router sends one for an unrouted path — arrives as `{ status: 404, body: null }` instead of throwing. Only a missing answer rejects: a network failure, an aborted `signal`, a refused redirect (the runtime keeps `redirect: "error"`), and a session the host will not renew. The one 401 refresh-and-resend stays, with its rotation guard, because only the SDK holds the token. `BonoboHttpResponse<P>` therefore keeps every declared status — the invoke route's `502` is back in the union with its own body — and types every member's `body` as `| null`; the generator's enumerated 5xx list and the SDK test that pinned it are both deleted. A status the route does not declare still resolves at runtime and is deliberately NOT in the type: a catch-all `{ status: number; body: null }` member would stop `status === 200` from narrowing `body`, because `number` includes 200. So `body === null` means the text did not parse; it never means the status was undeclared, and the docblock, the README and the generator comment all say that after a reviewer found the three files disagreeing about it. Everything else about `fetchJson` is unchanged: the typed second parameter, the passthrough `init`, and the owned fields set last. The caller-side idiom this creates is one line — `if (res.status >= 500 || res.body === null)` — and every consumer in this round needed it, which is the point: the decision is now written where it is made.
- Chitchat 0.6.0 (plugin commit `4e268aeac9ff7b56a40d338fd2112bb465defaca`, pushed and PUBLISHED 2026-08-31) is the first consumer of SDK 0.9.8: the backend worker, its seven invoke endpoints, the narrowed `userWritableCollections`, and the plugin-written transcript files described in the Chitchat section above. Its `package.json` and lockfile now pin the 0.9.8 mirror (`634f4736f8169bf78ff5e4c8f0b7575539cfc3db`). Done in this order: SDK 0.9.8 mirror pushed first (so the pin names a published SHA), pin bumped and `pnpm --ignore-workspace install` run in the plugin folder, built twice with identical `git hash-object` output over every tracked `dist` file, plugin repo pushed. The publish and the nine-capability re-consent both landed on 2026-08-31; the QA workspace installation `hx7tsx9kx0s5j8f76zpnbywyfh8d3q03` points at the 0.6.0 version doc. What is LEFT: update the parent gitlink. Keep the constraint in mind for the next release — the publish needs a signed-in user (`publish_version` refuses anyone who is not `signed_in`), and a capability list that grows forces re-consent on upgrade. The QA browser profile is anonymous, so the button on the detail page is not the way in from there; run `plugins:publish_version` through the Convex CLI with `--identity` whose `external_id` is the claim's `ownerUserId` (the recipe is in the Playwriter harness under `references/plugin-marketplace.md`).
- **Run the manifest validator before any publish.** Chitchat 0.6.0 was built, committed, and pushed with a manifest the host would have refused: it asked for `workspace.files.own-write` without `workspace.files.write`, and the implication rule above rejects that at publish. Nothing in the plugin's own build catches it — `build-manifest.mjs` only syncs hashes and the version, and the plugin's test pinned the wrong list because it was written from the same wrong manifest. The check is one call: import `plugins_validate_manifest` from `packages/app/shared/plugins.ts` and run it over the built `bonobo.plugin.json` (`vp env exec pnpm --dir packages/app exec tsx <script>` resolves the `common/` alias). Chitchat 0.6.0 declares `workspace.files.write` for this reason and gains no authority from it: an invoke run takes `files:write` from `own-write` alone (`public_api.ts` ~1195), and every other reader of `workspace.files.write` is a service-grant path needing `plugin.service.connect`, which Chitchat does not declare.
- Its replay repair (plugin commit `0ef2610`) is the reason a replayed send is now safe to answer "already done": the store write and the transcript write are two systems, so the replay branch looks for the block's `<!-- chitchat:msg:<key> -->` marker in the bounded set of transcript files and writes the block only when it is absent. A replayed create re-runs `ensure_channel`. Opening a channel also invokes `reconcile` in the background, which until then had no caller at all. Driving the page in tests costs a stub: the open reconcile eats a `mockResolvedValueOnce` queued before boot, so the plugin's own harness swaps the invoke spy while a channel opens (`without_open_reconcile` in `src/app.test.tsx`).
- Chitchat 0.6.1 (plugin commit `86e3adbc07e55236f7380956689d435fbdbc240e`, pushed and PUBLISHED 2026-09-01) makes every transcript write ask for `nonCollaborative: true`. A collaborative `.md` is stored by parsing the markdown into the editor's document and serializing it back, and that round trip keeps no HTML comment nodes, so the `<!-- chitchat:msg:<key> -->` marker above every block was silently lost. The replay guard from 0.6.0 looks that marker up to decide whether a block is already in the file, so with the markers gone it always decided "missing" and appended a second copy of the same message. Proven live on 2026-09-01 with both halves running the same 0.6.1 plugin in one session: a channel created after the update stored two markers for two messages, while `/chitchat/delta.md` — created before it — took a new block and still stored zero markers. **The write door reads `nonCollaborative` only when the write creates the file** (`public_api.ts`, `public_api_write_file_for_principal`), so every transcript created before 0.6.1 keeps the old mode and keeps losing its markers. At that release, member doors could not release a plugin lock. Members with Can edit can now clear Read-only through the normal Files controls. Chitchat still calls `plugin-archive` only for rolled files past the live tail. Repairing the old files needs a product decision, and **the user settled it on 2026-09-01: leave them as they are.** Do not raise it again, and do not invent an admin door for it. Reconcile rebuilds each of those files from the store on every channel open, so the duplicate block they grow after an uncertain send is transient, not permanent.
- SDK 0.10.0 release chain, done 2026-09-02. Root implementation commit `5c57eda0` holds the host change (`PLUGIN_THEME_SCALES`, the page route drift test), the SDK four files, and the docs. The mirror commit is `662aa6974b0db5fdaadb7d00f7b019c5e88a98a4` (see the 0.10.0 bullet above). Every consumer re-pinned that SHA in `package.json` + lockfile, bumped both version files, was built twice with identical hashes (Council through `build:verify`, which fails on purpose on its first run after a re-pin because the on-disk files are stale — keep the rebuilt files and run it again), passed the manifest validator, and was published through the CLI `--identity` recipe with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`:
  - Gallery 0.1.13 — plugin commit `a2545932bcaeb105857ef71f9c07e4083ca7e8db`, version doc `hn7vpgv0rzzcmrprjdaekcfafx8dm5wh`. Pin only, no Gallery code change.
  - Video Player 0.1.2 — plugin commit `c072dfa098eafe222e2a6489998b896bb2f58932`, version doc `hn7rerz5dw615hhj78sxw81gwx8dnq2v`. Pin plus one test-fixture line: `BonoboUiFileViewContext` has required `userId` since a later SDK than the old `a06c3c4f` pin, so `src/app.test.tsx` gained `userId`. Expect the same drift on any plugin that jumps several SDK versions at once.
  - Council 0.2.4 — plugin commit `38eac05db51d00d4fff3048dc5c0d8270696a2c4`, version doc `hn7x7ehsyataz34z1n1ntf3cgh8dm9fr`. Pin, version, and the `manifest.test.ts` version string only. The `packages/council` Worker is untouched.
  - Chitchat 0.6.2 — plugin commit `9c1f3aec56960713993c3b9a3a5a95a5e8f46a70`, version doc `hn7qc6cytxg7xfxnnefrq44vfd8dnnv6`. Pin plus the theme change described in the Chitchat section (no page theme code, `--cc-*` read the app scales, `:root.light`).
  Mirror follow-up `da3fae5f6d66b795d7d6b371141a7aa32c20a831` (pushed 2026-09-02, after the review pass) changes `frontend.test.ts` only: negative theme tests for a non-object theme, a null token map, a malformed init theme, and an empty token map. The runtime files are byte-identical to `662aa697`, so no plugin re-pins for it; the next real SDK release picks it up.
  Two of the four publishes (Video Player, Chitchat) first failed with a bare CLI `Error` whose repository-row message was "Plugin review did not finish within its time limit; try again"; the single retry published the same artifact hash. Installations were then moved with `plugins:install_version` under each row's `installedBy` identity: the QA workspace (`hx7tsx9k…` Chitchat, `hx7s924x…` Council, plus fresh Gallery `hx7mzaea…` and Video Player `hx7m9cpy…` installs so the QA profile can open them), the owner's personal org (Gallery `hx7t9966…`, Video Player `hx7kf8fm…`, Council `hx7nvnt0…`), the `qa-browser` and `chitchat-qa` Chitchat installs, and the third Council install. One Chitchat install (`hx7x7fjp…`, org `qa-priv-z6ft`) was left on 0.6.0 on purpose: its workspace carries a plugin-data purge fence and has no members, so `install_version` refuses it. Old-version frames cannot talk to the 0.10.0 host (nonce rename), so an installation left behind is a broken page, not a slightly stale one.
- SDK 0.11.0 release chain, done 2026-09-02. Root implementation commit `cf70be17` holds the host change (mint and refresh as actions over internal mutations, `sign_session_jwt`, the bridge `jwt` fields), the SDK five files, and the docs; the mirror commit is `10a57958c006b84baccbb8025eafd01b3d411dd8` (see the 0.11.0 bullet above). Every consumer re-pinned that SHA in `package.json` + lockfile, bumped both version files, was built twice with identical hashes (Council's `build:verify` passed on its first run because `build` ran before it), passed the manifest validator, and was published through the CLI `--identity` recipe with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`:
  - Gallery 0.1.14 — plugin commit `99754a06fb00196354b15d38197c28f538fef229`, version doc `hn7mx90ta33ey7bx1rcggmgwy18dmfpr`. Pin only.
  - Video Player 0.1.3 — plugin commit `980b1355bd9b4df726e5095f9b4e8698809a5380`, version doc `hn7txwaf8ppbqrt9grf54xp21h8dm1k5`. Pin only.
  - Council 0.2.5 — plugin commit `4b75114a3d1bf5366935b38f1c9255dbb57351a5`, version doc `hn7vav93zcxhry2af5mk6q51w58dmmgd`. Pin, version, and the `manifest.test.ts` version string only; the `packages/council` Worker is untouched.
  - Chitchat 0.6.3 — plugin commit `f900225eaefd0b8b8943503eba410554b58a06c1`, version doc `hn7nh5nx9dj2mawjspr00g9n1n8dmhyr`. Pin only.
  Chitchat's first publish attempt timed out (bare `Error`) and the retry came back `review_flagged`: the model's notebook held nine placeholder capability notes ("invalid evidence range … only a placeholder", bytes 0–1 of `dist/backend/worker.js`), so the "a declared capability nobody can account for is itself the finding" rule flagged every capability. A flagged verdict is cached per review subject (`plugins_version_reviews`, keyed by subject hash and policy version), so retrying the same commit reuses it, and no operator path deletes a creator-owned review row. Manual verification: the commit differs from the passed 0.6.2 only by the pin, the versions, the lockfile, and the rebuilt frontend bundle. The verdict row was deleted through a temporary dev-only internal mutation (pushed, run once, file removed, pushed again; nothing committed), and the same commit was published again: one more timeout, then `passed`. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 12 s apart because the `plugins_manage` bucket holds two: the QA workspace (`hx7tsx9k…` Chitchat, `hx7s924x…` Council, `hx7mzaea…` Gallery, `hx7m9cpy…` Video Player), the owner's orgs (`hx7t9kxj…` Chitchat, `hx7nvnt0…` Council, `hx7t9966…` Gallery, `hx7kf8fm…` Video Player), the second Chitchat org (`hx7nz4qv…`), and the third Council org (`hx7rxhks…`). `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace). Browser checks on the dev host: Chitchat 0.6.3, Council 0.2.5, and Gallery 0.1.14 frames start with zero `/plugins-ui/session-jwt` requests and no host alert, while a 0.6.2 frame on the new host still exchanges twice (the fallback). Rotation with `SESSION_TTL_MS` at 90 s: exactly one `bonobo:token-refresh-request` at about 86 s, the same session doc rotated in place (`createdAt` and `expiresAt` moved, same id), zero exchanges, page alive; the TTL was restored and pushed.
- SDK 0.12.0 release chain, done 2026-09-02. The root implementation commit holds the generator (`packages/app/scripts/generate-plugin-sdk-types.ts`, `plugin-sdk-api-entry.ts`), the generated `convex-api.d.ts`, the SDK files, the `satisfies` narrowing of the two `REFUSAL_*` constants in `plugins_data.ts` (type-only; it makes every `_nay.name` literal in the generated file), the `thread_create` identity tests, and the docs; the mirror commit is `49b87d4e5bf51bb471ba79444dc2a5e82bc05a16` (see the 0.12.0 bullet above). No host runtime change rides along, so nothing had to reach dev before the plugins. Every consumer re-pinned that SHA in `package.json` + lockfile, bumped both version files, was built twice with identical hashes (Council's `build:verify` passed on its first run), passed the manifest validator, and was published through the CLI `--identity` recipe with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`, each on its first attempt:
  - Gallery 0.1.15 — plugin commit `91563d0748a4dc384473d513eb91a211c4fa2168`, version doc `hn7tjq8yecpf7637zxs38j41es8dn7td`. Pin only.
  - Video Player 0.1.4 — plugin commit `7638796f6dcc7265e609789e10a7b29659b2c98a`, version doc `hn7kjt1w8tc731hrdcybxx76k58dnj77`. Pin only.
  - Council 0.2.6 — plugin commit `ec6d5e1f3192ae6159ab933979f86720ad44b3fc`, version doc `hn7ystabt944s142xr7k43m7dn8dngyt`. Pin, version, and the `manifest.test.ts` version string only; the `packages/council` Worker is untouched.
  - Chitchat 0.6.4 — plugin commit `4d6cec88a688ba89073722b6028196e240e23ff2`, version doc `hn7teknv41j3fv03r8ewhyetr58dn6zj`. The root gitlink points one test-only commit ahead, `f0101ade5b6a146a774fa95b88ae18c63f14a8c8` (pushed 2026-09-02 after the second review): the test harness keeps the direct subscription's `onError`, and a test proves a failed cursors query drops the cursor map; the published 0.6.4 source commit stays `4d6cec88`. Pin plus the first direct call: the public cursors read (one document per member) runs on `client.convex.onUpdate(client.api.plugins_data.watch_documents, …)` instead of `data.watch`, so it spends no SDK slot (see the slot arithmetic in the Chitchat section). The test harness gained `api` and `convex.onUpdate`.
  Installations were moved with `plugins:install_version` under each row's `installedBy` identity (anonymous issuer for the QA user, `external_id` identity for Clerk users), 15 s apart: the QA workspace (`hx7tsx9k…` Chitchat, `hx7s924x…` Council, `hx7mzaea…` Gallery, `hx7m9cpy…` Video Player), `chitchat-qa` (`hx7t9kxj…`), `qa-browser` (`hx7nz4qv…`), the owner's org (`hx7t9966…` Gallery, `hx7kf8fm…` Video Player, `hx7nvnt0…` Council), and the third Council org (`hx7rxhks…`). `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). Browser checks on the dev host are in the Playwriter marketplace reference under "Calling the plugin doors from inside a frame": the Chitchat 0.6.4 frame answered the real roster through `client.convex.query(client.api.plugins_data.list_members, …)`, and the same client got `null` from `users:get_anagraphic` and `Unauthenticated` from `ai_chat:thread_create` while the host tab, as the same user, read the anagraphic row.
- SDK 0.13.0 release chain, done 2026-09-02. The root implementation commit holds the `watch_documents_page` door and its five tests, the regenerated `convex-api.d.ts`, the shrunk SDK files, both lockfiles, and the docs; the mirror commit is `b402cb468f1713e169a91e848d1a28534516f199` (see the 0.13.0 bullet above). The door reached dev through the running `convex dev` watcher before any plugin was published (the CLI readback answered `Unauthenticated`, which is the no-identity throw). Every consumer re-pinned that SHA in `package.json` + lockfile, bumped both version files, was built twice (the second `build-manifest` run reports every file "already in sync", and a rebuild after the commit leaves `git status --short` empty), and was published through the CLI `--identity` recipe with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`, each on its first attempt:
  - Gallery 0.1.16 — plugin commit `cf179a5d1c91d29bbbeb251622c9caf5986cc1bb`, version doc `hn7hnh1yk4h27a4jrt2fr9fqjd8dmbxn`. Pin only; bundle 276,721 → 249,123 bytes.
  - Video Player 0.1.5 — plugin commit `812ee5181fd38372051ab08867b4a7f4b72620a3`, version doc `hn7z27e0ab28wekpay4q2taexx8dm7zk`. Pin only; 717,302 → 675,223 bytes.
  - Council 0.2.7 — plugin commit `bf40653aca16672eb07ba15231104eabd0d7cc35`, version doc `hn7m1aqx3gm5dw3cfbz61s0sg58dmefp`. Pin, version, and the `manifest.test.ts` version string only; the `packages/council` Worker is untouched; 303,970 → 275,909 bytes.
  - Chitchat 0.7.0 — plugin commit `119f3c06053340426e875fc82f06077a82868f6a`, version doc `hn7gxtvaaabgyq36h0747y9tm58dnm01`. The migration described in the Chitchat section: `convex/react` hooks for every read, `client.convex.mutation` / `query` for every write and one-shot read, `ConvexProvider` + `ChatErrorBoundary` in `main.tsx`, the REST deep-history path removed, `convex` added as a dependency; 385 tests; bundle 798,680 bytes.
  Gallery and Council keep their Vite alias of `react` to Preact's compat source; all three re-pinned plugins already listed `react` in `dependencies`, so the SDK peer dependency is met and `convex/react` resolves through the same alias. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 13 s apart (`plugins_manage` holds two tokens and refills six a minute): the QA workspace (`hx7tsx9k…` Chitchat, `hx7s924x…` Council, `hx7mzaea…` Gallery, `hx7m9cpy…` Video Player), `chitchat-qa` (`hx7t9kxj…`), `qa-browser` (`hx7nz4qv…`), the owner's org (`hx7t9966…` Gallery, `hx7kf8fm…` Video Player, `hx7nvnt0…` Council), and the third Council org (`hx7rxhks…`). `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership).
  Live checks on 2026-09-02, all on the dev host unless noted, recorded in the Playwriter references (`chitchat.md`, `plugin-marketplace.md`): the Chitchat 0.7.0 frame listed 15 channels with no alert; `Object.keys(client)` held `session`, `convex` and `api` and no `data`/`members`/`scopes`; `client.session.expiresAt()` sat 27 minutes ahead; one typed `client.convex.query` on `watch_documents_page` answered 3 channel documents with `isDone: false`; one press of "Load older" in a 103-message channel moved the list from 100 to 103 rows and removed the button while the frame's `/api/v1/plugin-data/list` resource count stayed at 4; a second anonymous identity saw neither private channel and no placeholder; Gallery 0.1.16 rendered its grid, Video Player 0.1.5 played `recording.mp4` at `readyState: 4`, and Council 0.2.7 listed meetings with two `200`s from the Worker; and the same Chitchat version rendered on the GitHub Pages host as the signed-in Clerk user. The browser really ran the working tree: a temporary `return emptyPage;` at the top of `watch_documents_page` emptied the channel to "No messages yet" with the sidebar's 15 rows intact (they read `watch_documents`), and removing it brought the 100 rows and the button back.
- SDK 0.13.1 release chain, done 2026-09-02. It exists to close five audit findings from the 0.13.0 round, and four of them are release-chain or documentation repairs. The mirror commit is `562d39ea505eb0eea752844efd9c895326137d43` (see the 0.13.1 bullet above). Every plugin re-pinned that SHA, took a patch bump, was built twice, was typechecked and tested, and was published with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`, each on its first attempt:
  - Chitchat 0.7.1 — plugin commit `eccb233a04899b2a676e0f291a478816acfe08b8`, version doc `hn7t5780nb6dyjpdmhhjvktqf18dn0w8`. 385 tests, bundle 798,680 bytes and byte-identical to 0.7.0. This release is also what repaired the 0.7.0 mismatch above.
  - Gallery 0.1.17 — plugin commit `562a213f182e2c1a8bdafb4ef12682a80241d1ef`, version doc `hn7hkf4qebbqy9beawgpw3t8en8dmzrs`. 31 tests, bundle 249,123 bytes.
  - Video Player 0.1.6 — plugin commit `cb16200ac4f6dc9382ed360f6058fedd77d342e2`, version doc `hn7j3axtf1ej0pbf0svdf30csh8dm06x`. 13 tests, bundle 675,223 bytes.
  - Council 0.2.8 — plugin commit `1547213223c3e1c4b594951add569834c250bd04`, version doc `hn7h3m0cd1j07cbnqaj836906h8dnd0p`. 94 tests after bumping the version string `manifest.test.ts` pins, bundle 275,909 bytes; the `packages/council` Worker is untouched.
  A pin-only release still changes one line of the built bundle. The `//#region` comment above the SDK code carries the pnpm store hash of the tarball, so the file differs while its byte count does not. Chitchat is the exception: its build minifies, which drops that comment, so its bundle stays byte-identical. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, about 15 s apart: Chitchat `hx7tsx9k…`, `hx7nz4qv…`, `hx7t9kxj…`; Gallery `hx7mzaea…`, `hx7t9966…`; Video Player `hx7m9cpy…`, `hx7kf8fm…`; Council `hx7s924x…`, `hx7nvnt0…`, `hx7rxhks…`. `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). One app runtime change rides along, found by the review round and unrelated to the five findings: `watch_documents_page` no longer spreads the caller-supplied `paginationOpts` into `.paginate`. It names `numItems`, `cursor`, `endCursor`, and its own `maximumRowsRead`. A frame sending `maximumBytesRead: 0` used to make Convex throw `InvalidPaginationLimit` before the handler ran, which broke the door promise that every bad input answers the empty final page. Reproduced live from the Chitchat frame and fixed with a test that fails when the spread comes back. The door signature is unchanged, so `convex-api.d.ts` is unchanged and no plugin was republished for it.
- SDK 0.14.0 release chain, done 2026-09-03. There is no host change at all: the rename lives entirely in the SDK's frontend entry and in plugin source, `packages/app/` has zero occurrences of the old names, and `convex-api.d.ts` did not move, so nothing had to reach dev before the plugins. The mirror commit is `ae1fcfb182c40233f7fe79c4b43f047a70d13b54` (see the 0.14.0 bullet above). Reviewer A ran on the SDK diff before the mirror push and reviewer B on each plugin diff before its commit, as the process rule above requires; all five came back with no findings, so nothing had to be mirrored or republished twice. Every consumer re-pinned that SHA in `package.json` + lockfile, took a patch bump, renamed its own uses, was built twice, was typechecked and tested, and was published with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`, each on its first attempt:
  - Chitchat 0.7.2 — plugin commit `6a8e1ef5a953471f632a19c193b57079e6a21dde`, version doc `hn7y12agx30s8w8c447gvxn4px8dm1tj`. 385 tests, bundle 798,680 bytes — byte-identical to 0.7.1, because this build minifies and mangles the renamed identifiers away, so the README byte table needs no change.
  - Gallery 0.1.18 — plugin commit `9728c4f65637224dada8fb633ae5513ca2dfd6ea`, version doc `hn7tggavmbqdjpqxhtmkj95jmd8dnwym`. 31 tests, bundle 249,089 bytes.
  - Video Player 0.1.7 — plugin commit `b9fbc5ae78e5ac76063f07cf16f6f95fb7f91790`, version doc `hn7vtq0xh79dnj7hr2j6q9f7t98dmnsa`. 13 tests, bundle 675,189 bytes.
  - Council 0.2.9 — plugin commit `ba2fa0c22168bf8f7ebfbccd8f2cd3f7402e3782`, version doc `hn7pv6p2z6y9myt556xnvc4k9x8dnccz`. 94 tests after bumping the version string `manifest.test.ts` pins, bundle 275,875 bytes; the `packages/council` Worker is untouched.
  The three non-minified bundles each shrank by exactly 34 bytes, which is the arithmetic of the eight renamed occurrences in the inlined SDK code (`bonobo_ui_connect` twice at -3, `BonoboUiTheme` four times at -2, `BonoboUiFrontendClient` twice at -10). That exactness is worth keeping as a check: a bundle that moved by any other amount would mean something else changed with the rename. **Prove the plugin compiles against the new SDK before you rename its source.** Re-pin and install first, then run the plugin's `typecheck` and watch it fail with `TS2305` / `TS2724` naming the old members as missing exports of `"bonobo-plugin-sdk/frontend"`. All four failed that way here. A typecheck that passes there means the install did not pick up the new tarball, and every later green run would be measuring the old SDK. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 13 s apart: Chitchat `hx7tsx9k…`, `hx7nz4qv…`, `hx7t9kxj…`; Gallery `hx7mzaea…`, `hx7t9966…`; Video Player `hx7m9cpy…`, `hx7kf8fm…`; Council `hx7s924x…`, `hx7nvnt0…`, `hx7rxhks…`. That mutation takes the installer's `organizations_workspaces_users` id as `membershipId`, not the installation id. `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). The stray installation `hx7sjwa9…` that the 0.13.1 round's Pages check created in an anonymous workspace was removed through `plugins:uninstall_version` in the same pass; it owned no documents.
- SDK 0.15.0 release chain, done 2026-09-03. No host change: the host already sends `context.userId` as a `users` table id, and `packages/app/` never used the deleted name, so `convex-api.d.ts` is untouched and `check:plugin-sdk-types` stayed green. The mirror commit is `273c809925d5272cda87df5680d92a806b68eebb` (see the 0.15.0 bullet above). Every consumer re-pinned that SHA in `package.json` + lockfile, took a patch bump, was built twice with no second diff, typechecked and tested, and was published with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`, each on its first attempt:
  - Chitchat 0.7.3 — plugin commit `a9478097c4131d1693d8a6129d3bc08c8e9b1002`, version doc `hn7nqkgsbd4zcssx0fahmedfkd8dqz5x`. 386 tests, bundle 798,929 bytes. Every `as BonoboUserId` cast is gone. Ids from the context or a door keep their type through the props (`selfUserId`, `userId`, `MemberPicker.onToggle`, the create dialog's invitees, the pending create, `chat_MemberNamesApi.resolve`, `chat_Member`, `chat_ScopePrincipal`). Ids read back from stored documents are branded once by `chat_user_id_schema` in `chat-data.ts` (`createdBy`, `updatedBy`, `mentions`), and the backend's three invoke parsers brand `mentions` with the same schema. `chat_filter_mention_members` and `chat_mention_ids_still_in_text` are generic over the id type so the roster id flows through them. The test fakes keep plain string ids (`FakeMember`, `ScopePrincipalInput`) because they answer raw server JSON; one new parse test pins the id rules.
  - Gallery 0.1.19 — plugin commit `d1c349dc6b514692eed6754a745e8e4e334a8c0c`, version doc `hn7jje647vn6y5f0s6nsnj77598dq7tw`. Pin plus `convex` in `dependencies`; 31 tests, bundle 249,089 bytes.
  - Video Player 0.1.8 — plugin commit `6646689e45c3dda8f3241a737bc4d5ead059fd8c`, version doc `hn7htf5cnceke0nhdbnyq65y1n8dprbb`. Pin plus `convex` in `dependencies`; its test brands the hand-built fixture id once; 13 tests, bundle 675,189 bytes.
  - Council 0.2.10 — plugin commit `89ed5c4f2e88d060e9238504ac17ad1cde6584b5`, version doc `hn7mmzcjrmmw5q3y7npxnmcr9s8dq99t`. Pin plus `convex` in `dependencies` and the `manifest.test.ts` version string; 94 tests, bundle 275,875 bytes; the `packages/council` Worker is untouched.
  With `convex` as a peer, each plugin's lockfile resolves exactly one `convex` (Chitchat 1.44.0 from its existing pin, the other three 1.45.0), which is the whole point of the move. **Prove the plugin compiles against the new SDK before you fix its source**, as in the 0.14.0 round: after the re-pin and install, Chitchat's `typecheck` failed with `TS2305` on the missing export and `TS2322` where a string met the branded id; the other three failed only on the missing export. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 13 s apart: Chitchat `hx7tsx9k…`, `hx7nz4qv…`, `hx7t9kxj…`; Gallery `hx7mzaea…`, `hx7t9966…`; Video Player `hx7m9cpy…`, `hx7kf8fm…`; Council `hx7s924x…`, `hx7nvnt0…`, `hx7rxhks…`. `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). The registry serves the bytes that were built: the served `index.js` of each of the four versions has the same sha256 as the plugin's local `dist` file. Root commits `e8d7d21b` (SDK + lockfiles + this skill) and `029c06ec` (the four gitlinks); Pages workflow run `33701798526`, success. Browser checks on the dev host in the QA Edge profile: the four detail pages at the new versions with `Installation healthy` and no alerts; the Chitchat frame at the 0.7.3 version id with the ten client keys, a 30-minute session, `typeof context.userId === "string"`, and that same id passed to `resolve_member_display` with no cast answering the viewer's name; one message sent in `#park` and rendered; "Load older" moving `#deephist` 100 -> 103 rows with the `/api/v1/plugin-data/list` resource count at 4 before and after; the Gallery, Council, and Video Player frames at their new version ids, `<video>` readyState 4. On the Pages host, in the isolated scratch browser signed in as `qa.perm.owner`, the frame in `qa-browser/home` was at the 0.7.3 id with `#general` rendering its 2 rows, the same client probe answered `list_members` 4, and nothing was installed or created there.
- SDK 0.16.0 release chain, done 2026-09-03. This round DOES change the host: `packages/common/src/api-schemas.ts` fixes `HandlerResponseByStatus`, and that fix changes the generated `convex-api.d.ts` too, so both generated files had to be regenerated and committed together. The mirror was pushed twice: `e22dfcd166c96f8ccf2c69e43d53d6cfc7bf8c86` is the release, and `09a5307f473387e569c3f36d7892d36e09c78df2` adds one negative assertion to `frontend.test.ts` that fails if a generated route body ever collapses to `never[]`. The second push kept version `0.16.0` on purpose: the patch-bump rule above covers a **public-surface** change, and a test-only commit moves no exported type. All four plugins pin `09a5307…`. Every consumer re-pinned that SHA in `package.json` + lockfile, took a patch bump, was built twice with no second diff, typechecked and tested, and was published with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`:
  - Chitchat 0.7.4 — plugin commit `5e4fdf29f9803fe48fc04207e14a9c15380a9827`, version doc `hn7rchdpr2dcsm1375vhq4gfh98dq5vs`. 386 tests, bundle 798,929 bytes. Its `chat-data.ts` gained four `Expect<AppBody extends z.input<Parser>>` type-level checks, one per parsed route.
  - Gallery 0.1.20 — plugin commit `a7fb54aaf57745f8d10720134095206c731b7e01`, version doc `hn7tp00ypg5a2v9xz14hkz0tyx8dpg3m`. 31 tests, bundle 249,089 bytes.
  - Video Player 0.1.9 — plugin commit `7f983642721a8d0d3db38d5bb79cbce096822348`, version doc `hn7q60scz653znc3cae06cr0yh8dqtv9`. 13 tests, bundle 675,189 bytes.
  - Council 0.2.11 — plugin commit `b77fa0cf2619f74c417fb85711fb5108c55fb019`, version doc `hn7x1fyv5hrbqm43wtdmpk0p0s8dpks4`. 94 tests, bundle 275,875 bytes.
  Every frontend bundle keeps the **same byte count** as the 0.15.0 round, which is the check that this release adds no runtime code: it is types only, and `frontend.js` never changed. Chitchat's is byte-identical; Gallery's, Video Player's and Council's differ by exactly one line, the `//#region node_modules/.pnpm/bonobo-plugin-sdk@https+++c_<hash>/…` comment that names the pnpm store path. The re-pin changes that hash, and one hex hash is the same length as another, so those three come out the same size with a different sha256. Do not read that as "the bundle changed": fold the two files and diff them, and the single comment line is the whole answer. Chitchat's worker bundle differs from 0.7.3 by four lines, all inside one reworded JSDoc comment. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 13 s apart: Chitchat `hx7t9kxj…`, `hx7tsx9k…`, `hx7nz4qv…`; Gallery `hx7t9966…`, `hx7mzaea…`; Video Player `hx7kf8fm…`, `hx7m9cpy…`; Council `hx7nvnt0…`, `hx7rxhks…`, `hx7s924x…`. `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). The registry serves the bytes that were built: the served `index.js` of each of the four versions has the same sha256 AND the same byte count as the plugin's local `dist` file. Root commits `7d8b6a93` (host fix + generator + both generated files + SDK folder + this skill) and `d3a82d01` (the four gitlinks); Pages workflow run `33714432324`, success. Browser checks on the dev host in the QA Edge profile (signed in as anonymous user `m57akt4q…`, whose `personal/home` holds all four): the four frames at the new version ids; inside the Chitchat frame `client.fetchJson("/api/v1/plugin-data/list", { body: { collection: "channels", limit: 1 } })` answered `{ documents, cursor, isDone }` with one `channels` document and `fetchJson("/api/v1/files/list", …)` answered `{ items, cursor, isDone }` with one item — **both key sets match the 200 bodies the generated table declares for those routes**, which is the check with teeth here, because it compares the generated types against what the running app actually serves; one message sent in `#park` and rendered; Gallery listing 2 media items; the Council dashboard rendering; the Video Player file view reaching `readyState` 4 on an 877 s recording. On the Pages host, in the isolated scratch browser signed in as `qa.perm.owner`, `/w/qa-browser/home` was at the same 0.7.4 frame id with its four channels and `#general`'s 2 messages, the same `fetchJson` probe answered one `channels` document, and `client.context.userId` was `m575qvj9…`; nothing was installed or created there.
- SDK 0.17.0 release chain, done 2026-09-03. **This round is not finished: Council 0.2.12 is not published, and it cannot be until somebody decides what to do about the finding below.** Council's plugin repo commit `e110a759ba8a6c7382bd056c11df1317776f7a18` is built, tested and pushed, and the root gitlink points at it, so the chain rule is broken in exactly one place: **the gitlink is one commit past the published version**, and it points past a version that does not exist yet rather than past a newer one. Its three installations stay on 0.2.11. That is safe, not a break: 0.17.0 changes no host runtime and no bridge message, so a 0.16.0 frame keeps working, proven live. There is no app runtime change in this round at all: root commit `413b4b60` holds the generator, the SDK folder and this skill, so `packages/app/convex/` is untouched and the served-bundle comparison below is what proves the browser ran this release. The mirror commit is `0815bdc3688eccb53ecc1c1194c3656593e2ffc9` (see the 0.17.0 bullet above). Reviewer A ran on the SDK diff before the mirror push and reviewer B on each plugin diff before its commit; A's three documentation findings were fixed, and the two `fetchJson` findings named in the 0.17.0 bullet were fixed before the mirror push, so no plugin was published twice. Every consumer re-pinned that SHA in `package.json` + lockfile, took a patch bump, was built twice with identical `git hash-object` output over every tracked `dist` file, typechecked and tested, and was published with `expectedSourceCommitSha` equal to `git ls-remote origin HEAD`:
  - Chitchat 0.7.5 — plugin commit `3757629ec0a7216f5200fc493d7a4c8a8502b32a`, version doc `hn7gxq6w16ytjfeckn5gwm8xt98dpytt`. 390 tests, bundle 794,784 bytes plus a 200,093-byte worker. `chat-invoke.ts` runs on `fetchJson` and reads statuses; `backend/host.ts` returns `BonoboHttpResponse<P>`; the four HTTP envelope parsers, the `Expect` block and the seven `*_answer_schema` are gone; the whole `storage_full` UI path went with them (see below).
  - Gallery 0.1.21 — plugin commit `c3b6a051405d4e045fe2e9577d2c9d7ffdb2b35d`, version doc `hn7vtsyrqem8rmzcrky3mj4t5h8dpefe`. 35 tests, bundle 248,930 bytes. `fetch_json_with_429_retry` returns the answer union and `get_error_status` is deleted.
  - Video Player 0.1.10 — plugin commit `47a084342e898d00ea619ea108b281881c6a879a`, version doc `hn7vpc9tdb8j68zpfkr3zmtc0s8dpx2x`. 15 tests, bundle 674,893 bytes.
  - Council 0.2.12 — **not published**, see the flag below. Plugin commit `e110a759ba8a6c7382bd056c11df1317776f7a18`, 94 tests, bundle 275,243 bytes.
  Root commits `413b4b60` (generator + SDK folder + this skill's 0.17.0 bullet) and `a771f7e3` (the four gitlinks); `main` pushed `ede68e87..a771f7e3` and `main:deploy` pushed `d3a82d01..a771f7e3`; Pages workflow run `33778667171`, success. The `main` push carried the other agent's commit `ebc3b988` along with mine, because both agents work in this one tree. Installations were moved with `plugins:install_version` under each row's `installedBy` identity, 13 s apart: Chitchat `hx7t9kxj…`, `hx7tsx9k…`, `hx7nz4qv…`; Gallery `hx7t9966…`, `hx7mzaea…`; Video Player `hx7kf8fm…`, `hx7m9cpy…`. `hx7x7fjp…` stays on 0.6.0 (purge-fenced workspace, no membership). The registry serves the bytes that were built: the served `index.js` of each published version, and Chitchat's served `worker.js`, have the same sha256 AND the same byte count as the plugin's local `dist` file.
  Browser checks on the dev host in the QA Edge profile (signed in as anonymous user `m57akt4q…`, whose `personal/home` holds all four), then repeated on the Pages host in an isolated scratch browser signed in as `qa.perm.owner`. **The four probes only this release can pass**, all from inside the Chitchat frame: `Object.keys(client)` answers `api, apiOrigin, authorize, context, convex, fetchJson, getToken, refreshToken, session, theme` — `authorize` is new and `backend` is **gone**, so the fastest live check for a 0.17.0 frame is those two facts together; `fetchJson("/api/v1/plugin-data/list", { collection: "channels", limit: 1 })` answers status 200 with `{ cursor, documents, isDone }` and one document, which also proves the new two-argument signature reached the wire, because on 0.16.0 that same call sent no body at all; `fetchJson("/api/v1/files/write", { path: "/never.md", content: "" })` **resolves** status 403 with `body.message === "Permission denied"` and does not throw, which is the whole point of the release (0.16.0 threw an `Error` there); and `client.authorize()` answers a real `Headers` whose `authorization` starts with `Bearer plu_`, while `authorize(new Headers({ "x-mine": "kept" }))` keeps the caller's own entry. Log the bearer as a boolean, never the token. Beyond the probes: one message sent in `#park` through the composer and rendered (the invoke door now runs on plain `fetchJson`); Gallery listing 2 media tiles with real signed URLs (its converted scan and media-URL paths); the Video Player file view reaching `readyState` 4 on an 877 s recording; the Council 0.2.11 dashboard rendering with two Worker requests and no alert, which is the check that a plugin left on the previous SDK still works. On the Pages host the same frame id served `qa-browser/home` with its four channels and `#general`'s 2 messages, and the same four probes passed; nothing was installed or created there.
  Two behaviour changes worth knowing before the next Chitchat release. **A door 5xx now escapes `worker.fetch`** instead of becoming the run's own status: `chatbe_Host.post` throws on 5xx, the host answers the page 502, and the page treats a thrown answer as an unknown outcome and replays with the same `clientRequestId`. Relaying the 5xx would instead tell the page the write definitely failed, which nobody knows. Two worker tests pin it. **The `storage_full` page path is gone.** Deleting the four HTTP envelope parsers removed the only producers of that name on the invoke path, which made the `storageFull` state, its banner, the composer lock and the whole prop chain provably unreachable, so they were deleted too, with their test. The two surviving `storage_full` reads in `app.tsx` come from a different producer — the Convex door `plugins_data.user_put_owned_document` — and must stay.
  One reviewer finding was accepted by design rather than fixed: the shared 429 back-off retries any 429, so a non-recoverable one (the plugin API call limit, which answers with no `retryAfterMs`) still burns 9 s before the answer reaches the caller. That is what the settled decisions asked for, and it is not a regression.
- **Historical policy-10 false flag:** Council 0.2.12 was flagged for four capabilities with no direct application call in its frontend bundle. Its external Worker spends the granted scopes. That was evidence of an over-strict capability-use rule, not harmful plugin code. Policy 11 removes that rule. Missing remote service source alone also does not justify `incomplete`. Keep the old verdict as history; do not delete it or reroll unchanged policy. The removed manifest `service` block is not a remedy.
  The same run is also proof the reviewer improvement works. The 0.2.11 pass under policy 8 put **five** capability subjects on one placeholder range, bytes `0-600` of `index.js`, plus two more on `0-360` of `index.html` — the placeholder pattern the policy-9 round diagnosed. The policy-10 flag cites two real call sites instead (`page_origin:https://council.bonobo-senate.com` at bytes 221071-221479 and `capability:plugin.service.connect` at 215647-215905) and marks the four it cannot account for with the explicit `0-1` no-evidence range rather than inventing one. One real reviewer gap rides along: the fifth flagged item says "No standing notebook note accounts for the declared capability `capability:ui.outbound.fetch`" while the note for `page_origin:` of that same origin stands at 221071 — the reviewer found the origin and did not map the capability that authorizes it.
- SDK 0.18.0 release chain, done 2026-09-03. **Two of the four plugins did not publish, for two different reasons, and only one of them is a real problem.** Gallery 0.1.22 and Video Player 0.1.11 are published; Chitchat 0.7.6 is built, pushed, and blocked by a reviewer flag that is factually wrong (its own bullet below); Council 0.2.13 was never submitted, because its 0.2.12 flag from the 0.17.0 round is still unsettled and that one is correct. So the gitlink is one commit past the published version for both, and their installations stay on 0.7.5 and 0.2.11. That is safe: 0.18.0 changes no host runtime and no bridge message, so a 0.17.0 frame keeps working. There is no app runtime change in this round either — the generator is a build script, and `packages/app/convex/` is untouched — so the served-bundle comparison is what proves the browser ran this release. The mirror commit is `404f04435e6fbd4954040f33116fa60f680db226` (see the 0.18.0 bullet above). Reviewer A ran on the SDK diff before the mirror push, reviewer B on the Chitchat diff, and reviewer C on the other three; every finding is listed with its fix below.
  - Chitchat 0.7.6 — plugin commit `6877d585e8be9e499b1192e20c9c8d36e6c8982e`, **not published**. 391 tests, bundle 795,298 bytes plus a 200,845-byte worker. The page-side `chat_invoke_backend` checks `status >= 500 || body === null` before it maps any status, so a 502 stays `unavailable` and the page keeps replaying with the same `clientRequestId`; `backend/host.ts` stopped throwing and the new `host_post` in `backend/worker.ts` makes the same decision for every door call, so a door 5xx still escapes `worker.fetch`.
  - Gallery 0.1.22 — plugin commit `10777c17008195f7e2ba27544ddc473c1a2b02b9`, version doc `hn7napdaqxwg04vrfy23ftfwhs8dqkyh`. 37 tests, bundle 249,278 bytes.
  - Video Player 0.1.11 — plugin commit `0be8ab53344a5aad20d803d3f6a99ea811e98b82`, version doc `hn7qe8w0q99rkdbnsxy0n4sf7d8dpczd`. 17 tests, bundle 675,070 bytes.
  - Council 0.2.13 — plugin commit `034e89f476447fe854b1271d90375b004f5a517e`, **not published, not submitted**. 94 tests, bundle 275,071 bytes. Pin-only: its one source line is the version pin in `manifest.test.ts`.
  **Two process facts worth carrying forward.** `build-manifest.mjs` syncs the version FROM `bonobo.plugin.json` INTO `package.json`, so bumping `package.json` first is wasted work — the build overwrites it. And the publish CLI call outlives a two-minute tool timeout: run it in the background, and when a call is killed check `lastPublishAttempt` before re-running, because a killed CLI does not cancel the action. Here the killed call had recorded nothing, so nothing had run.
- **A flag can be wrong in a way the artifact settles in one grep, and this one is.** Chitchat 0.7.6 came back `review_flagged` on exactly two capabilities: `plugin.data.user-write` ("the only identified plugin-data operation for this flow is a read") and `workspace.members.read` ("no workspace-members API call was identified"). **Both are used, by the page, inside the reviewed bundle.** `dist/frontend/assets/index.js` carries `n.convex.mutation(n.api.plugins_data.user_put_owned_document, { collection: "cursors" | "channels", … })` at bytes 748032, 752159 and 763873 — the two collections `userWritableCollections` declares — and `e.convex.query(e.api.plugins_data.list_members, n)` at byte 499209. The reason the reviewer missed them is structural, and it is the lesson: **a capability exercised through the frame's own Convex client leaves no `/api/v1/` string in the bundle.** The policy-10 step prompt tells the reviewer to search `/api/v1/` first, which finds every HTTP door and none of the 13 Convex doors — and since SDK 0.13.0 the Convex client is how a frame does most of its work. This is NOT the Council case: Council's authority is spent by a Worker that is not in the artifact, so no search could find it. Here the evidence is in the file. The fix that lasts is to teach the reviewer the second call shape (`client.api.<module>.<door>` / `plugins_data.<door>`) next to the `/api/v1/` one; deleting the cached verdict and republishing is the documented recovery from the 0.6.3 and 0.7.4 rounds, but on its own it changes nothing about why the search missed the code.
- **Historical false flags and weak evidence:** Chitchat 0.7.4 was flagged after a comment-only source change. Its nine capability notes cited the same boot markup; a later pass also accepted a note that did not show the claimed calls. The earlier 0.6.3 and 0.7.4 cache-deletion recoveries are history, not an approved repair recipe. Do not delete terminal verdicts or use comment changes to reroll a review. Fix the general review defect, test harmful and harmless source, and bump the policy when its rules change. Policy 12 keeps optional maps and requires source-bound harmful findings. Even then, inspect cited code before treating a model claim as evidence.

  **The following measurements describe retired policies.** Policy 15 uses shared Bash commands, native conversation history, and exact source quotations. Forced reads, coverage gates, capability notes, and the custom byte-search protocol below are gone. The current contract is in Review pipeline above.

  **Root cause, found and fixed on 2026-09-03 (policy versions 9 and 10 — the byte-scanning search shipped as 9, everything below it as 10).** The reviewer was not lazy; its search tool could not find call sites. `grep` scanned line by line, so a minified 800 KB bundle written as one line returned at most one hit per file and printed the first 400 characters of that line, which is boot code, not the hit. It also reported no byte offset, and a note has to cite an offset. So the only ranges the model could cite were ones the forced-read conveyor had just shown it, and `index.html` was the one small file it had actually chosen to read. The fix is in three parts: `grep` now scans bytes, returns every occurrence with its exact offset and the source around it; the step prompt says a capability subject is a claim about one call site and tells the reviewer to search `/api/v1/` first; and "I found no code that uses this capability" is now an explicitly accepted answer, so an honest reviewer no longer has to choose between inventing a range and failing the run. Measured on the real Chitchat 0.7.4 artifact through a temporary internal probe: one `/api/v1/` search now returns 18 call sites across both bundles covering six of the nine declared capabilities, where the old search returned two hits and no offsets. Verified with `plugins.publish.test.ts` "finds every hit on one minified line and reports its byte offset", proved by putting the line scan back and watching that assertion fail.

  **Two more traps behind the same symptom, fixed in the same round.** The reviewer kept asking to search and the host kept refusing. From `REVIEW_MAX_EXPLORATION_STEPS` onward the forced-read conveyor replaced whatever tool the model chose, so on a one-megabyte artifact about thirty consecutive searches were thrown away and answered with an unrelated chunk; the reviewer then wrote its note about the chunk it had been handed. A search reads nothing, so it now runs alongside the forced read instead of being dropped. The second trap was the note gate: a note could only cite a **covered** range, meaning bytes the host had read out, so a call site the reviewer had just been shown inside a search window could not be cited until the conveyor happened to reach it — by which time the search result was many steps out of the prompt. `ReviewOpenFile` now carries a second range set, `quoted`, filled by search windows on the same timing rule as a read. A note may cite either; the coverage gate still reads `covered` alone, so nobody can search their way to a finished artifact.

  **Scores, measured against the artifact the reviewer actually reads.** A temporary lab ran the real review action on the published Chitchat 0.7.4 bytes and checked each `capabilityMap` entry by slicing its cited range and looking for a marker of that capability. Original agent: **0/9**, all nine subjects on one 180-byte `index.html` range, verdict `passed`. With the search and prompt fixes on `gpt-5.4-mini`: 6/9 twice. On `gpt-5.6-luna`: **8/9, 8/9, 7/9**, and faster (149-275 s against 253-270 s). That run picked gpt-5.6-luna. The review model is now `gpt-6-luna`. Its earlier failures to converge were the broken search, not the model.

  **Scoring an artifact means scoring the published bytes, not the checkout.** The local `plugins/bonobo-plugin-chitchat/dist` and the published 0.7.4 artifact have the **same file sizes and different sha256s**, with byte offsets shifted by about 140. A scorer pointed at the working tree therefore slices the wrong file and grades correct citations as fabrications, silently. Pull the reviewed sources back out of the pipeline instead and check each one against the `files` hashes on the version doc before trusting a single number.

  **Two changes that measured worse and were reverted.** Telling the reviewer to settle subjects one at a time made every run hit the five-minute wall clock, where the runs before it finished in 149 to 275 seconds; a timeout fails the publish outright, which is worse than the mis-attribution it was meant to fix. A hint about the SDK's snake_case naming won one capability and lost three, because the prompt had grown to five restatements of the same rule and the newest one crowded out "cite the printed window exactly". Keep this section of the prompt short: each added sentence takes weight off the others.

  **Historical policy 10:** the verdict received a missing-subject list for the old capability-use rule. Policy 11 removed that list and its repair gate. Policy 12 uses one native SDK agent loop and keeps byte-based search, shown-source checks, closing-note feedback, and the same `gpt-5.6-luna` model.

  **Historical prompt lesson:** repeating the unused-capability rule made verdicts contradict their own maps. Policy 11 removes that rule and the final model's duplicate map. Keep prompt rules clear and test the actual provider; extra wording is not proof of better judgment.

  **Unused permissions are harmless controls.** Neither `workspace.files.create-read-only` nor `plugin.secrets.read` is a valid harmful control merely because it is unused. The earlier lock-field citation was also ambiguous with ordinary file access. Harmful controls must contain a reachable harmful call and value flow, such as exporting a raw credential to an unrelated destination.

  **Reviewer QA recipe:** invoke the internal `plugins:run_version_review` action with exact source bytes, a dedicated lab plugin name, and a real repository claim plus its owner id. A worker that lists documents and declares an unused secret permission should pass; its optional map may be empty. Pair it with real secret/token export and private-data export fixtures, using dummy names and destinations. Review the source only; never execute harmful fixtures. Save source hashes, every attempt, exact cited slices, and separate wrong decisions from operational failures. Plan fresh samples in advance within the 20/hour bucket, then use the same subject to test cache reuse. Do not reset the bucket, delete terminal verdicts, or keep changing hashes until a desired decision appears. Follow the admin skill and the user's data scope before cleaning up lab docs.

  The earlier policy-10 unused-secret trial was not run before provider credits ran out. It is historical evidence only. Policy-11 classification claims need fresh harmful and harmless provider checks; a populated map is not an accuracy result.

  **A client timeout does not prove the action stopped.** Earlier `convex run` calls near five minutes returned a bare `Error`. Read the action result and stored review or publish attempt before retrying. Use the bounded JSONL capture in the troubleshooting skill for function errors and runtime metrics. `convex logs --jsonl` works with captured output; a quiet redirected log alone is not proof that nothing ran.
- **The review provider can be slow enough to fail a round three times without anything being wrong.** In this round Council and Chitchat each hit `Plugin review did not finish within its time limit; try again` (the 5-minute `REVIEW_MAX_WALL_CLOCK_MS`), and Chitchat also hit `Plugin review verdict did not explain every declared capability and origin; try again`. All three are retryable and cache nothing — confirm by reading `plugins_version_reviews` for that plugin and version before retrying. Two more caveats seen here: a wall-clock timeout surfaces at the CLI as a bare `Error`, so read `plugins_publisher_repositories.lastPublishAttempt.message` for the real reason; and a publish that the CLI reports as `Error` may still have **succeeded** — check `lastPublishAttempt.status` and `plugins_versions` before republishing.
- The publisher's read-only GitHub HEAD preflight uses its own strict per-user rate bucket. Keep it separate from the management bucket so a preflight cannot spend the token needed by the immediate publish, while still limiting calls that use the shared GitHub credential.
- Bump the SDK patch version for any public-surface change made after that version was already mirrored. Widening an exported type union is a published-type change, so one version number must never name two different contents. A plugin pins the mirror SHA and gets the exact file, but a person reading `0.9.2` cannot tell which surface that is. This is a version rule, not a new release operation: after a mirror push, make the next public-surface change the next patch, mirror it once, and give it its own line here. While a version is still unmirrored the label names no published content, so a further change may either ride along in it or take the next number — 0.9.4 took the next number, and 0.9.3 is now a label that will never be published. Whichever you choose, keep the mirror status honest in the bullet, because "unmirrored" is what tells the next agent the folder matches no tarball anyone can install.
- Council 0.2.0 is a coupled release. Keep meeting maintenance on while old artifact rows and host targets are audited and drained; apply D1 `0006`, `0007`, and `0008`; deploy the strict core and final Worker; verify the SDK 0.9.2 mirror; build Council twice; push and verify its exact SHA; update the parent gitlink; publish that SHA; accept the capability and smoke test; only then reopen meetings. Migration `0006` refuses any old artifact row so an incompatible body or 17th target cannot be replayed by accident.
- Council 0.2.1 is a plugin-only patch. Published versions are immutable, so a new unused version is required when GitHub HEAD no longer matches the stored 0.2.0 hash. Bump, rebuild, push the plugin repo, update the parent gitlink, and publish that SHA. Do not re-apply D1 `0006`–`0008` or redeploy the Worker unless this patch actually needs them.
- Council 0.2.2 is the recording-warning patch. It ships the dashboard sentence for a ready meeting whose video was refused as over the host upload cap. Bump, rebuild, push the plugin repo, update the parent gitlink, and publish that SHA. Apply D1 `0009` and deploy the Worker before or with this publish. Do not re-apply `0006`–`0008`.
- Council 0.2.3 is the custom-domain patch (plugin commit `7496551eacff664d1a9ee832cba42c24f8078498`). The Worker gained the custom domain `https://council.bonobo-senate.com` (`routes` + `workers_dev: true` in `wrangler.jsonc`; the workers.dev host stays up for the provider webhook target). The plugin's `COUNCIL_SERVICE_ORIGIN` and manifest `uiOutboundOrigins` move to that domain, so updating an installation asks to re-accept the UI outbound origin, and the upgrade revokes outstanding service grants as usual. No D1 migration and no Convex change ride along.
- Council naming convention: the **Council app** is the submodule at `packages/council` (repo `<owner>/bonobo-senate-council`) and the deployed Worker — room UI, page and room APIs, D1, pipeline. The **Council plugin** is `plugins/bonobo-plugin-council`, the dashboard page installed in the host. The word "service" in contract names is frozen host vocabulary: `plugin.service.connect`, service grants, the Worker-side `COUNCIL_SERVICE_EXCHANGE_SECRET` secret, the `/api/v1/plugins/service-grants/*` routes, and `packages/app/convex/plugins_service.ts` keep their names whatever the app is called. The plugin name `council` is a host contract value too (the service registration and initial `plugin-name` metadata use it).
- Each plugin repo has its own `pnpm-workspace.yaml`. It lists the plugin's `allowBuilds`, because pnpm 12 fails an install on any build script that is not listed. Worker plugins also pin the Workers types override there. pnpm stops at that file, so a plugin install never reaches the root workspace or the parent `pnpm-lock.yaml`. Run pnpm from the plugin folder or with `--dir plugins/<name>`, and do not pass `--ignore-workspace`: with that flag pnpm 12 skips the plugin's own file, and the install fails on `esbuild`'s build script. Do not add a plugin glob to the root `pnpm-workspace.yaml`. After an install, check that the parent `pnpm-lock.yaml` did not change.
- The SDK is different: `packages/*` matches `packages/bonobo-plugin-sdk`, so it is a member of the root workspace, and the root `pnpm-lock.yaml` has an importer entry for it. The root install installs it. Run its scripts with `--dir packages/bonobo-plugin-sdk` and no `--ignore-workspace`. Its own `pnpm-lock.yaml` is for the standalone mirror repo; a standalone clone installs with `vp env exec pnpm install --allow-build=esbuild`.
- Published plugin versions are immutable — never rewrite one; bump to the first unused patch version.
- Comments in `src/` reach `dist/`, so even a comment-only source change alters the dist hashes and the manifest. Batch cosmetic source fixes with the next real release instead of shipping a version bump for them.
- A release must reconcile six touchpoints: SDK remote SHA, Gallery `package.json` SDK pin, Gallery lockfile resolution, Gallery plugin version (`package.json` + `bonobo.plugin.json`), Gallery remote commit = checked-out submodule HEAD, and the parent gitlink. **The user asked on 2026-09-01 to be left out of the gitlink step: stage and commit it yourself and do not ask.** That replaces the older "staged only by the user, never by agents" rule. Section 7a of the user's global rules still holds for everything else — stage the files you touched, by name, never `git add -A/-u/.`. One check is not optional before a gitlink commit: confirm the submodule commit is on its remote (`git ls-remote origin HEAD` equals the local HEAD), because a gitlink pointing at an unpushed commit is unresolvable in every other clone. `packages/council` is a PRIVATE repo, so a plain `ls-remote` answers `Repository not found` whenever the active `gh` account is the other one — use the pinned `<owner>` credential helper for that read too, not just for the push.
- A plugin publish also records the reviewed root implementation commit that owns the host and SDK contract, the equal SDK mirror commit, the plugin release commit, and the final root checkpoint that owns the release log and gitlink. The final root tree must still contain the reviewed host code and the same SDK subtree.
- Run the Gallery build twice before releasing; the second build must produce no tracked diff.

# Tests

- Installation configuration parsing and folder matching: `packages/app/shared/plugins.test.ts`; authenticated saves and automatic dispatch filtering: `packages/app/convex/plugins.test.ts`; manual-run bypass: `packages/app/convex/plugins.publish.test.ts`.
- Manifest caps and duplicates: `packages/app/convex/plugins.test.ts`; zero-fetch-on-declared-over-limit, streaming bounds, 4-wide concurrency, and the cleanup-attempt lifecycle: `packages/app/convex/plugins.publish.test.ts`.
- Secrets declaration validation: `packages/app/shared/plugins.test.ts`; declaration persistence and installation health (missing secrets, re-claim guard, installed-version evaluation, capability notice tier, failing-runs window, refusals): the "plugins get_installation_health" describe in `packages/app/convex/plugins.test.ts`.
- Bounded session deletion on all three paths: `packages/app/convex/data_deletion.test.ts`.
- Plugin document store (limits, accounting, reservations, the versioned producer fence, released-range fences, bounded scope cleanup, the drain, and the expiry cron): `packages/app/convex/plugins_data.test.ts`. The workspace purge is covered in `data_deletion.test.ts`, the registry pass plus bounded deletion-preview counts in `plugins.test.ts`, and one-time cleanup audits in `migrations.test.ts`. Ordinary member sharing/lock controls, inherited locks, and no-op origins: the `member controls on plugin-labeled nodes` describe in `packages/app/convex/files_nodes.read_only.test.ts`. Folder metadata permissions, lifecycle, and pending paths are in `packages/app/convex/files_nodes.search_metadata.test.ts`; bounded folder metadata deletion is in `data_deletion.test.ts`. Manual sharing detachment and scope sync are in `plugins_data.test.ts`. The plugin file doors themselves (ensure, write, archive, access): `plugins.test.ts` and `public_api.test.ts`.
- The user-write door (revocation matrix, storage-layer ownership on every interactive writer, composed-key isolation, dedup replay/conflict, bucket, key ordering and budgets), the CAS guard (`expectedRevision` on the four keyed doors, create-only `0`, absent-remove answers, the ABA lifetime rule), and the read side (watch revocation flavors, keyPrefix ranges including supplementary Unicode, the `keyStartExclusive`/`keyEndInclusive` interval bounds and `truncated`, `watch_recent`, `watch_changes` including the inclusive same-millisecond fence, resolve nulls): the per-function describes (`user_append_document` through `db_authorize_page_write`, `watch_documents`, `watch_recent`, `watch_changes`, `resolve_member_display`, `storage-layer ownership`) in `packages/app/convex/plugins_data.test.ts`; the public-doc field pin is the read-route test in that file's "public API routes" describe. The host side shrank to the handshake (ready/init/token flow, init `convexUrl` + `userId`, ready-flood and second-load kills): `$pluginName_.pages.$pageId.test.tsx`. `packages/bonobo-plugin-sdk/frontend.test.ts` (46 tests since 0.13.0) covers what the SDK still owns: the handshake and its fragment rules, the `fetchJson` 401 refresh chain (single-flight refresh, one retry, wrong-source replies ignored), the session-JWT auth callback (exchange, host-delivered JWT, wake pause, refresh margins), `client.session` (`expiresAt` follows the last host token, the exchange moves it, `fetchJwt` is the Convex auth callback), the React client declaration, the theme, and `fetchJson`'s answer contract (HTTP answers resolve, including 5xx; non-JSON bodies become null; the SDK owns request fields; a 401 refresh resends once). The window manager, watch adapter, and write/resolve mapping tests left with the wrappers in 0.13.0. `frontend.test-d.ts` pins the generated door types, including that a direct `client.convex.query` on `watch_documents_page` without `paginationOpts` fails with TS2741, that `watch_documents` is not a paginated door, and that `client.data` is gone. The paginated door has its own revocation-flavor test beside `watch_documents`' one (withdrawn consent, disabled installation, a version that stops declaring the capability, an upgrade that moves the installation), and it opens with a positive control, because an empty collection answers the same shape a refusal does. Assert `pageStatus` in a Convex test only as "one of the two split values". `convex-test` checks the row cap after each row and reports `SplitRequired`, while the real server stops the loop as soon as the page is full and reports `SplitRecommended`, and `usePaginatedQuery` throws away the first and keeps the second, so an exact value would pin emulator behaviour. Accepting both still proves the door's own `maximumRowsRead` reached the query, because without it the emulator reports no split status at all.
- Native Chitchat: `plugins/bonobo-plugin-chitchat/convex/chat.test.ts` covers typed chat, thread, unread, and private-membership transactions; `access.test.ts` and `files.test.ts` cover native access and attachment proofs. `http.test.ts` covers lease renewal, conditional access catch-up, and admission through the real route with signed test tokens. `transcripts.test.ts` and `transcripts_index.test.ts` cover durable Files work and the README index. The `src/app.test.tsx`, `channel-view.test.tsx`, `chat-drafts.test.tsx`, and `session.test.tsx` suites cover the React views, bounded history, drafts, exact retries, and lease transitions. The old `chat-store.test.ts` was removed with the generic-store adapter.
- Full-artifact review, the `(reviewSubjectHash, reviewPolicyVersion)` cache, bounded stored reads, and backend/page classification: `packages/app/convex/plugins.publish.test.ts` plus `packages/app/shared/plugins.test.ts`.
- Review findings: `packages/app/convex/plugins.publish.test.ts` covers harmless passes without findings, unused declarations, exact source quotations, several source files, corrected submissions, invalid evidence, and uncached incomplete assessments. Real-provider checks must pair harmful value flows with harmless controls and inspect every cited byte range. Valid source locations alone do not prove harm.
- The `review through Bash` tests in `packages/app/convex/plugins.publish.test.ts` cover native tool history, chosen reads, one `grep` that finds a match on the last line of a 31,000-line bundle, scratch across compaction, Unicode and line endings, quotation corrections, conflicting submissions, source instructions, token counts, expired budgets, and cleanup after failure. `server/bash.test.ts` covers hidden mount isolation, default searches from scratch, source read-only checks, long minified lines, exact staging, and bounded cleanup. Scripted replies use the real SDK loop and Bash action.
- Direct asset routes, passed-review gates, rotation/revocation, stable rate identity, expiry cleanup, and session behavior: `packages/app/convex/plugins_ui.test.ts`. File-view session mints (content-type match, restricted-node refusal, refresh re-check, own rate bucket) live in its "plugin ui file view sessions" describe, and the `connect-src` built from the served version's `uiOutboundOrigins` in its "plugin ui assets" describe.
- UI outbound origins: manifest rules in `packages/app/shared/plugins.test.ts`, install consent in the "plugins outbound origins consent" describe in `packages/app/convex/plugins.test.ts` (that describe covers both origin lists, so its name keeps the unqualified noun).
- Wildcard origins: the matcher in `packages/common/src/origin-patterns.test.ts`. Syntax, the cap of 4, and "a wildcard origin is a new consent entry" in the `plugins_validate_origin`, `plugins_validate_manifest` and `plugins_consent_diff` describes in `packages/app/shared/plugins.test.ts`. The public-suffix refusal in `packages/app/convex/plugins.publish.test.ts`, the unchanged wildcard origin in `connect-src` in `packages/app/convex/plugins_ui.test.ts`, and the run schema and fetch guard in `packages/plugin-runner/src/index.test.ts`. The consent screen text has no test (text only).
- The four service-grant routes (exchange, renew, seal-processing, verify-live), including the registration binding, secret rotation through the publisher mutations, registration-derived scopes, and the six-day processing deadline: `packages/app/convex/plugins_service.test.ts`. The service upload pipeline behind the sealed grant: `packages/app/convex/public_api_service_uploads.test.ts`.
- Field queries by a plugin: the "files/query" describe in `packages/app/convex/plugins_ui.test.ts` (page by value, the chosen folder only, restricted children, the merge of normal and Move docs, cursor binding, search paging, Whole workspace prefix and range); the call slot of a run in `packages/app/convex/plugins.test.ts`; the scheduled recheck in `packages/app/convex/public_api_volumes.test.ts`. Apartments views, paging stop, frontmatter keys, the ad address check and one page render: `plugins/bonobo-plugin-apartments/src/*.test.ts(x)`.
- File-view matching (`plugins_list_file_view_matches`): `packages/app/shared/plugins.test.ts`.
- Host protocol fields, deadline/Retry/focus, refresh serialization, and stale-generation cancellation: `packages/app/src/routes/w/$organizationName/$workspaceName/plugins/$pluginName_.pages.$pageId.test.tsx`. Real WindowProxy/load ordering still requires Chromium/Playwriter.
- Gallery scan/media/a11y behavior: `plugins/bonobo-plugin-gallery/src/*.test.ts(x)`; Video Player URL renewal and app states: `plugins/bonobo-plugin-video-player/src/*.test.ts(x)`; SDK handshake/fetchJson and both context kinds: `packages/bonobo-plugin-sdk/frontend.test.ts`.

Use the app workspace for app tests:

```powershell
vp env exec pnpm --dir packages/app exec vitest run --project convex convex/plugins.test.ts convex/plugins.publish.test.ts
vp env exec pnpm --dir packages/app exec vitest run --project src 'src/routes/w/$organizationName/$workspaceName/plugins/$pluginName_.pages.$pageId.test.tsx'
```

Gallery has its own `pnpm-workspace.yaml`, so pnpm stops there and does not walk up to the root workspace. Apartments works the same way. The SDK is a member of the root workspace. Run them without `--ignore-workspace`:

```powershell
vp env exec pnpm --dir plugins/bonobo-plugin-gallery run test:once
vp env exec pnpm --dir plugins/bonobo-plugin-apartments run test:once
vp env exec pnpm --dir packages/bonobo-plugin-sdk run test:once
```
