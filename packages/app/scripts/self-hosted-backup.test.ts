import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
	backups_to_delete,
	make_key_pair,
	open_sealed,
	pack_files,
	seal,
	unpack_files,
} from "../convex-self-hosted/backup-format.ts";

describe("a sealed backup", () => {
	test("opens only with its own key, and never when a byte changed", async () => {
		const folder = mkdtempSync(join(tmpdir(), "backup-test-"));
		onTestFinished(() => rmSync(folder, { recursive: true }));
		const [sealed, opened] = [join(folder, "files.sealed"), join(folder, "files.pack")];
		const keys = make_key_pair();
		const files = [
			{ key: "a", ContentType: "text/plain", bytes: Buffer.from("one") },
			{ key: "empty", bytes: Buffer.alloc(0) },
			{ key: "ü/b", bytes: Buffer.from([0, 255, 10]) },
		];
		await seal([pack_files(files)], keys.publicPem, { name: "files" }, sealed);

		await open_sealed(sealed, keys.privateKey, opened);
		expect(unpack_files(readFileSync(opened))).toMatchObject(files);

		await expect(open_sealed(sealed, make_key_pair().privateKey, join(folder, "x"))).rejects.toThrow("another key");
		const bytes = readFileSync(sealed);
		bytes[bytes.length - 20]! ^= 1;
		writeFileSync(sealed, bytes);
		await expect(open_sealed(sealed, keys.privateKey, join(folder, "x"))).rejects.toThrow();
		expect(() => readFileSync(join(folder, "x")), "no broken file stays").toThrow("ENOENT");
	});
});

describe("backups_to_delete", () => {
	const stamp = (day: number, time = "1300") =>
		`${new Date(Date.UTC(2026, 11, 1 + day)).toISOString().slice(0, 10).replaceAll("-", "")}-${time}`;

	test("keeps the last 3 days and the 2 weeks before them, also when it runs each day", () => {
		let saved: string[] = [];
		for (let day = 0; day < 60; day++) {
			saved.push(`db-${stamp(day, "0900")}.sealed`, `db-${stamp(day)}.sealed`, `settings-${stamp(day)}.sealed`);
			const old = backups_to_delete(saved, []);
			saved = saved.filter((name) => !old.includes(name));
			expect(saved.filter((name) => name.startsWith("db-")).slice(-Math.min(day + 1, 3))).toEqual(
				[2, 1, 0].filter((ago) => ago <= day).map((ago) => `db-${stamp(day - ago)}.sealed`),
			);
		}
		// Day 59 is Friday 29 January 2027. The two others are the Sundays of the two weeks before.
		expect(saved.filter((name) => name.startsWith("db-"))).toEqual(
			[47, 54, 57, 58, 59].map((day) => `db-${stamp(day)}.sealed`),
		);
		expect(saved).toHaveLength(10);
	});

	const databases = (...days: string[]) => days.map((day) => `db-${day}-1300.sealed`);

	test("deletes nothing before two days have a database", () => {
		const oneDay = ["settings-20261224-0649.sealed", "db-20261224-0649.sealed", ...databases("20261224")];
		expect(backups_to_delete(oneDay, [])).toEqual([]);
		expect(backups_to_delete([...oneDay, ...databases("20261225")], [])).toEqual(oneDay.slice(0, 2));
	});

	test("does not count a day without the database of the app", () => {
		const good = databases("20261213", "20261215", "20261216", "20261217", "20261222");
		const failed = ["settings-20261219-1300.sealed", "settings-20261220-1300.sealed", "chitchat-20261221-1300.sealed"];
		// 13 December is the Sunday of the week before.
		expect(backups_to_delete([...good, ...failed], [])).toEqual([...databases("20261215"), ...failed]);
	});

	test("goes back two more weeks after a week without a backup", () => {
		const saved = databases("20261122", "20261129", "20261206", "20261207", "20261209", "20261217", "20261218");
		// The 3 newest days are 18, 17 and 9 December, so their weeks take no place of a week.
		expect(backups_to_delete(saved, [])).toEqual(databases("20261122", "20261207"));
	});

	test("keeps the old set of files while a kept database needs it, and every name that is not a backup", () => {
		const [old, now] = ["files-20261224-0001.sealed", "files-20270324-0001.sealed"];
		const saved = [old, now, "notes.txt", "files-20261224-0001.sealed.txt", ...databases("20270325", "20270326")];
		expect(backups_to_delete(saved, [])).toEqual([]);
		expect(backups_to_delete(saved, ["20261224"])).toEqual([]);
		const complete = ["20261224", "20270324"];
		expect(backups_to_delete([...saved, ...databases("20270323")], complete)).toEqual([]);
		expect(backups_to_delete(saved, complete)).toEqual([old]);
	});
});
