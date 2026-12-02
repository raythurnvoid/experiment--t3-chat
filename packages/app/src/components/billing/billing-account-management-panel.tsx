import "./billing-account-management-panel.css";

import { useConvex, useQuery } from "convex/react";
import { memo, type ReactNode } from "react";
import { toast } from "sonner";

import type { AppAuthContextValue } from "@/components/app-auth.tsx";
import { BillingActivePlan, BillingActivePlanSkeleton } from "@/components/billing/billing-active-plan.tsx";
import { BillingChangePlanButton } from "@/components/billing/billing-change-plan-button.tsx";
import { BillingCheckoutButton } from "@/components/billing/billing-checkout-button.tsx";
import { BillingProductCard, BillingProductCardSkeleton } from "@/components/billing/billing-product-card.tsx";
import { MyButton } from "@/components/my-button.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import { app_convex_api, type app_convex_FunctionReturnType } from "@/lib/app-convex-client.ts";
import { format_time } from "@/lib/date.ts";
import {
	billing_compare_product_order,
	billing_get_plan_change_kind,
	billing_get_product_display_name,
	billing_PRODUCTS,
} from "../../../shared/billing.ts";

// #region product card plan action
type BillingAccountManagementCardPlanAction_ProductDoc = app_convex_FunctionReturnType<
	typeof app_convex_api.billing.list_products
>[number];

type BillingAccountManagementCardPlanAction_Props = {
	product: BillingAccountManagementCardPlanAction_ProductDoc;
	currentProductName: string;
	currentSubscriptionId: string;
};

const BillingAccountManagementCardPlanAction = memo(function BillingAccountManagementCardPlanAction(
	props: BillingAccountManagementCardPlanAction_Props,
) {
	const { product, currentProductName, currentSubscriptionId } = props;

	const planChangeKind = billing_get_plan_change_kind(currentProductName, product.name);
	if (!planChangeKind) {
		return null;
	}

	const planDisplayName = billing_get_product_display_name(product.name);

	if (
		billing_get_product_display_name(currentProductName) === billing_PRODUCTS["Free"].name &&
		planChangeKind === "upgrade"
	) {
		return (
			<BillingCheckoutButton
				productId={product.id}
				subscriptionId={currentSubscriptionId}
				planDisplayName={planDisplayName}
			/>
		);
	}

	const planChangeButtonData =
		planChangeKind === "upgrade"
			? {
					label: "Upgrade",
					variant: "accent" as const,
				}
			: {
					label: "Downgrade at renewal",
					variant: "outline" as const,
				};

	return (
		<BillingChangePlanButton
			productId={product.id}
			variant={planChangeButtonData.variant}
			label={planChangeButtonData.label}
			planDisplayName={planDisplayName}
		/>
	);
});
// #endregion product card plan action

// #region header
type BillingAccountManagementPanelHeader_ClassNames =
	| "BillingAccountManagementPanelHeader"
	| "BillingAccountManagementPanelHeader-title"
	| "BillingAccountManagementPanelHeader-description";

type BillingAccountManagementPanelHeader_Props = {
	children: ReactNode;
};

const BillingAccountManagementPanelHeader = memo(function BillingAccountManagementPanelHeader(
	props: BillingAccountManagementPanelHeader_Props,
) {
	const { children } = props;

	return (
		<div className={"BillingAccountManagementPanelHeader" satisfies BillingAccountManagementPanelHeader_ClassNames}>
			<h2
				className={"BillingAccountManagementPanelHeader-title" satisfies BillingAccountManagementPanelHeader_ClassNames}
			>
				Billing
			</h2>
			<p
				className={
					"BillingAccountManagementPanelHeader-description" satisfies BillingAccountManagementPanelHeader_ClassNames
				}
			>
				{children}
			</p>
		</div>
	);
});
// #endregion header

// #region plans
type BillingAccountManagementPanelPlans_ClassNames =
	| "BillingAccountManagementPanelPlans"
	| "BillingAccountManagementPanelPlans-title"
	| "BillingAccountManagementPanelPlans-list";

type BillingAccountManagementPanelPlans_Props = {
	title: ReactNode;
	children: ReactNode;
};

