import { describe, expect, test } from "vitest";

type Kind = "file" | "folder";
type State = "ready" | "pending" | "locked" | "trash" | "away";
type Place = { parentId: string | null; name: string };
type Bytes = { version: string; hash: string; fileId: string | null };
type Row = Place & {
	id: string;
	kind: Kind;
	version: string | null;
	cloudHash: string | null;
	localHash: string | null;
	fileId?: string | null;
	here: boolean;
	leaving: boolean;
	writing: Bytes | null;
	sending: string | null;
	skipped: boolean;
	localPlace: (Place & { parked?: boolean }) | null;
};
type Item = Place & {
	id: string;
	kind: Kind;
	state: State;
	version: string | null;
	readOnly: boolean;
	restricted: boolean;
	hidden: string | null;
};
type Entry = {
	path: string;
	kind: Kind;
	hash?: string;
	textHash?: string;
	fileId: string | null;
	busy?: boolean;
	badName?: string | null;
	skippedInside?: boolean;
	problem?: string | null;
};
type Action = {
	do: string;
	id?: string;
	path?: string;
	from?: string;
	to?: string;
	kind?: Kind;
	parentId?: string | null;
	name?: string;
	version?: string;
	hash?: string;
	expect?: string | null;
	fileId?: string | null;
};
type Change = { in: "base" | "cloud"; id: string; row: (Row & Item) | null };
type Done = { id?: string; version?: string | null; hash?: string; fileId?: string | null };
type Plan = { actions: Action[]; notes: { why: string; id?: string; path?: string }[]; asks: { ask: string }[] };

const { plan_sync, before_action, after_action, action_key } = (await import(
	new URL("../../bonobo-senate-skills/skills/press-api/scripts/sync-plan.mjs", import.meta.url).href
)) as {
	plan_sync: (input: {
		base: Map<string, Row>;
		cloud: Map<string, Item>;
		local: Entry[];
		twoWay: boolean;
		confirmed?: string[];
		rootLost?: boolean;
		wasOneWay?: boolean;
		firstSend?: boolean;
		lastDay?: { deletes: number; sends: number };
		denied?: Set<string>;
		fetched?: Map<string, { version: string; hash: string }>;
		refused?: Map<string, string>;
		unsure?: string[];
		skippedFileIds?: Set<string>;
		conflict_name: (name: string, kind: Kind, attempt: number) => string;
		park_name: (id: string) => string;
	}) => Plan;
	before_action: (action: Action, base: Map<string, Row>, cloud: Map<string, Item>, bytes?: Bytes) => Change[];
	after_action: (action: Action, done: Done, base: Map<string, Row>, cloud: Map<string, Item>) => Change[];
	action_key: (action: Action) => string | null;
};

// #region model
/** A file or folder on the model disk. Like Windows: one item for each name, upper and lower case are the same. */
type DiskNode = {
	name: string;
	kind: Kind;
	fileId: string;
	content: string;
	parent: DiskNode | null;
	children: Map<string, DiskNode>;
	/** The cloud item that sync put here. */
	id?: string;
	movedByUser?: boolean;
	goneBy?: "user" | "sync";
};

/**
 * An item in the model cloud. `state` is its own state, not the one of its folder. `denies`: the server refuses
 * writes, and only the refusal tells that.
 */
type CloudNode = Item & { content: string; history: string[]; denies: boolean };

function random_from(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	return {
		chance: (share: number) => next() < share,
		int: (max: number) => Math.floor(next() * max),
		pick: <T>(list: T[]) => list[Math.floor(next() * list.length)]!,
	};
}
type Random = ReturnType<typeof random_from>;

const without_line_ends = (content: string) => content.replace("|crlf", "");
const is_clean = (name: string) => name === "README.md" || /^[a-z0-9._-]+$/u.test(name);

class Cloud {
	items = new Map<string, CloudNode>();
	count = 0;

	standing(id: string | null): State {
		if (id === null) return "ready";
		const item = this.items.get(id);
		if (!item) return "away";
		const parent = this.standing(item.parentId);
		if (item.state === "away" || item.state === "locked" || parent === "away" || parent === "locked") return "away";
		if (item.state === "trash" && item.restricted) return "away";
		return item.state === "trash" || parent === "trash" ? "trash" : item.state;
	}

	inside(parentId: string | null) {
		return [...this.items.values()].filter(
			(item) => item.parentId === parentId && item.state !== "trash" && item.state !== "away",
		);
	}

	free(parentId: string | null, name: string) {
		return !this.inside(parentId).some((item) => item.name === name);
	}

	is_inside(id: string | null, folderId: string) {
		for (let current = id; current !== null; current = this.items.get(current)?.parentId ?? null) {
			if (current === folderId) return true;
		}
		return false;
	}

	add(kind: Kind, parentId: string | null, name: string, content = "", state: State = "ready") {
		const id = `n${String(++this.count).padStart(4, "0")}`;
		const version = kind === "file" && state === "ready" ? `v${++this.count}` : null;
		const hidden = name === "nul.txt" ? "name-refused" : null;
		this.items.set(id, {
			id,
			kind,
			parentId,
			name,
			state,
			version,
			readOnly: false,
			restricted: false,
			hidden,
			content,
			history: [],
			denies: false,
		});
		return id;
	}

	save(id: string, content: string) {
		const item = this.items.get(id)!;
		item.history.push(item.content);
		item.content = content;
		item.version = `v${++this.count}`;
	}

	path(id: string): string {
		const item = this.items.get(id)!;
		return item.parentId === null ? item.name : `${this.path(item.parentId)}/${item.name}`;
	}

	/** The tree that the caller can see, without the names that this disk cannot hold. */
	visible() {
		const tree = new Map<string, string>();
		for (const item of this.items.values()) {
			if (this.standing(item.id) !== "ready") continue;
			let hidden = false;
			for (let current: string | null = item.id; current !== null; current = this.items.get(current)!.parentId) {
				if (this.items.get(current)!.hidden) hidden = true;
			}
			if (!hidden) tree.set(this.path(item.id), item.kind === "folder" ? "/" : item.content);
		}
		return tree;
	}
}

class Pc {
	root: DiskNode = { name: "", kind: "folder", fileId: "root", content: "", parent: null, children: new Map() };
	safety: string[] = [];
	/** Bytes that the user took from one file to another place. Sync cannot know where they came from. */
	moved = new Set<string>();
	base = new Map<string, Row>();
	view = new Map<string, Item>();
	fetched = new Map<string, { version: string; hash: string }>();
	refused = new Map<string, string>();
	log: string[] = [];
	count = 0;
	denied = new Set<string>();
	skippedName: string | null = null;
	rootLost = false;
	firstSend = false;
	lastDay = { deletes: 0, sends: 0 };
	wasOneWay = false;
	/** Something changed after the last look, so an action may not fit any more. */
	stale = false;

