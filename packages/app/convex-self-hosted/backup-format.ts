// The file format of the backups that backup.mjs makes, and the rule that says which backups can go.
//
// A sealed file holds: 8 bytes "BSBACK01", 4 bytes header length, the header as JSON, the encrypted bytes, 16 bytes
// GCM tag. Everybody can read the header. Only the private key opens the rest.
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
	type KeyObject,
} from "node:crypto";
import { closeSync, createReadStream, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";

const MAGIC = "BSBACK01";
const DAY_MS = 86_400_000;

type Header = {
	name: string;
	madeAt: string;
	commit?: string;
	/** The fingerprint of the public key, the public key that was made only for this file, and the nonce. */
	to: string;
	once: string;
	iv: string;
};

/**
 * A file of the bucket with the headers that it needs again after a restore.
 */
type BucketFile = { key: string; bytes: Buffer } & Record<string, unknown>;

export function sha256(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The private key is one line of 64 characters, so it fits in a password field.
 */
export function make_key_pair() {
	const { publicKey, privateKey } = generateKeyPairSync("x25519");
	return {
		privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
		publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	};
}

function read_private_key(text: string) {
	return createPrivateKey({ key: Buffer.from(text.trim(), "base64"), type: "pkcs8", format: "der" });
}

function fingerprint(publicKey: KeyObject) {
	return sha256(publicKey.export({ type: "spki", format: "der" }));
}

// Each file has its own key: the shared secret of the backup key and a key pair that is made only for this file.
function data_key(privateKey: KeyObject, publicKey: KeyObject, onceDer: Buffer) {
	const secret = diffieHellman({ privateKey, publicKey });
	return Buffer.from(hkdfSync("sha256", secret, onceDer, "bonobo-senate backup 1", 32));
}

function read_head(file: string) {
	const { size } = statSync(file);
	const fd = openSync(file, "r");
	try {
		const read = (position: number, length: number) => {
			const bytes = Buffer.alloc(length);
			if (readSync(fd, bytes, 0, length, position) !== length) throw new Error("the sealed file is too short");
			return bytes;
		};
		const start = read(0, 12);
		if (start.subarray(0, 8).toString() !== MAGIC) throw new Error("not a sealed backup");
		const length = 12 + start.readUInt32BE(8);
		if (length + 16 > size) throw new Error("the sealed file is too short");
		const head = read(0, length);
		return { size, head, tag: read(size - 16, 16), header: JSON.parse(head.subarray(12).toString()) as Header };
	} finally {
		closeSync(fd);
	}
}

/**
 * Read what everybody can see of a sealed file.
 */
export function read_header(file: string) {
	return read_head(file).header;
}

/**
 * Decrypt a sealed file. The last step checks the tag, so trust no byte before the loop has ended.
 */
async function* decrypt(file: string, key: Buffer) {
	const { size, head, tag, header } = read_head(file);
	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
	decipher.setAAD(head);
	decipher.setAuthTag(tag);
	if (size > head.length + 16) {
		for await (const chunk of createReadStream(file, { start: head.length, end: size - 17, highWaterMark: 1 << 20 }))
			yield decipher.update(chunk);
	}
	yield decipher.final();
}

/**
 * Write to `<file>.partial` and give it its name only when everything is right.
 */
async function write_file<T>(file: string, work: (write: (bytes: Buffer) => void, partial: string) => Promise<T>) {
	const partial = `${file}.partial`;
	const fd = openSync(partial, "w", 0o600);
	let result: T;
	try {
		result = await work((bytes) => {
			for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at);
		}, partial);
	} catch (error) {
		closeSync(fd);
		rmSync(partial, { force: true });
		throw error;
	}
	closeSync(fd);
	renameSync(partial, file);
	return result;
}

/**
 * Encrypt `chunks` into the file `output`, then read that file again and compare it. `info` goes into the header.
 */
export async function seal(
	chunks: Iterable<Buffer> | AsyncIterable<Buffer>,
	publicPem: string,
	info: Record<string, unknown>,
	output: string,
) {
	const recipient = createPublicKey(publicPem);
	const once = generateKeyPairSync("x25519");
	const onceDer = once.publicKey.export({ type: "spki", format: "der" });
	const key = data_key(once.privateKey, recipient, onceDer);
	const iv = randomBytes(12);
	const header = { ...info, to: fingerprint(recipient), once: onceDer.toString("base64"), iv: iv.toString("base64") };
	const json = Buffer.from(JSON.stringify(header));
	const start = Buffer.alloc(12, MAGIC);
	start.writeUInt32BE(json.length, 8);
	const head = Buffer.concat([start, json]);

	return await write_file(output, async (write, partial) => {
		const [plain, sealed] = [createHash("sha256"), createHash("sha256")];
		let bytes = 0;
		const put = (part: Buffer) => {
			write(part);
			sealed.update(part);
			bytes += part.length;
		};
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(head);
		put(head);
		for await (const chunk of chunks) {
			plain.update(chunk);
			put(cipher.update(chunk));
		}
		put(cipher.final());
		put(cipher.getAuthTag());

		const plainSha256 = plain.digest("hex");
		const again = createHash("sha256");
		for await (const part of decrypt(partial, key)) again.update(part);
		if (again.digest("hex") !== plainSha256) throw new Error("the sealed file does not hold the same bytes");
		return { bytes, plainSha256, sealedSha256: sealed.digest("hex") };
	});
}

/**
 * Decrypt a sealed file into `output` with the private key from My Dear Vault.
 */
export async function open_sealed(file: string, privateText: string, output: string) {
	const privateKey = read_private_key(privateText);
	const header = read_header(file);
	if (header.to !== fingerprint(createPublicKey(privateKey))) throw new Error("this backup needs another key");
	const onceDer = Buffer.from(header.once, "base64");
	const key = data_key(privateKey, createPublicKey({ key: onceDer, type: "spki", format: "der" }), onceDer);
	return await write_file(output, async (write) => {
		const plain = createHash("sha256");
		for await (const part of decrypt(file, key)) {
			plain.update(part);
			write(part);
		}
		return { header, plainSha256: plain.digest("hex") };
	});
}

/**
 * Put many files of the bucket into one pack: 4 bytes list length, the list as JSON, then the bytes of each file.
 */
export function pack_files(files: BucketFile[]) {
	const list = Buffer.from(
		JSON.stringify(files.map(({ bytes, ...rest }) => ({ ...rest, size: bytes.length, sha256: sha256(bytes) }))),
	);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(list.length);
	return gzipSync(Buffer.concat([length, list, ...files.map((file) => file.bytes)]));
}

export function unpack_files(pack: Buffer) {
	const plain = gunzipSync(pack);
	let at = 4 + plain.readUInt32BE(0);
	const list = JSON.parse(plain.subarray(4, at).toString()) as { key: string; size: number; sha256: string }[];
	const files = list.map((file) => {
		const bytes = plain.subarray(at, (at += file.size));
		if (bytes.length !== file.size || sha256(bytes) !== file.sha256) throw new Error("a file in the pack is broken");
		return { ...file, bytes };
	});
	if (at !== plain.length) throw new Error("the pack has bytes that belong to no file");
	return files;
}

// `daily` files have the time of their backup in the name, `files` packs have the day of their set.
const DAILY = /^(?:db|chitchat|settings)-(\d{4})(\d{2})(\d{2})-(\d{4})\.sealed$/;
const PACK = /^files-(\d{8})-\d{4}\.sealed$/;

export function is_backup_name(name: string) {
	return DAILY.test(name) || PACK.test(name);
}

/**
 * Return the backups that can go. `saved` has the names of all checked backups, `completeSets` the days of the file sets
 * that hold every file.
 *
 * Delete nothing until the rule keeps two databases. Keep the last backup of the 3 newest days, and the last one of the 2 newest weeks before the weeks of these days. A
 * day counts only when it has the database of the app. Keep the newest complete set of files and every newer one. Keep
 * the older sets until no kept database is older than the newest complete set: only they hold a file that was deleted
 * since then. A name that is not a backup is never returned.
 */
export function backups_to_delete(saved: string[], completeSets: string[]) {
	const stamps = new Map<string, { day: number; week: number }>();
	for (const name of saved) {
		const match = DAILY.exec(name);
		if (!match || !name.startsWith("db-")) continue;
		const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS;
		// 1 January 1970 was a Thursday, so this week starts on Monday.
		stamps.set(name.slice("db-".length), { day, week: Math.floor((day + 3) / 7) });
	}
	const keep = new Set<string>();
	const [days, weeksOfDays, weeks] = [new Set<number>(), new Set<number>(), new Set<number>()];
	for (const [stamp, { day, week }] of [...stamps].sort(([a], [b]) => (a < b ? 1 : -1))) {
		if (days.has(day)) continue;
		if (days.size < 3) {
			days.add(day);
			weeksOfDays.add(week);
		} else if (!weeksOfDays.has(week) && !weeks.has(week) && weeks.size < 2) weeks.add(week);
		else continue;
		keep.add(stamp);
	}

	if (keep.size < 2) return [];

	const newestSet = [...completeSets].sort().at(-1);
	const isSetEnough = newestSet !== undefined && [...keep].every((stamp) => stamp.slice(0, 8) > newestSet);
	return saved.filter((name) => {
		if (DAILY.test(name)) return !keep.has(name.split("-").slice(1).join("-"));
		const set = PACK.exec(name)?.[1];
		return set !== undefined && isSetEnough && set < newestSet;
	});
}
