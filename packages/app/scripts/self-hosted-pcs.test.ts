import { readFileSync } from "node:fs";
import { parse } from "jsonc-parser";
import { describe, expect, test } from "vitest";
import { PCS, check_own_polar_organization, select_pc } from "../convex-self-hosted/pcs.ts";

function read_worker_env(name: string, wranglerEnv: string) {
	return parse(readFileSync(new URL(`../../${name}/wrangler.jsonc`, import.meta.url), "utf8")).env[wranglerEnv];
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

describe("check_own_polar_organization", () => {
	// polar-relink runs this check first. Without it, a copied PC could end the plans of its source PC.
	test("refuses the organization of another PC", () => {
		const [source, copy] = PCS;
		expect(() => check_own_polar_organization(copy)).not.toThrow();
		expect(() => check_own_polar_organization({ ...copy, polarOrganizationId: source.polarOrganizationId })).toThrow(
			"laptop-rt0 must not use the Polar organization of rt0n",
		);
	});
});

describe("PCS", () => {
	test("never shares a host, bucket, Worker, Polar organization or Polar endpoint between two PCs", () => {
		const names = PCS.flatMap((pc) => [
			pc.computerName,
			pc.apiUrl,
			pc.siteUrl,
			pc.appUrl,
			pc.filesBucket,
			pc.wranglerEnv,
			pc.pluginRunnerUrl,
			pc.mediaTransformerUrl,
			pc.browserRunnerUrl,
			pc.polarOrganizationId,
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
	});

	// Each list serves another part of the app, so a missing address is easy to overlook.
	test.each(PCS.filter((pc) => pc.appUrl !== null))("$label allows its public app address in every list", (pc) => {
		const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
		const corsOrigins = (file: string) => JSON.parse(read(`r2-upload-finalizer/${file}`)).rules[0].allowed.origins;

		expect(read("app/convex-self-hosted/cloudflared.yml")).toContain(
			`- hostname: ${new URL(pc.appUrl).host}\n    service: http://frontend:80\n`,
		);
		expect(read_worker_env("browser-runner", pc.wranglerEnv).vars.BROWSER_APP_ORIGINS.split(",")).toContain(pc.appUrl);
		expect(corsOrigins(`r2-files-cors.${pc.wranglerEnv}.json`)).toContain(pc.appUrl);
		// The cloud bucket and the other PCs' buckets use this file.
		expect(corsOrigins("r2-files-cors.json")).not.toContain(pc.appUrl);
	});
});
