// The public names of every PC that runs its own self-hosted backend. No secrets here.
//
// Each PC has its own database, so it needs its own hosts, files bucket and Workers. Never let two PCs share
// one of these, or a Polar organization. If they shared a bucket, a deletion job on one PC could delete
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
		// The bucket of `backup.mjs`. Null means that this PC makes no backups.
		backupBucket: null,
		wranglerEnv: "local",
		pluginRunnerUrl: "https://bonobo-senate-local-plugin-runner.ray-thurne-void.workers.dev",
		mediaTransformerUrl: "https://bonobo-senate-local-r2-media-transformer.ray-thurne-void.workers.dev",
		// Null means the shared browser runner that the copied env names.
		browserRunnerUrl: null,
		// The sandbox organization "Bonobo Senate local rt0n".
		polarOrganizationId: "9e2dade1-72b7-46ca-a556-f5f1f72b0ab2",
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
		backupBucket: "bonobo-senate-laptop-rt0-backup",
		wranglerEnv: "laptop-rt0",
		pluginRunnerUrl: "https://laptop-rt0-plugin-runner.bonobo-senate.com",
		mediaTransformerUrl: "https://laptop-rt0-media-transformer.bonobo-senate.com",
		// The runner stores saved logins by user and workspace id, and these ids are the same on both PCs.
		// With a shared runner, this PC could delete or replace the logins the source PC saved.
		browserRunnerUrl: "https://laptop-rt0-browser-runner.bonobo-senate.com",
		// The sandbox organization "Bonobo Senate local rt0".
		polarOrganizationId: "1cb2a5bc-393e-4cef-abd2-22dfef04c843",
		polarEndpointId: "1dd01dd9-c76c-4396-978a-920a41d0dc6d",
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

/**
 * Stop before this PC changes customers or plans in the Polar organization of another PC.
 *
 * A copied PC has the same users as its source PC. The app deletes a Polar customer that has the right email but an
 * unknown user id. It also creates a Free plan when the last plan ends. In one shared organization, each PC would do
 * that to the customers and plans of the other one.
 */
export function check_own_polar_organization(pc: (typeof PCS)[number]) {
	const other = PCS.find((item) => item.label !== pc.label && item.polarOrganizationId === pc.polarOrganizationId);
	if (other) throw new Error(`${pc.label} must not use the Polar organization of ${other.label}`);
}