	constructor(
		public cloud: Cloud,
		public options: { device: string; twoWay: boolean; fileIds: boolean },
	) {}

	find(path: string) {
		let node: DiskNode | undefined = this.root;
		for (const name of path === "" ? [] : path.split("/")) node = node?.children.get(name.toLowerCase());
		return node;
	}

	path(node: DiskNode): string {
		return node.parent === null || node.parent === this.root ? node.name : `${this.path(node.parent)}/${node.name}`;
	}

	is_skipped(name: string) {
		return name.toLowerCase() === this.skippedName;
	}

	/** The user adds or removes a skip rule. */
	skip(name: string | null) {
		this.skippedName = name;
		for (const row of this.base.values()) row.skipped = false;
		for (const row of [...this.base.values(), ...this.base.values()]) {
			const parent = this.base.get((row.localPlace ?? row).parentId ?? "");
			if (parent?.skipped || row.name.split("/").some((part) => this.is_skipped(part))) row.skipped = true;
		}
	}

	all(from = this.root): DiskNode[] {
		return [...from.children.values()].flatMap((node) => [node, ...this.all(node)]);
	}

	add(parent: DiskNode, name: string, kind: Kind, content = "", id?: string) {
		const node: DiskNode = {
			name,
			kind,
			fileId: `${this.options.device}${++this.count}`,
			content: kind === "file" ? content : "",
			parent,
			children: new Map(),
			id,
		};
		parent.children.set(name.toLowerCase(), node);
		return node;
	}

	drop(node: DiskNode, by: "user" | "sync") {
		for (const child of [...this.all(node), node]) child.goneBy = by;
		node.parent!.children.delete(node.name.toLowerCase());
	}

	move(node: DiskNode, parent: DiskNode, name: string) {
		node.parent!.children.delete(node.name.toLowerCase());
		node.parent = parent;
		node.name = name;
		parent.children.set(name.toLowerCase(), node);
	}

	scan(): Entry[] {
		const listed = (from: DiskNode): DiskNode[] =>
			[...from.children.values()].flatMap((node) => (this.is_skipped(node.name) ? [] : [node, ...listed(node)]));
		return listed(this.root).map((node) => ({
			path: this.path(node),
			kind: node.kind,
			hash: node.kind === "file" ? node.content : undefined,
			textHash: node.kind === "file" ? without_line_ends(node.content) : undefined,
			fileId: this.options.fileIds ? node.fileId : null,
			badName: is_clean(node.name) ? null : "bad-name",
			problem: node.content.endsWith("|bin") ? "not-text" : null,
			skippedInside: [...node.children.values()].some((child) => this.is_skipped(child.name)),
		}));
	}

	/** Read the cloud the way the feed does: nothing new about items that the caller cannot open. */
	read_cloud() {
		for (const item of this.cloud.items.values()) {
			const { id, kind, parentId, name, version, readOnly, restricted, hidden } = item;
			const facts = { id, kind, parentId, name, restricted, hidden: this.is_skipped(name) ? "skipped" : hidden };
			const standing = this.cloud.standing(id);
			const known = this.view.get(id);
			const parentVisible = parentId === null || ["ready", "trash"].includes(this.cloud.standing(parentId));
			if (standing === "away" && item.state === "trash" && parentVisible) {
				this.view.set(id, { ...facts, state: "trash", version, readOnly });
			} else if (item.state === "locked" && parentVisible) {
				this.view.set(id, { ...facts, state: "locked", version: null, readOnly: false });
			} else if (standing === "away") {
				if (known) this.view.set(id, { ...known, state: "away" });
			} else {
				this.view.set(id, { ...facts, state: item.state, version, readOnly });
			}
		}
		this.stale = false;
	}

	/** The item that sync expected at each path when it made the last plan. */
	expected = new Map<string, string>();

	/** The path of each known file at the last plan. */
	planned = new Map<string, string>();

	plan(extra: { confirmed?: string[]; unsure?: string[]; busy?: string } = {}) {
		const local = this.scan();
		this.planned = new Map(this.all().flatMap((node) => (node.id ? [[node.id, this.path(node).toLowerCase()]] : [])));
		this.expected.clear();
		for (const row of this.base.values()) if (row.here) this.expected.set(this.row_path(row).toLowerCase(), row.id);
		for (const entry of local) if (entry.path === extra.busy) entry.busy = true;
		return plan_sync({
			base: this.base,
			cloud: this.view,
			local,
			twoWay: this.options.twoWay,
			confirmed: extra.confirmed ?? ["mass-delete", "many-sends"],
			rootLost: this.rootLost,
			wasOneWay: this.wasOneWay,
			firstSend: this.firstSend,
			lastDay: this.lastDay,
			unsure: extra.unsure,
			fetched: this.fetched,
			refused: this.refused,
			denied: this.denied,
			skippedFileIds: new Set(this.all().flatMap((node) => (this.is_skipped(node.name) ? [node.fileId] : []))),
			conflict_name: (name, kind, attempt) => {
				const dot = kind === "file" ? name.lastIndexOf(".") : -1;
				const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
				const clean = stem.toLowerCase().replace(/[^a-z0-9._-]/gu, "-");
				return `${clean}.conflict-${this.options.device}-${this.count + attempt}${extension}`;
			},
			park_name: (id) => `.parked-${id}`,
		});
	}

	save_changes(changes: Change[]) {
		for (const change of changes) {
			const table = this[change.in === "base" ? "base" : "view"] as Map<string, Row | Item>;
			if (change.row) table.set(change.id, change.row);
			else table.delete(change.id);
		}
	}

	/** What a download would give now: `null` when the server refuses it. */
	download(action: Action): Bytes | null {
		const item = this.cloud.items.get(action.id!)!;
		if (this.cloud.standing(item.id) !== "ready") return null;
		const fileId = this.options.fileIds ? `${this.options.device}${this.count + 1}` : null;
		return { version: item.version!, hash: item.content, fileId };
	}

	/** The server refuses a write. The client remembers that and plans again. */
	deny(id: string) {
		this.denied.add(id);
		this.stale = true;
		return null;
	}

	/** Do one action like the real client: check first, and answer `null` when it does not fit any more. */
	run(action: Action): Done | null {
		const { cloud } = this;
		const parent = (path: string) => this.find(path.slice(0, Math.max(0, path.lastIndexOf("/"))));
		const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);
		const file_id = (node: DiskNode) => (this.options.fileIds ? node.fileId : null);
		const item = action.id === undefined ? undefined : cloud.items.get(action.id);
		// A file is checked by its bytes, a folder by its file id.
		const fits = (node: DiskNode | undefined): node is DiskNode =>
			node?.kind === action.kind &&
			(node?.kind === "file" ? node.content === action.expect : file_id(node!) === action.fileId);

