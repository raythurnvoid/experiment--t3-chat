import { Webhook } from "standardwebhooks";
import { describe, expect, test } from "vitest";
import type { ActionCtx } from "./_generated/server.js";
import { billing_http_handle_request } from "./billing_http.ts";

describe("billing_http_handle_request", () => {
	test("accepts the older and the newer Polar signing key and refuses another key", async () => {
		const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

		// A live customer update writes nothing, so the handler never uses ctx.
		const body = JSON.stringify({
			type: "customer.updated",
			timestamp: "2026-12-02T00:00:00Z",
			data: {
				id: "cus_1",
				created_at: "2026-12-02T00:00:00Z",
				modified_at: null,
				metadata: {},
				external_id: null,
				email: "qa@example.com",
				email_verified: true,
				type: "individual",
				name: null,
				billing_name: null,
				billing_address: null,
				tax_id: null,
				organization_id: "org_1",
				deleted_at: null,
				avatar_url: null,
			},
		});

		const send = async (signer: Webhook) => {
			const timestamp = new Date();
			const response = await billing_http_handle_request({
				ctx: {} as ActionCtx,
				request: new Request("https://example.com/polar/events", {
					method: "POST",
					headers: {
						"webhook-id": "msg_1",
						"webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
						"webhook-signature": signer.sign("msg_1", timestamp, body),
					},
					body,
				}),
				webhookSecret: secret,
			});
			return response.status;
		};

		expect(await send(new Webhook(secret, { format: "raw" }))).toBe(202);
		expect(await send(new Webhook(secret))).toBe(202);
		expect(await send(new Webhook(`whsec_${btoa("another key, another key, abcdef")}`))).toBe(403);
	});
});
