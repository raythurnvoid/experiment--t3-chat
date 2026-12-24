import { afterEach, describe, expect, test, vi } from "vitest";

async function load_crons(githubMountsSyncCron: string | undefined) {
	vi.stubEnv("GITHUB_MOUNTS_SYNC_CRON", githubMountsSyncCron);
	vi.resetModules();
	return (await import("./crons.ts")).default.crons;
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("sync github mounts", () => {
	test("is off without a schedule, and any other value goes to Convex as it is", async () => {
		for (const off of [undefined, "", "0 0 0 0 0"]) {
			expect(await load_crons(off), JSON.stringify(off)).not.toHaveProperty(["sync github mounts"]);
		}

		for (const cron of ["0 3 * * 1", "every monday"]) {
			expect((await load_crons(cron))["sync github mounts"]?.schedule).toEqual({ type: "cron", cron });
		}
	});
});
