// The public names of every PC that runs its own self-hosted backend. No secrets here.
//
// Each PC has its own database, so it needs its own hosts, files bucket and Workers. Never let two PCs share
// one of these, or a Polar webhook endpoint. If they shared a bucket, a deletion job on one PC could delete
// files the other PC still uses.
//
// To add a PC, add an entry here, its hosts in `cloudflared.yml`, and an env with the same `wranglerEnv` name
// in the `wrangler.jsonc` of the plugin runner, media transformer and upload finalizer. Add one in the browser
// runner too when the PC has its own.
//
// A PC with an `appUrl` needs that address in more places. See "Public app address" in `README.md`.

export const PCS = [
	{
		label: "rt0n",
		computerName: "RT0N",
		dataFrom: "cloud",
		apiUrl: "https://dev-api.bonobo-senate.com",
		siteUrl: "https://dev-site.bonobo-senate.com",
		// The public address of the built app. Null means that it opens only on this PC, at `http://localhost:4173`.
		appUrl: null,
		filesBucket: "bonobo-senate-local-files",
		wranglerEnv: "local",
		pluginRunnerUrl: "https://bonobo-senate-local-plugin-runner.ray-thurne-void.workers.dev",
		mediaTransformerUrl: "https://bonobo-senate-local-r2-media-transformer.ray-thurne-void.workers.dev",
		// Null means the shared browser runner that the copied env names.
		browserRunnerUrl: null,
		polarEndpointId: "3ea24583-775d-4f16-9296-27383c352d9f",
		pluginOrigins: {
			chitchat: "https://dev-chitchat-site.bonobo-senate.com",
			gmail: "https://dev-gmail-site.bonobo-senate.com",
			council: "https://council-dev.bonobo-senate.com",
		},
	},
	{
		label: "laptop-rt0",
		computerName: "RT0",
		// The label of the source PC: the one this data is copied from. Both PCs then hold the same users and
		// jobs, so the resync script refuses the steps that would act on the shared accounts twice.
		dataFrom: "rt0n",
		apiUrl: "https://laptop-rt0-api.bonobo-senate.com",
		siteUrl: "https://laptop-rt0-site.bonobo-senate.com",
		appUrl: "https://laptop-rt0-app.bonobo-senate.com",
		filesBucket: "bonobo-senate-laptop-rt0-files",
		wranglerEnv: "laptop-rt0",
		pluginRunnerUrl: "https://laptop-rt0-plugin-runner.bonobo-senate.com",
		mediaTransformerUrl: "https://laptop-rt0-media-transformer.bonobo-senate.com",
		// The runner stores saved logins by user and workspace id, and these ids are the same on both PCs.
		// With a shared runner, this PC could delete or replace the logins the source PC saved.
		browserRunnerUrl: "https://laptop-rt0-browser-runner.bonobo-senate.com",
		// Null means no endpoint. Polar turns an endpoint off after 10 failed events in a row, and this laptop is
		// often off. So the credit balance here stays as on the day of the copy.
		polarEndpointId: null,
		pluginOrigins: {
			chitchat: "https://laptop-rt0-chitchat-site.bonobo-senate.com",
			// Two PCs must not sync the same mailbox. The mails are still files in /emails.
			gmail: null,
			council: null,
		},
	},
];

/**
 * Pick the PC that `.env.self-hosted.local` names, and check that this computer is that PC.
 *
 * A copied env file still names the PC it came from. Without the computer name check, a new laptop
 * would then act on the first PC's bucket and Workers.
 */
export function select_pc(env: Record<string, string>, computerName: string) {
	const pc = PCS.find((item) => item.siteUrl === env.VITE_CONVEX_HTTP_URL);
	if (!pc) throw new Error("VITE_CONVEX_HTTP_URL in .env.self-hosted.local is not the site URL of a PC in pcs.ts");
	if (pc.apiUrl !== env.VITE_CONVEX_URL) {
		throw new Error(`VITE_CONVEX_URL in .env.self-hosted.local must be ${pc.apiUrl}`);
	}
	if (pc.computerName !== computerName.toUpperCase()) {
		throw new Error(`.env.self-hosted.local names the PC ${pc.label}, but this computer is ${computerName}`);
	}
	return pc;
}