const BillingAccountManagementPanelPlans = memo(function BillingAccountManagementPanelPlans(
	props: BillingAccountManagementPanelPlans_Props,
) {
	const { title, children } = props;

	return (
		<section className={"BillingAccountManagementPanelPlans" satisfies BillingAccountManagementPanelPlans_ClassNames}>
			<h3
				className={"BillingAccountManagementPanelPlans-title" satisfies BillingAccountManagementPanelPlans_ClassNames}
			>
				{title}
			</h3>
			<div
				className={"BillingAccountManagementPanelPlans-list" satisfies BillingAccountManagementPanelPlans_ClassNames}
			>
				{children}
			</div>
		</section>
	);
});
// #endregion plans

// #region plan item
type BillingAccountManagementPanelPlanItem_ClassNames = "BillingAccountManagementPanelPlanItem";

type BillingAccountManagementPanelPlanItem_Props = {
	children: ReactNode;
};

const BillingAccountManagementPanelPlanItem = memo(function BillingAccountManagementPanelPlanItem(
	props: BillingAccountManagementPanelPlanItem_Props,
) {
	const { children } = props;

	return (
		<div className={"BillingAccountManagementPanelPlanItem" satisfies BillingAccountManagementPanelPlanItem_ClassNames}>
			{children}
		</div>
	);
});
// #endregion plan item

// #region actions
type BillingAccountManagementPanelActions_ClassNames = "BillingAccountManagementPanelActions";

type BillingAccountManagementPanelActions_Props = {
	children: ReactNode;
};

const BillingAccountManagementPanelActions = memo(function BillingAccountManagementPanelActions(
	props: BillingAccountManagementPanelActions_Props,
) {
	const { children } = props;

	return (
		<div className={"BillingAccountManagementPanelActions" satisfies BillingAccountManagementPanelActions_ClassNames}>
			{children}
		</div>
	);
});
// #endregion actions

// #region root
type BillingAccountManagementPanel_ClassNames =
	| "BillingAccountManagementPanel"
	| "BillingAccountManagementPanel-manage-subscription";

type BillingAccountManagementPanel_Props = {
	isAnonymous: NonNullable<AppAuthContextValue["isAnonymous"]>;
};

