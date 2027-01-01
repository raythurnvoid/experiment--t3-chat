// Back up a self-hosted PC: its two databases, its settings, and the files in its bucket. Runbook: ./README.md
// ("Backups"). Every backup is encrypted, first into a private folder on this PC and then into this PC's backup
// bucket. A backup counts only after the script read it again from both places.
//
// Usage (from packages/app): vp env exec node convex-self-hosted/backup.mjs <step>
//
//   run                      Make today's backup, pack the new files of the bucket, upload, and delete old backups.
//                            The scheduled task starts it. It stops when an AI agent starts it.
//   list                     Print all backups with their size and where they were checked.
//   fetch <folder>           Download the newest backup and all file packs from the backup bucket. Works on a new PC.
//   open <sealed> <out>      Decrypt one backup. Reads the private key from stdin.
//   unpack <pack> <folder>   Write the files of an opened pack into a folder, to look at them.
//   restore-settings <file>  Write the env files of an opened settings backup to their places, and the env of both
//                            backends next to it. It never replaces a file.
//   restore-files <pack>...  Upload the files of opened packs that are missing in this PC's files bucket.
//
// It prints names, counts and hashes only, never a value. A network error can name the host of the bucket.
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	createReadStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	backups_to_delete,
	is_backup_name,
	open_sealed,
	pack_files,
	read_header,
	seal,
	unpack_files,
} from "./backup-format.ts";
import { select_pc } from "./pcs.ts";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(APP, "../..");
const CHITCHAT = join(ROOT, "plugins/bonobo-plugin-chitchat");
const require = createRequire(join(APP, "package.json"));
// dotenv comes with the Convex CLI. Use it, so values parse exactly as the CLI parses them.
const dotenv = createRequire(require.resolve("convex/package.json"))("dotenv");
const {
	DeleteObjectCommand,
	GetObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} = require("@aws-sdk/client-s3");

const PRIVATE = join(homedir(), ".bonobo-senate-selfhost");
const FOLDER = join(PRIVATE, "backup");
const STATE_FILE = join(FOLDER, "state.json");
const PUBLIC_KEY_FILE = join(PRIVATE, "backup-public.pem");
// The key and the name of the backup bucket. My Dear Vault has the same lines, so `fetch` works on a new PC.
const BUCKET_FILE = join(PRIVATE, "backup-r2.env");

const NEW_SET_DAYS = 90;
const DAY_MS = 86_400_000;
const PACK_BYTES = 32 * 1024 * 1024;
const FILES_AT_ONCE = 8;
// Other work on this PC needs the line too.
const BYTES_PER_SECOND = 3 * 1024 * 1024;
const MAX_BUCKET_BYTES = 5 * 1024 ** 3;
const MIN_FREE_BYTES = 10 * 1024 ** 3;
const MAX_WAIT_SECONDS = 4 * 3600;

const [step, ...rest] = process.argv.slice(2);
// A new PC does not have the app's env file yet. It is in the settings backup.
const needsApp = ["run", "restore-files"].includes(step);
const read_env = (folder) => dotenv.parse(readFileSync(join(folder, ".env.self-hosted.local"), "utf8"));
const app_env = needsApp ? read_env(APP) : null;
const PC = needsApp ? select_pc(app_env, hostname()) : null;
const backup_env = existsSync(BUCKET_FILE) ? dotenv.parse(readFileSync(BUCKET_FILE, "utf8")) : {};
const BACKUP_BUCKET = backup_env.BACKUP_R2_BUCKET;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// #region buckets
function s3_client(accessKeyId, secretAccessKey) {
	const endpoint = backup_env.BACKUP_R2_ENDPOINT;
	if (!endpoint || !accessKeyId || !secretAccessKey) throw new Error("an R2 name is missing in the env files");
	return new S3Client({
		region: "auto",
		endpoint,
		credentials: { accessKeyId, secretAccessKey },
		requestChecksumCalculation: "WHEN_REQUIRED",
	});
}

