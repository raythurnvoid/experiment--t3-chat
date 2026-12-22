// Replace the self-hosted backend's data with a fresh copy of the cloud deployment, then reconnect
// everything that must stay local: env, Clerk ids, Polar billing, plugin registrations, plugin backends, Council,
// plugin versions and the files bucket. Runbook: ./README.md ("Re-sync from the cloud").
//
// The script acts on the PC that .env.self-hosted.local names (see pcs.ts). A PC that copies its data from
// another PC runs other steps: README "Copy the data of another PC".
//
// Usage (from packages/app): vp env exec node convex-self-hosted/resync.mjs <step> [--zip <path>]
//   [--base-env <path>] [--chitchat-zip <path>]
// Run the steps in this order. Each step prints names, ids and counts only, never a secret value.
//
//   export          Export the cloud deployment to --zip (read-only on the cloud, costs money).
//   fence           Local env = cloud env with local overrides, and outside credentials replaced,
//                   so imported queued work cannot reach shared services before the queue check.
//   files           Copy the files of the PC this data comes from, inside R2 (needs R2_COPY_* keys).
//   pause           Stop all functions and crons of the local backend. Export and import still work.
//   import          Replace all local data with --zip.
//   compare         Check that every table and stored file equals --zip, and that the bucket has its files.
//   resume          End `pause`.
//   queue-check     Print the queued work the import brought. Read it before `live`.
//   t3code-off      Only for data copied from another PC: turn off the T3 Code plugin.
//   live            Local env with real values.
//   clerk-relink    Point users.clerkUserId at the local Clerk instance (creates missing users there).
//   polar-relink    Rebuild local billing links using the imported user ids.
//   registrations   Rotate the chitchat, gmail and council service registrations and save the secrets.
//   plugin-backends Empty the local Chitchat and Gmail backends, deploy them, and set their env.
//   council         Give the local Council Worker the new exchange secret.
//   plugin-versions Publish plugin versions that know the local host, and move installs to them.
//   r2              Copy new objects from the cloud files bucket (needs R2_COPY_SOURCE_* keys).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PCS, select_pc } from "./pcs.ts";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(APP, "../..");
const APP_ENV_FILE = join(APP, ".env.self-hosted.local");
const require = createRequire(join(APP, "package.json"));
// dotenv comes with the Convex CLI. Use it, so values parse exactly as the CLI parses them.
const dotenv = createRequire(require.resolve("convex/package.json"))("dotenv");

const PC = select_pc(read_env(APP_ENV_FILE), hostname());
const COPIES_ANOTHER_PC = PC.dataFrom !== "cloud";
const LOCAL_SITE = PC.siteUrl;
const CLOUD_FILES_BUCKET = "bonobo-senate-press-files";
// The bucket that the rows of an export name.
const SOURCE_FILES_BUCKET = PCS.find((pc) => pc.label === PC.dataFrom)?.filesBucket ?? CLOUD_FILES_BUCKET;
const POLAR_LOCAL_ORG = "9e2dade1-72b7-46ca-a556-f5f1f72b0ab2";
// Only the plugins whose backend runs on this PC.
const PLUGINS = Object.fromEntries(
	Object.entries({
		chitchat: {
			repo: join(ROOT, "plugins/bonobo-plugin-chitchat"),
			secretName: "PRESS_CHITCHAT_SERVICE_SECRET",
			localOrigin: PC.pluginOrigins.chitchat,
		},
		gmail: {
			repo: join(ROOT, "plugins/bonobo-plugin-gmail"),
			secretName: "PRESS_GMAIL_SERVICE_SECRET",
			localOrigin: PC.pluginOrigins.gmail,
		},
		council: {
			repo: join(ROOT, "plugins/bonobo-plugin-council"),
			secretName: "COUNCIL_SERVICE_EXCHANGE_SECRET",
			localOrigin: PC.pluginOrigins.council,
		},
	}).filter(([, plugin]) => plugin.localOrigin),
);

const [step, ...rest] = process.argv.slice(2);
function path_option(name) {
	const index = rest.indexOf(name);
	return index >= 0 ? resolve(rest[index + 1]) : null;
}
const zip = path_option("--zip");

// These steps read the cloud, or write to the Clerk and Polar accounts that all PCs share. After a copy
// from another PC the rows already match those accounts, and a second relink could grant a credit twice.
if (COPIES_ANOTHER_PC && ["export", "clerk-relink", "polar-relink", "r2"].includes(step)) {
	throw new Error(`${PC.label} copies its data from ${PC.dataFrom}, so it must not run ${step}`);
}

// #region helpers
function read_env(file) {
	return dotenv.parse(readFileSync(file, "utf8"));
}

/**
 * Run the Convex CLI from `cwd`. Without `--env-file` it reads `cwd/.env.local`, which is the cloud.
 */
function convex(args, options = {}) {
	// For a local call, an empty CONVEX_DEPLOYMENT stops the CLI from mixing in the cloud deployment
	// named in `.env.local`. A cloud call reads `.env.local` as usual.
	const env = { ...process.env };
	if (options.cloud) {
		delete env.CONVEX_DEPLOYMENT;
	} else {
		env.CONVEX_DEPLOYMENT = "";
	}
	const r = spawnSync(process.execPath, ["node_modules/convex/bin/main.js", ...args], {
		cwd: options.cwd ?? APP,
		input: options.input,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		env,
	});
	if (r.status !== 0 && !options.allowFailure) {
		// CLI errors can quote env values, action args and imported rows.
		throw new Error(`convex ${args[0]} failed (exit ${r.status})`);
	}
	return r;
}

const LOCAL = ["--env-file", ".env.self-hosted.local"];
const RUN = ["run", "--typecheck", "disable", "--codegen", "disable", ...LOCAL];

async function polar_request(token, path, { body, allowMissing = false } = {}) {
	const response = await fetch(`https://sandbox-api.polar.sh/v1/${path}`, {
		method: body ? "POST" : "GET",
		redirect: "error",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
	if (allowMissing && response.status === 404) return null;
	if (!response.ok) throw new Error(`Polar ${path.split("/")[0]} returned HTTP ${response.status}`);
	return await response.json();
}

function require_polar_env(local) {
	for (const name of ["POLAR_ORGANIZATION_TOKEN", "POLAR_WEBHOOK_SECRET"]) {
		if (!local[name]?.trim()) throw new Error(`missing ${name} in .env.self-hosted.local`);
	}
}

async function check_polar_endpoint(local) {
	if (!PC.polarEndpointId) throw new Error(`add the Polar endpoint id of ${PC.label} to pcs.ts first`);
	const hook = await polar_request(local.POLAR_ORGANIZATION_TOKEN, `webhooks/endpoints/${PC.polarEndpointId}`);
	if (hook.organization_id !== POLAR_LOCAL_ORG || hook.url !== LOCAL_SITE + "/polar/events" ||
		hook.secret !== local.POLAR_WEBHOOK_SECRET) throw new Error("local Polar endpoint or signing secret does not match");
}

/**
 * Two PCs with the same users must not both write their Polar customers and plans. The app deletes a customer
 * that has the right email but an unknown user id, for example one the other PC created later. It also creates
 * a Free plan when the last plan ends, and both PCs would do that. A member could also end the shared plan on
 * Polar's customer page, or start a second one with a checkout.
 *
 * No call here can change anything. Nothing has this id, and an empty body creates nothing. Polar answers 403
 * when the token lacks the right, and 404 or 422 when it has it.
 */
async function check_polar_token_is_limited(token) {
	const nobody = "00000000-0000-4000-8000-000000000000";
	for (const [right, method, path] of [
		["customers:write", "DELETE", `customers/${nobody}`],
		["subscriptions:write", "DELETE", `subscriptions/${nobody}`],
		["products:write", "PATCH", `products/${nobody}`],
		["checkouts:write", "POST", "checkouts/"],
		["customer_sessions:write", "POST", "customer-sessions/"],
		// With this right, the token could read the webhook signing secret of the other PC.
		["webhooks:read or webhooks:write", "GET", `webhooks/endpoints/${nobody}`],
	]) {
		const response = await fetch(`https://sandbox-api.polar.sh/v1/${path}`, {
			method,
			redirect: "error",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: ["PATCH", "POST"].includes(method) ? "{}" : undefined,
		});
		if (response.status !== 403) {
			throw new Error(`the Polar token of ${PC.label} must not have ${right} (HTTP ${response.status}, expected 403)`);
		}
	}
}

/**
 * Check that this PC's R2 key opens only this PC's bucket. Imported jobs delete files, so a key that also
 * opens another PC's bucket could delete files that PC still uses.
 */
async function check_r2_key(local, endpoint) {
	const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
	const client = new S3Client({
		region: "auto",
		endpoint,
		credentials: { accessKeyId: local.R2_ACCESS_KEY_ID, secretAccessKey: local.R2_SECRET_ACCESS_KEY },
	});
	for (const bucket of [...PCS.map((pc) => pc.filesBucket), CLOUD_FILES_BUCKET]) {
		const opens = await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 })).then(
			() => true,
			(error) => {
				if ([403, 404].includes(error.$metadata?.httpStatusCode)) return false;
				throw error;
			},
		);
		if (opens !== (bucket === PC.filesBucket)) {
			throw new Error(`the R2 key of ${PC.label} ${opens ? "can" : "cannot"} open the bucket ${bucket}`);
		}
	}
}

