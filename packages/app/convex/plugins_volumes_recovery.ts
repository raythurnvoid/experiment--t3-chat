import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";

export const DRAIN_LEASE_MS = 10 * 60 * 1000;
const RETIRED_RETENTION_MS = 10 * 60 * 1000;

export async function db_release_generation_usage(ctx: MutationCtx, generation: Doc<"plugins_volume_generations">) {
	const usage = await ctx.db
		.query("plugins_volume_usage")
		.withIndex("by_organization_workspace_installation", (q) =>
			q
				.eq("organizationId", generation.organizationId)
				.eq("workspaceId", generation.workspaceId)
				.eq("installationId", generation.installationId),
		)
		.unique();
	// Uninstall removes its accounting doc before the files finish draining.
	if (!usage) return;
	await ctx.db.patch("plugins_volume_usage", usage._id, {
		fileCount: usage.fileCount - generation.fileCount,
		bytes: usage.bytes - generation.bytes,
	});
}

async function db_schedule_generation_drain(ctx: MutationCtx, generation: Doc<"plugins_volume_generations">) {
	const now = Date.now();
	if (generation.drainScheduledUntil !== null && generation.drainScheduledUntil > now) return;
	const leaseUntil = now + DRAIN_LEASE_MS;
	await ctx.db.patch("plugins_volume_generations", generation._id, { drainScheduledUntil: leaseUntil });
	await ctx.scheduler.runAfter(Math.max(0, generation.expiresAt! - now), internal.plugins_volumes.drain_generation, {
		generationId: generation._id,
		leaseUntil,
	});
}

async function db_retire_generation(args: {
	ctx: MutationCtx;
	generation: Doc<"plugins_volume_generations">;
	expiresAt: number;
}) {
	let { ctx, generation, expiresAt } = args;

	if (generation.status !== "retired") {
		await db_release_generation_usage(ctx, generation);
		await ctx.db.patch("plugins_volume_generations", generation._id, {
			status: "retired",
			expiresAt,
			drainScheduledUntil: null,
		});
		generation = { ...generation, status: "retired", expiresAt, drainScheduledUntil: null };
	}
	await db_schedule_generation_drain(ctx, generation);
}

// The caller swaps its published/staging pointer in this same transaction.
export async function plugins_volumes_db_retire_generation(
	ctx: MutationCtx,
	args: { generationId: Id<"plugins_volume_generations"> },
) {
	const generation = await ctx.db.get("plugins_volume_generations", args.generationId);
	if (!generation) return;
	await db_retire_generation({ ctx, generation, expiresAt: Date.now() + RETIRED_RETENTION_MS });
}

export async function plugins_volumes_db_schedule_volume_drain(
	ctx: MutationCtx,
	args: { volumeId: Id<"plugins_volumes"> },
) {
	const volume = await ctx.db.get("plugins_volumes", args.volumeId);
	if (!volume) return;
	const now = Date.now();
	if (volume.deleteRequestedAt === null) await ctx.db.patch("plugins_volumes", volume._id, { deleteRequestedAt: now });
	if (volume.drainScheduledUntil !== null && volume.drainScheduledUntil > now) return;
	const leaseUntil = now + DRAIN_LEASE_MS;
	await ctx.db.patch("plugins_volumes", volume._id, { drainScheduledUntil: leaseUntil });
	await ctx.scheduler.runAfter(0, internal.plugins_volumes.drain_volume, { volumeId: volume._id, leaseUntil });
}

// The jobs do their own next steps. The cron only recovers an expired lease.
export const gc_expired = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const now = Date.now();
		const volumes = await ctx.db
			.query("plugins_volumes")
			.withIndex("by_drainScheduledUntil", (q) => q.gt("drainScheduledUntil", null).lte("drainScheduledUntil", now))
			.take(20);
		for (const volume of volumes) await plugins_volumes_db_schedule_volume_drain(ctx, { volumeId: volume._id });
		// Reserve work for each kind. Live leases never hide an expired lease.
		const staging = await ctx.db
			.query("plugins_volume_generations")
			.withIndex("by_status_expiresAt", (q) => q.eq("status", "staging").gt("expiresAt", null).lte("expiresAt", now))
			.take(15);
		for (const generation of staging) {
			// Expired staging copies have already waited 26 hours. They drain at once.
			await db_retire_generation({ ctx, generation, expiresAt: now });
		}
		const retired = await ctx.db
			.query("plugins_volume_generations")
			.withIndex("by_status_drainScheduledUntil", (q) =>
				q.eq("status", "retired").gt("drainScheduledUntil", null).lte("drainScheduledUntil", now),
			)
			.take(15);
		for (const generation of retired) await db_schedule_generation_drain(ctx, generation);
		return null;
	},
});