		switch (action.do) {
			case "forget": {
				// An edit of a file in the Trash becomes a new file.
				const node = this.all().find((each) => each.id === action.id);
				if (node && this.view_standing(action.id!) === "trash") node.id = undefined;
				return {};
			}
			case "settle":
				return {};
			case "join":
				if (!this.find(action.path!)) return null;
				this.find(action.path!)!.id = action.id;
				return {};
			case "make-folder": {
				const folder = parent(action.path!);
				if (folder?.kind !== "folder" || this.find(action.path!)) return null;
				return { fileId: file_id(this.add(folder, last(action.path!), "folder", "", action.id)) };
			}
			case "fetch":
				if (!item || cloud.standing(item.id) !== "ready") return null;
				this.fetched.set(item.id, { version: item.version!, hash: item.content });
				return { version: item.version };
			case "write": {
				const folder = parent(action.path!);
				const old = this.find(action.path!);
				if (!item || cloud.standing(item.id) !== "ready" || folder?.kind !== "folder") return null;
				if (action.expect === null ? old : old?.kind !== "file" || old.content !== action.expect) return null;
				if (old) this.drop(old, "sync");
				const node = this.add(folder, old?.name ?? last(action.path!), "file", item.content, item.id);
				return { version: item.version, hash: item.content, fileId: file_id(node) };
			}
			case "rename":
			case "park":
			case "set-aside": {
				const node = this.find(action.from!);
				const folder = parent(action.to!);
				const target = this.find(action.to!);
				if (!fits(node) || folder?.kind !== "folder" || (target && target !== node)) return null;
				if (action.do === "set-aside") {
					node.id = undefined;
				} else {
					this.take_as(node, action.id!);
					node.movedByUser = false;
				}
				this.move(node, folder, last(action.to!));
				return {};
			}
			case "remove":
			case "remove-folder": {
				const node = this.find(action.path!);
				if (!fits(node) || node.children.size > 0) return null;
				this.drop(node, "sync");
				return {};
			}
			case "to-safety": {
				const node = this.find(action.path!);
				if (!fits(node)) return null;
				for (const saved of [node, ...this.all(node)]) if (saved.kind === "file") this.safety.push(saved.content);
				this.drop(node, "sync");
				return {};
			}
			case "save": {
				const node = this.find(action.path!);
				if (node?.content !== action.hash || !item || cloud.standing(item.id) !== "ready") return null;
				if (item.readOnly || item.version !== action.version) return null;
				if (item.denies) return this.deny(item.id);
				this.take_as(node, item.id);
				cloud.save(item.id, without_line_ends(node.content));
				return { version: item.version, hash: item.content };
			}
			case "send-new":
			case "send-folder": {
				const node = this.find(action.path!);
				const parentId = action.parentId!;
				if (node?.kind !== (action.do === "send-new" ? "file" : "folder")) return null;
				if (node.kind === "file" && node.content !== action.hash) return null;
				if (cloud.standing(parentId) !== "ready" || !cloud.free(parentId, action.name!)) return null;
				expect(is_clean(action.name!)).toBe(true);
				expect(node.content.endsWith("|bin"), "a file that is no text was sent").toBe(false);
				if (parentId !== null && cloud.items.get(parentId)!.denies) {
					this.refused.set(action_key(action)!, "permission_denied");
					this.stale = true;
					return null;
				}
				// A private edit must not become a new file in a place that is open for others.
				if (node.id !== undefined && !node.movedByUser) {
					const known = this.view.get(node.id);
					if (known) expect(this.view_standing(node.id), "an edit of a lost file was sent again").not.toBe("away");
				}
				const id = cloud.add(node.kind, parentId, action.name!, without_line_ends(node.content));
				node.id = id;
				return { id, version: cloud.items.get(id)!.version, hash: without_line_ends(node.content) };
			}
			case "move": {
				if (!item || cloud.standing(item.id) !== "ready" || item.readOnly) return null;
				const known = this.view.get(item.id)!;
				if (item.parentId !== known.parentId || item.name !== known.name) return null;
				const { parentId, name } = action as Place;
				if (cloud.standing(parentId) !== "ready" || !cloud.free(parentId, name)) return null;
				if (cloud.is_inside(parentId, item.id)) return null;
				expect(this.wasOneWay, "a rename from the one-way time was sent").toBe(false);
				if (item.denies) return this.deny(item.id);
				Object.assign(item, { parentId, name });
				cloud.count++;
				return {};
			}
			case "trash": {
				if (!item || cloud.standing(item.id) !== "ready") return null;
				// The real client lists a folder before it deletes it.
				const inside = (id: string): CloudNode[] => cloud.inside(id).flatMap((child) => [child, ...inside(child.id)]);
				const all = [item, ...inside(item.id)];
				for (const each of all) {
					const row = this.base.get(each.id);
					if (!row || row.version !== each.version || row.parentId !== each.parentId || row.name !== each.name)
						return null;
				}
				if (all.some((each) => each.denies)) return this.deny(item.id);
				expect(this.wasOneWay, "a delete from the one-way time was sent").toBe(false);
				const restricted = all.filter((each) => this.view.get(each.id)?.restricted);
				expect(restricted, "a restricted folder went to the Trash").toEqual([]);
				if (all.some((each) => each.restricted)) return null;
				for (const each of all) this.check_user_deleted(each);
				item.state = "trash";
				cloud.count++;
				return {};
			}
			default:
				throw new Error(`Unknown action ${action.do}`);
		}
	}

	view_standing(id: string | null): State {
		if (id === null) return "ready";
		const item = this.view.get(id);
		if (!item) return "away";
		const parent = this.view_standing(item.parentId);
		if (item.state === "away" || item.state === "locked" || item.hidden || parent === "away") return "away";
		if (item.state === "trash" && item.restricted) return "away";
		return item.state === "trash" || parent === "trash" ? "trash" : item.state;
	}

	/** Sync may take a file for an item only when it has the file id or the path of that item. */
	take_as(node: DiskNode, id: string) {
		const isExpected = this.expected.get(this.path(node).toLowerCase()) === id;
		if (node.id === id) return;
		if (this.options.fileIds && !isExpected && this.base.get(id)?.fileId !== node.fileId)
			throw new Error(`${this.path(node)} is not ${id}`);
		for (const other of this.all()) if (other.id === id) other.id = undefined;
		node.id = id;
	}

	/** Only a delete by the user may put a cloud item into the Trash. */
	check_user_deleted(item: CloudNode) {
		const node = this.all().find((each) => each.id === item.id);
		if (!node) return;
		// The user moved it, and then a program replaced it. That is a delete plus a new file.
		if (node.movedByUser && node.fileId !== this.base.get(item.id)?.fileId) return;
		// Sync does not look into a skipped folder, so a move into it is a delete.
		if (
			this.path(node.parent!)
				.split("/")
				.some((name) => this.is_skipped(name))
		)
			return;
		// The user put this file over another known file. Sync then reads it as an edit of that file.
		const path = this.planned.get(item.id)!;
		const replaces = this.expected.get(path);
		expect(
			(replaces !== undefined && replaces !== item.id) || node.kind !== item.kind,
			`${item.id} went to the Trash, but it is at ${path}`,
		).toBe(true);
	}

	/** The path where sync expects an item. A folder can be a new one that the user put at the old path. */
	row_path(row: Row): string {
		const { parentId, name } = row.localPlace ?? row;
		if (parentId === null) return name;
		const folder = this.all().find((node) => node.id === parentId);
		const parent = this.base.get(parentId);
		return `${folder ? this.path(folder) : parent ? this.row_path(parent) : "?"}/${name}`;
	}
}