function local_query(body) {
	return JSON.parse(convex([...RUN, "--inline-query", body]).stdout);
}

function local_call(identity, name, args) {
	return JSON.parse(convex([...RUN, "--identity", JSON.stringify(identity), name, JSON.stringify(args)]).stdout);
}

/**
 * An identity of the local Clerk issuer for a users doc. The app reads the user from `external_id`.
 */
function identity_for(userId, email) {
	return {
		subject: "resync-script",
		issuer: read_env(APP_ENV_FILE).CLERK_FRONTEND_API_URL,
		external_id: userId,
		email,
	};
}

function set_env_line(file, name, value, comment) {
	let text = readFileSync(file, "utf8");
	const line = new RegExp(`^${name}=.*$`, "m");
	text = line.test(text)
		? text.replace(line, `${name}=${value}`)
		: `${text.replace(/\n*$/, "\n")}\n${comment}\n${name}=${value}\n`;
	writeFileSync(file, text, "utf8");
}

/**
 * Write env values to a Convex backend through stdin, so no value shows up in a process list.
 */
function set_backend_env(values, cwd) {
	// dotenv turns \n back into a newline only inside double quotes, and has no escape for quotes.
	const unsafe = Object.entries(values)
		.filter(([, v]) => /["\\]/.test(v))
		.map(([k]) => k);
	if (unsafe.length) throw new Error(`values with quotes or backslashes: ${unsafe.join(", ")}`);
	const body =
		Object.entries(values)
			.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
			.join("\n") + "\n";
	convex(["env", "set", "--force", ...LOCAL], { cwd, input: body });

	const names = convex(["env", "list", "--names-only", ...LOCAL], { cwd })
		.stdout.split(/\r?\n/)
		.map((l) => l.trim());
	const missing = Object.keys(values).filter((n) => !names.includes(n));
	if (missing.length) throw new Error(`env names missing after set: ${missing.join(", ")}`);
	return names.filter((n) => /^[A-Z0-9_]+$/.test(n)).length;
}

function tar(...args) {
	const r = spawnSync(join(process.env.SystemRoot, "System32/tar.exe"), args);
	if (r.status !== 0) throw new Error(`tar failed (exit ${r.status})`);
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Replace all data of a local backend with a zip. `--replace-all` empties the tables that the zip leaves out.
 */
function import_zip(file, cwd) {
	convex(["import", "--replace-all", "--yes", ...LOCAL, file], { cwd });
}

/**
 * Write the zip that `import` loads into `dir`: the export without the job queues, and with this PC's bucket
 * name in the file rows.
 *
 * Leave out the queues of the job components. Their jobs point at function ids of the old backend, so they can
 * never run here, and a queue saved as "running" would ignore every new job. The retry queue of R2 can also
 * hold the old backend's R2 key.
 */
function make_import_zip(file, dir) {
	const queues = ["_components/*_workpool*", "_components/r2/_components/actionRetrier"];
	const edited = [
		["files_r2_assets/documents.jsonl", "r2Bucket"],
		["_components/r2/metadata/documents.jsonl", "bucket"],
	];
	const paths = edited.map(([path]) => path);
	tar("-xf", file, "-C", dir, ...paths);
	for (const [path, field] of edited) {
		let named = 0;
		const rows = readFileSync(join(dir, path), "utf8").replace(new RegExp(`"${field}":\\s*"([^"]*)"`, "g"), (_, bucket) => {
			if (bucket === SOURCE_FILES_BUCKET) named++;
			return `"${field}":"${PC.filesBucket}"`;
		});
		// Only an export of the right backend has rows that name its bucket.
		if (named === 0) throw new Error(`${path} never names ${SOURCE_FILES_BUCKET}, so this is not an export of ${PC.dataFrom}`);
		writeFileSync(join(dir, path), rows);
	}
	const [kept, files, out] = ["kept.zip", "files.zip", "import.zip"].map((name) => join(dir, name));
	tar("-a", "-cf", kept, ...[...queues, ...paths].flatMap((pattern) => ["--exclude", pattern]), `@${file}`);
	tar("-a", "-cf", files, "-C", dir, ...paths);
	tar("-a", "-cf", out, `@${kept}`, `@${files}`);
	return out;
}

/**
 * Run `work` with a new folder next to `file`, and remove the folder after it. It holds plain data, so keep it
 * out of the shared temp folder.
 */
async function with_folder(file, work) {
	const dir = mkdtempSync(`${file}.tmp-`);
	try {
		return await work(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Unpack an export and give each table and each stored file one digest. The digest of a table is the sum of
 * its row hashes, so the row order does not matter.
 */
async function export_digests(file, dir, onAsset = () => {}) {
	tar("-xf", file, "-C", dir);
	const digests = new Map();
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		const name = path.slice(dir.length + 1).replaceAll("\\", "/");
		// The schema files are only a summary, and `_tables` lists the queues that the import left out.
		if (!entry.isFile() || !name.includes("/") || name.endsWith("generated_schema.jsonl") || name.includes("_tables/")) continue;
		if (!name.endsWith("/documents.jsonl")) {
			digests.set(name, sha256(readFileSync(path)));
			continue;
		}
		let [rows, sum, rest] = [0, 0n, Buffer.alloc(0)];
		const add = (row) => {
			if (row.length === 0) return;
			rows++;
			sum += BigInt(`0x${sha256(row)}`);
			if (name === "files_r2_assets/documents.jsonl") onAsset(JSON.parse(row));
		};
		for await (const chunk of createReadStream(path)) {
			const bytes = Buffer.concat([rest, chunk]);
			let start = 0;
			for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) add(bytes.subarray(start, end));
			rest = bytes.subarray(start);
		}
		add(rest);
		// An export can leave out an empty table.
		if (rows > 0) digests.set(name, `${rows} rows, ${(sum % 2n ** 256n).toString(16)}`);
	}
	return digests;
}

async function list_objects(client, bucket) {
	const { ListObjectsV2Command } = require("@aws-sdk/client-s3");
	const out = new Map();
	let token;
	do {
		const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
		for (const o of page.Contents || []) out.set(o.Key, { size: o.Size, etag: (o.ETag || "").replaceAll('"', "") });
		token = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (token);
	return out;
}

/**
 * The workspaces where the T3 Code plugin is on, with the member who last changed it.
 */
function t3code_installations() {
	return local_query(`const out = [];
		for (const i of await ctx.db.query("plugins_workspace_installations").collect()) {
			const v = i.status === "enabled" ? await ctx.db.get(i.pluginVersionId) : null;
			if (v?.name !== "t3code") continue;
			const m = await ctx.db.query("organizations_workspaces_users").withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", i.workspaceId).eq("userId", i.updatedBy).eq("active", true)).first();
			const u = await ctx.db.get(i.updatedBy);
			const a = u?.anagraphic ? await ctx.db.get(u.anagraphic) : null;
			out.push({ installationId: i._id, membershipId: m?._id ?? null, userId: i.updatedBy, email: a?.email ?? null });
		}
		return out;`);
}

// The value of an outside credential while the fence is on.
const FENCED = "fenced-until-queue-check";
// This PC and the one it copies share the Clerk users. The app needs the Clerk key only to delete the shared
// user and to change the user id stored there, and both would lock people out of the other PC. Sign-in works
// without the key. So a PC that copies another PC never gets a real one.
const NO_CLERK_KEY = "no-clerk-key-on-a-copied-pc";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The plugins_manage rate limit holds 2 calls and adds one every 10 s, per user.
const RATE_WAIT_MS = 12_000;
// #endregion helpers

// A deploy key takes priority over the self-hosted URL in the CLI.
function check_local_target(target, port) {
	if (target.CONVEX_DEPLOY_KEY || target.CONVEX_DEPLOYMENT || !target.CONVEX_SELF_HOSTED_ADMIN_KEY ||
		target.CONVEX_SELF_HOSTED_URL?.replace(/\/$/, "") !== `http://127.0.0.1:${port}`) {
		throw new Error(`.env.self-hosted.local must select only the local backend on port ${port}`);
	}
}
check_local_target(read_env(APP_ENV_FILE), 3210);

// #region export and import
if (step === "export") {
	if (!zip || existsSync(zip)) throw new Error("pass --zip <new file path>");
	convex(["export", "--path", zip], { cloud: true });
	const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
	writeFileSync(`${zip}.sha256`, `${sha}\n`);
	console.log(JSON.stringify({ zip, sha256: sha }));
} else if (step === "import") {
	if (!zip || !existsSync(zip)) throw new Error("pass --zip <export file>");
	// Imported jobs start as soon as the rows are in, so the outside credentials must be off before.
	if (convex(["env", "get", "CLERK_SECRET_KEY", ...LOCAL]).stdout.trim() !== FENCED) throw new Error("run fence first");
	await with_folder(zip, (dir) => import_zip(make_import_zip(zip, dir), APP));
	console.log(JSON.stringify({ imported: zip }));
} else if (step === "pause" || step === "resume") {
	const { CONVEX_SELF_HOSTED_URL, CONVEX_SELF_HOSTED_ADMIN_KEY } = read_env(APP_ENV_FILE);
	const response = await fetch(`${CONVEX_SELF_HOSTED_URL.replace(/\/$/, "")}/api/v1/${step === "pause" ? "pause" : "unpause"}_deployment`, {
		method: "POST",
		headers: { Authorization: `Convex ${CONVEX_SELF_HOSTED_ADMIN_KEY}` },
	});
	if (!response.ok) throw new Error(`${step} failed (HTTP ${response.status})`);
	console.log(JSON.stringify({ [step]: true }));
} else if (step === "compare") {
	if (!zip || !existsSync(zip)) throw new Error("pass --zip <the imported file>");
	const env = read_env(APP_ENV_FILE);
	const keys = new Set();
	const [want, got] = await with_folder(zip, async (dir) => {
		const [wanted, exported, now] = ["wanted", "exported", "now.zip"].map((name) => join(dir, name));
		mkdirSync(wanted);
		mkdirSync(exported);
		const wantedZip = make_import_zip(zip, dir);
		convex(["export", ...LOCAL, "--include-file-storage", "--path", now]);
		return [
			await export_digests(wantedZip, wanted, (asset) => asset.r2Key && keys.add(asset.r2Key)),
			await export_digests(now, exported),
		];
	});
	const differs = [...new Set([...want.keys(), ...got.keys()])].filter((name) => want.get(name) !== got.get(name));
	for (const name of differs) console.log(JSON.stringify({ name, zip: want.get(name) ?? null, here: got.get(name) ?? null }));

	const { S3Client } = require("@aws-sdk/client-s3");
	const objects = await list_objects(
		new S3Client({
			region: "auto",
			endpoint: convex(["env", "get", "R2_ENDPOINT", ...LOCAL]).stdout.trim(),
			credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
		}),
		PC.filesBucket,
	);
	const missing = [...keys].filter((key) => !objects.has(key));
	for (const key of missing.slice(0, 50)) console.log(JSON.stringify({ rowWithoutFile: key }));
	console.log(JSON.stringify({ checked: want.size, differs: differs.length, fileRows: keys.size, rowsWithoutFile: missing.length }));
	if (differs.length) process.exitCode = 1;
} else if (step === "queue-check") {
	// Small, bounded counts. Anything above zero needs a look before `live`.
	const count = "async (t) => (await ctx.db.query(t).take(2000)).length";
	console.log(
		JSON.stringify(
			local_query(`const count = ${count}; const now = Date.now();
			const runs = {}; for (const r of await ctx.db.query("ai_chat_runs").take(5000)) runs[r.status] = (runs[r.status] || 0) + 1;
			const deletionsDue = {}; for (const scope of ["user", "organization", "workspace"])
				deletionsDue[scope] = (await ctx.db.query("data_deletion_requests").withIndex("by_scope_eligibleAt", (q) => q.eq("scope", scope).lte("eligibleAt", now)).take(2000)).length;
			const schedules = []; for (const h of await ctx.db.query("plugins_workspace_event_handlers").withIndex("by_event_nextRunAt", (q) => q.eq("event", "schedule.interval.elapsed").gt("nextRunAt", undefined)).take(500)) {
				const i = await ctx.db.get(h.installationId); const v = i ? await ctx.db.get(i.pluginVersionId) : null;
				schedules.push((v?.name ?? "?") + " " + (i?.status ?? "?"));
			}
			return {
				dataDeletionDue: deletionsDue,
				pluginSchedules: schedules,
				mcpSignIns: (await ctx.db.query("plugins_mcp_oauth_grants").take(2000)).filter((g) => g.status === "connected").length,
				accessNoticeHosts: [...new Set((await ctx.db.query("plugins_service_event_receivers").take(2000)).map((r) => new URL(r.url).host))],
				unbilledBrowserSessions: (await ctx.db.query("files_browser_sessions").withIndex("by_billing_state_updatedAt", (q) => q.eq("billing.state", "pending")).take(2000)).length,
				polarCancelJobs: await count("billing_cancel_polar_subscription_jobs"),
				usageOutbox: await count("billing_usage_event_outbox"),
				r2DeletionJobs: await count("files_r2_object_deletion_jobs"),
				trashRequests: await count("files_trash_requests"),
				aiChatRuns: runs,
				browserProfileWipes: await count("files_browser_profile_wipes"),
				activePlaywriterConnections: (await ctx.db.query("playwriter_connections").withIndex("by_active", (q) => q.eq("active", true)).take(200)).length,
				scheduled: (await ctx.db.system.query("_scheduled_functions").take(2000)).filter((s) => s.state.kind === "pending" || s.state.kind === "inProgress").map((s) => s.name),
			};`),
			null,
			1,
		),
	);
} else if (step === "t3code-off") {
	if (!COPIES_ANOTHER_PC) throw new Error("only a PC with data copied from another PC needs this step");
	// A saved T3 Code automation starts work on the user's PC through one shared relay. With the plugin on
	// here and on the other PC, each automation would run twice.
	for (const [index, item] of t3code_installations().entries()) {
		if (index > 0) await sleep(RATE_WAIT_MS);
		const result = local_call(identity_for(item.userId, item.email), "plugins:disable_installation", {
			membershipId: item.membershipId,
			installationId: item.installationId,
		});
		if (result._nay) throw new Error(`${item.installationId}: ${result._nay.message}`);
	}
	console.log(JSON.stringify({ stillOn: t3code_installations().length }));
}
// #endregion export and import

// #region env
else if (step === "fence" || step === "live") {
	const local = read_env(APP_ENV_FILE);
	if (step === "live") require_polar_env(local);
	// The env to start from. A PC that copies another PC gets that PC's backend env as a file.
	const baseEnvFile = path_option("--base-env");
	if (COPIES_ANOTHER_PC !== Boolean(baseEnvFile)) {
		throw new Error(
			COPIES_ANOTHER_PC
				? `pass --base-env <env file of ${PC.dataFrom}>`
				: "--base-env is only for data copied from another PC",
		);
	}
	const cloudEnv = baseEnvFile
		? read_env(baseEnvFile)
		: dotenv.parse(convex(["env", "list", "--include-values"], { cloud: true }).stdout);
	if (Object.keys(cloudEnv).length < 20) throw new Error("too few cloud env names");
	if (baseEnvFile && cloudEnv.VITE_CONVEX_HTTP_URL !== PCS.find((pc) => pc.label === PC.dataFrom).siteUrl) {
		throw new Error(`--base-env is not the backend env of ${PC.dataFrom}`);
	}

	const need = (name) => {
		if (!local[name]) throw new Error(`missing ${name} in .env.self-hosted.local`);
		return local[name];
	};
	const out = { ...cloudEnv };
	// Liveblocks is no longer used. The previous cursor secret belongs to the cloud only.
	for (const name of Object.keys(out)) {
		if (name.startsWith("LIVEBLOCKS_") || name === "LIST_CURSOR_SECRET_PREVIOUS" || name.endsWith("_SHA256")) delete out[name];
	}
	// Nothing reads the first two. With the alert address, both PCs would send each billing alert.
	for (const name of COPIES_ANOTHER_PC ? ["R2_TOKEN", "CLERK_WEBHOOK_SECRET", "BILLING_ALERT_WEBHOOK_URL"] : []) {
		delete out[name];
	}
	Object.assign(out, {
		VITE_CONVEX_HTTP_URL: LOCAL_SITE,
		APP_BASE_URL: "http://localhost:4173",
		R2_BUCKET_FILES: PC.filesBucket,
		R2_ACCESS_KEY_ID: need("R2_ACCESS_KEY_ID"),
		R2_SECRET_ACCESS_KEY: need("R2_SECRET_ACCESS_KEY"),
		LIST_CURSOR_SECRET: need("LIST_CURSOR_SECRET"),
		CLOUDFLARE_EVENTS_SECRET: need("CLOUDFLARE_EVENTS_SECRET"),
		PLUGIN_RUNNER_URL: PC.pluginRunnerUrl,
		PLUGIN_RUNNER_SECRET: need("PLUGIN_RUNNER_SECRET"),
		PLUGIN_RUNNER_HOST_SECRET: need("PLUGIN_RUNNER_HOST_SECRET"),
		CLOUDFLARE_MEDIA_TRANSFORMER_URL: PC.mediaTransformerUrl,
		CLOUDFLARE_MEDIA_TRANSFORMER_SECRET: need("LOCAL_MEDIA_TRANSFORMER_SECRET"),
		// Own Clerk instance, so a local account delete never deletes a cloud user.
		CLERK_SECRET_KEY: COPIES_ANOTHER_PC ? NO_CLERK_KEY : need("CLERK_SECRET_KEY"),
		CLERK_FRONTEND_API_URL: need("CLERK_FRONTEND_API_URL"),
		POLAR_SERVER: "sandbox",
		POLAR_ORGANIZATION_TOKEN: step === "live" ? local.POLAR_ORGANIZATION_TOKEN : FENCED,
		POLAR_WEBHOOK_SECRET: step === "live" ? local.POLAR_WEBHOOK_SECRET : randomBytes(32).toString("base64"),
		// Never let the local host call the cloud plugin backends. Imported data still names them (for
		// example Chitchat's access notice URL), and every outside request checks this list first.
		MCP_DENIED_HOSTS: [
			cloudEnv.MCP_DENIED_HOSTS,
			"exuberant-hippopotamus-790.convex.site,exuberant-hippopotamus-790.convex.cloud,kindhearted-mallard-511.convex.site,council.bonobo-senate.com,bonobo-council-service.ray-thurne-void.workers.dev",
			// The same rule for the hosts of every other PC.
			...PCS.filter((pc) => pc !== PC)
				.flatMap((pc) => [
					pc.apiUrl,
					pc.siteUrl,
					pc.pluginRunnerUrl,
					pc.mediaTransformerUrl,
					...Object.values(pc.pluginOrigins),
				])
				.filter(Boolean)
				.map((url) => new URL(url).host),
		]
			.filter(Boolean)
			.join(",")
			.split(",")
			// The other PC blocks this PC's hosts, and its env comes from there.
			.filter((host) => ![PC.apiUrl, PC.siteUrl, PC.pluginRunnerUrl, PC.mediaTransformerUrl, ...Object.values(PC.pluginOrigins)]
				.some((url) => url && new URL(url).host === host))
			.join(","),
	});
	if (COPIES_ANOTHER_PC) {
		// Keep these keys different from the other PC's. With its own MCP key, this PC cannot open the
		// imported MCP sign-ins, so it can never refresh or revoke a sign-in the other PC still uses.
		for (const name of [
			"MCP_SECRETS_ENCRYPTION_KEY",
			"BROWSER_REMOTE_SECRETS_ENCRYPTION_KEY",
			"BROWSER_RUNNER_SECRET",
			"ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM",
			"ANONYMOUS_USERS_JWT_PUBLIC_KEY_PEM",
		]) {
			out[name] = need(name);
		}
		out.BROWSER_RUNNER_URL = PC.browserRunnerUrl;
		// The other PC keeps these secrets and sends `<NAME>_SHA256` instead. With the tunnel token of that PC,
		// this PC would get a part of its traffic and save the work of its users here.
		const own = { ...out, TUNNEL_TOKEN: need("TUNNEL_TOKEN") };
		own.CHITCHAT_TUNNEL_TOKEN = read_env(join(PLUGINS.chitchat.repo, ".env.self-hosted.local")).TUNNEL_TOKEN;
		if (!own.CHITCHAT_TUNNEL_TOKEN) throw new Error("missing TUNNEL_TOKEN in the Chitchat env file");
		for (const name of [
			"MCP_SECRETS_ENCRYPTION_KEY",
			"BROWSER_REMOTE_SECRETS_ENCRYPTION_KEY",
			"BROWSER_RUNNER_SECRET",
			"ANONYMOUS_USERS_JWT_PRIVATE_KEY_PEM",
			"R2_SECRET_ACCESS_KEY",
			"LIST_CURSOR_SECRET",
			"CLOUDFLARE_EVENTS_SECRET",
			"PLUGIN_RUNNER_SECRET",
			"PLUGIN_RUNNER_HOST_SECRET",
			"CLOUDFLARE_MEDIA_TRANSFORMER_SECRET",
			"TUNNEL_TOKEN",
			"CHITCHAT_TUNNEL_TOKEN",
			...(step === "live" ? ["POLAR_ORGANIZATION_TOKEN", "POLAR_WEBHOOK_SECRET"] : []),
		]) {
			if (cloudEnv[name]) throw new Error(`--base-env must hold ${name}_SHA256, never ${name} itself`);
			if (!/^[0-9a-f]{64}$/.test(cloudEnv[`${name}_SHA256`] ?? "")) throw new Error(`--base-env has no ${name}_SHA256`);
			if (sha256(own[name]) === cloudEnv[`${name}_SHA256`]) throw new Error(`${name} must not be the one of ${PC.dataFrom}`);
		}
		// All PCs share one Clerk instance.
		if (out.CLERK_FRONTEND_API_URL !== cloudEnv.CLERK_FRONTEND_API_URL) throw new Error("the Clerk instance differs");
	} else if (out.CLERK_SECRET_KEY === cloudEnv.CLERK_SECRET_KEY) {
		throw new Error("local Clerk key equals the cloud one");
	}
	await check_r2_key(local, out.R2_ENDPOINT);
	if (step === "live") {
		for (const name of ["POLAR_ORGANIZATION_TOKEN", "POLAR_WEBHOOK_SECRET"]) {
			if (COPIES_ANOTHER_PC) continue;
			if (!cloudEnv[name]) throw new Error(`missing ${name} in the cloud env for comparison`);
			if (out[name] === cloudEnv[name]) throw new Error(`local ${name} equals the one of ${PC.dataFrom}`);
		}
		if (!COPIES_ANOTHER_PC) await check_polar_endpoint(local);
		else {
			await check_polar_token_is_limited(local.POLAR_ORGANIZATION_TOKEN);
			if (t3code_installations().length) throw new Error("run t3code-off first");
		}
	}

	const fenced = [];
	if (step === "fence") {
		for (const name of [
			"CLERK_SECRET_KEY",
			"POLAR_ORGANIZATION_TOKEN",
			"OPENAI_API_KEY",
			"OPENROUTER_API_KEY",
			"MISTRAL_API_KEY",
			"EXA_API_KEY",
			"GITHUB_TOKEN_IMPORT",
			"MODAL_TOKEN",
			"BROWSER_RUNNER_SECRET",
			"CODE_EXECUTION_RUNNER_SECRET",
			"CLOUDFLARE_MEDIA_TRANSFORMER_SECRET",
			"PLUGIN_RUNNER_SECRET",
			"T3_API_KEY",
		]) {
			if (name in out) {
				out[name] = FENCED;
				fenced.push(name);
			}
		}
		if ("BILLING_ALERT_WEBHOOK_URL" in out) {
			out.BILLING_ALERT_WEBHOOK_URL = "https://fenced.invalid/billing-alert";
			fenced.push("BILLING_ALERT_WEBHOOK_URL");
		}
	}
	const readBack = set_backend_env(out, APP);
	console.log(JSON.stringify({ step, names: Object.keys(out).length, readBack, fenced }));
}
// #endregion env

// #region clerk
else if (step === "clerk-relink") {
	const sk = read_env(APP_ENV_FILE).CLERK_SECRET_KEY;
	if (!sk?.startsWith("sk_test_")) throw new Error("no local CLERK_SECRET_KEY");
	const clerk = async (method, path, json) => {
		const res = await fetch(`https://api.clerk.com/v1${path}`, {
			method,
			headers: { Authorization: `Bearer ${sk}`, "Content-Type": "application/json" },
			body: json ? JSON.stringify(json) : undefined,
		});
		return { status: res.status, body: await res.json().catch(() => null) };
	};

	// Read the whole users table. `convex data` has no cursor, so refuse when the limit is reached.
	const LIMIT = 20_000;
	const users = JSON.parse(
		convex(["data", "users", "--format", "jsonArray", "--limit", String(LIMIT), ...LOCAL]).stdout,
	);
	if (users.length >= LIMIT) throw new Error("users table is too big for this step");
	const emails = local_query(`const out = {};
		for (const u of await ctx.db.query("users").withIndex("by_clerkUser", (q) => q.gte("clerkUserId", "")).collect()) {
			const a = u.anagraphic ? await ctx.db.get(u.anagraphic) : null;
			if (a?.email) out[u._id] = a.email;
		}
		return out;`);

	// Give each live Clerk-backed user a user in the local Clerk instance with external_id = users id.
	const counts = { relinked: 0, unchanged: 0, noEmail: 0, failed: 0 };
	for (const user of users) {
		if (!user.clerkUserId || user.deletedAt != null) continue;
		const email = emails[user._id];
		if (!email) {
			counts.noEmail++;
			continue;
		}
		const found = await clerk("GET", `/users?external_id=${encodeURIComponent(user._id)}`);
		let clerkId = found.body?.[0]?.id ?? null;
		if (!clerkId) {
			const created = await clerk("POST", "/users", {
				email_address: [email],
				external_id: user._id,
				skip_password_requirement: true,
			});
			if (created.status !== 200) {
				counts.failed++;
				console.log(
					JSON.stringify({
						userId: user._id,
						createFailed: created.status,
						codes: created.body?.errors?.map((e) => e.code),
					}),
				);
				continue;
			}
			clerkId = created.body.id;
		}
		if (user.clerkUserId === clerkId) {
			counts.unchanged++;
		} else {
			user.clerkUserId = clerkId;
			counts.relinked++;
		}
	}

	// Convex has no mutation that sets clerkUserId, so replace the table with the edited copy. Ids stay
	// the same. A user created on the local backend while this runs would be lost, so run it right after
	// the import, before anybody signs in.
	if (counts.relinked > 0) {
		const folder = mkdtempSync(join(tmpdir(), "resync-users-"));
		const file = join(folder, "users.json");
		writeFileSync(file, JSON.stringify(users));
		try {
			convex(["import", "--table", "users", "--replace", "--yes", "--format", "jsonArray", ...LOCAL, file]);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}
	console.log(JSON.stringify({ users: users.length, ...counts }));
}
// #endregion clerk

// #region polar
else if (step === "polar-relink") {
	const local = read_env(APP_ENV_FILE);
	require_polar_env(local);
	await check_polar_endpoint(local);
	for (const [name, expected] of Object.entries({
		POLAR_SERVER: "sandbox",
		POLAR_ORGANIZATION_TOKEN: local.POLAR_ORGANIZATION_TOKEN,
		POLAR_WEBHOOK_SECRET: local.POLAR_WEBHOOK_SECRET,
	})) {
		if (convex(["env", "get", name, ...LOCAL]).stdout.trim() !== expected) {
			throw new Error(`local backend ${name} differs; finish queue-check and live first`);
		}
	}

	const token = local.POLAR_ORGANIZATION_TOKEN;
	const component = ["--component", "polar"];
	const counts = { customersCreated: 0, customerLinksAdded: 0, catalogsSynced: 0, subscriptionsCreated: 0,
		subscriptionsReplayed: 0, snapshotsRefreshed: 0, tablesReplaced: 0 };
	async function list_polar(resource) {
		const items = [];
		for (let page = 1; ; page++) {
			const result = await polar_request(token, `${resource}/?organization_id=${POLAR_LOCAL_ORG}&limit=100&page=${page}`);
			items.push(...result.items);
			if (page >= result.pagination.max_page) return items;
		}
	}
	function rows(table, target = [], project = "p.page") {
		const all = [];
		let cursor = null;
		do {
			const body = `const p = await ctx.db.query(${JSON.stringify(table)}).paginate({numItems: 64, cursor: ${JSON.stringify(cursor)}});
				return {rows: ${project}, next: p.isDone ? null : p.continueCursor};`;
			const page = JSON.parse(convex([...RUN, ...target, "--inline-query", body]).stdout);
			all.push(...page.rows);
			cursor = page.next;
		} while (cursor !== null);
		return all;
	}
	// Run offline with exclusive access. Keep Convex ids for rows that survive an import.
	function replace_if_changed(table, before, after, target = []) {
		if (isDeepStrictEqual(before, after)) return;
		const dir = mkdtempSync(join(tmpdir(), "resync-polar-"));
		const file = join(dir, table + ".json");
		try {
			writeFileSync(file, JSON.stringify(after), { mode: 0o600 });
			convex(["import", ...target, ...LOCAL, "--table", table, "--replace", "--yes", "--format", "jsonArray", file]);
			counts.tablesReplaced++;
		} finally {
			rmSync(file, { force: true });
			rmdirSync(dir);
		}
	}
	const { productFromJSON } = require("@polar-sh/sdk/models/components/product.js");
	const { subscriptionFromJSON } = require("@polar-sh/sdk/models/components/subscription.js");
	const { convertToDatabaseProduct, convertToDatabaseSubscription } = await import("../vendor/polar/src/component/util.ts");
	const products = new Map();
	for (const raw of await list_polar("products")) {
		const parsed = productFromJSON(JSON.stringify(raw));
		if (!parsed.ok || raw.organization_id !== POLAR_LOCAL_ORG) throw new Error("invalid local Polar catalog");
		products.set(raw.id, JSON.parse(JSON.stringify(convertToDatabaseProduct(parsed.value))));
	}
	const free = [...products.values()].find((p) => p.name === "Free" && !p.isArchived);
	if (!free) throw new Error("local Free product missing");
	const users = rows("users", [], `await Promise.all(p.page.map(async (u) => {
		const a = u.clerkUserId && u.anagraphic ? await ctx.db.get(u.anagraphic) : null;
		return {id: u._id, eligible: Boolean(u.clerkUserId && u.deletedAt == null), email: a?.email ?? null, name: a?.displayName ?? ""};
	}))`);
	const customers = rows("customers", component);
	const subscriptions = rows("subscriptions", component);
	const snapshots = rows("billing_usage_snapshots");
	const mapped = new Set(customers.map((c) => c.userId));
	const states = new Map();
	async function customer_state(userId) {
		const state = await polar_request(token, `customers/external/${encodeURIComponent(userId)}/state`, { allowMissing: true });
		if (state && (state.organization_id !== POLAR_LOCAL_ORG || state.external_id !== userId ||
			state.deleted_at || state.active_subscriptions.length > 1)) throw new Error(`unexpected customer state for ${userId}`);
		return state;
	}
	for (const u of users) {
		if (!u.eligible && !mapped.has(u.id)) continue;
		// The sandbox needs a deliverable billing address for Clerk's sample accounts.
		if (u.eligible && u.email?.toLowerCase().endsWith("+clerk_test@example.com")) {
			const mailbox = /^([^+\s@]+)@([^\s@]+)$/.exec(local.POLAR_QA_BILLING_MAILBOX ?? "");
			if (!mailbox) throw new Error("set POLAR_QA_BILLING_MAILBOX in .env.self-hosted.local");
			u.email = `${mailbox[1]}+bs-qa-${u.id}@${mailbox[2]}`;
		}
		let state = await customer_state(u.id);
		if (!state && u.eligible) {
			if (!u.email) throw new Error(`missing email for ${u.id}`);
			await polar_request(token, "customers/", { body: { external_id: u.id, email: u.email } });
			counts.customersCreated++;
			state = await customer_state(u.id);
			if (!state) throw new Error(`created customer not visible for ${u.id}; retry later`);
		}
		if (state) states.set(u.id, state);
	}

	const localCustomerIds = new Set([...states.values()].map((s) => s.id));
	const desiredSubs = new Map();
	for (const raw of await list_polar("subscriptions")) {
		if (!localCustomerIds.has(raw.customer_id)) continue;
		const parsed = subscriptionFromJSON(JSON.stringify(raw));
		if (!parsed.ok || !products.has(raw.product_id)) throw new Error(`invalid local subscription ${raw.id}`);
		desiredSubs.set(raw.id, JSON.parse(JSON.stringify(convertToDatabaseSubscription(parsed.value))));
	}
	for (const state of states.values()) {
		const active = state.active_subscriptions[0];
		if (active && desiredSubs.get(active.id)?.customerId !== state.id) throw new Error("Polar subscription reads disagree; retry later");
	}
	const catalog = rows("products", component);
	const kept = catalog.filter((p) => products.has(p.id));
	replace_if_changed("products", catalog, kept, component);
	if (kept.length !== products.size || kept.some(({ _id, _creationTime, ...p }) => !isDeepStrictEqual(p, products.get(p.id)))) {
		convex([...RUN, "billing:sync_products", "{}"]);
		counts.catalogsSynced++;
	}
	const keptCustomers = customers.filter((c) => states.get(c.userId)?.id === c.id);
	replace_if_changed("customers", customers, keptCustomers, component);
	const linked = new Set(keptCustomers.map((c) => c.userId));
	for (const [userId, state] of states) {
		if (!linked.has(userId)) {
			convex([...RUN, ...component, "lib:insertCustomer", JSON.stringify({ userId, id: state.id })]);
			counts.customerLinksAdded++;
		}
	}
	const keptSubs = subscriptions.filter((s) => desiredSubs.has(s.id)).map(({ _id, _creationTime, id }) =>
		({ _id, _creationTime, ...desiredSubs.get(id) }));
	replace_if_changed("subscriptions", subscriptions, keptSubs, component);
	const cachedSubs = new Set(keptSubs.map((s) => s.id));
	for (const [id, subscription] of desiredSubs) {
		if (!cachedSubs.has(id)) {
			convex([...RUN, ...component, "lib:createSubscription", JSON.stringify({ subscription })]);
			counts.subscriptionsReplayed++;
		}
	}

	// Preserve anonymous credit. A signed-in user gets balances from the local Polar organization.
	const eligible = new Set(users.filter((u) => u.eligible).map((u) => u.id));
	const next = snapshots.filter((s) => eligible.has(s.userId) || s.polarCustomerId === null || states.get(s.userId)?.id === s.polarCustomerId)
		.map((s) => s.polarCustomerId === null && s.subscription?.id === null
			? { ...s, subscription: { ...s.subscription, productId: free.id } } : s);
	const byUser = new Map(next.map((s, i) => [s.userId, i]));
	const refresh = new Set();
	for (const userId of eligible) {
		const state = states.get(userId);
		const active = state.active_subscriptions[0];
		const sub = active ? {
			id: active.id, productId: active.product_id, currency: active.currency,
			currentPeriodStart: new Date(active.current_period_start).toISOString(),
			currentPeriodEnd: new Date(active.current_period_end).toISOString(),
		} : null;
		const index = byUser.get(userId);
		const old = next[index];
		if (old?.polarCustomerId === state.id && old.lastSyncedAt > 0 && isDeepStrictEqual(old.subscription, sub)) continue;
		// If Polar already received this month's grant, seed the period before replaying its state.
		// Otherwise the normal refresh grants it. A zero timestamp resumes an interrupted replay.
		let granted = false;
		if (sub) {
			const query = new URLSearchParams({ organization_id: POLAR_LOCAL_ORG, external_customer_id: userId,
				name: "press_usage_event", source: "user", "metadata[name]": "monthly_credit",
				"metadata[subscriptionId]": sub.id, "metadata[periodStart]": sub.currentPeriodStart, limit: "1" });
			const events = await polar_request(token, "events/?" + query);
			const event = events.items[0];
			if (event && (event.metadata?.name !== "monthly_credit" || event.metadata?.subscriptionId !== sub.id ||
				event.metadata?.periodStart !== sub.currentPeriodStart || event.external_customer_id !== userId)) {
				throw new Error("Polar returned a different credit event");
			}
			granted = Boolean(event);
		}
		const seed = { ...old, userId, polarCustomerId: state.id, subscription: granted ? sub : null, meter: null, lastSyncedAt: 0 };
		if (index === undefined) next.push(seed);
		else next[index] = seed;
		refresh.add(userId);
	}
	replace_if_changed("billing_usage_snapshots", snapshots, next);
	for (const u of users.filter((u) => u.eligible)) {
		let state = states.get(u.id);
		if (!state.active_subscriptions.length) {
			if ([...desiredSubs.values()].some((s) => s.customerId === state.id && !s.endedAt)) {
				throw new Error(`unsettled subscription for ${u.id}; check Polar before creating Free`);
			}
			convex([...RUN, "billing:bootstrap_free_subscription", JSON.stringify({ userId: u.id, email: u.email ?? "", name: u.name })]);
			counts.subscriptionsCreated++;
			state = await customer_state(u.id);
			if (!state?.active_subscriptions.length) throw new Error(`Free subscription not visible for ${u.id}; retry later`);
			// Bootstrap can read Polar before the new subscription becomes visible.
			refresh.add(u.id);
		}
		if (refresh.has(u.id)) {
			convex([...RUN, "billing:refresh_from_polar_customer_state", JSON.stringify({ userId: u.id })]);
			counts.snapshotsRefreshed++;
		}
		const { snap } = local_query(`return { snap: await ctx.db.query("billing_usage_snapshots").withIndex("by_user", q => q.eq("userId", ${JSON.stringify(u.id)})).unique() };`);
		if (snap?.polarCustomerId !== state.id || snap.subscription?.id !== state.active_subscriptions[0].id ||
			snap.subscription.productId !== state.active_subscriptions[0].product_id || !snap.lastSyncedAt) throw new Error(`billing snapshot mismatch for ${u.id}`);
	}
	console.log(JSON.stringify({ users: eligible.size, ...counts }));
}
// #endregion polar

// #region plugins
else if (step === "registrations") {
	for (const [index, [name, plugin]] of Object.entries(PLUGINS).entries()) {
		if (index > 0) await sleep(RATE_WAIT_MS);
		const info =
			local_query(`const reg = await ctx.db.query("plugins_service_registrations").withIndex("by_pluginName", (q) => q.eq("pluginName", ${JSON.stringify(name)})).first();
			const latest = await ctx.db.query("plugins_versions").withIndex("by_isLatest_name", (q) => q.eq("isLatest", true).eq("name", ${JSON.stringify(name)})).first();
			const repo = latest ? await ctx.db.query("plugins_publisher_repositories").withIndex("by_repositoryUrl", (q) => q.eq("repositoryUrl", latest.sourceRepositoryUrl)).first() : null;
			const user = repo ? await ctx.db.get(repo.ownerUserId) : null;
			const a = user?.anagraphic ? await ctx.db.get(user.anagraphic) : null;
			return { scopes: reg?.scopes ?? null, owner: repo?.ownerUserId ?? null, email: a?.email ?? null };`);
		if (!info.scopes || !info.owner || !info.email) throw new Error(`${name}: missing registration, owner or email`);

		// The new exchange secret is shown only once. Keep it in memory and write it straight to the file.
		const result = local_call(identity_for(info.owner, info.email), "plugins:set_plugin_service_registration", {
			pluginName: name,
			scopes: info.scopes,
		});
		if (!result._yay?.exchangeSecret?.startsWith("pse_"))
			throw new Error(`${name}: rotate refused: ${JSON.stringify(result._nay)}`);
		const file = name === "council" ? APP_ENV_FILE : join(plugin.repo, ".env.self-hosted.local");
		set_env_line(
			file,
			plugin.secretName,
			result._yay.exchangeSecret,
			`# Exchange secret of the ${name} service registration on the LOCAL backend. Rotate: resync.mjs registrations.`,
		);
		console.log(JSON.stringify({ plugin: name, wrote: plugin.secretName, file }));
	}
} else if (step === "plugin-backends") {
	const backends = [["chitchat", 3220], ["gmail", 3230]].filter(([name]) => PLUGINS[name]);
	const chitchatZip = path_option("--chitchat-zip");
	if (COPIES_ANOTHER_PC !== Boolean(chitchatZip && existsSync(chitchatZip))) {
		throw new Error("pass --chitchat-zip <file> exactly when the data comes from another PC");
	}
	for (const [name, port] of backends) {
		const env = read_env(join(PLUGINS[name].repo, ".env.self-hosted.local"));
		check_local_target(env, port);
		// Without these two names, the compose file uses the first PC's public URLs.
		if (COPIES_ANOTHER_PC && (env.CHITCHAT_SITE_URL !== PLUGINS.chitchat.localOrigin || !env.CHITCHAT_API_URL)) {
			throw new Error(`set CHITCHAT_SITE_URL to ${PLUGINS.chitchat.localOrigin} and CHITCHAT_API_URL in the Chitchat env file`);
		}
		if (name === "gmail" && Boolean(env.GMAIL_PUSH_TOPIC) !== Boolean(env.GMAIL_PUSH_TOKEN)) {
			throw new Error("set both local Gmail push values or neither before resetting the plugins");
		}
	}
	const endpoint = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8" });
	if (process.env.DOCKER_HOST || endpoint.status !== 0 || !/^(?:npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/.test(endpoint.stdout.trim())) {
		throw new Error("plugin backups require a local Docker socket");
	}
	// The local plugin backends start empty after every re-sync: their stored grants and data belong to
	// the local data that the import just replaced.
	for (const [name] of backends) {
		const { repo, secretName } = PLUGINS[name];
		const env = read_env(join(repo, ".env.self-hosted.local"));
		const compose = ["compose", "-f", "self-hosted/docker-compose.yml", "--env-file", ".env.self-hosted.local"];
		const docker = (args) => {
			const r = spawnSync("docker", args, { cwd: repo, encoding: "utf8" });
			if (r.status !== 0) throw new Error(`${name}: docker ${args[0]} failed (exit ${r.status})`);
			return r.stdout.trim();
		};
		const volume = `bonobo-${name}-convex-data`;
		const config = JSON.parse(docker([...compose, "config", "--format", "json"]));
		if (config.volumes.data.name !== volume || !config.services.backend.volumes.some(
			(v) => v.type === "volume" && v.source === "data" && v.target === "/convex/data",
		)) throw new Error(`${name}: unexpected data mount`);
		const container = docker([...compose, "ps", "-a", "-q", "backend"]);
		if (container) {
			const mounts = JSON.parse(docker(["inspect", "--format", "{{json .Mounts}}", container]));
			if (!mounts.some((m) => m.Type === "volume" && m.Name === volume && m.Destination === "/convex/data")) {
				throw new Error(`${name}: the backend uses another data volume; check the recovery override`);
			}
		}
		docker([...compose, "stop"]);
		if (docker(["volume", "ls", "--format", "{{.Name}}"]).split(/\r?\n/).includes(volume)) {
			if (docker(["ps", "-q", "--filter", `volume=${volume}`])) throw new Error(`${name}: volume is still in use`);
			const backup = `${volume}-backup-${randomUUID()}`;
			docker(["volume", "create", backup]);
			docker(["run", "--rm", "--network", "none", "-v", `${volume}:/source:ro`, "-v", `${backup}:/backup`,
				"alpine:3", "sh", "-ec", "cp -a /source/. /backup/ && diff -qr /source /backup"]);
			console.log(JSON.stringify({ plugin: name, verifiedBackup: backup }));
			docker([...compose, "down"]);
			docker(["volume", "rm", volume]);
		}
		docker([...compose, "up", "-d", "--wait", "backend"]);
		const values = { PRESS_HTTP_URL: LOCAL_SITE, [secretName]: env[secretName] };
		if (name === "chitchat") {
			values.CHITCHAT_GRANT_ENCRYPTION_KEY = env.CHITCHAT_GRANT_ENCRYPTION_KEY;
		} else {
			values.GMAIL_PLUGIN_ENCRYPTION_KEY = env.GMAIL_PLUGIN_ENCRYPTION_KEY;
			if (env.GMAIL_PUSH_TOPIC) {
				values.GMAIL_PUSH_TOPIC = env.GMAIL_PUSH_TOPIC;
				values.GMAIL_PUSH_TOKEN = env.GMAIL_PUSH_TOKEN;
			}
			// Share the OAuth client and limits. The second subscription uses the local push token.
			const cloudEnv = dotenv.parse(convex(["env", "list", "--include-values"], { cwd: repo, cloud: true }).stdout);
			for (const n of [
				"GMAIL_OAUTH_CLIENT_ID",
				"GMAIL_OAUTH_CLIENT_SECRET",
				"GMAIL_MAX_CONNECTED_ACCOUNTS",
				"GMAIL_BACKFILL_MAX_DAYS",
			]) {
				values[n] = cloudEnv[n];
			}
		}
		const empty = Object.entries(values)
			.filter(([, v]) => !v)
			.map(([k]) => k);
		if (empty.length) throw new Error(`${name}: missing ${empty.join(", ")}`);
		// Set the env before the push: the empty volume has none, and the plugin modules read it when
		// Convex loads them during the push.
		const envNames = set_backend_env(values, repo);
		convex(["deploy", ...LOCAL, "--typecheck", "disable", "--codegen", "disable", "-y"], { cwd: repo });
		// The Files connections are locked with the other PC's grant key, so leave them out. A member
		// connects Files again on the Chitchat page.
		if (name === "chitchat" && chitchatZip) {
			await with_folder(chitchatZip, (dir) => {
				const filtered = join(dir, "import.zip");
				tar("-a", "-cf", filtered, "--exclude", "host_grants", `@${chitchatZip}`);
				import_zip(filtered, repo);
			});
		}
		docker([...compose, "up", "-d", "--wait", "tunnel"]);
		console.log(JSON.stringify({ plugin: name, emptied: true, imported: name === "chitchat" && Boolean(chitchatZip), envNames }));
	}
} else if (step === "council") {
	if (!PLUGINS.council) throw new Error(`${PC.label} has no Council Worker`);
	const secret = read_env(APP_ENV_FILE).COUNCIL_SERVICE_EXCHANGE_SECRET;
	if (!secret) throw new Error("run the registrations step first");
	// The secret goes through stdin. `vp` is a shell shim on Windows, so run one command string.
	const r = spawnSync("vp env exec pnpm exec wrangler secret put COUNCIL_SERVICE_EXCHANGE_SECRET --env " + PC.wranglerEnv, {
		cwd: join(ROOT, "packages/council"),
		input: secret,
		encoding: "utf8",
		shell: true,
	});
	if (r.status !== 0) throw new Error(`wrangler secret put failed: ${r.stderr.slice(-400)}`);
	console.log(JSON.stringify({ worker: "bonobo-council-local", secret: "COUNCIL_SERVICE_EXCHANGE_SECRET" }));
} else if (step === "plugin-versions") {
	// The cloud may still have versions that only know the cloud host. Those pages would send their
	// token to the cloud plugin backends. So publish the plugin repo's HEAD here when the latest version
	// does not list the local origin, then move every installation to the latest version.
	for (const [name, plugin] of Object.entries(PLUGINS)) {
		const latest =
			local_query(`const v = await ctx.db.query("plugins_versions").withIndex("by_isLatest_name", (q) => q.eq("isLatest", true).eq("name", ${JSON.stringify(name)})).first();
			const repo = v ? await ctx.db.query("plugins_publisher_repositories").withIndex("by_repositoryUrl", (q) => q.eq("repositoryUrl", v.sourceRepositoryUrl)).first() : null;
			const user = repo ? await ctx.db.get(repo.ownerUserId) : null;
			const a = user?.anagraphic ? await ctx.db.get(user.anagraphic) : null;
			return { version: v?.version, origins: v?.uiOutboundOrigins ?? [], repositoryId: repo?._id ?? null, owner: repo?.ownerUserId ?? null, email: a?.email ?? null };`);
		if (latest.origins.includes(plugin.localOrigin)) {
			console.log(JSON.stringify({ plugin: name, version: latest.version, publish: "not needed" }));
			continue;
		}

		// Check HEAD against GitHub itself, not only against the app's own read of it.
		const remoteSha = spawnSync("git", ["-C", plugin.repo, "ls-remote", "origin", "refs/heads/main"], {
			encoding: "utf8",
		}).stdout.split(/\s/)[0];
		const identity = identity_for(latest.owner, latest.email);
		const head = local_call(identity, "plugins:get_publish_candidate_head", { repositoryId: latest.repositoryId });
		if (!remoteSha || head._yay?.sourceCommitSha !== remoteSha)
			throw new Error(`${name}: HEAD mismatch ${JSON.stringify(head)} ${remoteSha}`);
		await sleep(RATE_WAIT_MS);
		const published = local_call(identity, "plugins:publish_version", {
			repositoryId: latest.repositoryId,
			expectedSourceCommitSha: remoteSha,
		});
		if (published._nay) throw new Error(`${name}: publish refused: ${JSON.stringify(published._nay)}`);
		console.log(JSON.stringify({ plugin: name, published: published._yay }));
		await sleep(RATE_WAIT_MS);
	}

	const installs = local_query(`const out = [];
		for (const name of ${JSON.stringify(Object.keys(PLUGINS))}) {
			const latest = await ctx.db.query("plugins_versions").withIndex("by_isLatest_name", (q) => q.eq("isLatest", true).eq("name", name)).first();
			if (!latest || latest.sourceStatus !== "ready") continue;
			for (const i of await ctx.db.query("plugins_workspace_installations").collect()) {
				const v = await ctx.db.get(i.pluginVersionId);
				if (v?.name !== name || i.pluginVersionId === latest._id) continue;
				const m = await ctx.db.query("organizations_workspaces_users").withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", i.workspaceId).eq("userId", i.updatedBy).eq("active", true)).first();
				const org = await ctx.db.get(i.organizationId);
				const emailOf = async (id) => { const u = await ctx.db.get(id); const a = u?.anagraphic ? await ctx.db.get(u.anagraphic) : null; return a?.email ?? null; };
				out.push({
					name, installationId: i._id, from: v.version, to: latest.version,
					manager: { userId: i.updatedBy, email: await emailOf(i.updatedBy) },
					owner: { userId: org.ownerUserId, email: await emailOf(org.ownerUserId) },
					organizationId: i.organizationId,
					args: {
						membershipId: m?._id ?? null,
						pluginVersionId: latest._id,
						acceptedCapabilities: latest.capabilities,
						acceptedOutboundOrigins: latest.outboundOrigins,
						acceptedUiOutboundOrigins: latest.uiOutboundOrigins,
						acceptedMcpServersFingerprint: latest.mcpServersFingerprint,
						acceptedSkillNames: latest.skills.map((s) => s.name),
					},
				});
			}
		}
		return out;`);
	for (const item of installs) {
		if (!item.args.membershipId || !item.manager.email) {
			console.log(
				JSON.stringify({ installationId: item.installationId, skipped: "the last manager is not an active member" }),
			);
			continue;
		}
		await sleep(RATE_WAIT_MS);
		let result = local_call(
			identity_for(item.manager.userId, item.manager.email),
			"plugins:install_version",
			item.args,
		);

		// A custom organization must allow a version that reaches more origins. Allow it as the owner,
		// the same step the owner does on the organization's plugin policy page.
		if (result._nay?.message === "This version needs approval from your organization owner") {
			const allowed = local_call(
				identity_for(item.owner.userId, item.owner.email),
				"organizations_integration_policy:update_policy",
				{
					organizationId: item.organizationId,
					change: { kind: "allow_plugin", pluginVersionId: item.args.pluginVersionId },
				},
			);
			if (allowed._nay) throw new Error(`${item.name}: allow refused: ${JSON.stringify(allowed._nay)}`);
			await sleep(RATE_WAIT_MS);
			result = local_call(identity_for(item.manager.userId, item.manager.email), "plugins:install_version", item.args);
		}
		console.log(
			JSON.stringify({ plugin: item.name, installationId: item.installationId, from: item.from, to: item.to, result }),
		);
	}
}
// #endregion plugins

// #region r2
else if (step === "files") {
	if (!COPIES_ANOTHER_PC) throw new Error("this PC copies its files with the r2 step");
	const {
		S3Client,
		CopyObjectCommand,
		HeadObjectCommand,
		CreateMultipartUploadCommand,
		UploadPartCopyCommand,
		CompleteMultipartUploadCommand,
		AbortMultipartUploadCommand,
	} = require("@aws-sdk/client-s3");
	const SOURCE = SOURCE_FILES_BUCKET;
	const DEST = PC.filesBucket;
	const baseEnvFile = path_option("--base-env");
	const env = read_env(APP_ENV_FILE);
	if (!baseEnvFile || !env.R2_COPY_ACCESS_KEY_ID || !env.R2_COPY_SECRET_ACCESS_KEY) {
		throw new Error(`pass --base-env, and add the R2_COPY_* key that reads ${SOURCE} and writes ${DEST}`);
	}
	const client = new S3Client({
		region: "auto",
		endpoint: read_env(baseEnvFile).R2_ENDPOINT,
		credentials: { accessKeyId: env.R2_COPY_ACCESS_KEY_ID, secretAccessKey: env.R2_COPY_SECRET_ACCESS_KEY },
	});

	// This upload does not exist, so nothing changes. R2 answers 403 only when the key cannot write there.
	const status = await client.send(new AbortMultipartUploadCommand({ Bucket: SOURCE, Key: "write-check", UploadId: "none" })).then(
		() => 200,
		(error) => error.$metadata?.httpStatusCode,
	);
	if (status !== 403) throw new Error(`the copy key must not write ${SOURCE} (HTTP ${status}, expected 403)`);

	const head = (bucket, key, partNumber) =>
		client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, PartNumber: partNumber }));
	const meta_of = (o) => ({
		ContentType: o.ContentType,
		ContentDisposition: o.ContentDisposition,
		ContentEncoding: o.ContentEncoding,
		ContentLanguage: o.ContentLanguage,
		CacheControl: o.CacheControl,
		Metadata: o.Metadata,
	});

	// R2 copies inside Cloudflare, so no file passes through this PC.
	const copy_one = async (key, { size, etag }) => {
		const CopySource = `${SOURCE}/${key.split("/").map(encodeURIComponent).join("/")}`;
		if (!etag.includes("-")) {
			await client.send(new CopyObjectCommand({ Bucket: DEST, Key: key, CopySource }));
			return;
		}
		// The ETag of an object uploaded in parts depends on the part size. Copy with the same size to keep it.
		const partSize = (await head(SOURCE, key, 1)).ContentLength;
		const { UploadId } = await client.send(
			new CreateMultipartUploadCommand({ Bucket: DEST, Key: key, ...meta_of(await head(SOURCE, key)) }),
		);
		try {
			const Parts = [];
			for (let start = 0, PartNumber = 1; start < size; start += partSize, PartNumber++) {
				const part = await client.send(
					new UploadPartCopyCommand({
						Bucket: DEST,
						Key: key,
						UploadId,
						PartNumber,
						CopySource,
						CopySourceRange: `bytes=${start}-${Math.min(start + partSize, size) - 1}`,
					}),
				);
				Parts.push({ PartNumber, ETag: part.CopyPartResult.ETag });
			}
			await client.send(new CompleteMultipartUploadCommand({ Bucket: DEST, Key: key, UploadId, MultipartUpload: { Parts } }));
		} catch (error) {
			await client.send(new AbortMultipartUploadCommand({ Bucket: DEST, Key: key, UploadId }));
			throw error;
		}
	};
	const each = async (items, work) => {
		let [next, failed] = [0, 0];
		const worker = async () => {
			while (next < items.length) {
				const [key, o] = items[next++];
				try {
					await work(key, o);
				} catch (error) {
					failed++;
					console.log(JSON.stringify({ key, error: String(error?.name || error) }));
				}
			}
		};
		await Promise.all(Array.from({ length: 16 }, worker));
		return failed;
	};

	// Start again at any time: only new and changed objects are copied. Never delete the extra objects here.
	// After `live`, they can be this PC's own new files.
	const source = await list_objects(client, SOURCE);
	const before = await list_objects(client, DEST);
	const same = (a, b) => a?.etag === b.etag && a.size === b.size;
	const todo = [...source].filter(([key, o]) => !same(before.get(key), o));
	console.log(JSON.stringify({ source: source.size, toCopy: todo.length }));
	const failed = await each(todo, copy_one);

	const after = await list_objects(client, DEST);
	const different = [...source].filter(([key, o]) => !same(after.get(key), o));
	for (const [key] of different.slice(0, 50)) console.log(JSON.stringify({ different: key }));
	// A list has no content type. Check it on every object with parts and on 200 others.
	const parts = [...source].filter(([, o]) => o.etag.includes("-"));
	const others = [...source].filter(([, o]) => !o.etag.includes("-"));
	const sample = [...parts, ...others.filter((_, index) => index % Math.ceil(others.length / 200) === 0)];
	const wrongType = await each(sample, async (key) => {
		const [a, b] = await Promise.all([head(SOURCE, key), head(DEST, key)]);
		if (!isDeepStrictEqual(meta_of(a), meta_of(b))) throw new Error("content type or metadata differs");
	});
	const extra = [...after.keys()].filter((key) => !source.has(key)).length;
	console.log(JSON.stringify({ failed, different: different.length, typesChecked: sample.length, wrongType, extra }));
	if (failed || different.length || wrongType) process.exitCode = 1;
} else if (step === "r2") {
	const {
		S3Client,
		ListObjectsV2Command,
		GetObjectCommand,
		HeadObjectCommand,
		PutObjectCommand,
		CreateMultipartUploadCommand,
		UploadPartCommand,
		CompleteMultipartUploadCommand,
		AbortMultipartUploadCommand,
	} = require("@aws-sdk/client-s3");
	const SOURCE = CLOUD_FILES_BUCKET;
	const DEST = PC.filesBucket;
	const env = read_env(APP_ENV_FILE);
	if (!env.R2_COPY_SOURCE_ACCESS_KEY_ID || !env.R2_COPY_SOURCE_SECRET_ACCESS_KEY) {
		throw new Error(`add a read-only R2_COPY_SOURCE_* token for ${SOURCE} first (see README)`);
	}
	const endpoint = convex(["env", "get", "R2_ENDPOINT", ...LOCAL]).stdout.trim();

	// The source token can only read, so the real bucket is never written.
	const source = new S3Client({
		region: "auto",
		endpoint,
		credentials: {
			accessKeyId: env.R2_COPY_SOURCE_ACCESS_KEY_ID,
			secretAccessKey: env.R2_COPY_SOURCE_SECRET_ACCESS_KEY,
		},
	});
	const dest = new S3Client({
		region: "auto",
		endpoint,
		credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
	});

	const strip = (etag) => (etag || "").replaceAll('"', "");
	const md5 = (buf) => createHash("md5").update(buf).digest();
	const multipart_etag = (buf, partSize) => {
		const parts = [];
		for (let i = 0; i < buf.length; i += partSize) parts.push(md5(buf.subarray(i, i + partSize)));
		return `${createHash("md5").update(Buffer.concat(parts)).digest("hex")}-${parts.length}`;
	};

	// An object uploaded in parts has the ETag "<md5 of the part md5s>-<part count>". To keep it, upload
	// again with the same part size. The size is not stored, so try the common ones and even splits.
	const find_part_size = (buf, etag) => {
		const count = Number(etag.split("-")[1]);
		const MiB = 1024 * 1024;
		const candidates = new Set([5, 8, 10, 16, 20, 25, 32, 50, 64, 100].map((m) => m * MiB));
		if (count > 1) {
			const base = Math.ceil(buf.length / count);
			for (let d = -16; d <= 16; d++) candidates.add(base + d);
			for (const unit of [1024, 64 * 1024, MiB]) candidates.add(Math.ceil(base / unit) * unit);
		}
		for (const size of candidates) {
			if (size > 0 && Math.ceil(buf.length / size) === count && multipart_etag(buf, size) === etag) return size;
		}
		return null;
	};

	const list = async (client, bucket) => {
		const out = new Map();
		let token;
		do {
			const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
			for (const o of page.Contents || []) out.set(o.Key, { size: o.Size, etag: strip(o.ETag) });
			token = page.IsTruncated ? page.NextContinuationToken : undefined;
		} while (token);
		return out;
	};

	const copy_one = async (key, etag) => {
		const got = await source.send(new GetObjectCommand({ Bucket: SOURCE, Key: key }));
		const buf = Buffer.from(await got.Body.transformToByteArray());
		const meta = {
			ContentType: got.ContentType,
			ContentDisposition: got.ContentDisposition,
			ContentEncoding: got.ContentEncoding,
			ContentLanguage: got.ContentLanguage,
			CacheControl: got.CacheControl,
			Metadata: got.Metadata,
		};
		const partSize = etag.includes("-") ? find_part_size(buf, etag) : null;
		if (partSize === null) {
			await dest.send(new PutObjectCommand({ Bucket: DEST, Key: key, Body: buf, ...meta }));
		} else {
			const { UploadId } = await dest.send(new CreateMultipartUploadCommand({ Bucket: DEST, Key: key, ...meta }));
			try {
				const parts = [];
				for (let i = 0, n = 1; i < buf.length; i += partSize, n++) {
					const part = await dest.send(
						new UploadPartCommand({
							Bucket: DEST,
							Key: key,
							UploadId,
							PartNumber: n,
							Body: buf.subarray(i, i + partSize),
						}),
					);
					parts.push({ PartNumber: n, ETag: part.ETag });
				}
				await dest.send(
					new CompleteMultipartUploadCommand({ Bucket: DEST, Key: key, UploadId, MultipartUpload: { Parts: parts } }),
				);
			} catch (error) {
				await dest.send(new AbortMultipartUploadCommand({ Bucket: DEST, Key: key, UploadId }));
				throw error;
			}
		}
		const head = await dest.send(new HeadObjectCommand({ Bucket: DEST, Key: key }));
		return strip(head.ETag) === etag;
	};

	// Copy only objects that are new or changed since the last copy. Objects deleted from the cloud
	// bucket stay in the local bucket; the imported data no longer points at them.
	const sourceObjects = await list(source, SOURCE);
	const destObjects = await list(dest, DEST);
	const todo = [...sourceObjects].filter(([key, o]) => destObjects.get(key)?.etag !== o.etag);
	const counts = { source: sourceObjects.size, toCopy: todo.length, copied: 0, etagChanged: 0, failed: 0 };
	let next = 0;
	const worker = async () => {
		while (next < todo.length) {
			const [key, o] = todo[next++];
			try {
				counts.copied++;
				if (!(await copy_one(key, o.etag))) counts.etagChanged++;
			} catch (error) {
				counts.copied--;
				counts.failed++;
				console.log(JSON.stringify({ key, error: String(error?.name || error) }));
			}
		}
	};
	await Promise.all(Array.from({ length: 8 }, worker));
	console.log(JSON.stringify(counts));
}
// #endregion r2
else {
	throw new Error(
		`unknown step ${step}. Steps: export fence files pause import compare resume queue-check t3code-off live clerk-relink polar-relink registrations plugin-backends council plugin-versions r2`,
	);
}
