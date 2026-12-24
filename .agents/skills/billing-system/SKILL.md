---
name: billing-system
description: Billing system guidelines for the Polar-backed plan catalog, customer and subscription bootstrap, checkout vs subscription-change behavior, usage and credit sync, billing UI, and future billing-lock work. Use when modifying billing products or product copy, Polar configuration assumptions, billing backend flows, billing account-management UI, usage snapshot handling, or billing-related product rules.
---

# Billing Authority And Local Mirror

Polar is intended to be the billing source of truth for products, customers, subscriptions, and usage-derived billing state.

The app mirrors enough billing state locally to drive UI and app behavior. In practice, the repo stores a synced product catalog, synced customers and subscriptions through the vendored Polar component, and a local usage snapshot derived from Polar customer state.

For Polar platform behavior that is not clear from the vendored component or public docs, inspect the local Polar source mirror at [polar-main](../../../../experiment--t3-chat-+personal/sources/polar-main). The dashboard UI lives under `clients/apps/web`, docs under `docs`, and backend billing/meter logic under `server/polar`.

Subscription lifecycle webhooks are the authoritative sync path for the local subscription mirror. `customer.state_changed` is deliberately narrower: it owns the local usage snapshot and is the production webhook trigger for recurring monthly-credit enqueueing, but it does not infer scheduled plan changes such as `pendingUpdate`. The admin refresh action can replay the same customer-state path on demand.

The `billing_usage_snapshots.meter` field stores two independent Polar values for every plan:

- `balance`, `consumedUnits`, and `creditedUnits` come from the customer-level Polar meter (`active_meters`) and own the remaining credit balance.
- `amountDueCents` comes from the subscription-level Polar meter (`active_subscriptions[].meters`) and owns the amount currently due. It is `0` for `Free` because `Free` has no subscription meter.

The `customer.state_changed` webhook is the canonical refresh path for local usage snapshots. `ingest_events` never mirrors Polar state back into the snapshot. Polar's `customersGetState` is intentionally NOT polled after `eventsIngest`: its meter aggregation lags `eventsIngest` by ~20s and never beats the next `customer.state_changed`. Instead, `db_apply_polar_customer_state_refresh` — the shared helper driven by both the webhook handler and the admin `refresh_from_polar_customer_state` action — writes an optimistic local meter through `db_apply_optimistic_credit_to_snapshot` in the same mutation that upserts the snapshot, so credits land in `billing_usage_snapshots` on the same Convex tick as the grant; the next `customer.state_changed` later replaces that meter with Polar's authoritative value. The refresh ignores an incoming snapshot whose `syncedAt` is not newer than the stored `lastSyncedAt`. When a paid payload has a subscription meter but omits the matching customer meter, it preserves the stored customer balance fields and updates only `amountDueCents` from the subscription meter.

# Canonical product behavior

## Plans

### `Free`

- Give each signed-in user a `Free` subscription after account resolution.
- Include `€10` of usage every billing month. Credits land on the shared customer-level meter the same Convex tick `db_apply_polar_customer_state_refresh` first sees an active subscription, because the inline grant runs inside that helper (driven by the `customer.state_changed` webhook or the admin replay action) and writes an optimistic meter through `db_apply_optimistic_credit_to_snapshot` before Polar's own meter aggregation catches up.
- `Free` has no subscription-level Polar meter, so `amountDueCents` is always `0` for `Free`.
- Credit gates block signed-in `Free` users once their current synced meter balance is below the operation minimum. Paid plans can go negative and bill overage through Polar.

### `Pay As You Go`

- Charge no fixed monthly fee.
- Include `€10` of usage every billing month.
- Bill usage above the included amount as overage.

### `Pro`

- Charge `€40 / month`.
- Give `€60` of included usage every billing month.
- Bill usage above the included amount as overage.

## Plan transitions

- Treat the canonical plan order as `Free < Pay As You Go < Pro`.
- Apply upgrades immediately.
- Apply downgrades at the end of the current billing cycle because the app does not refund.
- Keep the current plan's credits and billing behavior active until the downgrade effective date.
- Treat app-owned "cancel subscription" as a paid-plan downgrade to `Free` at the end of the current billing cycle, not as a transition to no plan.
- Treat true cancellation/revocation as cleanup behavior for account deletion, hard deletion, and external Polar portal cancellations the app cannot prevent. When `customer.state_changed` reports that an external true cancellation left a regular signed-in, non-deleted user with no active subscription, bootstrap that user back to `Free`. Anonymous and deleted users are excluded from this repair.

# Current architecture and code map

## Shared catalog

The shared catalog lives in [billing.ts](../../../packages/app/shared/billing.ts).

- `billing_PRODUCTS` stores the exact product names, display names, `recurringCreditsCents` per plan, and optional meter metadata the app recognizes.
- `recurringCreditsCents` is the canonical per-month credit amount for each plan. Historical benefit descriptions are test fixtures and webhook-history data, not fields in this catalog.
- `billing_get_recurring_credits_cents` returns the per-plan recurring credit amount for the monthly credits engine and the billing UI.
- `billing_get_product_order`, `billing_compare_product_order`, and `billing_get_plan_change_kind` derive catalog ordering plus upgrade vs downgrade behavior from the canonical plan order.

Server-side usage-event typing lives in [billing.ts](../../../packages/app/server/billing.ts). The local emission helper `billing_ingest_events` lives in [billing_db.ts](../../../packages/app/convex/billing_db.ts), while the enqueued Polar `ingest_events` action lives in [billing.ts](../../../packages/app/convex/billing.ts).

- `billing_POLAR_METER_EVENT` stores the single Polar meter event name, `press_usage_event`, used for both usage charges and credits.
- `billing_Event` is inferred from the `ingest_events` action validator and is the source-of-truth discriminated union for app-owned billing usage events keyed by `name`: `manual_credit`, `file_save`, `file_upload`, `plugin_volume_file_write`, `monthly_credit`, `ai_usage`, and `browser_usage`.
- `billing_Event` is the only supported billing usage event shape. It mirrors Polar's event fields with `{ name, externalCustomerId, externalMemberId?, externalId, metadata }`, except `name` is the app event name; `ingest_events` rewrites that field to the single Polar meter event and stores the app event name in `metadata.name`. `externalCustomerId` is the payer/billed Convex user id, not necessarily the actor.
- `billing_event` is a typed identity helper for preserving the narrow `billing_Event` variant at call sites. It does not build full event payloads; callers own the metadata they emit.
- Usage-event `externalId` values are built directly with the shared `composite_id("billing", ...)` helper. Its `AppCompositeIds.billing` tuple union keeps billing IDs strict and always joins parts with `::`; organization usage event ids include the billed user, actor, organization, and workspace.
- Organization usage events (`file_save`, `file_upload`, `plugin_volume_file_write`, `ai_usage`, `browser_usage`) always include `metadata.actorUserId`, `metadata.billedUserId`, `metadata.organizationId`, and `metadata.workspaceId`. `externalMemberId` is optional actor attribution; when present, `ingest_events` passes it through to Polar. `browser_usage` always sets it to the session owner.
- `billing_ingest_events` is the mandatory local emission helper for billing usage events, AI usage included (model call receipts call it, see "Model call receipts"). It accepts `{ event, billedUser }` pairs using the real payer `users` row. Signed-in payers go through the usage event outbox below. Anonymous payers use `billing_db_ingest_anonymous_user_events` in the caller's mutation context; action callers reach that helper through the registered mutation. The enqueued `ingest_events` action remains the only caller of Polar `eventsIngest`.

