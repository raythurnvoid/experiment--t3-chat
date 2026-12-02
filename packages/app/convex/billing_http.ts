import { WebhookVerificationError, validateEvent } from "@polar-sh/sdk/webhooks";
import { Webhook } from "standardwebhooks";
import type { ActionCtx } from "./_generated/server.js";
import { components, internal } from "./_generated/api.js";
import { billing_polar } from "./billing_polar.ts";
import { convertToDatabaseProduct, convertToDatabaseSubscription } from "../vendor/polar/src/component/util.ts";

/**
 * Check the Polar signature, then parse the event.
 *
 * Polar picks the signing key by the date it made the endpoint secret. Secrets made before
 * 8 September 2026 use the UTF-8 bytes of the whole `whsec_…` string. Newer secrets follow Standard
 * Webhooks: the key is the base64 text after `whsec_`. SDK 0.49 `validateEvent` checks only the older
 * key, and it is the only SDK function that parses an event.
 *
 * So when the older key fails, check the newer key here. If it matches, sign the body again with the
 * older key, so `validateEvent` can parse the event.
 */
function validate_polar_event(body: string, headers: Record<string, string>, webhookSecret: string) {
	try {
		return validateEvent(body, headers, webhookSecret);
	} catch (error) {
		if (!(error instanceof WebhookVerificationError)) {
			throw error;
		}
	}

	try {
		// This also throws when the text after `whsec_` is not base64, as in some older secrets.
		new Webhook(webhookSecret).verify(body, headers);
	} catch {
		throw new WebhookVerificationError("No matching signature found");
	}

	// The "raw" format uses the characters of the whole secret as the key, which is the older key.
	const olderKeySignature = new Webhook(webhookSecret, { format: "raw" }).sign(
		headers["webhook-id"],
		new Date(Number(headers["webhook-timestamp"]) * 1000),
		body,
	);
	return validateEvent(body, { ...headers, "webhook-signature": olderKeySignature }, webhookSecret);
}

// Keep the built-in event handling in sync with @convex-dev/polar's registerRoutes implementation.
export async function billing_http_handle_request(args: { ctx: ActionCtx; request: Request; webhookSecret: string }) {
	const { ctx, request, webhookSecret } = args;

	if (!request.body) {
		throw new Error("No body");
	}

	const body = await request.text();
	const headers = Object.fromEntries(request.headers.entries());
	try {
		const event = validate_polar_event(body, headers, webhookSecret);
		const rawPayload = JSON.parse(body) as unknown;

		switch (event.type) {
			case "subscription.created":
				await ctx.runMutation(components.polar.lib.createSubscription, {
					subscription: convertToDatabaseSubscription(event.data),
				});
				break;
			case "subscription.updated":
				await ctx.runMutation(components.polar.lib.updateSubscription, {
					subscription: convertToDatabaseSubscription(event.data),
				});
				break;
			case "subscription.active":
			case "subscription.canceled":
			case "subscription.uncanceled":
			case "subscription.revoked":
			case "subscription.past_due":
				await ctx.runMutation(components.polar.lib.updateSubscription, {
					subscription: convertToDatabaseSubscription(event.data),
				});
				break;
			case "product.created":
				await ctx.runMutation(components.polar.lib.createProduct, {
					product: convertToDatabaseProduct(event.data),
				});
				break;
			case "product.updated":
				await ctx.runMutation(components.polar.lib.updateProduct, {
					product: convertToDatabaseProduct(event.data),
				});
				break;
			case "benefit.created":
			case "benefit.updated":
				await billing_polar.syncProducts(ctx);
				break;
			case "customer.updated":
				if (event.data.deletedAt) {
					await ctx.runMutation(components.polar.lib.deleteCustomerByPolarCustomerId, {
						polarCustomerId: event.data.id,
					});
				}
				break;
			case "customer.deleted":
				await ctx.runMutation(components.polar.lib.deleteCustomerByPolarCustomerId, {
					polarCustomerId: event.data.id,
				});
				break;
		}

		if (event.type === "customer.state_changed") {
			console.info("http webhook customer.state_changed received", {
				externalId: event.data.externalId,
				polarCustomerId: event.data.id,
				activeSubscriptionsCount: event.data.activeSubscriptions.length,
				activeMeters: event.data.activeMeters.map((meter) => ({
					meterId: meter.meterId,
					balance: meter.balance,
					consumedUnits: meter.consumedUnits,
					creditedUnits: meter.creditedUnits,
				})),
				receivedAt: new Date().toISOString(),
			});
			await ctx.runMutation(internal.billing.handle_polar_customer_state_update, {
				payload: rawPayload,
			});
		}

		return new Response("Accepted", { status: 202 });
	} catch (error) {
		if (error instanceof WebhookVerificationError) {
			console.error(error);
			return new Response("Forbidden", { status: 403 });
		}

		throw error;
	}
}