export const BillingAccountManagementPanel = memo(function BillingAccountManagementPanel(
	props: BillingAccountManagementPanel_Props,
) {
	const { isAnonymous } = props;

	const billingProducts = useQuery(app_convex_api.billing_bootstrap.list_products, isAnonymous ? "skip" : {});
	const currentSubscription = useQuery(
		app_convex_api.billing_bootstrap.get_current_user_subscription,
		isAnonymous ? "skip" : {},
	);
	const billingUsageSnapshot = useQuery(app_convex_api.billing_bootstrap.get_usage_snapshot, isAnonymous ? "skip" : {});
	const convex = useConvex();

	const handleManageSubscription = useFn(() => {
		void convex
			.action(app_convex_api.billing.generate_customer_portal_url, {})
			.then((result) => {
				if (result._nay) {
					toast.error(result._nay.message ?? "Could not open subscription management");
					return;
				}

				window.open(result._yay.url, "_blank", "noopener,noreferrer");
			})
			.catch((error: unknown) => {
				console.error("[BillingAccountManagementPanel.handleManageSubscription] Failed to open the customer portal", {
					error,
				});
				// A rejection here is unexpected, so its message is not user-facing text.
				toast.error("Could not open subscription management");
			});
	});

	const sortedBillingProducts = billingProducts
		? [...billingProducts].sort((leftProduct, rightProduct) => {
				return billing_compare_product_order(leftProduct.name, rightProduct.name);
			})
		: null;
	const activeProduct =
		currentSubscription && sortedBillingProducts
			? (sortedBillingProducts.find((product) => product.id === currentSubscription.productId) ?? null)
			: null;
	const pendingUpdateProduct =
		currentSubscription?.pendingUpdate?.productId && sortedBillingProducts
			? (sortedBillingProducts.find((product) => product.id === currentSubscription.pendingUpdate?.productId) ?? null)
			: null;
	const otherProducts = sortedBillingProducts
		? sortedBillingProducts.filter((product) => {
				return product.id !== currentSubscription?.productId;
			})
		: null;
	const headerDescription = ((/* iife */) => {
		if (currentSubscription?.cancelAtPeriodEnd) {
			const endsAt = currentSubscription.endsAt ?? currentSubscription.currentPeriodEnd;
			if (endsAt) {
				return `Your subscription remains active until ${format_time(Date.parse(endsAt))}. Click Manage subscription to review the scheduled cancellation.`;
			}
			return "Your subscription is cancelled. Click Manage subscription to review the details.";
		}
		if (currentSubscription?.pendingUpdate?.appliesAt) {
			const pendingPlanText = pendingUpdateProduct
				? ` to ${billing_get_product_display_name(pendingUpdateProduct.name)}`
				: "";
			return `Your subscription is active. It changes${pendingPlanText} on ${format_time(Date.parse(currentSubscription.pendingUpdate.appliesAt))}.`;
		}
		if (currentSubscription != null) {
			return "Your subscription is active. Check the plan information below or click Manage subscription to review the details.";
		}
		return "Review the available plans below and choose the option that fits how you want to use the app.";
	})();

	return (
		<div className={"BillingAccountManagementPanel" satisfies BillingAccountManagementPanel_ClassNames}>
			{isAnonymous ? (
				<BillingAccountManagementPanelHeader>
					Sign in to manage your plan, billing, and invoices.
				</BillingAccountManagementPanelHeader>
			) : billingProducts === undefined || currentSubscription === undefined ? (
				<>
					<BillingAccountManagementPanelHeader>Loading your billing details...</BillingAccountManagementPanelHeader>
					<BillingAccountManagementPanelPlans title="Plans">
						<BillingActivePlanSkeleton />
						<BillingProductCardSkeleton />
						<BillingProductCardSkeleton />
						<BillingProductCardSkeleton />
					</BillingAccountManagementPanelPlans>
				</>
			) : currentSubscription != null && activeProduct == null ? (
				<BillingAccountManagementPanelHeader>
					Failed to load product detail for the subscription.
				</BillingAccountManagementPanelHeader>
			) : currentSubscription == null && billingProducts.length === 0 ? (
				<BillingAccountManagementPanelHeader>
					Billing plans aren't available right now. Please check back soon.
				</BillingAccountManagementPanelHeader>
			) : (
				<>
					<BillingAccountManagementPanelHeader>{headerDescription}</BillingAccountManagementPanelHeader>

					{currentSubscription != null && activeProduct != null && otherProducts != null ? (
						<>
							<BillingActivePlan
								product={activeProduct}
								subscription={currentSubscription}
								usageSnapshot={billingUsageSnapshot}
								scheduledChangeProductName={
									pendingUpdateProduct ? billing_get_product_display_name(pendingUpdateProduct.name) : null
								}
							/>
							<BillingAccountManagementPanelActions>
								<MyButton
									type="button"
									variant="outline"
									className={
										"BillingAccountManagementPanel-manage-subscription" satisfies BillingAccountManagementPanel_ClassNames
									}
									onClick={handleManageSubscription}
								>
									Manage subscription
								</MyButton>
							</BillingAccountManagementPanelActions>
							{otherProducts.length ? (
								<BillingAccountManagementPanelPlans title="Other plans">
									{otherProducts.map((product) => (
										<BillingAccountManagementPanelPlanItem key={product.id}>
											<BillingProductCard
												product={product}
												selectPlanSlot={
													<BillingAccountManagementCardPlanAction
														product={product}
														currentProductName={activeProduct.name}
														currentSubscriptionId={currentSubscription.id}
													/>
												}
											/>
										</BillingAccountManagementPanelPlanItem>
									))}
								</BillingAccountManagementPanelPlans>
							) : null}
						</>
					) : (
						<BillingAccountManagementPanelPlans title="Available plans">
							{sortedBillingProducts?.map((product) => {
								return (
									<BillingAccountManagementPanelPlanItem key={product.id}>
										<BillingProductCard
											product={product}
											selectPlanSlot={
												<BillingCheckoutButton
													productId={product.id}
													planDisplayName={billing_get_product_display_name(product.name)}
												/>
											}
										/>
									</BillingAccountManagementPanelPlanItem>
								);
							})}
						</BillingAccountManagementPanelPlans>
					)}
				</>
			)}
		</div>
	);
});
// #endregion root
