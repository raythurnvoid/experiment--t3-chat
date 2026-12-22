import { afterEach, describe, expect, test, vi } from "vitest";

import { app_fetch_public_http_url } from "./fetch.ts";
import { app_convex_deployment_url } from "./app-convex-client.ts";

// Both modules read the page address when they load.
describe("local backend URLs", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	test.each([
		["http://localhost:4173/", "http://127.0.0.1:3210", "http://127.0.0.1:3211"],
		// On another device `127.0.0.1` is that device, which can run its own Bonobo Senate backend.
		["https://app.example.test/", app_convex_deployment_url, app_fetch_public_http_url],
	])("on %s the app calls %s and %s", async (pageUrl, convexUrl, httpUrl) => {
		vi.stubEnv("VITE_CONVEX_BROWSER_URL", "http://127.0.0.1:3210");
		vi.stubEnv("VITE_CONVEX_BROWSER_HTTP_URL", "http://127.0.0.1:3211");
		vi.stubGlobal("location", new URL(pageUrl));
		vi.resetModules();

		const { app_convex } = await import("./app-convex-client.ts");
		const { app_fetch_main_api_url } = await import("./fetch.ts");

		expect(app_convex.url).toBe(convexUrl);
		expect(app_fetch_main_api_url("/api/chat")).toBe(`${httpUrl}/api/chat`);
	});
});
