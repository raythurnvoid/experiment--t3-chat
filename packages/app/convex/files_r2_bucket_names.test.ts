import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { r2_BUCKET_FILES, r2_create_asset_key } from "./r2_assets.ts";
import { test_convex, test_mocks_fill_db_with } from "./setup.test.ts";

const OTHER_BUCKET = "the-other-bucket";

// The fake storage holds `bucket/key` entries, so a check in the wrong bucket finds nothing.
const objects = new Set<string>();
let failingAssetId: string | null = null;
let onCheck: () => Promise<void> = async () => {};

beforeEach(() => {
	objects.clear();
	failingAssetId = null;
	onCheck = async () => {};
	vi.useFakeTimers();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string) => {
			await onCheck();
			const url = new URL(input);
			// The S3 client puts the bucket in the host name.
			const bucket = url.hostname.split(".")[0];
			const found = objects.has(`${bucket}${decodeURIComponent(url.pathname)}`);
			const failing = failingAssetId !== null && url.pathname.includes(failingAssetId);
			return new Response(null, { status: failing ? 503 : found ? 200 : 404 });
		}),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function fixture() {
	const t = test_convex();
	return { t, db: await t.run((ctx) => test_mocks_fill_db_with.membership(ctx)) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function add_asset(
	f: Fixture,
	args: { bucket: string; storedIn: string | null; kind?: Doc<"files_r2_assets">["kind"]; noKey?: boolean },
) {
	return await f.t.run(async (ctx) => {
		const { organizationId, workspaceId, userId } = f.db;
		const assetId = await ctx.db.insert("files_r2_assets", {
			organizationId,
			workspaceId,
			kind: args.kind ?? "upload",
			r2Bucket: args.bucket,
			size: 1,
			createdBy: userId,
			updatedAt: 1,
		});
		const r2Key = r2_create_asset_key({ organizationId, workspaceId, assetId });
		if (!args.noKey) await ctx.db.patch("files_r2_assets", assetId, { r2Key });
		if (args.storedIn) objects.add(`${args.storedIn}/${r2Key}`);
		return assetId;
	});
}

function read_assets(f: Fixture) {
	return f.t.run((ctx) => ctx.db.query("files_r2_assets").collect());
}

async function run_to_end(f: Fixture) {
	const total = { pages: 0, checkedCount: 0, correctedCount: 0, others: [] as { assetId: string; reason: string }[] };
	let cursor: string | null = null;
	do {
		const page: Awaited<ReturnType<typeof run_page>> = await run_page(f, cursor);
		total.pages++;
		total.checkedCount += page.checkedCount;
		total.correctedCount += page.correctedCount;
		total.others.push(...page.others);
		cursor = page.cursor;
	} while (cursor !== null);
	return total;
}

function run_page(f: Fixture, cursor: string | null) {
	return f.t.action(internal.files_r2_bucket_names.correct, { cursor });
}

test("corrects only a row whose object is in the own bucket, lists every other row, and a second run changes nothing", async () => {
	const f = await fixture();
	const own = await add_asset(f, { bucket: r2_BUCKET_FILES, storedIn: null });
	const moved = [
		await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES }),
		await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES, kind: "content_snapshot" }),
	];
	const elsewhere = await add_asset(f, { bucket: OTHER_BUCKET, storedIn: OTHER_BUCKET });
	const noKey = await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES, noKey: true });
	const before = await read_assets(f);

	const others = [
		{ assetId: noKey, reason: "no_key" },
		{ assetId: elsewhere, reason: "not_in_bucket" },
	];
	const first = await run_to_end(f);
	expect(first).toMatchObject({ checkedCount: before.length, correctedCount: 2 });
	expect(first.others).toHaveLength(2);
	expect(first.others).toEqual(expect.arrayContaining(others));
	const after = await read_assets(f);
	expect(after, "only the name of the moved rows changes").toEqual(
		before.map((asset) => (moved.includes(asset._id) ? { ...asset, r2Bucket: r2_BUCKET_FILES } : asset)),
	);
	expect(after.find((asset) => asset._id === own)?.r2Bucket).toBe(r2_BUCKET_FILES);

	const second = await run_to_end(f);
	expect(second.correctedCount, "a second run changes nothing").toBe(0);
	expect(second.others).toEqual(expect.arrayContaining(others));
	expect(await read_assets(f)).toEqual(after);
});

test("a storage error writes nothing on that page, and the next run corrects it", async () => {
	const f = await fixture();
	await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES });
	failingAssetId = await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES });
	const before = await read_assets(f);
	await expect(run_page(f, null)).rejects.toThrow("Failed to check R2 object");
	expect(await read_assets(f), "the good row of that page is not written either").toEqual(before);
	failingAssetId = null;
	expect((await run_to_end(f)).correctedCount).toBe(2);
});

test("leaves a row alone when it changed after its object was checked", async () => {
	const f = await fixture();
	const assetId = await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES });
	onCheck = async () => {
		await f.t.run((ctx) => ctx.db.patch("files_r2_assets", assetId, { r2Key: "changed" }));
	};
	expect(await run_page(f, null)).toMatchObject({ correctedCount: 0, others: [] });
	expect((await f.t.run((ctx) => ctx.db.get("files_r2_assets", assetId)))?.r2Bucket).toBe(OTHER_BUCKET);
});

test("reaches the rows past the first page", async () => {
	const f = await fixture();
	const ids: Id<"files_r2_assets">[] = [];
	for (let index = 0; index < 201; index++)
		ids.push(await add_asset(f, { bucket: OTHER_BUCKET, storedIn: r2_BUCKET_FILES }));
	expect(await run_to_end(f)).toMatchObject({ pages: 2, correctedCount: 201, others: [] });
	expect((await read_assets(f)).every((asset) => asset.r2Bucket === r2_BUCKET_FILES)).toBe(true);
});
