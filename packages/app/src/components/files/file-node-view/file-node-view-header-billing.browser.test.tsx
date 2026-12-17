import "@/app.css";
import "./file-node-view.css";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { page } from "vitest/browser";

// One user who is out of funds: the meter balance is below zero.
vi.mock("convex/react", async (importOriginal) => {
	const { getFunctionName } = await import("convex/server");
	return {
		// The browser runner checks every named import, so keep the exports this test does not use.
		...(await importOriginal<typeof import("convex/react")>()),
		useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
		useQuery: (reference: never, args: unknown) => {
			if (args === "skip") return undefined;
			switch (getFunctionName(reference)) {
				case "organizations_directory:list":
					return { organizations: [{ _id: "organization_1", default: true, billingMode: "user" }] };
				case "billing_bootstrap:get_usage_snapshot":
					return {
						polarCustomerId: "customer_1",
						subscription: { id: "subscription_1", productId: "product_pro", currency: "eur" },
						meter: { id: "meter_1", amountDueCents: 0, balance: -150 },
					};
				case "billing_bootstrap:list_products":
					return [{ id: "product_pro", name: "Pro" }];
				default:
					return undefined;
			}
		},
	};
});
vi.mock("@/components/app-auth.tsx", () => ({
	AppAuthProvider: {
		useAuth: () => ({ isLoaded: true, isAuthenticated: true, isAnonymous: false, userId: "user_1" }),
	},
}));
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: { useContext: () => ({ organizationId: "organization_1" }) },
}));

import { MainAppHeaderBillingIndicator } from "@/components/main-app-header-billing-indicator.tsx";

describe("FileNodeView header billing text", () => {
	afterEach(() => {
		cleanup();
	});

	test("a narrow window keeps only the out-of-funds warning", async () => {
		await page.viewport(700, 900);

		// The file header renders the indicator in this group, next to the presence avatars.
		const { container } = render(
			<div className="FileNodeViewHeader-switch-group">
				<MainAppHeaderBillingIndicator />
			</div>,
		);

		// The warning: the red amount, its icon, and the trigger of the "Out of funds" tooltip.
		const amount = container.querySelector(".MainAppHeaderBillingIndicatorRemaining-value-exhausted")!;
		expect(amount.checkVisibility()).toBe(true);
		expect(container.querySelector(".MainAppHeaderBillingIndicatorRemaining-warn")!.checkVisibility()).toBe(true);
		expect(container.querySelector(".MainAppHeaderBillingIndicatorRemaining")!.checkVisibility()).toBe(true);

		// The normal balance text is hidden.
		expect(screen.getByText("Due").checkVisibility()).toBe(false);
		expect(screen.getByText("Remaining").checkVisibility()).toBe(false);
	});
});
