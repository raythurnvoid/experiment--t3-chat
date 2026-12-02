// Replace the self-hosted backend's data with a fresh copy of the cloud deployment, then reconnect
// everything that must stay local: env, Clerk ids, plugin registrations, plugin backends, Council,
// plugin versions and the files bucket. Runbook: ./README.md ("Re-sync from the cloud").
//
// Usage (from packages/app): vp env exec node convex-self-hosted/resync.mjs <step> [--zip <path>]
// Run the steps in this order. Each step prints names, ids and counts only, never a secret value.
//
//   export          Export the cloud deployment to --zip (read-only on the cloud, costs money).
//   fence           Local env = cloud env with local overrides, and outside credentials replaced,
//                   so imported queued work cannot reach shared services before the queue check.
//   import          Replace all local data with --zip.
//   queue-check     Print the queued work the import brought. Read it before `live`.
//   live            Local env with real values.
//   clerk-relink    Point users.clerkUserId at the local Clerk instance (creates missing users there).
//   registrations   Rotate the chitchat, gmail and council service registrations and save the secrets.
//   plugin-backends Empty the local Chitchat and Gmail backends, deploy them, and set their env.
//   council         Give the local Council Worker the new exchange secret.
//   plugin-versions Publish plugin versions that know the local host, and move installs to them.
//   r2              Copy new objects from the cloud files bucket (needs R2_COPY_SOURCE_* keys).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(APP, "../..");
const APP_ENV_FILE = join(APP, ".env.self-hosted.local");
const require = createRequire(join(APP, "package.json"));
// dotenv comes with the Convex CLI. Use it, so values parse exactly as the CLI parses them.
const dotenv = createRequire(require.resolve("convex/package.json"))("dotenv");

const LOCAL_SITE = "https://dev-site.bonobo-senate.com";
const PLUGINS = {
	chitchat: {
		repo: join(ROOT, "plugins/bonobo-plugin-chitchat"),
		secretName: "PRESS_CHITCHAT_SERVICE_SECRET",
		localOrigin: "https://dev-chitchat-site.bonobo-senate.com",
	},
	gmail: {
		repo: join(ROOT, "plugins/bonobo-plugin-gmail"),
		secretName: "PRESS_GMAIL_SERVICE_SECRET",
		localOrigin: "https://dev-gmail-site.bonobo-senate.com",
	},
	council: {
		repo: join(ROOT, "plugins/bonobo-plugin-council"),
		secretName: "COUNCIL_SERVICE_EXCHANGE_SECRET",
		localOrigin: "https://council-dev.bonobo-senate.com",
	},
};

const [step, ...rest] = process.argv.slice(2);
const zipIndex = rest.indexOf("--zip");
const zip = zipIndex >= 0 ? resolve(rest[zipIndex + 1]) : null;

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
		throw new Error(`convex ${args[0]} failed: ${(r.stderr || "").replace(/=\S+/g, "=<hidden>").slice(0, 600)}`);
	}
	return r;
}

const LOCAL = ["--env-file", ".env.self-hosted.local"];
const RUN = ["run", "--typecheck", "disable", "--codegen", "disable", ...LOCAL];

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The plugins_manage rate limit holds 2 calls and adds one every 10 s, per user.
const RATE_WAIT_MS = 12_000;
// #endregion helpers

// Every step writes to the local backend, so refuse unless the env file points at this PC.
if (!/^http:\/\/127\.0\.0\.1:3210\/?$/.test(read_env(APP_ENV_FILE).CONVEX_SELF_HOSTED_URL ?? "")) {
	throw new Error("CONVEX_SELF_HOSTED_URL in .env.self-hosted.local is not the local backend");
}