const files_client = () => s3_client(app_env.R2_ACCESS_KEY_ID, app_env.R2_SECRET_ACCESS_KEY);
const backup_client = () => s3_client(backup_env.BACKUP_R2_ACCESS_KEY_ID, backup_env.BACKUP_R2_SECRET_ACCESS_KEY);

async function list_bucket(client, bucket) {
	const out = new Map();
	let token;
	do {
		const page = await with_retries(() =>
			client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })),
		);
		for (const o of page.Contents ?? []) out.set(o.Key, { size: o.Size, etag: o.ETag });
		token = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (token);
	return out;
}

/**
 * Give the chunks on at a quiet pace.
 */
async function* slowly(chunks) {
	const start = Date.now();
	let sent = 0;
	for await (const chunk of chunks) {
		sent += chunk.length;
		yield chunk;
		await sleep(Math.max(0, start + (sent / BYTES_PER_SECOND) * 1000 - Date.now()));
	}
}

/**
 * Wait until the bucket's host answers. A refusal is an answer too.
 *
 * Windows kills the task after 6 hours, and a killed task shows no notification. So give up before that.
 */
async function wait_for_internet() {
	const answers = () =>
		fetch(backup_env.BACKUP_R2_ENDPOINT).then(
			() => true,
			() => false,
		);
	while (!(await answers())) {
		if (process.uptime() > MAX_WAIT_SECONDS) throw new Error("the internet was away for too long");
		await sleep(60_000);
	}
}

async function with_retries(work) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await work();
		} catch (error) {
			// A refused key and a deleted file do not get better.
			if (attempt === 4 || [401, 403, 404].includes(error.$metadata?.httpStatusCode)) throw error;
			await sleep(attempt * 5_000);
			await wait_for_internet();
		}
	}
}

async function remote_sha256(client, name) {
	const { Body } = await client.send(new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: name }));
	const hash = createHash("sha256");
	for await (const chunk of slowly(Body)) hash.update(chunk);
	return hash.digest("hex");
}

/**
 * The only delete of this script. Every other bucket and every other name is an error.
 */
async function delete_from_backup_bucket(client, name) {
	if (BACKUP_BUCKET !== `bonobo-senate-${PC.label}-backup` || !is_backup_name(name))
		throw new Error("this must not be deleted");
	await with_retries(() => client.send(new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: name })));
}
// #endregion buckets

// #region state
// `backups`: name -> { bytes, plainSha256, sealedSha256, uploadedAt }. `sets`: day -> when it had every file.
const hasState = ["run", "list"].includes(step) && existsSync(STATE_FILE);
const state = hasState ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { backups: {}, sets: {} };

function save_state() {
	writeFileSync(`${STATE_FILE}.partial`, JSON.stringify(state, null, "\t"));
	renameSync(`${STATE_FILE}.partial`, STATE_FILE);
}

async function add_backup(name, chunks, info) {
	const made = { name, pc: PC.label, madeAt: new Date().toISOString(), ...info };
	const result = await seal(chunks, readFileSync(PUBLIC_KEY_FILE, "utf8"), made, join(FOLDER, name));
	state.backups[name] = { ...result, uploadedAt: null };
	save_state();
	console.log(JSON.stringify({ made: name, ...result }));
}
// #endregion state

// #region databases and settings
function run_convex(args, cwd) {
	const r = spawnSync(
		process.execPath,
		["node_modules/convex/bin/main.js", ...args, "--env-file", ".env.self-hosted.local"],
		{
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			// An empty CONVEX_DEPLOYMENT stops the CLI from mixing in the cloud deployment named in `.env.local`.
			env: { ...process.env, CONVEX_DEPLOYMENT: "" },
		},
	);
	// CLI errors can quote env values.
	if (r.status !== 0) throw new Error(`convex ${args[0]} failed (exit ${r.status})`);
	return r.stdout;
}

function tar(...args) {
	const r = spawnSync(join(process.env.SystemRoot, "System32/tar.exe"), args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.status !== 0) throw new Error(`tar failed (exit ${r.status})`);
	return r.stdout;
}