See [Glossary — server/billing.ts](#glossary--serverbillingts) and [Glossary — event ingestion](#glossary--event-ingestion) for precise signatures and behavior.

## Usage event outbox

Polar takes about 4 calls a second (one call is about 250 ms) and answers 429 at about 100 calls a minute in sandbox (500 in production). One call per save cannot keep up with 10 saves a second. So signed-in events wait in an outbox and go to Polar in batches. This is the same pattern as the metadata catalog compactor.

- **Save.** In a mutation, `billing_ingest_events` inserts one `billing_usage_event_outbox` doc per signed-in event and reads the one `billing_usage_event_outbox_drainers` marker. Only when the marker is missing does it insert one and schedule `billing.drain_usage_event_outbox` 2 seconds later. A save writes no shared doc and does not touch the usage pool, so parallel saves do not conflict, except one retry when the chain starts. A save in flight also retries once when the drainer stamps the marker (at most once a minute) or ends the chain.
- **Drain.** Each drainer run takes up to 500 outbox docs older than 1 second, oldest first. It enqueues them as one `ingest_events` job on `billing_workpool_usage_event` and deletes them in the same transaction, so each event enters the pool once. After a full batch the next run comes 1 second later, otherwise 2 seconds later. The chain ends, and deletes the marker, only after 30 seconds with nothing to send; before that it reads young events too, so a save that committed during the run is not left alone.
- **Limit.** One chain serves the whole deployment: at most 60 Polar calls a minute and about 500 events a second (30,000 a minute). That stays under both Polar limits (100 calls a minute in sandbox, 500 in production). A batch of 500 is about 330 KB, far below the 1 MB workpool payload doc (about 1,500 events). A backlog larger than the rate waits in the outbox and drains at that rate.
- **Retries.** The pool retries a failed batch (5xx, network) as a whole: first after 10 minutes, then 1.2 times longer each time, with no attempt limit. A 429 is different: `ingest_events` puts the batch back in the outbox through `requeue_rate_limited_usage_events` and returns `"handed_on"`. That sets `pausedUntil` on the drainer marker from Polar's `retry-after` header (60 seconds without one). The drainer sends nothing until then and wakes at least once a minute, so its heartbeat stays fresh. So the one drainer chain paces every Polar call, also after a 429. Polar inserts a batch in one transaction and skips each event whose `externalId` it already has, so a retry never counts an event twice.
- **Refused batch (422).** Polar validates the whole batch before it saves any event, so one bad event refuses all of them, and a retry would fail forever. `ingest_events` splits a refused batch into two halves on the pool, and so on, until the bad event is alone. Then it logs the event with `console.error` ("Polar refused a usage event; it waits in billing_usage_event_rejected") and keeps it in `billing_usage_event_rejected` (event, trimmed Polar error, `rejectedAt`), so a code bug that makes every event invalid loses no charge. The other events are sent.
- **Resend refused events.** Find them in the Convex dashboard table `billing_usage_event_rejected` and read `error`. After the cause is fixed, run `billing:resend_rejected_usage_events` (internal mutation, no args) until it returns 0. Each run moves up to 500 events back to the outbox; Polar skips any it already has. An event Polar still refuses comes back to the table.
- **Recovery.** If a drainer run throws, the marker stays and savers schedule no new run. A live chain, even a slow one, stamps `lastRunAt` on the marker at least once a minute. The 5-minute cron `recover_usage_event_outbox` replaces a marker whose stamp is older than 5 minutes and starts a new chain; the old chain stops because its marker is gone. When an event older than 5 minutes waits with no marker, it inserts a marker and starts a chain.
- **Order.** Polar sums amounts, so order does not matter. Batches go out in creation order.
- **Credit gate lag.** The Free-plan gate reads `billing_usage_snapshots`, which only `customer.state_changed` updates. The outbox adds up to about 3 seconds before the event reaches the pool. Then come the pool queue, Polar's meter aggregation (about 20 seconds), and the webhook. So a Free user can spend a little past zero during that time, as before.
- **AI usage.** Model call receipts send `ai_usage` through the outbox too, so heavy chat use makes no Polar call per model call. `billing_db_enqueue_usage_events` gives a batch with `ai_usage` events an `onComplete` (`on_batch_delivery_complete`) that lists their receipts, which then record `delivered` or `delivery_failed`.
- **Not outbox:** the admin `grant_credit` action has no `db`, so `billing_ingest_events` enqueues its event on the pool directly.
- **Alert.** The daily cron "check billing usage event backlog" (`billing_alerts.check_usage_event_backlog`) alerts when `billing_usage_event_rejected` has rows or the oldest outbox event is older than 10 minutes. It logs "Billing usage events need attention" with `{ count, oldestRejectedAt, stuckOutboxSince }` (counts and times only; `count` stops at 1000). When the optional env var `BILLING_ALERT_WEBHOOK_URL` is set, it also POSTs that JSON there. Set it per deployment from `packages/app` with `pnpm exec convex env set BILLING_ALERT_WEBHOOK_URL <url>` (add `--prod` for production); it is read at module load, so it applies to the next function run. Blind spot: it does not see a Polar outage while the events wait in the pool, because the drainer already moved them out of the outbox; only the failed `ingest_events` runs in the Convex logs show it.
- **Deletion.** No purge deletes outbox docs. They are charges for work that already happened, like jobs in the pool, and the drainer sends them within seconds.

## Backend ownership

The backend billing functions live in [billing.ts](../../../packages/app/convex/billing.ts). The shared Polar client lives in [billing_polar.ts](../../../packages/app/convex/billing_polar.ts), so billing functions, user bootstrap, and the webhook handler use one configuration without making the root HTTP router import the full billing module.

- `billing_polar` wraps the vendored Polar component and currently allows only signed-in users through `getUserInfo`, returning the Convex user id, email, and app display name for Polar customer creation.
- [billing_http_routes.ts](../../../packages/app/convex/billing_http_routes.ts) owns the small `/polar/events` route definition. It loads [billing_http.ts](../../../packages/app/convex/billing_http.ts) only when a Polar request runs. Keep the handler's built-in subscription, product, benefit, and customer mirror branches in sync with the vendored `@convex-dev/polar` `registerRoutes` implementation. The app-owned `customer.state_changed` branch still calls `handle_polar_customer_state_update` with the raw payload.
- The handler accepts both Polar signing keys. Polar picks the key by the date it made the endpoint secret: secrets from before 8 September 2026 use the UTF-8 bytes of the whole `whsec_…` string, and newer ones (Standard Webhooks) use the base64 text after `whsec_`. Polar has no switch between them, and SDK 0.49 `validateEvent` checks only the older key. So a new endpoint, or a reset secret, works only through this fallback. Remove the fallback when the SDK is upgraded to a version that checks both keys (1.0.0-alpha.19 or later).
- `list_products`, `get_current_user_subscription`, and `get_usage_snapshot` provide the billing panel data.
- `inspect_polar_billing_page` is an internal operator read. It checks the selected deployment URLs, Polar server, live signed-in app user and local customer map before reading Polar. It reads that customer first and, when requested, one app usage-event page with limit 100 and page 1–5. Each GET refuses redirects, times out after 10 seconds and caps the body at 256,000 bytes. Credentials stay on Convex. The result has checked customer/event fields, safe HTTP status/version and the provider's page state. It stores nothing, emits no events and does not refresh snapshots. Separate reads are not an atomic snapshot or proof of a meter, invoice or payment. Its quiet client leaves the normal cached Polar client unchanged.
- Its `metadataName` filter includes `file_upload`. Upload events must have a safe, non-negative integer `metadata.bytes`; the read returns that value with `metadata.amount`. Missing or malformed upload bytes are refused.
- `generate_checkout_link` creates Polar checkout sessions and sends the current display name when the vendored Polar helper needs to create a missing customer.
- `change_current_subscription` handles paid-plan changes, calls Polar with the correct immediate-upgrade or next-period-downgrade behavior, then relies on the subscription webhook to update the local subscription doc. If the current subscription is already pending period-end cancellation, it first uncancels the subscription because Polar rejects product updates while cancellation is pending. If the local mirror write or product update then fails or throws, it asks Polar to restore period-end cancellation and updates the local mirror from that response before returning the plan-change error. If the compensation call or its local mirror write fails, it returns the explicit `Failed to change the subscription and restore its cancellation` error and logs both errors. `Free -> paid` is intentionally not handled there and goes through checkout instead.
- `cancel_current_subscription` is the app-owned paid-cancellation flow. It schedules a next-period product change to the active `Free` product and shares the same plan-change validation/error handling as `change_current_subscription`; it does not call Polar subscription cancellation. Cleanup flows keep using the dedicated cancellation/revoke helpers. Its public validator still accepts an unused optional `revokeImmediately` argument; remove that stale argument instead of building new behavior around it.
- `generate_customer_portal_url` opens the Polar customer portal.
- Public billing actions (`generate_checkout_link`, `generate_customer_portal_url`, `change_current_subscription`, and `cancel_current_subscription`) require signed-in auth and a present, non-tombstoned Clerk-linked `users` doc before any Polar call. This still blocks provider writes if account deletion tombstones the app user but best-effort Clerk deletion fails. The actions are then rate-limited before Polar session/update calls. Throttled Result callers receive `_nay.message === "Rate limit exceeded"`.
- `bootstrap_free_subscription` creates the local Polar customer with email and display name, then creates the `Free` subscription when missing. When auth marks the user as a restored deleted account, it first uncancels an active/trialing subscription that is still pending period-end cancellation. When bootstrap finds or creates a current subscription but the app-owned usage snapshot is missing or still has `subscription: null`, it replays `refresh_from_polar_customer_state` so retained/restored/externally-canceled accounts repair the snapshot from Polar state.
- `billing_action_enqueue_free_subscription_bootstrap` enqueues that bootstrap work through `billing_workpool_bootstrap`, carrying the resolved display name from auth resolution and the optional restored-account billing flag.
- `handle_polar_customer_state_update` is a thin adapter that casts the raw `customer.state_changed` webhook payload, converts it through `billing_polar_webhook_to_customer_state`, and calls `db_apply_polar_customer_state_refresh`. The boundary currently uses `v.any()` and a TypeScript cast rather than runtime validation; treat that as a known boundary gap and validate every consumed field before relying on this payload in new logic. The helper owns snapshot upsert, timestamp ordering, period-gated monthly credit grant, and customer deletion. When the non-deleted state has zero active subscriptions, the webhook enqueues `Free` bootstrap for regular signed-in users only, and skips that enqueue when the state is stale. The admin `refresh_from_polar_customer_state` action can replay the same helper.

See [Glossary — convex/billing.ts](#glossary--convexbillingts).

## Organization billing modes

Organization-scoped paid operations resolve the billed user before paid work starts.

- Personal/default organizations always use normal user billing.
- Created/non-personal organizations store `organizations.billingMode`, with `"user"` as the default.
- `"user"` bills the acting member. The billed user and actor are the same user id.
- `"organization_owner"` bills `organizations.ownerUserId`. The actor is attribution only.
- `organizations.ownerUserId` is the only source of ownership; there is no owner role assignment. `organization.billing.manage` is the permission that gates billing changes, and it is the one permission `admin` deliberately lacks, because billing charges the owner.
- Ownership transfer changes future owner-billed operations only. In-flight chat/file operations keep the billed user captured before the operation started.
- There is no company table, sponsorship ledger, employee balance table, allowance model, balance transfer, or Polar team-customer migration in this model.

`billing_usage_snapshots.userId` remains the Polar external customer id. For organization operations, read the snapshot for the resolved billed user; do not calculate or mutate a separate member balance.

## Webhook ownership

A signed, non-deleted `customer.state_changed` event can belong to a user that this database does not have, for example after a new import. If its external ID is invalid or its user is missing here, acknowledge the delivery with HTTP 202 and skip all billing writes.

Polar webhooks are split by data ownership:

- `subscription.created`, `subscription.updated`, `subscription.active`, `subscription.canceled`, `subscription.uncanceled`, `subscription.revoked`, and `subscription.past_due` update the vendored component's local subscription mirror through the subscription upsert path. This is where subscription fields such as `pendingUpdate` are persisted and cleared. Do not attach app-owned Free-repair behavior to subscription lifecycle events; trust `customer.state_changed` as the customer-state repair signal.
- `customer.created` is not handled by app-owned webhook code. Local customer rows are created by the supported app flows (`generate_checkout_link` / `bootstrap_free_subscription`) and should not be manually inserted from customer lifecycle webhooks.
- `customer.updated` with `deletedAt`/`deleted_at` and `customer.deleted` remove the local customer mapping and that customer's local subscription rows by Polar customer id.
- `customer.state_changed` updates usage snapshots and enqueues monthly credits from active subscription period data. Ignore non-deleted payloads whose parsed event timestamp is less than or equal to the stored snapshot's `lastSyncedAt`; Polar can retry an older delivery after a newer one committed. If its raw payload has `deleted_at`, treat it as an anonymized customer deletion: remove the local customer mapping, that customer's local subscription rows, and that user's usage snapshot instead of deriving a new snapshot or enqueuing credits. If a non-deleted payload has zero active subscriptions, enqueue `Free` bootstrap only for regular signed-in, non-deleted users; anonymous and deleted users are excluded. Do not use this event to derive scheduled plan changes because its `CustomerState` payload does not include subscription `pendingUpdate`.
- `customer.state_changed` is the production webhook trigger for enqueueing monthly recurring credits and the canonical webhook refresh path for the local usage snapshot. The admin refresh action can deliberately replay the same helper.
- Do not app-rate-limit Polar webhook routes. Signature verification and Polar's delivery semantics are the gate; throttling webhooks can leave local billing state stale.
- `subscription.active` is intentionally not handled by app-owned webhook code. Polar fires it before its customer-meter ledger is populated, so `customersGetState` from that hook would return `activeMeters: []`. Credits become visible immediately because `db_apply_polar_customer_state_refresh` writes an optimistic local meter through `db_apply_optimistic_credit_to_snapshot` in the same mutation that upserts the snapshot, before enqueueing the Polar event; the later `customer.state_changed` reconciles that meter with Polar's authoritative value once Polar's aggregation catches up (~20s).
- The app supports at most one active subscription per user. If a `customer.state_changed` payload reports multiple `active_subscriptions`, treat that as an impossible billing state and throw instead of choosing one.
- Store customer-level meter values (`consumedUnits`, `creditedUnits`, `balance`) on the local snapshot for every plan by resolving the canonical `Press app usage` customer meter from `active_meters`. Store `amountDueCents` from the subscription-level meter when present and `0` otherwise. If a paid update omits the customer meter, keep the existing customer-level fields while still taking the new `amountDueCents` from the subscription meter.
- Resolve the canonical customer meter id in this order: (1) the active subscription's meter id; (2) a synced product's metered_unit price meter id; (3) a legacy `meter_credit` benefit on the subscription product; (4) `null` for fresh subscriptions whose first `monthly_credit` event has not yet produced a customer meter.
- Paid active subscriptions with a metered price must always carry a subscription meter. If the payload does not include one, treat that as an impossible billing state and throw instead of saving a partial paid snapshot.
- `Free` subscriptions have no product/subscription meter, so their `amountDueCents` is always `0`. The customer meter is present once `db_apply_polar_customer_state_refresh` has applied the optimistic write through `db_apply_optimistic_credit_to_snapshot`; the next `customer.state_changed` keeps the meter aligned with Polar. Leave `meter: null` only when no subscription has been resolved yet.
- `product.created`, `product.updated`, `benefit.created`, and `benefit.updated` keep the synced product catalog fresh. Unchecked webhook families such as checkout, orders, refunds, benefit grants, seats, members, and organization updates are not part of the current app sync contract.

## Monthly credits engine

The monthly credits engine is the inlined grant branch of `db_apply_polar_customer_state_refresh` in [billing.ts](../../../packages/app/convex/billing.ts) — there is no separate region or exported engine function. It is the only app code path that grants recurring credits for every plan (`Free`, `Pay As You Go`, `Pro`). Polar `meter_credit` benefits are detached from the live products in the Polar dashboard so they never grant credits in parallel.

The Polar `customer.state_changed` webhook is the sole automatic trigger for monthly credits in production; there is no cron-driven reconciliation pass. The admin-only `refresh_from_polar_customer_state` action replays the same helper (`db_apply_polar_customer_state_refresh`) on demand from the Convex dashboard when a webhook was lost or local state looks stale.

- `db_apply_polar_customer_state_refresh` handles `deletedAt` first by removing the local customer mapping, local subscription docs, and usage snapshot without granting monthly credits. For non-deleted state, it checks `syncedAt` against the stored `lastSyncedAt` and returns without writes when the incoming state is older or equal. It then upserts `billing_usage_snapshots` and runs the monthly credit grant inline in the same mutation when the canonical customer state includes an active subscription. Fresh `Free` snapshots can be `meter: null` at the upsert point because `Free` has no subscription meter; the inline grant immediately patches the optimistic customer meter when recurring credits apply. The grant is gated on a subscription period transition (first-ever subscription, renewal with a new `currentPeriodStart`, or a new `subscriptionId` after a plan change) so mid-period repeats are skipped. When `active_meters` omits the matching customer meter, the snapshot keeps its existing customer balance fields; a present paid subscription meter still updates `amountDueCents`.
- The inline grant resolves the Polar product by `productId`, reads `billing_get_recurring_credits_cents(product.name)`, and when `recurringAmountCents > 0` first calls `db_apply_optimistic_credit_to_snapshot` to write the credit into `billing_usage_snapshots` locally on the same Convex tick, then enqueues one negative-amount `monthly_credit` event with `externalId` `monthly_credit::<userId>::<subscriptionId>::<periodStart>` through `billing_ingest_events`. It does not call Polar `customersGetState`; the optimistic write makes the credit visible immediately, and the next `customer.state_changed` reconciles the meter once Polar's aggregation catches up. The period-transition gate replaces the previous per-row dedupe key, so a same-period repeat webhook delivery skips both the optimistic write and the workpool enqueue. Polar's immutable usage event plus duplicate detection by `externalId` remains the authority if a duplicate ingest ever does fire.
- `db_apply_optimistic_credit_to_snapshot` (synchronous `MutationCtx` helper) patches the user's `billing_usage_snapshots` row with the credit `meter` (mirroring Polar's accounting: negative `consumedUnits`, positive `balance`). It resolves the meter id through `billing_resolve_customer_meter_id` so the optimistic id matches the one Polar sends in the next `customer.state_changed`. The helper expects the snapshot row to exist because `db_apply_polar_customer_state_refresh` upserts it earlier in the same transaction; missing rows surface a `should_never_happen` error rather than silently no-opping.
- The webhook and the admin refresh must give the same text for one period, because the period start is part of the credit's `externalId`. Polar's webhook sends 6 decimals and the SDK dates have 3, so both converters write the period dates with `toISOString()`. The period gate compares times, not texts, because a snapshot stored earlier can still have 6 decimals. With two texts for one period, the app books the credit twice and Polar cannot see it.
- Repeated same-period `customer.state_changed` deliveries (consumption updates, meter recomputes) report the same `(subscriptionId, currentPeriodStart)` and skip the inline grant entirely thanks to the period-transition gate, so the optimistic meter and the Polar event ledger both stay idempotent without any per-row dedupe key.

See [Glossary — monthly credits](#glossary--monthly-credits).

## Credit gating

Credit gating is a read-only start-time check. Backend credit checks live in [billing_db.ts](../../../packages/app/convex/billing_db.ts), deliberately split out of `billing.ts` so file mutations that only gate or emit events do not pay the ~100ms Polar SDK module-evaluation cost on cold calls. The gate never reserves, debits, settles, releases, or prunes local credits. It reads the current `billing_usage_snapshots.meter.balance` that was synced from Polar and decides whether the operation may start.

### Plan policy

Keep the plan policy direct at the gate call site:

- `Free` reports `hasCredits: false` whenever `meterBalanceCents < minimumRequiredCents`. Callers map that denial to the literal message `"Insufficient funds"`; keep richer upgrade copy in ad hoc UI queries, not in the gate result.
- `Pay As You Go` and `Pro` always allow; overage becomes Polar-billed usage on the next cycle.

Do not reintroduce a shared `credits_policy_allow_spend` helper for this rule. The intended code shape is the straightforward `product.name === "Free" && meterBalanceCents < minimumRequiredCents` check where the gate needs it. Trust the synced Polar product `name`; do not add a separate plan-name validation helper in the gate.

### Gate APIs

There is one DB credit gate plus the action-facing query wrapper, and one plan-tier gate for doors that are closed to `Free` entirely:

- `billing_db_check_paid_plan(ctx, { userId })` — loads the same synced Polar product and returns `{ hasPaidPlan }`, which is `product.name !== "Free"`. Use it for a door that no `Free` workspace may open, not for one that only needs credits: `Free` gets credits every month, so a balance check would let it through. Missing billing state and a missing product both return `hasPaidPlan: false`. An anonymous user carries the real Free `productId` in a synthetic snapshot, so the same comparison refuses them. Every door that stores a new file in the bucket calls it: `public_api_service_uploads.create_upload_target` (plugin services), `files_nodes.create_upload_node` and `files_nodes.create_upload_nodes` (the Files sidebar), and `public_api.create_file_upload_targets` (`/api/v1/files/upload-urls`). Writing and saving text is not gated by plan; text answers to the credit gate below. The cloud browser start doors call it too, through `browser_db_check_payer` (see "Cloud browser plan check and usage event").
- The plugin document store's document-slot ceiling is a plan *value*, not a boolean gate: `db_resolve_document_slot_cap` in `plugins_data.ts` reads the plan of `organizations.ownerUserId` — never the acting member's, and never through `billing_pick_billed_user_id` — reads the synced product the same way these gates do, and maps the name through `PLAN_MAX_DOCUMENT_SLOTS` (Free 10,000 slots, paid 100,000; unknown state reads as Free). See `../plugin-system/SKILL.md` for the store's ceilings and downgrade behavior.
- `billing_db_check_credits(ctx, { userId, minimumRequiredCents })` — loads the synced Polar product from `snapshot.subscription.productId`, reads `snapshot.meter?.balance ?? 0`, and returns `{ hasCredits }`. Missing billing state, missing products, and insufficient Free-plan balance return `hasCredits: false`; paid plans return `hasCredits: true` even with a negative balance.
- `internal.billing.check_credits` — `internalQuery` wrapper for action code such as chat routes. Without `organizationId`, it returns `{ hasCredits }`. With `organizationId`, it resolves the organization payer and returns `{ hasCredits, billedUser }` so actions can freeze the billed user before paid work starts. Missing organization or billed-user docs are impossible states from membership-derived inputs and should throw instead of returning `Result` or `null`.
- DB-capable file mutations resolve `organization` and `billedUser` inline (`billing_pick_billed_user_id`, also in `billing_db.ts`, reads only `default`, `billingMode`, `ownerUserId`; no assignment is read) before calling `billing_db_check_credits`. Keep that local instead of reintroducing an organization credit helper.

Missing snapshots or subscriptions are treated as `hasCredits: false` in gate helpers. The billing panel waits for the product list and subscription query. It can render an active plan before a Free-plan usage snapshot arrives, but a paid metered plan treats a missing matching snapshot as an impossible state.

### Chat start check and usage event

[ai_chat.ts](../../../packages/app/convex/ai_chat.ts) checks credits before LLM work with `minimumRequiredCents: 1`. This applies to the main `/api/chat` stream and the secondary title-generation endpoint. Both signed-in and anonymous users go through this gate. Anonymous users reuse the synthetic snapshot that was seeded at anonymous-user creation.

Using personal files from a team chat does not change who pays for the run. Chat and image usage keep the source organization's billing rule. File plan checks and Save charges use the destination organization instead. Personal/home files therefore use the user's own plan and payer, even when the team owner pays for the chat. Proposals still require review and Save; creating a proposal does not charge a file Save.

- On deny the handler returns `402` with `{ message: "Insufficient funds" }`. If the UI needs richer plan-aware copy, add a separate query for that UI surface instead of expanding the gate result.
- Chat usage is billed per provider request through model call receipts. See "Model call receipts" below. Nothing is billed from `streamText.onFinish`.
- Do not estimate or reserve worst-case cost. Do not stop a live stream when the balance goes below zero in the current implementation; stream cutoff is a future billing-lock feature.

### Inline editor AI check and usage event

[`/api/files/contextual-prompt`](../../../packages/app/convex/files_nodes_ai.ts) is an authenticated, membership-scoped AI endpoint. Callers must send `membershipId`; the frontend obtains a Convex auth token from `AppAuthProvider` and sends it in `Authorization`.

- The route rate-limits first, then checks credits with `minimumRequiredCents: 1` before `streamText` for the inline popover path or `generateText` for the Liveblocks contextual resolver JSON path.
- On rate-limit deny it returns `429` with `{ message: "Rate limit exceeded", retryAfterMs }`.
- On credit deny it returns `402` with `{ message: "Insufficient funds" }`.
- It uses `gpt-6-luna` with `reasoningEffort: "none"` and bills each provider request through a model call receipt with `purpose: "inline_ai"` and `threadId: null`.

### Model call receipts

[ai_model_call_receipts.ts](../../../packages/app/convex/ai_model_call_receipts.ts) owns AI usage billing for chat steps, chat titles, and inline AI. Every billed model is wrapped with `ai_model_call_receipts_create(ctx, payer).middleware({ purpose, modelId })`. Put the receipt middleware first in a middleware array, so it sees every provider request, including an SDK retry.

- Every billed model id comes from `ai_chat_ModelId`, which is priced. Title and inline AI use `"gpt-6-luna" as const satisfies ai_chat_ModelId`. A model outside that list cannot be billed.
- **Admission.** Before each provider request, the middleware saves one `ai_model_call_receipts` doc with a fresh `modelCallId`, the `purpose` (`chat_step`, `title`, `inline_ai`, `compaction`: the summary call of a long chat history, see the ai-chat-agent skill), the payer (billed user, actor, organization, workspace, thread or null), and `usage: { state: "pending" }`. A failed admission fails the request before it reaches the provider.
- **Saves.** The first `response-metadata` part with an id saves the response id at once, without holding the stream. OpenRouter repeats the id on every chunk, so later copies are skipped. It sends the model name in a separate part; the usage save stores that `providerModelId`. Each final `image_generation` tool result saves one picture charge (`GENERATED_IMAGE_COST_CENTS`, 4 cents), from the provider stream, not from the Files save. The `finish` part waits until the picture saves and the usage save commit. The SDK starts local tools only after that part, so a tool never runs for a request whose usage is not saved. Each save tries 3 times with a 10 second timeout. Every receipt mutation is safe to repeat.
- **Failure before output.** `@ai-sdk/openai` throws an `APICallError` whose `data` is the `response.failed` event after the provider's own schema parsed it. That schema keeps `usage` but drops `response.id`, so the receipt keeps `responseId: null` and the cron cannot look it up later. With usage, the middleware bills it. With no usage, the receipt is `missing` (`provider_error`) and nothing is billed.
- **Pricing.** `compute_token_usage_cost_cents` stays local to the receipts module. GPT-6 Luna is $0.10 input and $0.50 output per 1M tokens. A request over 272k input tokens costs 2x input and 1.5x output. Each provider request is priced alone. DeepSeek V4.1 Flash bills the dollar cost OpenRouter reports, or the host list price ($0.30 input, $1.20 output per 1M) when the cost is missing.
- **Usage state only moves forward.** `pending` → `missing` → `missing_final`, or any of them → `reported`. Reported usage is billed once. Reported usage that arrives after `missing_final` is still billed.
- **Delivery picks the target at delivery time**, not at admission. `db_deliver_charge` reads the billed user doc in the save transaction. A user with a Clerk id gets one `ai_usage` event in the usage event outbox through `billing_ingest_events`. The batch's `onComplete: on_batch_delivery_complete` moves the charge `queued` → `delivered`, or `delivery_failed` when the pool gave up or Polar refused the event (it then waits in `billing_usage_event_rejected`). `on_delivery_complete` stays only for single-event jobs queued before the outbox. A user without a Clerk id is debited on the anonymous snapshot (`debited`). Sign-in upgrades the same user doc, so usage from before sign-in goes to the new account. A missing user or snapshot (only an admin full purge does that) logs "AI usage not billed" and keeps the charge as `target_gone`. A zero amount is `skipped_zero`.
- Delivery checks no run, Stop, membership, thread, or credits. The provider already charged us.
- For a chat step, the same usage save also plans the step row (`ai_chat_runs_db_plan_step`, see the ai-chat-agent skill). If Stop already raised the run's generation, the save still commits the usage and returns `toolsAllowed: false`, so the step's tools do not run. It never throws there, because a throw would roll back the usage save too.
- **Event ids.** Tokens use `composite_id("billing", "ai_model_call", billedUserId, actorUserId, organizationId, workspaceId, modelCallId)`. A picture uses `"ai_model_call_image"` with the `imageCallId` as the last part. The event name stays `ai_usage`. `metadata` carries `modelCallId`, `purpose`, `component` (`tokens` or `image`), `imageCallId`, `responseId`, `providerModelId`, token counts, `generatedImages`, and `threadId`. `ingest_events` drops null metadata values, because Polar refuses them.
- **Recovery.** The "recover model call usage" cron runs every 5 minutes. It looks up receipts whose `nextRecoveryAt` is due (10 min, 30 min, 1 h, 3 h, 8 h, 24 h after admission) through the OpenAI `GET /v1/responses/{id}` or OpenRouter `GET /api/v1/generation?id=` endpoint. A receipt without a response id, or after the 6th miss, becomes `missing_final`. Two facts are not verified against the live providers yet (agent scaling plan, unknowns 1 and 2). First, we do not know if OpenAI keeps usage for a streamed request that the client left early (`GET /v1/responses/{id}` after an abort). Second, we do not know if the OpenRouter generation lookup works for a cancelled stream, or how soon. So a stopped step may stay unpriced and end as `missing_final`. Test this on the dev deployment with a small abort test before you rely on it, and read the unpriced receipt count after real stops.
- **Retention.** The daily "cleanup old model call receipts" cron deletes receipts older than 396 days once usage is final and no charge is `queued`. Account deletion does not delete receipts.

### Upload-completed plugin work

[r2.ts](../../../packages/app/convex/r2.ts) converts editable text uploads itself and dispatches `upload.completed` work to enabled plugin handlers through `plugins_runtime_db_enqueue_upload_completed_runs` for every upload that stays a stored blob — media, unknown types, and editable-text uploads whose conversion fell back. Only a successful conversion suppresses the event.

- Core `r2.ts` does not own image descriptions, video transcription, OpenAI media calls, or core `ai_usage` events for those jobs.
- Any billing rule for image or video processing belongs to the installed plugin and its host contract. Do not copy the removed core media Workpool assumptions back into `r2.ts`.
- Keep upload finalization and plugin dispatch separate from chat and inline-editor AI billing unless a product requirement explicitly joins them.

### Stored-file upload rules

Use `convex/files_stored_uploads.ts` for stored bytes. Admission checks a paid payer plan, safe declared size through 2 GiB, and remaining `stored_file_bytes` capacity before allocation. It writes no counter and charges nothing.

At publication, check actual size first. A larger object is deleted and never published. Valid bytes cost `max(1, ceil(bytes / (20 * 1024 * 1024)))` cents. This covers three years of storage at the 2026-09-27 rate. Publication adds real bytes and emits one `file_upload` in the same transaction. The asset id guards ordinary, copy, review, and restore events; a service target id guards service events. Keep existing publication receipts so a replay cannot increment the counter twice.

`billing_db_emit_file_upload` carries amount, bytes, asset id, nullable node id, actor, payer, and tenant. Signed-in payers use the usage queue; anonymous payers debit locally. Only operator import assets may carry `uploadBillingExempt: true`; size checks still apply. Text saves keep one-cent `file_save` events and ignore the stored-file cap.

Channel uploads use this same admission and settlement. Their node id is null, and their asset id
guards both the client settlement call and the R2 event. Attaching, downloading, or deleting a
message emits no second charge and gives no refund. Save to Files creates a new stored copy through
the ordinary Files upload door and follows that door's billing rule.

### File-save check and usage event

File saves ([yjs_push_update](../../../packages/app/convex/files_nodes.ts), [save_file_pending_update_in_db](../../../packages/app/convex/files_pending_updates.ts), the non-collaborative save door [replace_file_content](../../../packages/app/convex/files_nodes_content.ts), the collaboration-off accept door [save_file_pending_update_non_collaborative_in_db](../../../packages/app/convex/files_pending_updates.ts), and snapshot restore through [restore_snapshot_r2](../../../packages/app/convex/files_nodes_content.ts) / [restore_snapshot](../../../packages/app/convex/files_nodes_content.ts)) fail fast before the yjs push, the content replacement, or the restore write:

1. Resolve `organization` and `billedUser` inline (`billing_pick_billed_user_id` reads only `default`, `billingMode`, `ownerUserId`; no assignment is read), then call `billing_db_check_credits(ctx, { userId: billedUser._id, minimumRequiredCents: 1 })`. When it returns `hasCredits: false`, the caller returns `_nay` with the literal `"Insufficient funds"` message to the frontend.
2. Run the yjs push or the content replacement; obtain the version this save produced.
3. Emit the existing `billing_event("file_save")` through `billing_ingest_events` with `externalId = composite_id("billing", "file_save", billedUserId, actorUserId, organizationId, workspaceId, fileId, version)` and literal `metadata.amount: 1`.

The last id part is called `version` because the two save paths name a version differently. A collaborative save uses `<yjsLastSequenceId>:<newSequence>`, the id of the lineage doc plus the new Yjs sequence. The sequence alone is not unique: turning collaboration off and on again creates a new lineage doc that starts at sequence 0, so the next save would repeat an id the file already used (verified in the browser on 2026-09-05, before the lineage id was added), and Polar drops an event whose `externalId` it has already seen (the SDK's `EventsIngestResponse.inserted` counts only new ids). A save on a file with collaboration off, from the member's editor or from accepting an agent proposal, has no sequence, so it uses the id of the version snapshot asset it just wrote. The part only has to be unique per save, so both work.

The public API text-write doors check credits and emit one `file_save` through `billing_db_emit_file_save`. A refusal is HTTP 402 `Insufficient funds`. Stored uploads use `file_upload`, including service targets. `/api/v1/files/touch` stays free.

For signed-in users there is no local credit debit after save; Polar usage events and subsequent customer-state refreshes are the only path that changes the synced meter. For anonymous users the shared ingest helper applies the same one-cent event locally after a successful save. Snapshot restore bills only when `db_insert_snapshot_restore_update` produced a new Yjs sequence. Do not reintroduce a shared `credits_FILE_SAVE_COST_CENTS` constant for the current one-cent file-save rule; keep the literal at the call sites unless the product rule changes. One exception: the public-API doors send their event through `billing_db_emit_file_save`, which holds the `amount: 1` literal for those sites. The five app save doors keep their own inline literal.

Human clipboard Copy saves `files_transfer_items.billedUserId` at the first successful billing
check for that file. Ownership or billing-mode changes affect later files; retries keep the saved
payer. Before saving the copy, check that payer's current credits and the paid plan for stored
files. Publish stored bytes with one `file_upload`; publish text with one `file_save`. The new content asset
id is the event's charge key. Repeated callbacks do not bill or count bytes again. Cut and copied folders emit
no file-save event. See [Files transfer runs](../files-explorer-tree/references/transfer.md#copied-content).

Agent creation and Copy preparation reserve private storage but emit no `file_save`. Save chooses
the current payer before preparation. A review job pins that payer on each item and keeps it through
retries. Final publication rechecks credits and the paid-plan gate for stored bytes, including a
text-to-stored replacement. It saves the file, billing event, and receipt in one mutation. Replayed
receipts do not bill again. Folder publication, moves, Discard, and skipped or failed items do not bill.
See the [pending review spec](../files-agent-pending-updates/SKILL.md).

Connected review commits check the full successful file-save cost per pinned payer before writing.
They exclude folders, moves, unchanged content, and replaced occupants. This checks a connected unit
against one balance without changing the existing signed-in Polar refresh policy.
They use the same DB context for anonymous debits, so billing reads and writes
count toward the review budget and roll back with the files. Each debit reads the previous debit's
balance. Signed-in billing events also enter the outbox in that final transaction.

R2 content materialization is storage bookkeeping for an already accepted save; it must not emit an additional billing event.

For bulk imports, distinguish a saved file with a durable billing job from an event already accepted by Polar. A large sandbox queue can remain after all file checks pass. Events wait in `billing_usage_event_outbox` for a few seconds first, then move to the pool in batches of up to 500. Check the current queue's workspace, payer, amount, unique event IDs, retry state, and worker progress; report pending events separately. A healthy pending queue alone does not require waiting for full drain to finish the file import. Failed or canceled jobs need investigation. Never disable billing, change rates, or mark jobs complete to speed up the import. See the [import guide](../convex-admin-ops/references/large-file-imports.md#billing-and-upload-finalization).

Plugin workspace-file writes through `/api/v1/files/write` emit `file_save` like any other save.
Mount files use the separate event below. The plugin file doors (`plugin-folders/ensure`,
`plugin-archive`, `plugin-access/set`) write no file content, so they have no gate and no emit.
Do not add a `skipBilling` flag to `replace_file_content`.

### Plugin Mount writes

`/api/v1/volumes/write-many` emits `plugin_volume_file_write` at 0.5 cents per new stored path.
A replacement within the same staging copy emits nothing. Entry checks `files.length * 0.5`
cents before R2 upload. The final mutation chooses the current payer again and checks the actual
new-path cost before nodes, events or daily tokens. Refusal is 402 `insufficient_funds`.

Ordinary runs use `billing_pick_billed_user_id` with the stored actor and organization. Scheduled
runs use the live organization owner, even when another user supplies the run's permissions.
Each scheduled write checks the saved user grant, membership lifetime, and live owner.
There is no separate billing approval setting.

`billing_db_emit_plugin_volume_file_writes` sends one ingest batch per file transaction. Each
event uses its new asset id in `externalId`, keeps actor and payer ids, and sends no private path
to Polar. New-file events and nodes commit together. Anonymous payers use the same local debit
path as other events. The 10,000-new-file daily cap survives reinstall; see the quotas spec.

### Cloud browser plan check and usage event

The cloud browser ([files_browser.ts](../../../packages/app/convex/files_browser.ts)) is billed by time. Both modes follow the same rules: file mode (show a workspace file) and web mode (visit public addresses).

1. **Plan check at start.** `create_starting_browser_session` (file) and `create_starting_web_browser_session` (web) call `browser_db_check_payer`. It picks the payer with `billing_pick_billed_user_id` and calls `billing_db_check_paid_plan`. When the payer is on `Free`, the start returns `_nay` `Plan required` with `data: { code: "plan_required" }`. In an owner-billed organization the owner's plan decides, not the member's. A reattach to a live session skips the check.
2. **Payer frozen at start.** The session doc stores `billedUserId` and `billing: { state: "pending" }`. A later ownership or billing-mode change does not move the charge.
3. **Receipt from the runner.** When the runner closes a session, it returns a usage receipt `{ providerAcquiredAt, endedAt, reason }`. It returns the same receipt from its status route once the session is gone (`alive: false, closing: false, usage`).
4. **Settle once.** `settle_browser_usage` bills `ceil(billedMs / 60_000) * 0.3` cents (`BROWSER_COST_CENTS_PER_MINUTE`), rounded to tenths of a cent. `billedMs` is `endedAt - providerAcquiredAt`. It emits one `billing_event("browser_usage")` through `billing_ingest_events` and marks the doc `settled`. A settled doc is never billed again, so End and the cron can race safely.
5. **Event id.** `composite_id("billing", "browser_usage", billedUserId, actorUserId, organizationId, workspaceId, sessionId)`. One session is one event. `externalCustomerId` is `billedUserId` and `externalMemberId` is the session owner. `metadata` carries `amount`, `actorUserId`, `billedUserId`, `organizationId`, `workspaceId`, `sessionId`, `mode`, and `billedMs`.
6. **Polar meter.** `browser_usage` needs no Polar change. `ingest_events` sends it as the single `press_usage_event` meter event, like every other event, with `browser_usage` in `metadata.name`. No startup or setup check verifies the Polar meter.

Who calls settle:

- A human End (`end_browser`), the server's own close (`end_browser_session_internal`, for example after access is lost), and a start whose commit was refused (`start_browser` / `start_web_browser` close the orphan runner session at once) settle with the close reply's receipt. The status refresh (`files_browser_refresh_session` in `server/files-browser.ts`) settles when the runner says the session is gone and not closing.
- The cron `settle browser usage` runs every 5 minutes (`settle_pending_browser_usage`). It first closes live web sessions whose owner lost the membership or `workspace.browser.use` (`close_web_browser_sessions_without_access`). It lists pending docs that are closed, or past their total deadline plus the receipt wait (`list_browser_sessions_to_settle`, 50 per run). For each one it asks the runner for status. It settles only when the runner says the session is gone and not closing. A doc that never got a runner session settles at 0.

Edge cases:

- **Missing receipt.** Settle waits `BROWSER_USAGE_RECEIPT_WAIT_MS` (10 minutes) after the session ended. If there is still no receipt, the runner lost it. The session settles at 0 and logs `browser_usage_missing`. We do not guess a time.
- **Closing.** While the runner is still closing the session, nothing settles, and the refresh path returns `Browser is closing`.
- **Zero amount.** A 0-cent session emits no event but is still marked settled.
- **Deleted payer.** If the billed user doc is gone, no event is emitted.
- **Deleted session doc.** A pending session doc deleted before it settles is never billed. A workspace or organization purge and the data-only reset (`hard_delete_user_data`) delete session docs without closing the runner browser; its idle alarm ends it. Account deletion instead closes each live browser at the request (`files_browser_db_schedule_user_deletion`), and that close settles it.

The browser has no credit check, only the plan check. Paid plans can go negative, the same as other usage. The daily start brakes are safety limits, not billing; see `../quotas/SKILL.md`.

### Anonymous users

Anonymous users participate in credit gating through a **synthetic `billing_usage_snapshots` row** seeded at user creation. The snapshot mirrors Free-plan limits without touching Polar.

- The snapshot keeps the `subscription` and `meter` objects, but marks them as synthetic with null external ids: `polarCustomerId: null`, `subscription.id: null`, `meter.id: null`. `subscription.productId` reuses the real synced Polar Free product id.
- `billing_db_check_credits` treats anonymous snapshots like regular `Free` snapshots by reading the synced Free `productId` from `subscription.productId` and the current synthetic `meter.balance`. It does not perform any lazy refill on read.
- `reset_due_anonymous_credits` runs daily from `crons.ts` at `00:00 UTC`. Anonymous snapshots store `currentPeriodStart` and `currentPeriodEnd` at UTC midnight boundaries, and the cron refills any anonymous snapshot whose `currentPeriodEnd` day is today. It patches one bounded batch per mutation and reschedules itself while full batches remain, because each patch pushes the doc's period end 30 days forward and out of the due index range.
- Anonymous local application flows through `billing_ingest_events` and `billing_db_ingest_anonymous_user_events`. Action callers use `internal.billing.ingest_anonymous_user_events`, whose validator checks the arguments before calling that same helper. The helper logs and skips signed-in rows, ignores zero amounts, throws when the snapshot or meter is missing, and applies the signed `metadata.amount` (`positive` usage lowers balance, `negative` credits raise it). Callers gate first; the daily cron owns period rollover.
- AI usage is the exception: model call receipts debit the anonymous snapshot with `billing_db_debit_anonymous_snapshot`, in the same transaction that saves the usage.
- `billing_db_ensure_anonymous_user_usage_snapshot(ctx, { userId, now })` is idempotent and creates the row only if one does not exist. It is called at anonymous-user creation only and returns `null` after ensuring the row.
- Anonymous usage still does **not** go through Polar `eventsIngest`, but it does go through `billing_ingest_events` (AI usage aside), which routes anonymous rows to the local synthetic-snapshot ledger instead of Polar.
- On anonymous-to-signed-in upgrade (`resolve_user`), the synthetic snapshot is deleted. The signed-in Free bootstrap via Polar creates a fresh Polar-backed snapshot.

### UI surface: billing indicator

The billing indicator ([main-app-header-billing-indicator.tsx](../../../packages/app/src/components/main-app-header-billing-indicator.tsx)) composes existing user and organization data:

- `api.organizations.list` for the current organization billing mode and owner id.
- `api.users_anagraphics.get_anagraphic` for the owner label used by the owner-billing tooltip. That query blanks `email` for anyone but the caller, so the tooltip renders "billed to Jane Doe" and no longer "Jane Doe (jane@…)". Restoring the address needs `users_anagraphics.get_workspace_member_anagraphic`, not a wider `get_anagraphic`. The Users page already uses that query; the billing tooltip does not.
- `api.billing.get_usage_snapshot` and `api.billing.list_products` only when the current signed-in user is the displayed payer.

The indicator displays the current user's balance for personal organizations, `"user"` organizations, and owner-billed organizations where the current user is the owner. Do not show a billing-mode badge for personal or `"user"` organizations. For owner-billed organizations, show a badge with an info tooltip: members see `Owner billing` and copy naming the owner as the billed user; owners see `Organization billing` and copy explaining that member usage in the organization is billed to their account. For owner-billed organizations viewed by a non-owner member, do not query or expose the owner's usage snapshot. Billing portal actions stay current-user-only; members do not receive the owner payer's Polar portal link. Cross-user `get_anagraphic` reads are safe for a display name or avatar; only the address is withheld. Getting it back needs `users_anagraphics.get_workspace_member_anagraphic` rather than a wider `get_anagraphic`.

The indicator sits in the main header's actions. On the Files route the file header shows it instead, next to the presence avatars. In a window 960px wide or less, the file header hides the normal billing text: there is not enough room for the path, the presence and the billing text, and they overlapped. When the user is out of funds, it still shows the red remaining amount with its warning icon and the "Out of funds" tooltip. It hides only the Due part, the "Remaining" label and the billing badge.

## Function definitions

### Glossary — shared/billing.ts

#### `billing_PRODUCTS`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Kind:** `const` object keyed by plan id (`Free`, `Pro`, `"Pay As You Go"`).
- **Role:** Canonical plan metadata: Polar-exact `name`, UI `displayName`, `recurringCreditsCents`, and optional `meter` block.

#### `billing_get_product_order`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Signature:** `(productName: string) => number`
- **Role:** Returns the plan's index in the fixed order `Free < Pay As You Go < Pro`, or `Infinity` for unknown names so they sort after known plans.

#### `billing_compare_product_order`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Signature:** `(leftProductName: string, rightProductName: string) => number`
- **Role:** Comparator for two product names using `billing_get_product_order`, with a `localeCompare` fallback when both orders are non-finite.

#### `billing_get_recurring_credits_cents`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Signature:** `(productName: string) => number`
- **Role:** Returns `billing_PRODUCTS[productName].recurringCreditsCents`, or `0` if the name is not in the catalog. Used by the monthly credit action and billing UI for “included usage” amounts.

#### `billing_get_plan_change_kind`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Signature:** `(currentProductName: string, targetProductName: string) => "upgrade" | "downgrade" | null`
- **Role:** Returns `null` if either product is unknown, orders are equal, or the change is not strictly up/down; otherwise returns upgrade vs downgrade from catalog order.

#### `billing_get_product_display_name`

- **Module:** [packages/app/shared/billing.ts](../../../packages/app/shared/billing.ts)
- **Signature:** `(productName: string) => string`
- **Role:** Returns `displayName` from `billing_PRODUCTS` when present, otherwise the raw `productName`. (Useful for UI; not always cited above but part of the same module.)

### Glossary — server/billing.ts

#### `billing_POLAR_METER_EVENT`

- **Module:** [packages/app/server/billing.ts](../../../packages/app/server/billing.ts)
- **Kind:** `const` string, currently `press_usage_event`.
- **Role:** The single Polar meter event name used for all usage charges and credits. App event kinds stay in `billing_Event.name` until `ingest_events` moves them into `metadata.name`.

#### `billing_Event`

- **Module:** [packages/app/server/billing.ts](../../../packages/app/server/billing.ts)
- **Kind:** inferred type alias from `FunctionArgs<typeof internal.billing.ingest_events>["events"][number]`.
- **Role:** Canonical app-owned billing event union. Names are `manual_credit`, `file_save`, `file_upload`, `plugin_volume_file_write`, `monthly_credit`, `ai_usage`, and `browser_usage`. Each event carries its payer, optional member, stable id, and typed metadata.

#### `billing_event`

- **Module:** [packages/app/server/billing.ts](../../../packages/app/server/billing.ts)
- **Signature:** `<const T extends billing_Event>(event: T) => T`
- **Role:** Typed identity helper that checks a literal event against `billing_Event` while preserving the exact discriminated variant. It is not a full builder; call sites construct metadata explicitly and use `composite_id("billing", ...)` for `externalId`.

### Glossary — convex/billing.ts

#### `billing_polar`

- **Module:** [packages/app/convex/billing_polar.ts](../../../packages/app/convex/billing_polar.ts)
- **Kind:** `Polar<DataModel>` instance (`export const billing_polar`).
- **Role:** Vendored `@convex-dev/polar` integration: `getUserInfo` restricts billing to signed-in Convex users; exposes `billing_polar.api()`, `billing_polar.listProducts`, product sync helpers, and Polar server mode from `POLAR_SERVER`. The app-owned route definition in `billing_http_routes.ts` loads the webhook handler from `billing_http.ts` only for Polar requests.

#### `list_products`

- **Kind:** public `query`
- **Args / returns:** `{}` → array of synced Polar products (empty when user is not signed in).
- **Role:** Billing panel catalog; delegates to `billing_polar.listProducts` after auth check.

#### `get_current_user_subscription`

- **Kind:** public `query`
- **Args / returns:** `{}` → current subscription document from the Polar component **without** the nested `product` field, or `null`.
- **Role:** Active subscription mirror for UI; avoids duplicating full product payloads when `list_products` already loaded catalog.

#### `get_usage_snapshot`

- **Kind:** public `query`
- **Args / returns:** `{}` → `billing_usage_snapshots` doc for the signed-in user or `null`.
- **Role:** Local snapshot (subscription period, meter, balances from webhook-derived state) for the billing panel and header cases where the current user is the payer.

#### `billing_db_check_credits`

- **Module:** [packages/app/convex/billing_db.ts](../../../packages/app/convex/billing_db.ts) — split out of `billing.ts` so gate callers skip the Polar SDK module-load cost.
- **Kind:** exported async helper
- **Args:** `(ctx: QueryCtx | MutationCtx, { userId, minimumRequiredCents })`
- **Role:** Read-only credit gate for mutations/queries that need to fail before doing paid work. Returns `{ hasCredits: false }` on missing billing state, missing products, or insufficient Free-plan balance; paid plans are allowed even with negative balance.

#### `billing_db_check_paid_plan`

- **Module:** [billing_db.ts](../../../packages/app/convex/billing_db.ts) — same module as the credit gate, for the same reason: gate callers skip the Polar SDK module-load cost.
- **Kind:** exported async helper
- **Args:** `(ctx: QueryCtx | MutationCtx, { userId })`
- **Role:** Plan-tier gate for doors closed to `Free`. Returns `{ hasPaidPlan }` from the synced product name. No billing state, no product, `Free`, and an anonymous synthetic snapshot all return `false`. Callers that bill an organization must resolve the payer with `billing_pick_billed_user_id` first, the same as the credit gate.

#### `check_credits`

- **Kind:** `internalQuery`
- **Args:** `{ userId, organizationId?, minimumRequiredCents }`
- **Role:** Action-facing wrapper around `billing_db_check_credits`, used by chat and inline-editor HTTP flows before LLM work starts. When `organizationId` is present, resolves the billed user from the organization billing mode and returns `{ hasCredits, billedUser }`; HTTP callers freeze that billed user doc and convert `hasCredits: false` into `402` with `{ message: "Insufficient funds" }`. This internal query follows the query convention: it does not return `Result`; invariant violations throw because callers pass trusted membership-derived organization data.

#### `billing_db_ensure_anonymous_user_usage_snapshot`

- **Kind:** exported async helper (`MutationCtx`)
- **Args:** `(ctx, { userId, now })`
- **Role:** Idempotent creator of the anonymous synthetic `billing_usage_snapshots` row. Seeded at anonymous-user creation only. Uses null external ids (`polarCustomerId`, `subscription.id`, `meter.id`) plus the real synced Free `productId`, aligns the stored period bounds to UTC midnight, and returns `null` after ensuring the row.

#### `reset_due_anonymous_credits`

- **Kind:** `internalMutation`
- **Args:** `{ _test_now?: number, batchSize?: number }`
- **Role:** Daily UTC-midnight refill for anonymous synthetic snapshots. When a snapshot's `currentPeriodEnd` day matches the current UTC day, it resets the meter back to the Free recurring credit amount and advances the stored 30-day period to the next UTC-midnight boundary. It processes one bounded batch per run and self-reschedules while full batches remain; patched docs leave the due index range, so the take-loop converges, and a full batch that patched nothing stops instead of looping over malformed docs.

#### `generate_checkout_link`

- **Kind:** public `action`
- **Role:** Creates a Polar checkout session for a synced product; validates origin and success URL against `allowed_origins`. Used for `Free -> paid` and new paid signups.

#### `change_current_subscription`

- **Kind:** public `action`
- **Role:** Changes subscription between paid plans (upgrade immediate, downgrade end-of-cycle per Polar / app rules). If the current subscription is pending period-end cancellation, it uncancels first and updates the local mirror from Polar's response before changing products. If the post-uncancel local mirror write or product update fails or throws, it compensates by restoring period-end cancellation in Polar and the local mirror; compensation failure has its own explicit error. Does not replace checkout for `Free -> paid`. On success it returns `_yay: null`; the local subscription mirror is updated later by the subscription webhook.

#### `cancel_current_subscription`

- **Kind:** public `action`
- **Role:** App-owned paid-plan cancellation. Finds the active synced `Free` product and schedules a next-period product change to `Free` through the shared subscription-change logic. Does not call Polar subscription cancellation or revoke APIs; those remain reserved for deletion/cleanup flows and external portal fallback repair.

#### `generate_customer_portal_url`

- **Kind:** public `action`
- **Role:** Returns a Polar customer portal session URL for self-serve billing management.

#### `bootstrap_free_subscription`

- **Kind:** `internalAction`
- **Args:** `{ userId, email, name, restoreCanceledSubscription? }`
- **Role:** Ensures Polar customer exists with the user's email and display name, inserts local customer row, creates `Free` subscription in Polar and local mirror when the user has no current subscription. If `restoreCanceledSubscription` is true and the current Polar subscription mirror is active/trialing with `cancelAtPeriodEnd: true`, it cancels any retry row, calls Polar with `cancelAtPeriodEnd: false`, and updates the local mirror from Polar's response. When a current subscription exists or has just been created but `billing_usage_snapshots` is missing or stranded with `subscription: null`, it replays the Polar customer-state refresh path before returning so the app-owned usage snapshot is repaired. Invoked via workpool.

#### `billing_action_enqueue_free_subscription_bootstrap`

- **Kind:** async helper (`export async function`)
- **Args:** `(ctx: ActionCtx | MutationCtx, { userId, email, name, restoreCanceledSubscription? })`
- **Role:** Enqueues `internal.billing.bootstrap_free_subscription` on `billing_workpool_bootstrap` (single-flight style, retries on failure) with the display name resolved during auth and the optional account-recovery billing restore flag.

#### `handle_polar_customer_state_update`

- **Kind:** `internalMutation`
- **Args:** `{ payload }` (raw Polar `customer.state_changed` webhook payload; currently accepted with `v.any()` and cast to the expected webhook shape)
- **Role:** Thin webhook adapter: converts the snake_case payload through `billing_polar_webhook_to_customer_state` and calls `db_apply_polar_customer_state_refresh`. All snapshot and credit logic lives in the helper. Does not persist subscription mirror fields such as `pendingUpdate`. When a non-deleted state has zero active subscriptions, enqueues `Free` bootstrap for regular signed-in, non-deleted users only. The missing runtime validation is a known external-boundary gap; do not describe the TypeScript cast as validation.

#### `db_apply_polar_customer_state_refresh`

- **Module:** [packages/app/convex/billing.ts](../../../packages/app/convex/billing.ts)
- **Kind:** async helper called with a `MutationCtx`; not a registered Convex function.
- **Args:** `(ctx, { state: ReturnType<typeof billing_polar_webhook_to_customer_state>, syncedAt })`
- **Role:** Single source of truth for reconciling the canonical customer-state shape returned by `billing_polar_webhook_to_customer_state` into local billing state. On `state.deletedAt` it calls `db_delete_customer_state` and returns. Otherwise it guards against multiple active subscriptions and ignores the state when `syncedAt <= existing.lastSyncedAt`. For a newer state it captures the previous subscription, resolves `product` and `syncedProducts` from the Polar component, upserts via `build_usage_snapshot` + `db_upsert_usage_snapshot`, and runs the monthly credit grant inline when an active subscription is present and the period changed (`previousSubscription === null || previousSubscription.id !== subscription.id ||` the parsed `currentPeriodStart` times differ). Called from `handle_polar_customer_state_update` (webhook path) and from `apply_polar_customer_state_refresh` (admin replay path).

#### `apply_polar_customer_state_refresh`

- **Kind:** `internalMutation` (admin region)
- **Args:** `{ state, syncedAt: number }` where `state` is validated as the full app-shaped customer state (camelCase fields plus ISO-string dates) at the Convex boundary.
- **Role:** Thin mutation wrapper around `db_apply_polar_customer_state_refresh` so actions can run the full refresh flow from customer state they obtained out of band (for example, the admin action pulling `CustomerState` directly from Polar through `customersGetState`). Keep this boundary strict; unlike the raw vendor webhook boundary, this payload is runtime-validated.

#### `refresh_from_polar_customer_state`

- **Kind:** `internalAction` (admin region)
- **Args:** `{ userId: Id<"users"> }`
- **Role:** Admin-only replay path. Reads the authoritative Polar `CustomerState` via `billing_polar.getCustomerState`, converts it through `billing_polar_sdk_to_db_data`, then calls `internal.billing.apply_polar_customer_state_refresh` with `syncedAt: Date.now()`. Safe to run mid-period — the helper's period-transition gate skips the credit grant when `(subscriptionId, currentPeriodStart)` is unchanged, and Polar's deterministic `monthly_credit::<userId>::<subscriptionId>::<periodStart>` `externalId` dedupes duplicate grants at Polar's end. Intended to be triggered manually from the Convex dashboard when a webhook was lost or local state looks stale.

### Glossary — event ingestion

#### `billing_db_emit_file_save`

- **Kind:** exported async helper in [packages/app/convex/billing_db.ts](../../../packages/app/convex/billing_db.ts)
- **Signature:** `(ctx: MutationCtx, { billedUser, actorUserId, organizationId, workspaceId, nodeId, version }) => Promise<void>`
- **Role:** Builds the one-cent `file_save` event (name, `externalCustomerId`, `externalMemberId`, the deterministic `file_save::…` `externalId`, and the audit metadata) and sends it through `billing_ingest_events`. Call it inside the same mutation as the write it bills, after the write succeeded. Public workspace-file writes use it; Mount writes use `billing_db_emit_plugin_volume_file_writes`. The five app save doors keep their inline event literal. It declares the event against the `billing_Event` type instead of calling `billing_event(...)`, so `billing_db.ts` never value-imports `server/billing.ts` (that would load the Polar SDK on every cold call).

#### `billing_ingest_events`

- **Kind:** exported async helper in [packages/app/convex/billing_db.ts](../../../packages/app/convex/billing_db.ts) — split out of `billing.ts` so emitting call sites skip the Polar SDK module-load cost.
- **Signature:** `(ctx: ActionCtx | MutationCtx, { billedUserEvents: Array<{ event: billing_Event; billedUser: Doc<"users"> }> }) => Promise<void>`
- **Role:** Mandatory local entrypoint for billing usage events, AI usage included. In a mutation, signed-in payers go into `billing_usage_event_outbox` (see "Usage event outbox"); an action enqueues them on `billing_workpool_usage_event` directly. Anonymous payers use `billing_db_ingest_anonymous_user_events` directly in mutations, or through `internal.billing.ingest_anonymous_user_events` in actions. Call sites do not choose billing transport or substitute the actor for the payer.

#### `drain_usage_event_outbox` / `recover_usage_event_outbox`

- **Kind:** `internalMutation`s in [billing.ts](../../../packages/app/convex/billing.ts); the logic is `billing_db_drain_usage_event_outbox` and `billing_db_recover_usage_event_outbox` in [billing_db.ts](../../../packages/app/convex/billing_db.ts).
- **Args:** `{ markerId, idleSince? }` for the drainer (`idleSince` is when the chain last had nothing to send), `{}` for the recovery cron (every 5 minutes).
- **Role:** One drainer run sends up to 500 old outbox events as one `ingest_events` job and schedules the next run, or ends the chain after 30 quiet seconds. Recovery restarts a stopped chain. See "Usage event outbox".

#### `save_rejected_usage_event` / `resend_rejected_usage_events`

- **Kind:** `internalMutation`s in [billing.ts](../../../packages/app/convex/billing.ts); the resend logic is `billing_db_resend_rejected_usage_events` in [billing_db.ts](../../../packages/app/convex/billing_db.ts).
- **Role:** `ingest_events` saves an event Polar refused alone (422) with the first; an operator moves them back to the outbox with the second, up to 500 per run, returning the count. See "Resend refused events".

#### `billing_db_enqueue_usage_events`

- **Kind:** exported async helper in [packages/app/convex/billing_db.ts](../../../packages/app/convex/billing_db.ts)
- **Signature:** `(ctx: ActionCtx | MutationCtx, { events: billing_Event[] }) => Promise<void>`
- **Role:** Enqueues one batch as one `ingest_events` job on `billing_workpool_usage_event`. The drainer and the 422 split use it. A batch with `ai_usage` events gets `onComplete: on_batch_delivery_complete` with their receipts. Other callers use `billing_ingest_events`.

#### `billing_db_debit_anonymous_snapshot`

- **Kind:** exported async helper in [packages/app/convex/billing_db.ts](../../../packages/app/convex/billing_db.ts)
- **Signature:** `(ctx: MutationCtx, { userId, amount }) => Promise<boolean>`
- **Role:** Adds `amount` to the anonymous snapshot's `consumedUnits` and takes it from `balance`. Returns `false` when the user has no snapshot with a meter. Model call receipts use it and record `target_gone` on `false`.

#### `ingest_anonymous_user_events`

- **Kind:** `internalMutation`
- **Args:** `{ billedUserEvents: Array<{ event: billing_Event; billedUser: Doc<"users"> }> }`
- **Role:** Validates action callers' arguments, then calls `billing_db_ingest_anonymous_user_events`. That shared helper applies anonymous events one at a time in the caller's transaction. It skips signed-in rows and zero amounts, requires the snapshot and meter, and patches the signed amount into the balance.

#### `ingest_events`

- **Kind:** `internalAction`
- **Args:** `{ events: billing_Event[] }`
- **Role:** Performs the actual Polar `eventsIngest` call outside `NODE_ENV === "test"`. For each app event, passes through `externalCustomerId`, optional `externalMemberId`, `externalId`, and metadata, rewrites Polar `name` to `billing_POLAR_METER_EVENT`, and stores the app event name in `metadata.name`.

### Glossary — monthly credits

#### Inline grant inside `db_apply_polar_customer_state_refresh`

- **Module:** [packages/app/convex/billing.ts](../../../packages/app/convex/billing.ts)
- **Kind:** inlined branch of `db_apply_polar_customer_state_refresh` (synchronous `MutationCtx` helper); no separate exported function.
- **Role:** After upserting `billing_usage_snapshots` from the canonical customer state, resolves the Polar product, computes `billing_get_recurring_credits_cents(product.name)`, and when `recurringAmountCents > 0` and the period transition gate passes, calls `db_apply_optimistic_credit_to_snapshot` to write the credit into the local snapshot in the same transaction, then enqueues a single negative-amount `monthly_credit` billing event through `billing_ingest_events`. It does not call Polar `customersGetState`; the optimistic write makes the credit visible immediately, and the next `customer.state_changed` reconciles the meter once Polar's aggregation catches up. Polar's duplicate detection by the deterministic `monthly_credit::<userId>::<subscriptionId>::<periodStart>` `externalId` is the authority for ledger idempotency; the period-transition gate prevents re-running the grant on same-period repeat webhooks (from either the webhook path or the admin replay).

#### `db_apply_optimistic_credit_to_snapshot`

- **Module:** [packages/app/convex/billing.ts](../../../packages/app/convex/billing.ts)
- **Kind:** async helper called with a `MutationCtx`; not a registered Convex function.
- **Args:** `(ctx, { userId, syncedProducts, product, amountCents, syncedAt })`
- **Role:** Patches the user's `billing_usage_snapshots` row with a credit `meter` mirroring Polar's accounting (`consumedUnits -= amountCents`, `balance += amountCents`, preserving prior `creditedUnits` and `amountDueCents` via spread; defaults `creditedUnits: 0` and `amountDueCents: 0` when no prior meter exists), so the grant updates the UI on the same Convex tick instead of waiting ~20s for Polar's `customer.state_changed`. Resolves the meter id through `billing_resolve_customer_meter_id` so the optimistic id matches the one Polar later sends. Expects the snapshot row to exist because `db_apply_polar_customer_state_refresh` upserts it earlier in the same transaction; missing rows surface a `should_never_happen` error.

## Auth bootstrap trigger

The auth-side trigger lives in [users.ts](../../../packages/app/convex/users.ts).

- `/api/auth/resolve-user` resolves or creates the Convex user, writes Clerk `external_id`, then enqueues the `Free` subscription bootstrap with the resolved display name. When it reclaimed a tombstoned account, it includes `restoreCanceledSubscription: true` so billing can undo a deletion-triggered period-end cancellation.
- Because bootstrap is enqueued through the workpool, a newly resolved signed-in user can briefly exist before the `Free` subscription appears locally.

## Testing Clerk + Polar signup

When you test signup flows that must also create a Polar customer, do not use Clerk's `example.com` sample addresses. Use a real email domain that accepts mail, such as `gmail.com`, while still keeping Clerk's test suffix.

> Clerk docs: "Any email with the `+clerk_test` subaddress is a test email address. No emails will be sent ... code `424242`."

- Use addresses like `yourname+clerk_test@gmail.com` or `yourname+clerk_test@outlook.com`.
- Use Clerk's verification code `424242`.
- Keep the `+clerk_test` suffix so Clerk stays in test-email mode.
- Keep the domain valid for Polar customer creation. `example.com` can be rejected by Polar validation.
- Source: <https://clerk.com/docs/guides/development/testing/test-emails-and-phones>

## Billing UI

The main billing UI lives in [billing-account-management-panel.tsx](../../../packages/app/src/components/billing/billing-account-management-panel.tsx).

- Anonymous users do not participate in billing UI today. The panel skips billing queries for them and shows a sign-in message instead.
- Signed-in users see the active plan, other plans, and a `Manage subscription` entrypoint.
- `Free -> paid` uses checkout through [billing-checkout-button.tsx](../../../packages/app/src/components/billing/billing-checkout-button.tsx), passing the current `Free` subscription id.
- `paid -> Free` and `paid -> paid` use [billing-change-plan-button.tsx](../../../packages/app/src/components/billing/billing-change-plan-button.tsx), which calls `change_current_subscription`.
- If the app exposes an explicit "cancel subscription" control outside the Polar portal, it should use `cancel_current_subscription`, which schedules the next-period `Free` downgrade. Do not wire product UI cancellation to true Polar cancellation/revoke APIs.

## Product and usage presentation

- The header and billing panel show remaining credits as at least zero (`Math.max(0, meter.balance)`). `Due` shows the usage amount owed. Keep the stored signed balance for billing and credit checks.
- [billing-product-card.tsx](../../../packages/app/src/components/billing/billing-product-card.tsx) renders included usage from `billing_get_recurring_credits_cents` (the Convex monthly credits engine is the only code path that grants recurring credits, while Polar event idempotency is the authority for already-granted periods).
- [billing-active-plan.tsx](../../../packages/app/src/components/billing/billing-active-plan.tsx) renders due amount and remaining credits from the local usage snapshot, and uses `billing_get_recurring_credits_cents` for the included-usage line.
- The billing panel uses the local usage snapshot populated from `customer.state_changed` to show current due amount, remaining credits, and renewal timing. It uses the subscription mirror's `pendingUpdate` field from subscription webhooks to show scheduled plan changes.

## Account deletion billing behavior

- Normal user-facing account deletion schedules retryable cleanup work that truly cancels the current paid subscription at the close of the current billing period instead of revoking it immediately. Keep this separate from normal billing-panel cancellation, which is a paid-plan downgrade to `Free`.
- Billing owns `billing_cancel_polar_subscription_jobs` as the scheduler row for that work. Keep one row per user, replace the stored `jobId` when you reschedule, and clear the row only when the matching work finishes successfully or an explicit cancel removes it.
- Subscription mirror rows remain Polar-owned during normal account deletion and scheduled cancellation. Clear them only when Polar reports customer deletion through customer deletion webhooks or a `customer.state_changed` payload with `deleted_at`.
- `billing_usage_snapshots` are mirrored local billing state, not billing authority. Preserve them whenever the Convex `users` row is retained, including retained tombstones after normal account deletion, retention finalization, `"data"` resets, and `"data_and_auth"` auth purges. Delete them only when the user record is purged, or when Polar customer deletion is part of that full purge.
- Restoring the account during retention enqueues billing bootstrap with `restoreCanceledSubscription: true`. Billing cancels any stored retry row and asks Polar to uncancel the subscription if it is still active/trialing and pending period-end cancellation; if no current subscription remains, bootstrap creates a new `Free` subscription. Do not recreate a paid subscription after the old one has fully ended.
- Direct admin hard delete uses `purgeUserMod` as the single operator flag:
- `"data"` hard-deletes/resets app data while preserving the live user row, Clerk and anonymous auth state, profile, billing/customer state, and usable default tenant.
- `"data_and_auth"` removes Clerk and anonymous auth state while keeping the final tombstoned user row and local usage snapshot, and schedules the same retryable period-end cancellation used by the normal delete flow.
- `"data_auth_and_user_record"` revokes the subscription immediately, requests immediate Polar customer deletion with `anonymize: false`, and only then cancels the scheduled period-end job. Keeping that job until both provider calls succeed gives a failed purge a retry path. The flow then deletes the local usage snapshot and purges the final local tombstone. Polar emits `customer.deleted` for `anonymize: false`; if a future GDPR erasure flow needs `anonymize: true`, treat that as a separate product flow because Polar scrubs PII by updating the customer with `deleted_at` and emits `customer.updated` plus `customer.state_changed` instead. The local Polar customer mapping may briefly remain until Polar reports deletion through `customer.deleted` or a `deleted_at` customer webhook.

# Operational billing rules

- Treat Polar product names as exact identifiers in app code: `Free`, `Pay As You Go`, and `Pro`.
- Historical Polar benefit descriptions such as `Free Included Usage`, `Free Usage`, and `Pro Included Usage` may appear in fixtures or old webhook data. They are not current `billing_PRODUCTS` fields or live catalog identifiers.
- Keep `Press app usage` as the exact Polar meter lookup name. The app displays `Bonobo Senate app usage`.
- Treat the Polar usage event name `press_usage_event` as the canonical event name for usage ingestion.
- Treat `manual_credit`, `file_save`, `file_upload`, `plugin_volume_file_write`, `monthly_credit`, `ai_usage`, and `browser_usage` as the canonical usage event names. List them in this order, with the manual/admin event first. Usage-event `externalId` values use `::` as the only separator and start with the event name (except `ai_usage`, whose ids start with `ai_model_call` or `ai_model_call_image`, so they never share a shape with the old per-message ids) — `composite_id`'s `"billing"` context argument is type-only and never appears in the id. Organization usage ids include billed user, actor, organization, and workspace. Manual and monthly credit ids remain customer-targeted. `ai_usage` ids end with the server-owned `modelCallId` (and the `imageCallId` for a picture), made at admission before each provider request.
- Treat Polar meter amounts as a signed sum ledger: positive `metadata.amount` values are usage that consumes/decreases balance, while negative values are credits or payments that increase balance. `grant_credit` normalizes dashboard input to a negative `manual_credit` event by default. QA/admin drain flows may pass `allowNegative: true` with a negative `amount`, which records a positive manual usage event and reduces the balance.
- Keep the current file-save usage amount as a literal `1` at each call site, and keep the current AI token-pricing switch local to `packages/app/convex/ai_model_call_receipts.ts`. One exception: the public-API write doors emit through `billing_db_emit_file_save`, which holds the `amount: 1` literal for those sites; the five app save doors keep their own inline literal.
- Keep `meter_credit` benefits detached from every Polar product. The Convex monthly credits engine is the only code path that grants recurring credits; running both would double-grant.
- Prefer Polar-configured prices over hardcoded monetary logic in the repo. The code usually reads plan names and prices from synced Polar products. Per-plan recurring credit amounts are the exception: they live in `billing_PRODUCTS.<plan>.recurringCreditsCents` and are applied by the monthly credits engine.

# TODO / known gaps

- **Planned: remove the plugin document-slot cap and bill per write instead** (product decision, 2026-08-25, not implemented yet). The plan-driven slot ceiling (Free 10,000 / paid 100,000 in `plugins_data.ts`) is a temporary rail, not the final product rule. It punishes exactly the users we want: people who live in the app for a long time naturally accumulate data, and a ceiling forces them to delete things that are not garbage. The end state is: no ceiling at all, and the user pays for what they write (a charge per write, not a daily charge on stored bytes — that model was built and then removed on 2026-08-25 because it added a cron, an accrual table, and payer questions for almost no money). The known abuse case for uncapped writes is a user who writes a huge amount very fast on a card that cannot pay. The planned answer is threshold billing: when the amount due crosses a level (for example every $100), charge the user immediately instead of waiting for the period end. Do not implement any of this yet; when it happens, remove `PLAN_MAX_DOCUMENT_SLOTS` and the cap tests together with adding the per-write charge, and keep the per-member share and byte ceilings only if they still earn their place then.
- Remove the unused `cancel_current_subscription.revokeImmediately` public argument unless a separate product flow is defined for it.
- Add runtime validation for the raw `customer.state_changed` payload fields consumed by `handle_polar_customer_state_update`; `v.any()` plus a TypeScript cast is not an external-boundary check.
- Decide before GA whether the current hardcoded chat token rates and the literal one-cent file-save amount are final product pricing or placeholders.
- Move usage snapshot ownership into the vendored Polar component when that migration happens.
- Reconcile repo behavior and business policy whenever plan allowances or billing-cycle credit behavior change.