// #region export and import
if (step === "export") {
	if (!zip || existsSync(zip)) throw new Error("pass --zip <new file path>");
	convex(["export", "--path", zip], { cloud: true });
	const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
	writeFileSync(`${zip}.sha256`, `${sha}\n`);
	console.log(JSON.stringify({ zip, sha256: sha }));
} else if (step === "import") {
	if (!zip || !existsSync(zip)) throw new Error("pass --zip <export file>");
	convex(["import", "--replace-all", "--yes", ...LOCAL, zip]);
	console.log(JSON.stringify({ imported: zip }));
} else if (step === "queue-check") {
	// Small, bounded counts. Anything above zero needs a look before `live`.
	const count = "async (t) => (await ctx.db.query(t).take(2000)).length";
	console.log(
		JSON.stringify(
			local_query(`const count = ${count}; const now = Date.now();
			const runs = {}; for (const r of await ctx.db.query("ai_chat_runs").take(5000)) runs[r.status] = (runs[r.status] || 0) + 1;
			return {
				dataDeletionDue: (await ctx.db.query("data_deletion_requests").take(500)).filter((d) => d.eligibleAt <= now).length,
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
}
// #endregion export and import

// #region env
else if (step === "fence" || step === "live") {
	const local = read_env(APP_ENV_FILE);
	const cloudEnv = dotenv.parse(convex(["env", "list", "--include-values"], { cloud: true }).stdout);
	if (Object.keys(cloudEnv).length < 20) throw new Error("too few cloud env names");

	const need = (name) => {
		if (!local[name]) throw new Error(`missing ${name} in .env.self-hosted.local`);
		return local[name];
	};
	const out = { ...cloudEnv };
	// Liveblocks is no longer used. The previous cursor secret belongs to the cloud only.
	for (const name of Object.keys(out)) {
		if (name.startsWith("LIVEBLOCKS_") || name === "LIST_CURSOR_SECRET_PREVIOUS") delete out[name];
	}
	Object.assign(out, {
		VITE_CONVEX_HTTP_URL: LOCAL_SITE,
		APP_BASE_URL: "http://localhost:5173",
		R2_BUCKET_FILES: "bonobo-senate-local-files",
		R2_ACCESS_KEY_ID: need("R2_ACCESS_KEY_ID"),
		R2_SECRET_ACCESS_KEY: need("R2_SECRET_ACCESS_KEY"),
		LIST_CURSOR_SECRET: need("LIST_CURSOR_SECRET"),
		CLOUDFLARE_EVENTS_SECRET: need("CLOUDFLARE_EVENTS_SECRET"),
		PLUGIN_RUNNER_URL: "https://bonobo-senate-local-plugin-runner.ray-thurne-void.workers.dev",
		PLUGIN_RUNNER_SECRET: need("PLUGIN_RUNNER_SECRET"),
		PLUGIN_RUNNER_HOST_SECRET: need("PLUGIN_RUNNER_HOST_SECRET"),
		CLOUDFLARE_MEDIA_TRANSFORMER_URL: "https://bonobo-senate-local-r2-media-transformer.ray-thurne-void.workers.dev",
		CLOUDFLARE_MEDIA_TRANSFORMER_SECRET: need("LOCAL_MEDIA_TRANSFORMER_SECRET"),
		// Own Clerk instance, so a local account delete never deletes a cloud user.
		CLERK_SECRET_KEY: need("CLERK_SECRET_KEY"),
		CLERK_FRONTEND_API_URL: need("CLERK_FRONTEND_API_URL"),
		POLAR_WEBHOOK_SECRET: need("POLAR_WEBHOOK_SECRET"),
		// Never let the local host call the cloud plugin backends. Imported data still names them (for
		// example Chitchat's access notice URL), and every outside request checks this list first.
		MCP_DENIED_HOSTS: [
			cloudEnv.MCP_DENIED_HOSTS,
			"exuberant-hippopotamus-790.convex.site,exuberant-hippopotamus-790.convex.cloud,kindhearted-mallard-511.convex.site,council.bonobo-senate.com,bonobo-council-service.ray-thurne-void.workers.dev",
		]
			.filter(Boolean)
			.join(","),
	});
	if (out.CLERK_SECRET_KEY === cloudEnv.CLERK_SECRET_KEY) throw new Error("local Clerk key equals the cloud one");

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
				out[name] = "fenced-until-queue-check";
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
	// The local plugin backends start empty after every re-sync: their stored grants and data belong to
	// the local data that the import just replaced.
	for (const name of ["chitchat", "gmail"]) {
		const { repo, secretName } = PLUGINS[name];
		const env = read_env(join(repo, ".env.self-hosted.local"));
		const compose = ["compose", "-f", "self-hosted/docker-compose.yml", "--env-file", ".env.self-hosted.local"];
		for (const args of [
			[...compose, "down", "-v"],
			[...compose, "up", "-d", "--wait"],
		]) {
			const r = spawnSync("docker", args, { cwd: repo, encoding: "utf8" });
			if (r.status !== 0) throw new Error(`${name}: docker ${args.at(-1)} failed: ${r.stderr.slice(-400)}`);
		}
		const values = { PRESS_HTTP_URL: LOCAL_SITE, [secretName]: env[secretName] };
		if (name === "chitchat") {
			values.CHITCHAT_GRANT_ENCRYPTION_KEY = env.CHITCHAT_GRANT_ENCRYPTION_KEY;
		} else {
			values.GMAIL_PLUGIN_ENCRYPTION_KEY = env.GMAIL_PLUGIN_ENCRYPTION_KEY;
			// Share the cloud Google OAuth client and limits. Leave push off: the cloud Pub/Sub topic would
			// send local mailbox events to the cloud backend.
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
		console.log(JSON.stringify({ plugin: name, emptied: true, envNames }));
	}
} else if (step === "council") {
	const secret = read_env(APP_ENV_FILE).COUNCIL_SERVICE_EXCHANGE_SECRET;
	if (!secret) throw new Error("run the registrations step first");
	// The secret goes through stdin. `vp` is a shell shim on Windows, so run one command string.
	const r = spawnSync("vp env exec pnpm exec wrangler secret put COUNCIL_SERVICE_EXCHANGE_SECRET --env local", {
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
else if (step === "r2") {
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
	const SOURCE = "bonobo-senate-press-files";
	const DEST = "bonobo-senate-local-files";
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
		`unknown step ${step}. Steps: export fence import queue-check live clerk-relink registrations plugin-backends council plugin-versions r2`,
	);
}