/**
 * Export one backend and seal it. The plain file is there only for some minutes, in the private folder.
 *
 * Leave out the queues of the job components, as `resync.mjs import` does. Their jobs can never run on a new backend,
 * and one of them holds the R2 key as plain text.
 */
async function back_up_database(name, cwd, info) {
	const dir = mkdtempSync(join(FOLDER, "tmp-"));
	try {
		const [all, kept] = [join(dir, "all.zip"), join(dir, "kept.zip")];
		run_convex(["export", "--include-file-storage", "--path", all], cwd);
		const queues = ["_components/*workpool*", "_components/r2/_components/actionRetrier"];
		tar("-a", "-cf", kept, ...queues.flatMap((pattern) => ["--exclude", pattern]), `@${all}`);
		rmSync(all);
		const names = tar("-tf", kept);
		if (/workpool|actionRetrier/.test(names)) throw new Error("the job queues are still in the zip");
		if (!/^_tables\/documents\.jsonl\r?$/m.test(names)) throw new Error("the export has no list of tables");
		await add_backup(name, createReadStream(kept, { highWaterMark: 1 << 20 }), info);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The settings that are in no export: the env files, and the env inside both backends.
 */
function read_settings() {
	const files = {};
	const add = (name, file) => {
		if (existsSync(file)) files[name] = readFileSync(file, "utf8");
	};
	add("packages/app/.env.self-hosted.local", join(APP, ".env.self-hosted.local"));
	add("plugins/bonobo-plugin-chitchat/.env.self-hosted.local", join(CHITCHAT, ".env.self-hosted.local"));
	for (const name of readdirSync(PRIVATE)) if (/\.(env|pem)$/.test(name)) add(`private/${name}`, join(PRIVATE, name));
	const backendEnv = { app: run_convex(["env", "list"], APP), chitchat: run_convex(["env", "list"], CHITCHAT) };
	// The CLI hides the values from an AI agent, so an agent must start the scheduled task and not this script.
	for (const [backend, text] of Object.entries(backendEnv)) {
		const values = Object.values(dotenv.parse(text)).filter(Boolean).length;
		console.log(JSON.stringify({ backendEnv: backend, values }));
		if (values === 0) throw new Error("the CLI printed no env values. Start the scheduled task");
	}
	return JSON.stringify({ files, backendEnv });
}

function commit_of(folder, ref) {
	const git = spawnSync("git", ["-C", folder, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" });
	if (git.status !== 0) throw new Error(`no commit for ${ref}`);
	return git.stdout.trim();
}

async function back_up_databases() {
	const stamp = new Date().toISOString().replaceAll("-", "").replace("T", "-").replace(":", "").slice(0, 13);
	// The tables only fit the code that made them. A PC can run a branch, so its private folder names it.
	const refFile = join(PRIVATE, "deployed-ref.txt");
	const ref = existsSync(refFile) ? readFileSync(refFile, "utf8").trim() : "HEAD";
	const info = { commit: commit_of(ROOT, ref) };
	await add_backup(`settings-${stamp}.sealed`, [Buffer.from(read_settings())], info);
	await back_up_database(`chitchat-${stamp}.sealed`, CHITCHAT, { commit: commit_of(CHITCHAT, "HEAD") });
	await back_up_database(`db-${stamp}.sealed`, APP, info);
}
// #endregion databases and settings

// #region files
const index_file = (set) => join(FOLDER, `files-${set}.index.jsonl`);

function read_index(set) {
	const packed = new Map();
	if (!existsSync(index_file(set))) return packed;
	for (const line of readFileSync(index_file(set), "utf8").split("\n")) {
		if (!line) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			// The PC went off in the middle of this line. Its pack is not in the state, so its files are packed again.
			continue;
		}
		const { pack, files } = entry;
		// A pack counts only when the state knows it. After a kill, its files are packed again.
		if (state.backups[pack]) for (const [key, etag] of files) packed.set(key, etag);
	}
	return packed;
}

/**
 * Pack every file of the bucket that is not in the current set yet. Files that were deleted in the app stay in their
 * pack, so a new full set starts every 90 days, and the old set goes when the new one is complete.
 */
async function back_up_files() {
	const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
	const age_of = (set) => (Date.now() - Date.parse(set.replace(/(....)(..)(..)/, "$1-$2-$3"))) / DAY_MS;
	let set = Object.keys(state.sets).sort().at(-1);
	if (!set || (state.sets[set] && age_of(set) > NEW_SET_DAYS)) {
		set = today;
		state.sets[set] = null;
		save_state();
	}

	const client = files_client();
	const packed = read_index(set);
	const todo = [...(await list_bucket(client, PC.filesBucket))].filter(([key, { etag }]) => packed.get(key) !== etag);
	console.log(JSON.stringify({ set, packedFiles: packed.size, newFiles: todo.length }));

	let [deleted, changed] = [0, 0];
	async function load([key, { size, etag }]) {
		const object = await with_retries(() =>
			client.send(new GetObjectCommand({ Bucket: PC.filesBucket, Key: key })).then(async (o) => ({
				...o,
				bytes: Buffer.from(await o.Body.transformToByteArray()),
			})),
		).catch((error) => {
			// The app deleted the file after the list. The next list does not have it.
			if (error.$metadata?.httpStatusCode === 404) return null;
			throw error;
		});
		if (!object) return deleted++;
		if (object.bytes.length !== size || object.ETag !== etag) return changed++;
		const { ContentType, ContentDisposition, CacheControl, ContentEncoding, Metadata, bytes } = object;
		return { key, etag, ContentType, ContentDisposition, CacheControl, ContentEncoding, Metadata, bytes };
	}

	let number = Object.keys(state.backups).filter((name) => name.startsWith(`files-${set}-`)).length;
	while (todo.length > 0) {
		const batch = [];
		for (let bytes = 0; todo.length > 0 && batch.length < 10_000 && bytes < PACK_BYTES;) {
			bytes += todo.at(-1)[1].size;
			batch.push(todo.pop());
		}
		const files = [];
		const work = async () => {
			for (let item; (item = batch.pop());) {
				const file = await load(item);
				if (typeof file === "object") files.push(file);
			}
		};
		await Promise.all(Array.from({ length: FILES_AT_ONCE }, work));
		if (files.length === 0) continue;

		const pack = pack_files(files);
		if (unpack_files(pack).length !== files.length) throw new Error("the pack does not hold every file");
		const name = `files-${set}-${String(++number).padStart(4, "0")}.sealed`;
		// Write the index first. Without the state entry it means nothing.
		// It starts with a line break, because the line before can be cut.
		appendFileSync(index_file(set), "\n" + JSON.stringify({ pack: name, files: files.map((f) => [f.key, f.etag]) }));
		await add_backup(name, [pack], { files: files.length });
	}
	if (deleted + changed > 0) console.log(JSON.stringify({ deletedMeanwhile: deleted, changedMeanwhile: changed }));
	// The next run packs a file that changed. The set has every file only then.
	if (!state.sets[set] && changed === 0) {
		state.sets[set] = new Date().toISOString();
		save_state();
	}
}
// #endregion files

// #region upload and clean-up
async function upload_all() {
	const client = backup_client();
	const there = await list_bucket(client, BACKUP_BUCKET);
	let bytes = [...there.values()].reduce((sum, { size }) => sum + size, 0);
	for (const [name, backup] of Object.entries(state.backups)) {
		if (backup.uploadedAt && there.get(name)?.size === backup.bytes) continue;
		if (there.has(name)) bytes -= there.get(name).size;
		if (bytes + backup.bytes > MAX_BUCKET_BYTES) throw new Error("the backup bucket would be larger than 5 GB");
		await with_retries(() =>
			client.send(
				new PutObjectCommand({
					Bucket: BACKUP_BUCKET,
					Key: name,
					Body: Readable.from(slowly(createReadStream(join(FOLDER, name), { highWaterMark: 1 << 18 }))),
					ContentLength: backup.bytes,
					Metadata: { sha256: backup.sealedSha256 },
				}),
			),
		);
		if ((await with_retries(() => remote_sha256(client, name))) !== backup.sealedSha256)
			throw new Error(`${name} is different in the backup bucket`);
		bytes += backup.bytes;
		backup.uploadedAt = new Date().toISOString();
		save_state();
		console.log(JSON.stringify({ uploaded: name, bytes: backup.bytes, sha256: backup.sealedSha256 }));
	}
	console.log(JSON.stringify({ bucket: BACKUP_BUCKET, bytes }));
}

/**
 * Delete old backups in both places. Only backups that were checked in both places count, for keeping and for deleting.
 */
async function clean_up() {
	const saved = Object.keys(state.backups).filter((name) => state.backups[name].uploadedAt);
	const is_saved = (set) =>
		state.sets[set] &&
		!Object.keys(state.backups).some((name) => name.startsWith(`files-${set}-`) && !saved.includes(name));
	const old = backups_to_delete(saved, Object.keys(state.sets).filter(is_saved));
	if (old.length === 0) return;
	const client = backup_client();
	for (const name of old) {
		// The local file goes last. After a kill, the next run deletes a local file that the state does not know.
		await delete_from_backup_bucket(client, name);
		delete state.backups[name];
		save_state();
		rmSync(join(FOLDER, name), { force: true });
		console.log(JSON.stringify({ deleted: name }));
	}
	for (const set of Object.keys(state.sets)) {
		if (Object.keys(state.backups).some((name) => name.startsWith(`files-${set}-`))) continue;
		rmSync(index_file(set), { force: true });
		delete state.sets[set];
		save_state();
	}
}
// #endregion upload and clean-up

async function read_stdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString();
}

if (step === "run") {
	if (!PC.backupBucket || PC.backupBucket !== BACKUP_BUCKET)
		throw new Error("pcs.ts and backup-r2.env must name the same backup bucket");
	mkdirSync(FOLDER, { recursive: true });
	const lock = join(FOLDER, "running");
	const is_running = (pid) => {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	};
	// A killed run leaves its lock and its plain files. Another program can get its process id later, so a lock also ends
	// after 2 days.
	if (existsSync(lock)) {
		const isOld = Date.now() - statSync(lock).mtimeMs > 2 * DAY_MS;
		if (isOld || !is_running(Number(readFileSync(lock, "utf8")))) rmSync(lock);
	}
	writeFileSync(lock, String(process.pid), { flag: "wx" });
	try {
		// Without its state, the script would delete the local backups and write over the packs in the bucket.
		if (!hasState) {
			const names = [...readdirSync(FOLDER), ...(await list_bucket(backup_client(), BACKUP_BUCKET)).keys()];
			if (names.some(is_backup_name)) throw new Error("state.json is missing, but there are backups. See the README");
		}
		for (const name of readdirSync(FOLDER))
			if (name.startsWith("tmp-") || name.endsWith(".partial") || (is_backup_name(name) && !state.backups[name]))
				rmSync(join(FOLDER, name), { recursive: true, force: true });
		const disk = statfsSync(FOLDER);
		if (disk.bavail * disk.bsize < MIN_FREE_BYTES) throw new Error("less than 10 GB are free on this disk");
		// After a start of the PC, Docker needs some minutes.
		const answers = (env) =>
			fetch(`${env.CONVEX_SELF_HOSTED_URL}/version`).then(
				(r) => r.ok,
				() => false,
			);
		for (const [name, env] of Object.entries({ app: app_env, chitchat: read_env(CHITCHAT) })) {
			for (let minute = 0; !(await answers(env)); minute++) {
				if (minute === 60) throw new Error(`the ${name} backend does not answer`);
				await sleep(60_000);
			}
		}
		await back_up_databases();
		// Upload two times, so a problem with the files never holds back the database.
		await upload_all();
		await back_up_files();
		await upload_all();
		await clean_up();
		state.lastGoodRun = new Date().toISOString();
		save_state();
		console.log(JSON.stringify({ done: state.lastGoodRun }));
	} finally {
		rmSync(lock, { force: true });
	}
} else if (step === "list") {
	for (const [name, backup] of Object.entries(state.backups)) console.log(JSON.stringify({ name, ...backup }));
	console.log(JSON.stringify({ sets: state.sets, lastGoodRun: state.lastGoodRun ?? null }));
} else if (step === "fetch") {
	const folder = resolve(rest[0]);
	mkdirSync(folder, { recursive: true });
	const client = backup_client();
	const names = [...(await list_bucket(client, BACKUP_BUCKET)).keys()].filter(is_backup_name).sort();
	const kinds = ["db", "chitchat", "settings"];
	// An upload can stop in the middle, so take the newest time that has all three.
	const stamp = names
		.filter((name) => name.startsWith("db-"))
		.map((name) => name.slice("db-".length))
		.findLast((end) => kinds.every((kind) => names.includes(`${kind}-${end}`)));
	if (!stamp) throw new Error("the backup bucket does not hold a full backup");
	for (const name of [...kinds.map((kind) => `${kind}-${stamp}`), ...names.filter((n) => n.startsWith("files-"))]) {
		const { Body, Metadata } = await client.send(new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: name }));
		const hash = createHash("sha256");
		const file = join(folder, name);
		writeFileSync(file, "");
		for await (const chunk of Body) {
			hash.update(chunk);
			appendFileSync(file, chunk);
		}
		if (hash.digest("hex") !== Metadata.sha256) throw new Error(`${name} is broken`);
		console.log(JSON.stringify({ fetched: name, sha256: Metadata.sha256, commit: read_header(file).commit }));
	}
} else if (step === "open") {
	const { header, plainSha256 } = await open_sealed(resolve(rest[0]), await read_stdin(), resolve(rest[1]));
	console.log(JSON.stringify({ opened: header.name, madeAt: header.madeAt, commit: header.commit, plainSha256 }));
} else if (step === "unpack") {
	const files = unpack_files(readFileSync(resolve(rest[0])));
	// A key can hold characters that Windows does not allow, so the files get numbers and the list has the keys.
	mkdirSync(resolve(rest[1]), { recursive: true });
	files.forEach(({ bytes }, i) => writeFileSync(join(resolve(rest[1]), String(i)), bytes));
	writeFileSync(
		join(resolve(rest[1]), "list.json"),
		JSON.stringify(
			files.map(({ bytes, ...file }) => file),
			null,
			"\t",
		),
	);
	console.log(JSON.stringify({ unpacked: files.length }));
} else if (step === "restore-settings") {
	const { files, backendEnv } = JSON.parse(readFileSync(resolve(rest[0]), "utf8"));
	const all = Object.entries(files).map(([name, text]) => [
		name.startsWith("private/") ? join(PRIVATE, basename(name)) : join(ROOT, name),
		text,
	]);
	for (const [name, text] of Object.entries(backendEnv)) all.push([`${resolve(rest[0])}.${name}-backend.env`, text]);
	mkdirSync(PRIVATE, { recursive: true });
	for (const [file, text] of all) {
		const written = !existsSync(file);
		if (written) writeFileSync(file, text, { mode: 0o600 });
		console.log(JSON.stringify({ file, written }));
	}
} else if (step === "restore-files") {
	const client = files_client();
	const there = await list_bucket(client, PC.filesBucket);
	// A file that changed is in two packs. Start with the newest pack, so its version wins.
	for (const pack of rest.sort((a, b) => (basename(a) < basename(b) ? 1 : -1))) {
		const missing = unpack_files(readFileSync(resolve(pack))).filter(({ key }) => !there.has(key));
		const uploaded = missing.length;
		const work = async () => {
			for (let file; (file = missing.pop());) {
				const { key, etag, size, sha256: hash, bytes, ...headers } = file;
				await with_retries(() =>
					client.send(new PutObjectCommand({ Bucket: PC.filesBucket, Key: key, Body: bytes, ...headers })),
				);
				there.set(key, { size, etag });
			}
		};
		await Promise.all(Array.from({ length: FILES_AT_ONCE }, work));
		console.log(JSON.stringify({ pack: basename(pack), uploaded }));
	}
} else {
	throw new Error("see the first lines of this file for the steps");
}
