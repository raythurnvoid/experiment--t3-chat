import { readFileSync } from "node:fs";
import { check, fingerprint, prepare, tables, packets } from "./plan.mjs";
import { assert_drained } from "./queues.mjs";

// The runner never reads .env files. Bind the private decisions to the intended deployment.
const [command, file, sizeArg] = process.argv.slice(2);
const decisions = JSON.parse(readFileSync(file, "utf8"));
const url = process.env.CONVEX_URL;
const key = process.env.CONVEX_ADMIN_KEY;
check(
	key &&
		url &&
		url === decisions.url &&
		(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(url) || /^http:\/\/127\.0\.0\.1:\d+$/.test(url)),
	"Confirm deployment and decisions",
);
const run = fingerprint(decisions);
const size = Number(sizeArg ?? 200);
const start = Date.now();

async function call(kind, name, args) {
	const before = performance.now();
	const response = await fetch(url + "/api/" + kind, {
		method: "POST",
		redirect: "error",
		headers: { "Content-Type": "application/json", Authorization: "Convex " + key },
		body: JSON.stringify({ path: "migration:" + name, args: [args], format: "convex_encoded_json" }),
	});
	check(response.ok, name + " HTTP " + response.status);
	const result = await response.json();
	if (result.status !== "success") throw Error(name + ": " + result.errorMessage?.split("\n").slice(0, 3).join(" "));
	const value = result.value;
	const usage = Object.fromEntries(Object.entries(value?.metrics ?? {}).map(([k, v]) => [k, v.used]));
	console.log(
		JSON.stringify({
			name,
			phase: args.table ?? value?.phase,
			seq: value?.seq,
			ms: Math.round(performance.now() - before),
			elapsed: Date.now() - start,
			...usage,
		}),
	);
	return value;
}

if (command !== "status") await assert_drained(url, key);
if (command === "queues") process.exit(0);
let status = await call("query", "status", {});
if (status) check(status.run === run, "Different decisions. Resume with the original file.");
if (command === "preview" || (command === "run" && (!status || status.phase === "load"))) {
	check(!status || status.phase === "load", "Already started");
	const data = {};
	for (const table of tables) {
		const rows = (data[table] = []);
		let cursor = null;
		do {
			const page = await call("query", "inventory", { table, cursor });
			rows.push(...page.rows);
			cursor = page.next;
		} while (cursor !== null);
	}
	const plan = prepare(data, decisions);
	const { header, pages } = packets(data, plan);
	if (status) check(fingerprint(header) === fingerprint(status.header), "Frozen input changed");
	console.log(
		JSON.stringify({
			moves: Object.keys(plan.moves).length,
			members: plan.members.length,
			nodes: data.files_nodes.length,
			planRows: header.count,
		}),
	);
	if (command === "run") {
		if (!status) await call("mutation", "start", { run, header });
		let seq = status?.seq ?? 0;
		while (seq < pages.length) {
			await call("mutation", "load", { run, seq, packet: pages[seq] });
			seq++;
		}
		await call("mutation", "seal", { run, seq });
		status = await call("query", "status", {});
	}
}
if (command === "run") {
	while (status.phase !== "done") {
		const batch = status.phase === "files_nodes" ? size : Math.min(size, 50);
		status = await call("mutation", "step", { run, seq: status.seq, size: batch });
	}
} else if (command === "finish") {
	check(status?.phase === "done", "Audit before removing the checkpoint");
	do {
		status = await call("mutation", "finish", { run, seq: status.seq });
	} while (status.more);
} else check(command === "preview" || command === "status", "Expected preview, run, status or finish");
