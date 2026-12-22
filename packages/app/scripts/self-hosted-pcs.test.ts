import { readFileSync } from "node:fs";
import { parse } from "jsonc-parser";
import { describe, expect, test } from "vitest";
import { PCS, select_pc } from "../convex-self-hosted/pcs.ts";

function read_repo_file(path: string) {
	return readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
}

function read_worker_env(name: string, wranglerEnv: string) {
	return parse(read_repo_file(`${name}/wrangler.jsonc`)).env[wranglerEnv];
}

describe("select_pc", () => {
	const env = (label: string) => {
		const pc = PCS.find((item) => item.label === label)!;
		return { VITE_CONVEX_URL: pc.apiUrl, VITE_CONVEX_HTTP_URL: pc.siteUrl };
	};

	test("refuses an env file copied from another PC", () => {
		expect(select_pc(env("rt0n"), "rt0n").label).toBe("rt0n");
		expect(select_pc(env("laptop-rt0"), "RT0").label).toBe("laptop-rt0");
		expect(() => select_pc(env("rt0n"), "RT0")).toThrow("names the PC rt0n, but this computer is RT0");
		expect(() => select_pc({ ...env("laptop-rt0"), VITE_CONVEX_URL: env("rt0n").VITE_CONVEX_URL }, "RT0")).toThrow(
			"VITE_CONVEX_URL",
		);
	});
});

describe("PCS", () => {
	test("never shares a host, bucket, Worker or Polar endpoint between two PCs", () => {
		const names = PCS.flatMap((pc) => [
			pc.computerName,
			pc.apiUrl,
			pc.siteUrl,
			pc.filesBucket,
			pc.wranglerEnv,
			pc.pluginRunnerUrl,
			pc.mediaTransformerUrl,
			pc.browserRunnerUrl,
			pc.polarEndpointId,
			...Object.values(pc.pluginOrigins),
			...["plugin-runner", "r2-media-transformer", "r2-upload-finalizer"].map(
				(name) => read_worker_env(name, pc.wranglerEnv).name,
			),
			read_worker_env("r2-upload-finalizer", pc.wranglerEnv).queues.consumers[0].queue,
		]).filter((name) => name !== null);
		expect(names.length).toBe(new Set(names).size);
	});

	// A Worker env that names another PC's bucket would read or finish the other PC's files.
	test.each(PCS)("$label Workers use only this PC's bucket", (pc) => {
		const env = (name: string) => read_worker_env(name, pc.wranglerEnv);
		const buckets = [
			...env("plugin-runner").r2_buckets.map((bucket: { bucket_name: string }) => bucket.bucket_name),
			...env("r2-media-transformer").r2_buckets.map((bucket: { bucket_name: string }) => bucket.bucket_name),
			env("r2-upload-finalizer").vars.R2_FILES_BUCKET,
		];
		expect(buckets).toEqual([pc.filesBucket, pc.filesBucket, pc.filesBucket]);

		const ingress = read_repo_file("app/convex-self-hosted/cloudflared.yml");
		expect(ingress).toContain(`hostname: ${new URL(pc.apiUrl).host}\n    service: http://backend:3210`);
		expect(ingress).toContain(`hostname: ${new URL(pc.siteUrl).host}\n    service: http://backend:3211`);
	});
});