/** What happened in the last seed, to read a failure. */
let story: string[] = [];
let last_state = () => "";

function describe_pc(pc: Pc) {
	return [
		JSON.stringify(pc.options),
		...[...pc.base.values()].map((row) => `row ${JSON.stringify(row)}`),
		`disk: ${pc
			.all()
			.map((node) => `${pc.path(node)}=${node.content}(${node.id} ${node.fileId})`)
			.join(", ")}`,
	].join("\n");
}

/** Every text that the user wrote and that is on this disk or in its safety folder. */
function user_texts(pc: Pc) {
	return [...pc.all().map((node) => node.content), ...pc.safety].filter((content) => content.startsWith("user"));
}

function has_text(pcs: Pc[], cloud: Cloud, text: string) {
	const plain = without_line_ends(text);
	return (
		[...cloud.items.values()].some((item) => item.content === plain || item.history.includes(plain)) ||
		pcs.some((pc) => user_texts(pc).some((other) => other === text || without_line_ends(other) === plain))
	);
}

type Chaos = { random: Random; between: () => void; stops: boolean };

/** Run plans until nothing is left to do. `chaos` changes things between two actions and stops the client. */
function sync(pc: Pc, chaos?: Chaos) {
	pc.read_cloud();
	for (let turn = 0; ; turn++) {
		if (turn > 300) throw new Error(`The plan never becomes empty. Last actions:\n${pc.log.slice(-12).join("\n")}`);
		const calm = !chaos || turn > 60;
		const extra: Parameters<Pc["plan"]>[0] = {};
		if (!calm && chaos.random.chance(0.1)) {
			const node = chaos.random.pick([pc.root, ...pc.all()]);
			if (chaos.random.chance(0.5)) extra.busy = pc.path(node);
			else extra.unsure = [pc.path(node)];
		}
		const plan = pc.plan(extra);
		if (plan.actions.length === 0) {
			if (extra.busy !== undefined || extra.unsure || pc.stale) {
				pc.read_cloud();
				continue;
			}
			return plan;
		}

		for (const [index, action] of plan.actions.entries()) {
			if (!calm && chaos.random.chance(0.12)) {
				chaos.between();
				pc.stale = true;
			}
			const stop = !calm && chaos.stops && chaos.random.chance(0.12) ? chaos.random.pick(["before", "after"]) : null;
			const texts = user_texts(pc);
			const bytes = action.do === "write" ? pc.download(action) : undefined;
			if (bytes !== null) pc.save_changes(before_action(action, pc.base, pc.view, bytes));
			pc.log.push(`${pc.options.device} ${stop ? `[stop ${stop}] ` : ""}${JSON.stringify(action)}`);
			story.push(pc.log.at(-1)!);
			const done = stop === "before" ? null : pc.run(action);
			// Two moves of one plan can put two folders inside each other. The server refuses the second one.
			const isCircle = action.do === "move" && plan.actions.slice(0, index).some((other) => other.do === "move");
			if (done === null && !stop && !pc.stale && !isCircle) {
				throw new Error(`An action did not fit:\n${pc.log.slice(-12).join("\n")}`);
			}
			for (const text of texts) {
				if (!has_text([pc], pc.cloud, text)) throw new Error(`Lost ${text} with ${JSON.stringify(action)}`);
			}
			if (done === null || stop) {
				// A stopped client starts from its saved state and reads the cloud again.
				if (stop) pc.fetched.clear();
				// Without the answer, sync cannot know which cloud file this is.
				if (stop && action.do.startsWith("send-") && done) pc.find(action.path!)!.id = undefined;
				pc.read_cloud();
				break;
			}
			pc.save_changes(after_action(action, done, pc.base, pc.view));
		}
	}
}
// #endregion model

// #region case table
/** A synced folder "d" with two files. */
function start(twoWay: boolean) {
	const cloud = new Cloud();
	const d = cloud.add("folder", null, "d");
	const a = cloud.add("file", d, "a.md", "cloud-a");
	const b = cloud.add("file", d, "b.md", "cloud-b");
	const pc = new Pc(cloud, { device: "pc1", twoWay, fileIds: true });
	sync(pc);
	pc.log = [];
	return { cloud, pc, d, a, b, folder: pc.find("d")! };
}
type Start = ReturnType<typeof start>;

function edit(pc: Pc, path: string, content: string) {
	pc.find(path)!.content = content;
}

function rename(pc: Pc, from: string, name: string) {
	const node = pc.find(from)!;
	pc.move(node, node.parent!, name);
	node.movedByUser = true;
}

function remove(pc: Pc, path: string) {
	pc.drop(pc.find(path)!, "user");
}

const without_count = (path: string) => path.replace(/-pc1-\d+/u, "");

function on_disk(pc: Pc) {
	return pc
		.all()
		.map((node) => without_count(pc.path(node)) + (node.kind === "folder" ? "/" : `=${node.content}`))
		.sort();
}

function in_cloud(cloud: Cloud) {
	return [...cloud.visible()]
		.map(([path, content]) => without_count(path) + (content === "/" ? content : `=${content}`))
		.sort();
}

type Outcome = { disk: string[]; cloud?: string[]; safety?: string[]; why?: string[] };
type Case = { title: string; change: (start: Start) => void; oneWay: Outcome; twoWay?: Outcome };

const BOTH = ["d/", "d/a.md=cloud-a", "d/b.md=cloud-b"];
const ONLY_B = ["d/", "d/b.md=cloud-b"];
const EDITED = ["d/", "d/a.md=user-a", "d/b.md=cloud-b"];
const SAVED = ["d/", "d/a.md=cloud-a2", "d/b.md=cloud-b"];
const RENAMED = ["d/", "d/b.md=cloud-b", "d/c.md=cloud-a"];
const CONFLICT = ["d/", "d/a.conflict.md=user-a", "d/a.md=cloud-a2", "d/b.md=cloud-b"];

/** The rows of the case table in the sync plan. Without `twoWay` both directions end the same. */
const cases: Case[] = [
	{
		title: "1: changed in the cloud",
		change: ({ cloud, a }) => cloud.save(a, "cloud-a2"),
		oneWay: { disk: SAVED },
	},
	{
		title: "2: changed here",
		change: ({ pc }) => edit(pc, "d/a.md", "user-a"),
		oneWay: { disk: EDITED, cloud: BOTH, why: ["changed-here"] },
		twoWay: { disk: EDITED },
	},
	{
		title: "3: changed on both sides, same bytes",
		change: ({ cloud, pc, a }) => {
			cloud.save(a, "user-a");
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: EDITED },
	},
	{
		title: "4: changed on both sides",
		change: ({ cloud, pc, a }) => {
			cloud.save(a, "cloud-a2");
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: CONFLICT, cloud: SAVED, why: ["only-here"] },
		twoWay: { disk: CONFLICT },
	},
	{
		title: "5: deleted in the cloud",
		change: ({ cloud, a }) => (cloud.items.get(a)!.state = "trash"),
		oneWay: { disk: ONLY_B },
	},
	{
		title: "6: in the cloud Trash, changed here",
		change: ({ cloud, pc, a }) => {
			cloud.items.get(a)!.state = "trash";
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: EDITED, cloud: ONLY_B, why: ["edited-in-trash"] },
		twoWay: { disk: EDITED },
	},
	{
		title: "7: gone without the word Trash, changed here",
		change: ({ cloud, pc, a }) => {
			cloud.items.get(a)!.state = "away";
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: ONLY_B, safety: ["user-a"] },
	},
	{
		title: "8: a new file in a folder that is gone without the word Trash",
		change: ({ cloud, pc, d, folder }) => {
			cloud.items.get(d)!.state = "away";
			pc.add(folder, "new.md", "file", "user-new");
		},
		oneWay: { disk: [], safety: ["user-new"] },
	},
	{
		title: "9: a new file in a folder that is in the Trash",
		change: ({ cloud, pc, d, folder }) => {
			cloud.items.get(d)!.state = "trash";
			pc.add(folder, "new.md", "file", "user-new");
		},
		oneWay: { disk: ["d/", "d/new.md=user-new"], cloud: [], why: ["folder-kept", "only-here"] },
		twoWay: { disk: ["d/", "d/new.md=user-new"] },
	},
	{
		title: "10: another file took the path",
		change: ({ cloud, a, d }) => {
			cloud.items.get(a)!.state = "trash";
			cloud.add("file", d, "a.md", "cloud-a2");
		},
		oneWay: { disk: SAVED },
	},
	{
		title: "10: another file took the path, changed here",
		change: ({ cloud, pc, a, d }) => {
			cloud.items.get(a)!.state = "trash";
			cloud.add("file", d, "a.md", "cloud-a2");
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: CONFLICT, cloud: SAVED, why: ["only-here"] },
		twoWay: { disk: CONFLICT },
	},
	{
		title: "11: deleted here",
		change: ({ pc }) => remove(pc, "d/a.md"),
		oneWay: { disk: BOTH },
		twoWay: { disk: ONLY_B },
	},
	{
		title: "12: deleted here, changed in the cloud",
		change: ({ cloud, pc, a }) => {
			remove(pc, "d/a.md");
			cloud.save(a, "cloud-a2");
		},
		oneWay: { disk: SAVED },
	},
	{
		title: "12: deleted here, renamed in the cloud",
		change: ({ cloud, pc, a }) => {
			remove(pc, "d/a.md");
			cloud.items.get(a)!.name = "c.md";
		},
		oneWay: { disk: RENAMED },
	},
	{
		title: "13: deleted on both sides",
		change: ({ cloud, pc, a }) => {
			remove(pc, "d/a.md");
			cloud.items.get(a)!.state = "trash";
		},
		oneWay: { disk: ONLY_B },
	},
	{
		title: "15: renamed here",
		change: ({ pc }) => rename(pc, "d/a.md", "c.md"),
		oneWay: { disk: BOTH },
		twoWay: { disk: RENAMED },
	},
	{
		title: "16: renamed on both sides",
		change: ({ cloud, pc, a }) => {
			rename(pc, "d/a.md", "other.md");
			cloud.items.get(a)!.name = "c.md";
		},
		oneWay: { disk: RENAMED },
	},
	{
		title: "17: renamed here to a name that the cloud refuses, and changed",
		change: ({ pc }) => {
			rename(pc, "d/a.md", "My a.md");
			edit(pc, "d/My a.md", "user-a");
		},
		oneWay: { disk: EDITED, cloud: BOTH, why: ["changed-here"] },
		twoWay: { disk: ["d/", "d/My a.md=user-a", "d/b.md=cloud-b"], cloud: EDITED, why: ["bad-name"] },
	},
	{
		title: "18: renamed here to a path that another cloud item has now",
		change: ({ cloud, pc, d }) => {
			rename(pc, "d/a.md", "c.md");
			cloud.add("file", d, "c.md", "cloud-c");
		},
		oneWay: { disk: [...BOTH, "d/c.md=cloud-c"] },
	},
	{
		title: "19: exists only here",
		change: ({ pc, folder }) => {
			pc.add(folder, "c.md", "file", "user-c");
			pc.add(folder, "My c.md", "file", "user-my-c");
		},
		oneWay: { disk: ["d/", "d/My c.md=user-my-c", ...BOTH.slice(1), "d/c.md=user-c"], cloud: BOTH, why: ["only-here"] },
		twoWay: {
			disk: ["d/", "d/My c.md=user-my-c", ...BOTH.slice(1), "d/c.md=user-c"],
			cloud: [...BOTH, "d/c.md=user-c"],
			why: ["bad-name"],
		},
	},
	{
		title: "20: new on both sides, same bytes",
		change: ({ cloud, pc, d, folder }) => {
			pc.add(folder, "c.md", "file", "user-c");
			cloud.add("file", d, "c.md", "user-c");
		},
		oneWay: { disk: [...BOTH, "d/c.md=user-c"] },
	},
	{
		title: "20: new on both sides, other bytes",
		change: ({ cloud, pc, d, folder }) => {
			pc.add(folder, "c.md", "file", "user-c");
			cloud.add("file", d, "c.md", "cloud-c");
		},
		oneWay: {
			disk: [...BOTH, "d/c.conflict.md=user-c", "d/c.md=cloud-c"],
			cloud: [...BOTH, "d/c.md=cloud-c"],
			why: ["only-here"],
		},
		twoWay: { disk: [...BOTH, "d/c.conflict.md=user-c", "d/c.md=cloud-c"] },
	},
	{
		title: "21: a file here, a folder with the same path in the cloud",
		change: ({ cloud, pc, d, folder }) => {
			pc.add(folder, "c", "file", "user-c");
			cloud.add("folder", d, "c");
		},
		oneWay: { disk: [...BOTH, "d/c.conflict=user-c", "d/c/"], cloud: [...BOTH, "d/c/"], why: ["only-here"] },
		twoWay: { disk: [...BOTH, "d/c.conflict=user-c", "d/c/"] },
	},
	{
		title: "22: read-only in the cloud, changed here",
		change: ({ cloud, pc, a }) => {
			cloud.items.get(a)!.readOnly = true;
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: EDITED, cloud: BOTH, why: ["read-only"] },
	},
	{
		title: "22: read-only in the cloud, changed on both sides",
		change: ({ cloud, pc, a }) => {
			cloud.items.get(a)!.readOnly = true;
			cloud.save(a, "cloud-a2");
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: CONFLICT, cloud: SAVED, why: ["only-here"] },
		twoWay: { disk: CONFLICT },
	},
	{
		title: "23: read-only in the cloud, deleted and renamed here",
		change: ({ cloud, pc, a, b }) => {
			cloud.items.get(a)!.readOnly = true;
			cloud.items.get(b)!.readOnly = true;
			remove(pc, "d/a.md");
			rename(pc, "d/b.md", "c.md");
		},
		oneWay: { disk: BOTH },
	},
	{
		title: "24: access to a folder lost",
		change: ({ cloud, d }) => (cloud.items.get(d)!.state = "locked"),
		oneWay: { disk: [], why: ["locked"] },
	},
	{
		title: "25: access to a folder lost, changed here",
		change: ({ cloud, pc, d }) => {
			cloud.items.get(d)!.state = "locked";
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: [], safety: ["user-a"], why: ["locked"] },
	},
	{
		title: "27: the new cloud file is still uploading",
		change: ({ cloud, a, d }) => {
			cloud.items.get(a)!.state = "trash";
			cloud.add("file", d, "a.md", "cloud-a2", "pending");
		},
		oneWay: { disk: BOTH, cloud: ONLY_B, why: ["pending"] },
	},
	{
		title: "29: the cloud refuses the save",
		change: ({ cloud, pc, a }) => {
			cloud.items.get(a)!.denies = true;
			edit(pc, "d/a.md", "user-a");
		},
		oneWay: { disk: EDITED, cloud: BOTH, why: ["changed-here"] },
		twoWay: { disk: EDITED, cloud: BOTH, why: ["refused"] },
	},
];

describe("plan_sync with the case table", () => {
	for (const { title, change, ...outcomes } of cases) {
		for (const twoWay of [false, true]) {
			test(`${title} (${twoWay ? "two-way" : "one-way"})`, () => {
				const state = start(twoWay);
				change(state);
				const { notes } = sync(state.pc);

				const { disk, cloud = disk, safety = [], why = [] } = (twoWay && outcomes.twoWay) || outcomes.oneWay;
				expect(on_disk(state.pc)).toEqual(disk);
				expect(in_cloud(state.cloud)).toEqual(cloud);
				expect(state.pc.safety).toEqual(safety);
				expect([...new Set(notes.map((note) => note.why))].sort()).toEqual(why);
			});
		}
	}

	test("14: a rename in the cloud needs no download", () => {
		const { cloud, pc, d } = start(false);
		cloud.items.get(d)!.name = "e";
		sync(pc);

		expect(on_disk(pc)).toEqual(["e/", "e/a.md=cloud-a", "e/b.md=cloud-b"]);
		expect(pc.log).toHaveLength(1);
	});

	test("24: files of a lost folder go before anything is downloaded", () => {
		const { cloud, pc, d } = start(false);
		cloud.add("file", null, "big.md", "cloud-big");
		cloud.items.get(d)!.state = "locked";
		pc.read_cloud();

		expect(pc.plan().actions.map((action) => action.do)).toEqual(["remove", "remove", "write"]);
	});

	test("28: files in a folder that cannot be read are not deleted", () => {
		const { cloud, pc, a } = start(true);
		remove(pc, "d/a.md");
		remove(pc, "d/b.md");
		cloud.save(a, "cloud-a2");
		pc.read_cloud();

		expect(pc.plan({ unsure: ["d"] }).actions).toEqual([]);
	});
});

/** Do the first action of the next plan and stop before its result is saved. */
function stop_after_first_action(pc: Pc) {
	pc.read_cloud();
	const action = pc.plan().actions[0]!;
	const bytes = action.do === "write" ? pc.download(action)! : undefined;
	pc.save_changes(before_action(action, pc.base, pc.view, bytes));
	expect(pc.run(action)).not.toBeNull();
	return action.do;
}

describe("plan_sync after a stop", () => {
	test("a file that sync removed comes back after a restore, and does not go to the Trash", () => {
		const { cloud, pc, a } = start(true);
		cloud.items.get(a)!.state = "trash";
		expect(stop_after_first_action(pc)).toBe("remove");
		cloud.items.get(a)!.state = "ready";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("a file that sync wrote is not sent as a new one after the access is lost", () => {
		const { cloud, pc, d } = start(true);
		const id = cloud.add("file", d, "secret.md", "cloud-secret");
		expect(stop_after_first_action(pc)).toBe("write");
		cloud.items.get(id)!.state = "away";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});
});

describe("plan_sync with folders that swap their names here", () => {
	test("files of a restricted folder do not move to the open folder", () => {
		const { cloud, pc } = start(true);
		const secret = cloud.add("folder", null, "secret");
		cloud.items.get(secret)!.restricted = true;
		cloud.add("file", secret, "plan.md", "cloud-plan");
		sync(pc);
		rename(pc, "secret", "tmp");
		rename(pc, "d", "secret");
		rename(pc, "tmp", "d");
		const before = in_cloud(cloud);
		sync(pc);

		expect(in_cloud(cloud)).toEqual(before);
		expect(on_disk(pc)).toEqual(before.sort());
	});
});

describe("plan_sync asks first", () => {
	test("a mass delete waits, also in small parts, and other actions go on", () => {
		const { cloud, pc, a, d, folder } = start(true);
		for (let index = 0; index < 18; index++) cloud.add("file", d, `n${index}.md`, `cloud-${index}`);
		sync(pc);
		cloud.save(a, "cloud-a2");
		for (let index = 0; index < 6; index++) remove(pc, `d/n${index}.md`);
		pc.add(folder, "new.md", "file", "user-new");
		pc.read_cloud();

		const first = pc.plan({ confirmed: [] });
		expect(first.asks).toEqual([]);
		expect(first.actions.filter((action) => action.do === "trash")).toHaveLength(6);

		pc.lastDay = { deletes: 9, sends: 0 };
		const second = pc.plan({ confirmed: [] });
		expect(second.asks).toEqual([{ ask: "mass-delete", files: 15 }]);
		expect(second.actions.map((action) => action.do).sort()).toEqual(["send-new", "write"]);
	});

	test("many sends wait, and the count is for the whole day", () => {
		const { pc, folder } = start(true);
		pc.add(folder, "new.md", "file", "user-new");
		pc.lastDay = { deletes: 0, sends: 99 };
		expect(pc.plan({ confirmed: [] }).asks).toEqual([]);

		pc.lastDay = { deletes: 0, sends: 100 };
		expect(pc.plan({ confirmed: [] })).toMatchObject({ actions: [], asks: [{ ask: "many-sends", files: 101 }] });
	});

	test("the first two-way sync does not send old local files", () => {
		const cloud = new Cloud();
		cloud.add("file", null, "a.md", "cloud-a");
		const pc = new Pc(cloud, { device: "pc1", twoWay: true, fileIds: true });
		pc.add(pc.root, "old.md", "file", "user-old");
		pc.firstSend = true;
		pc.read_cloud();

		const plan = pc.plan({ confirmed: [] });
		expect(plan.asks).toEqual([{ ask: "first-send", files: 1 }]);
		expect(plan.actions.map((action) => action.do)).toEqual(["write"]);
	});
});
// #endregion case table

// #region random trees
const cloudNames = ["a.md", "b.md", "c.md", "README.md", "readme.md", "n", "x", "y", "nul.txt"];
const localNames = ["a.md", "b.md", "c.md", "A.md", "My a.md", "readme.md", "n", "x", "y", "X", "My folder"];

function change_cloud(cloud: Cloud, random: Random) {
	const items = [...cloud.items.values()];
	const folders = [
		null,
		...items.filter((item) => item.kind === "folder" && item.state === "ready").map((item) => item.id),
	];
	const parentId = random.pick(folders);
	const name = random.pick(cloudNames);
	const item = items.length > 0 ? random.pick(items) : undefined;
	const text = `cloud${++cloud.count}`;
	const action = random.int(18);
	story.push(`cloud change ${action}: ${item?.id} ${item?.name} (${item?.state}) -> ${parentId}/${name} ${text}`);
	if (!item || action <= 2) {
		if (cloud.free(parentId, name)) cloud.add(random.chance(0.35) ? "folder" : "file", parentId, name, text);
	} else if (action <= 5) {
		if (item.kind === "file" && item.state === "ready" && !item.readOnly) cloud.save(item.id, text);
	} else if (action <= 8) {
		if (item.state !== "ready" || !cloud.free(parentId, name) || cloud.is_inside(parentId, item.id)) return;
		Object.assign(item, { parentId, name, hidden: name === "nul.txt" ? "name-refused" : null });
	} else if (action === 9) {
		// Two items change their names with each other.
		const other = random.pick(items);
		if (other === item || other.state !== "ready" || item.state !== "ready") return;
		if (cloud.is_inside(other.id, item.id) || cloud.is_inside(item.id, other.id)) return;
		const place = { parentId: item.parentId, name: item.name, hidden: item.hidden };
		Object.assign(item, { parentId: other.parentId, name: other.name, hidden: other.hidden });
		Object.assign(other, place);
	} else if (action === 10) {
		// Turn two folders inside out.
		const inner = cloud.inside(item.id).find((child) => child.kind === "folder" && child.state === "ready");
		if (item.state !== "ready" || !inner || !cloud.free(inner.id, item.name)) return;
		const place = { parentId: item.parentId, name: item.name, hidden: item.hidden };
		item.state = "trash";
		const free = cloud.free(place.parentId, place.name);
		item.state = "ready";
		if (!free) return;
		Object.assign(item, { parentId: inner.id });
		Object.assign(inner, place);
	} else if (action === 11) {
		if (item.state === "ready") item.state = "trash";
		else if (item.state === "trash" && cloud.free(item.parentId, item.name)) item.state = "ready";
	} else if (action === 12) {
		if (item.state === "ready") item.state = random.chance(0.6) ? "locked" : "away";
		else if (item.state === "locked") item.state = "ready";
	} else if (action === 13) {
		item.readOnly = !item.readOnly;
	} else if (action === 14) {
		// "Replace" in the app: the old file goes to the Trash, the new one is still uploading.
		if (item.kind !== "file" || item.state !== "ready") return;
		item.state = "trash";
		cloud.add("file", item.parentId, item.name, text, "pending");
	} else if (action === 15) {
		for (const each of items) if (each.state === "pending") finish_upload(cloud, each);
	} else if (action === 16) {
		if (item.kind === "folder") item.restricted = !item.restricted;
	} else {
		item.denies = !item.denies;
	}
}

function finish_upload(cloud: Cloud, item: CloudNode) {
	item.state = "ready";
	item.version = `v${++cloud.count}`;
}

function change_disk(pc: Pc, random: Random) {
	const nodes = pc.all().filter((node) => !node.name.startsWith(".parked"));
	const folder = random.pick([pc.root, ...nodes.filter((node) => node.kind === "folder")]);
	const node = nodes.length > 0 ? random.pick(nodes) : undefined;
	const name = random.pick(localNames);
	const taken = folder.children.get(name.toLowerCase());
	const text = `user-${pc.options.device}-${++pc.count}`;
	const action = random.int(11);
	story.push(
		`${pc.options.device} change ${action}: ${node && pc.path(node)} (${node?.id}) -> ${pc.path(folder)}/${name} ${text}`,
	);
	const mark_moved = (moved: DiskNode) => {
		for (const each of [moved, ...pc.all(moved)]) {
			each.movedByUser = true;
			pc.moved.add(each.content);
		}
	};
	if (!node || action <= 1) {
		if (!taken) pc.add(folder, name, random.chance(0.3) ? "folder" : "file", text);
	} else if (action <= 3) {
		if (node.kind === "file") node.content = random.chance(0.1) ? `${text}|bin` : text;
	} else if (action === 4) {
		// A program that writes a new file and puts it over the old one.
		if (node.kind !== "file") return;
		const { parent, id, movedByUser } = node;
		pc.drop(node, "user");
		pc.add(parent!, node.name, "file", text, id).movedByUser = movedByUser;
	} else if (action === 5) {
		if (node.kind === "file" && !/\|(?:crlf|bin)$/u.test(node.content)) node.content += "|crlf";
	} else if (action <= 7) {
		for (let current: DiskNode | null = folder; current; current = current.parent) if (current === node) return;
		if (taken && taken !== node) return;
		pc.move(node, folder, name);
		mark_moved(node);
	} else if (action === 8) {
		// A file goes over another file.
		if (node.kind !== "file" || !taken || taken === node || taken.kind !== "file") return;
		pc.drop(taken, "user");
		pc.move(node, folder, name);
		mark_moved(node);
	} else if (action === 9) {
		pc.drop(node, "user");
	} else {
		const other = random.pick(nodes);
		const contains = (a: DiskNode, b: DiskNode) => [a, ...pc.all(a)].includes(b);
		if (contains(node, other) || contains(other, node)) return;
		const [first, second] = [node.parent!, other.parent!];
		const [firstName, secondName] = [node.name, other.name];
		first.children.delete(firstName.toLowerCase());
		second.children.delete(secondName.toLowerCase());
		Object.assign(node, { parent: second, name: secondName });
		Object.assign(other, { parent: first, name: firstName });
		second.children.set(secondName.toLowerCase(), node);
		first.children.set(firstName.toLowerCase(), other);
		mark_moved(node);
		mark_moved(other);
	}
}

/** After a calm sync, the disk and the cloud must agree, except for what the notes name. */
function check_result(pc: Pc, plan: Plan) {
	const { cloud } = pc;
	expect(plan.actions).toEqual([]);
	const noted = new Set(plan.notes.flatMap((note) => (note.path === undefined ? [] : [note.path.toLowerCase()])));
	if (pc.skippedName !== null) return;
	const clashes = new Set(plan.notes.flatMap((note) => (note.why === "name-clash" ? [note.id!] : [])));
	const keptNames = [...pc.base.values()].filter((row) => row.localPlace);

	const disk = new Map(pc.all().map((node) => [pc.path(node), node]));
	const has_clash = (id: string | null): boolean =>
		id !== null && (clashes.has(id) || has_clash(cloud.items.get(id)!.parentId));

	const wanted = new Map<string, string>();
	for (const item of cloud.items.values()) {
		if (!cloud.visible().has(cloud.path(item.id)) || has_clash(item.id) || cloud.standing(item.id) !== "ready")
			continue;
		wanted.set(cloud.path(item.id), item.kind === "folder" ? "/" : item.content);
	}

	if (keptNames.length === 0) {
		for (const [path, content] of wanted) {
			const node = disk.get(path) ?? pc.find(path);
			expect(node, `${path} is missing on the disk`).toBeDefined();
			if (noted.has(path.toLowerCase())) continue;
			expect(node!.kind === "folder" ? "/" : without_line_ends(node!.content), path).toBe(content);
		}
		const lower = new Set([...wanted.keys()].map((path) => path.toLowerCase()));
		for (const path of disk.keys()) {
			const explained = path.split("/").some((_, index, names) => {
				const above = names
					.slice(0, index + 1)
					.join("/")
					.toLowerCase();
				return noted.has(above);
			});
			expect(lower.has(path.toLowerCase()) || explained, `${path} is only on the disk, without a note`).toBe(true);
		}
	}

	// After the access is lost, no unchanged copy stays here.
	for (const node of pc.all()) {
		if (node.kind !== "file" || node.id === undefined || node.movedByUser) continue;
		if (!node.content.startsWith("cloud") || node.content.endsWith("|crlf") || pc.moved.has(node.content)) continue;
		expect(cloud.standing(node.id), `${pc.path(node)} is still here`).not.toBe("away");
	}
	for (const content of pc.safety) {
		const mayStay = content.startsWith("user") || content.endsWith("|crlf") || pc.moved.has(content);
		expect(mayStay, `${content} is in the safety folder`).toBe(true);
	}
	expect(
		pc
			.all()
			.map((node) => node.name)
			.filter((name) => name.startsWith(".parked")),
	).toEqual([]);
}

function run_seed(seed: number) {
	story = [];
	const random = random_from(seed);
	const cloud = new Cloud();
	const twoWay = random.chance(0.6);
	const startsOneWay = twoWay && random.chance(0.2);
	// The client refuses two-way on a disk without file ids.
	const fileIds = twoWay || random.chance(0.6);
	const pcs = ["pc1", "pc2"].slice(0, twoWay && random.chance(0.5) ? 2 : 1);
	const clients = pcs.map((device) => new Pc(cloud, { device, twoWay: twoWay && !startsOneWay, fileIds }));
	last_state = () => clients.map(describe_pc).join("\n");
	const stops = random.chance(0.6);

	for (let index = random.int(8); index > 0; index--) change_cloud(cloud, random);
	for (const pc of clients) sync(pc);
	for (let round = 1 + random.int(4); round > 0; round--) {
		for (let index = random.int(6); index > 0; index--) change_cloud(cloud, random);
		for (const pc of clients) {
			for (let index = random.int(6); index > 0; index--) change_disk(pc, random);
		}
		for (const pc of clients) {
			if (twoWay && !pc.options.twoWay) {
				pc.options.twoWay = true;
				pc.wasOneWay = true;
			}
			if (random.chance(0.1)) pc.skip(pc.skippedName === null ? random.pick(["b.md", "x", "readme.md"]) : null);
			const between = () => (random.chance(0.5) ? change_disk(pc, random) : change_cloud(cloud, random));
			sync(pc, random.chance(0.7) ? { random, between, stops } : undefined);
			pc.wasOneWay = false;
		}
	}

	// Now nobody changes anything. All PCs must come to rest.
	for (const pc of clients) if (random.chance(0.8)) pc.skip(null);
	for (const item of cloud.items.values()) if (item.state === "pending") finish_upload(cloud, item);
	for (let turn = 0; ; turn++) {
		if (turn > 6) throw new Error("The PCs answer each other for ever");
		const before = cloud.count;
		const plans = clients.map((pc) => sync(pc));
		if (cloud.count !== before) continue;
		clients.forEach((pc, index) => {
			pc.read_cloud();
			story.push(`notes ${JSON.stringify(plans[index]!.notes)}`);
			check_result(pc, { ...plans[index]!, actions: pc.plan().actions });
		});

		// Somebody takes the whole synced folder away from the caller.
		for (const pc of clients) {
			if (pc.skippedName !== null) continue;
			const texts = user_texts(pc);
			pc.rootLost = true;
			sync(pc);
			expect(pc.all().map((node) => pc.path(node))).toEqual([]);
			for (const text of texts) expect(has_text([pc], cloud, text), `${text} is lost`).toBe(true);
		}
		return;
	}
}

describe("plan_sync with random trees", () => {
	// Use SYNC_SEEDS and SYNC_FIRST_SEED for a long run or to repeat one seed.
	const first = Number(process.env.SYNC_FIRST_SEED ?? 1);
	const seeds = Number(process.env.SYNC_SEEDS ?? 10_000);

	test(
		"comes to rest, loses no edit, sends no lost file, deletes only what the user deleted",
		{ timeout: 3_600_000 },
		async () => {
			const failures: string[] = [];
			for (let seed = first; seed < first + seeds; seed++) {
				try {
					if (process.env.SYNC_TRACE) (await import("node:fs")).writeFileSync(process.env.SYNC_TRACE, String(seed));
					run_seed(seed);
				} catch (error) {
					failures.push(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`);
					if (seeds === 1) failures.push(story.join("\n"), last_state());
					if (failures.length >= 5) break;
				}
			}
			expect(failures.join("\n\n")).toBe("");
		},
	);
});
// #endregion random trees
