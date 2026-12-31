import { writeFileSync } from "node:fs";

import { describe, expect, test } from "vitest";

type Kind = "file" | "folder";
type State = "ready" | "pending" | "locked" | "trash" | "away";
type Place = { parentId: string | null; name: string };
type Bytes = { version: string; hash: string; fileId: string | null; id?: string };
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
	localPlace: (Place & { folderFileId?: string | null; parked?: boolean; aside?: boolean }) | null;
};
type Item = Place & {
	id: string;
	kind: Kind;
	state: State;
	version: string | null;
	readOnly: boolean;
	restricted?: boolean;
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
	folderFileId?: string | null;
	there?: string | null;
	instead?: string;
	localPlace?: Row["localPlace"];
	files?: number;
};
type Change = { in: "base" | "cloud"; id: string; row: (Row & Item) | null };
type Done = { id?: string; version?: string | null; hash?: string; fileId?: string | null };
type Note = { why: string; id?: string; path?: string };
type Plan = {
	actions: Action[];
	notes: Note[];
	asks: { ask: string; files: number }[];
	waiting: { id?: string; path?: string; ask?: string }[];
};

const { plan_sync, before_action, after_action } = (await import(
	new URL("../../bonobo-senate-skills/skills/press-api/scripts/sync-plan.mjs", import.meta.url).href
)) as {
	plan_sync: (input: {
		base: Map<string, Row>;
		cloud: Map<string, Item>;
		local: Entry[];
		twoWay: boolean;
		confirmed?: string[];
		rootLost?: boolean;
		lastDay?: { deletes: number; sends: number };
		fetched?: Map<string, { version: string; hash: string }>;
		inTrash?: Map<string, boolean>;
		unsure?: string[];
		skippedFileIds?: Set<string>;
		caseSensitive?: boolean;
		is_left?: (action: Action) => boolean;
		conflict_name: (name: string, kind: Kind, attempt: number) => string;
		park_name: (id: string) => string;
	}) => Plan;
	before_action: (action: Action, base: Map<string, Row>, cloud: Map<string, Item>, bytes?: Bytes) => Change[];
	after_action: (action: Action, done: Done, base: Map<string, Row>, cloud: Map<string, Item>) => Change[];
};

/**
 * A file or folder on the model disk. Each folder holds one item for each name.
 */
type DiskNode = {
	name: string;
	kind: Kind;
	fileId: string;
	content: string;
	parent: DiskNode | null;
	children: Map<string, DiskNode>;
	/**
	 * The cloud item that sync put here.
	 */
	id?: string;
	movedByUser?: boolean;
	/**
	 * Sync stopped, and the row has another path. Now only the file id tells which item this is.
	 */
	isUnsaved?: boolean;
};

/**
 * An item in the model cloud. `state` is its own state, not the one of its folder. `denies`: the server refuses
 * writes, and only the refusal tells that. `restricted`: this folder has its own list of people.
 */
type CloudNode = Item & { content: string; history: string[]; denies: boolean; restricted: boolean };

function is_send(action: Action) {
	return ["save", "send-new", "send-folder", "move", "trash"].includes(action.do);
}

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
		if (item.state !== "trash" && parent !== "trash") return item.state;
		return item.restricted ? "away" : "trash";
	}

	/**
	 * The caller may not open this item or a folder above it any more.
	 */
	is_lost(id: string | null): boolean {
		const item = id === null ? undefined : this.items.get(id);
		return item !== undefined && (item.state === "away" || item.state === "locked" || this.is_lost(item.parentId));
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

	/**
	 * The tree that the caller can see, without the names that this disk cannot hold.
	 */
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
	/**
	 * Bytes that the user took from one file to another place. Sync cannot know where they came from.
	 */
	moved = new Set<string>();
	/**
	 * What the user deleted here. An undo brings it back.
	 */
	deleted: DiskNode[] = [];
	/**
	 * The last file id that sync saved for each item. It stays when the row goes.
	 */
	savedFileIds = new Map<string, string | null>();
	base = new Map<string, Row>();
	view = new Map<string, Item>();
	fetched = new Map<string, { version: string; hash: string }>();
	inTrash = new Map<string, boolean>();
	log: string[] = [];
	count = 0;
	/**
	 * The actions that the server refused in this run, by the same key as in the client.
	 */
	left = new Map<string, Note>();
	/**
	 * The server refused a send because somebody else can open a part of the workspace. Then this run sends nothing more.
	 */
	isShared = false;
	skippedName: string | null = null;
	wasSkipped = new Set<string>();
	rootLost = false;
	lastDay = { deletes: 0, sends: 0 };
	/**
	 * Something changed after the last look, so an action may not fit any more.
	 */
	stale = false;
	wasStopped = false;
	/**
	 * The items that sync expected at each path when it made the last plan.
	 */
	expected = new Map<string, string[]>();
	/**
	 * The path of each known file at the last plan.
	 */
	planned = new Map<string, string>();
	/**
	 * What was in a skipped folder at the last plan.
	 */
	outside = new Set<DiskNode>();

	/**
	 * - `lists`: like the client of today. It reads the cloud with lists, and a list does not show the items in the Trash.
	 */
	constructor(
		public cloud: Cloud,
		public options: { device: string; twoWay: boolean; fileIds: boolean; caseSensitive?: boolean; lists?: boolean },
	) {}

	/**
	 * Like Windows, upper and lower case are the same, except on a disk that is `caseSensitive`.
	 */
	fold(name: string) {
		return this.options.caseSensitive ? name : name.toLowerCase();
	}

	find(path: string) {
		let node: DiskNode | undefined = this.root;
		for (const name of path === "" ? [] : path.split("/")) node = node?.children.get(this.fold(name));
		return node;
	}

	path(node: DiskNode): string {
		return node.parent === null || node.parent === this.root ? node.name : `${this.path(node.parent)}/${node.name}`;
	}

	is_skipped(name: string) {
		return name.toLowerCase() === this.skippedName;
	}

	is_outside(node: DiskNode) {
		return this.path(node)
			.split("/")
			.some((name) => this.is_skipped(name));
	}

	/**
	 * The user adds or removes a skip rule.
	 */
	skip(name: string | null) {
		this.skippedName = name;
		for (const row of this.base.values()) {
			if (row.skipped) this.wasSkipped.add(row.id);
			row.skipped = false;
		}
		for (const row of [...this.base.values(), ...this.base.values()]) {
			const parent = this.base.get((row.localPlace ?? row).parentId ?? "");
			const names = [row.name, ...(row.localPlace?.name.split("/") ?? [])];
			if (parent?.skipped || names.some((name) => this.is_skipped(name))) row.skipped = true;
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
		parent.children.set(this.fold(name), node);
		return node;
	}

	drop(node: DiskNode) {
		node.parent!.children.delete(this.fold(node.name));
	}

	put_back(node: DiskNode) {
		node.parent!.children.set(this.fold(node.name), node);
	}

	move(node: DiskNode, parent: DiskNode, name: string) {
		node.parent!.children.delete(this.fold(node.name));
		node.parent = parent;
		node.name = name;
		parent.children.set(this.fold(name), node);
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

	/**
	 * Read the cloud the way the feed does: nothing new about items that the caller cannot open.
	 */
	read_cloud() {
		if (this.options.lists) this.view.clear();
		for (const item of this.cloud.items.values()) {
			// The list has a locked item, and nothing of what is in it.
			const isListed = ["ready", "pending"].includes(this.cloud.standing(item.id)) || item.state === "locked";
			const isInside = item.parentId === null || this.cloud.standing(item.parentId) === "ready";
			if (this.options.lists && !(isListed && isInside)) continue;
			const { id, kind, parentId, name, version, readOnly, hidden } = item;
			const facts = { id, kind, parentId, name, hidden: this.is_skipped(name) ? "skipped" : hidden };
			const known = this.view.get(id);
			if (this.cloud.is_lost(parentId) || (item.state !== "locked" && this.cloud.standing(id) === "away")) {
				if (known) this.view.set(id, { ...known, state: "away" });
			} else if (item.state === "locked") {
				this.view.set(id, { ...facts, state: "locked", version: null, readOnly: false });
			} else {
				this.view.set(id, { ...facts, state: item.state, version, readOnly, restricted: item.restricted });
			}
		}
		this.stale = false;
	}

	plan(extra: { confirmed?: string[]; unsure?: string[]; busy?: string; is_left?: (action: Action) => boolean } = {}) {
		const local = this.scan();
		this.planned = new Map(this.all().flatMap((node) => (node.id ? [[node.id, this.fold(this.path(node))]] : [])));
		this.outside = new Set(this.all().filter((node) => this.is_outside(node)));
		this.expected.clear();
		for (const row of this.base.values()) {
			const path = this.fold(this.row_path(row));
			if (row.here) this.expected.set(path, [...(this.expected.get(path) ?? []), row.id]);
		}
		for (const entry of local) if (entry.path === extra.busy) entry.busy = true;
		return plan_sync({
			base: this.base,
			cloud: this.view,
			local,
			twoWay: this.options.twoWay,
			caseSensitive: this.options.caseSensitive,
			confirmed: extra.confirmed ?? ["mass-delete", "many-sends"],
			rootLost: this.rootLost,
			lastDay: this.lastDay,
			unsure: extra.unsure,
			is_left: (action) =>
				extra.is_left?.(action) || this.left.has(this.key_of(action)) || (this.isShared && is_send(action)),
			fetched: this.fetched,
			inTrash: this.inTrash,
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
			if (change.in === "base" && !(change.row as Row | null)?.leaving) {
				for (const node of this.all()) if (node.id === change.id) node.isUnsaved = false;
			}
			if (change.in === "base" && change.row) this.savedFileIds.set(change.id, (change.row as Row).fileId ?? null);
		}
	}

	/**
	 * What a download would give now: `null` when the server refuses it.
	 */
	download(action: Action): Bytes | null {
		const item = this.cloud.items.get(action.id!)!;
		if (this.cloud.standing(item.id) !== "ready") return null;
		const fileId = this.options.fileIds ? `${this.options.device}${this.count + 1}` : null;
		return { version: item.version!, hash: item.content, fileId };
	}

	key_of(action: Action) {
		return (action.id ?? action.path ?? action.from)!;
	}

	/**
	 * The server refuses a write. The client leaves that action out for the rest of the run, and plans again.
	 */
	deny(action: Action) {
		const path = action.path ?? this.cloud.path(action.id!);
		this.left.set(this.key_of(action), { why: "refused", id: action.id, path });
		this.stale = true;
		return null;
	}

	/**
	 * Do one action like the real client: check first, and answer `null` when it does not fit any more.
	 */
	run(action: Action): Done | null {
		const { cloud } = this;
		const parent = (path: string) => this.find(path.slice(0, Math.max(0, path.lastIndexOf("/"))));
		const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);
		const file_id = (node: DiskNode) => (this.options.fileIds ? node.fileId : null);
		const item = action.id === undefined ? undefined : cloud.items.get(action.id);
		// The real client does not plan at all while a private space is in the list. So send nothing then.
		if (is_send(action) && [...cloud.items.values()].some((each) => each.restricted && each.state !== "away")) {
			this.isShared = true;
			this.stale = true;
			return null;
		}
		const fits = (node: DiskNode | undefined): node is DiskNode =>
			node?.kind === action.kind &&
			file_id(node!) === action.fileId &&
			(node?.kind === "folder" || node?.content === action.expect);
		// The user can have swapped two folders after the plan.
		const fits_folder = (folder: DiskNode | undefined): folder is DiskNode =>
			folder?.kind === "folder" && (folder === this.root || file_id(folder) === action.folderFileId);

		switch (action.do) {
			case "forget": {
				// An edit of a file in the Trash becomes a new file.
				const node = this.all().find((each) => each.id === action.id);
				if (node && this.view_standing(action.id!) === "trash") node.id = undefined;
				if (node) this.leave_sync(node);
				// The user deleted it and took that back after the plan. Nobody can know that it is the same file.
				if (node && !this.planned.has(action.id!)) node.id = undefined;
				return {};
			}
			case "settle": {
				const node = this.all().find((each) => each.id === action.id);
				if (node?.kind === "folder" && !this.planned.has(action.id!)) node.id = undefined;
				return {};
			}
			case "join": {
				if (!this.find(action.path!)) return null;
				// The user can have put another entry there after the plan. The row has the file id of the planned one.
				const is_planned = (node: DiskNode) => file_id(node) === (action.fileId ?? null);
				const node = [this.find(action.path!)!, ...this.all()].find(is_planned);
				if (node) node.id = action.id;
				return {};
			}
			case "make-folder": {
				const folder = parent(action.path!);
				if (!fits_folder(folder) || this.find(action.path!)) return null;
				const node = this.add(folder, last(action.path!), "folder");
				this.set_id(node, action.id!);
				return { fileId: file_id(node) };
			}
			case "check-trash":
				expect(this.view_standing(item!.id), "a question about an item in the Trash").not.toBe("trash");
				// The server answers with a link for an item that is open, and "permission denied" for a lost one.
				this.inTrash.set(
					item!.id,
					!cloud.is_lost(item!.id) && !["ready", "pending"].includes(cloud.standing(item!.id)),
				);
				return {};
			case "fetch":
				if (!item || cloud.standing(item.id) !== "ready") return null;
				this.fetched.set(item.id, { version: item.version!, hash: item.content });
				return { version: item.version };
			case "write": {
				const folder = parent(action.path!);
				const old = this.find(action.path!);
				if (!item || cloud.standing(item.id) !== "ready" || !fits_folder(folder)) return null;
				if (action.expect === null ? old : old?.kind !== "file" || old.content !== action.expect) return null;
				if (old && file_id(old) !== action.fileId) return null;
				if (old) this.drop(old);
				const node = this.add(folder, old?.name ?? last(action.path!), "file", item.content);
				this.set_id(node, item.id);
				node.movedByUser = old?.movedByUser;
				if (node.movedByUser) this.moved.add(node.content);
				return { version: item.version, hash: item.content, fileId: file_id(node) };
			}
			case "rename":
			case "park":
			case "set-aside": {
				const node = this.find(action.from!);
				const folder = parent(action.to!);
				const target = this.find(action.to!);
				if (!fits(node) || folder?.kind !== "folder" || (target && target !== node)) return null;
				if (action.do === "rename" && !fits_folder(folder)) return null;
				if (action.do === "set-aside" && !action.localPlace) {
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
				this.check_not_replaced(node, action.id);
				this.drop(node);
				return {};
			}
			case "to-safety": {
				const node = this.find(action.path!);
				if (!fits(node)) return null;
				for (const saved of [node, ...this.all(node)]) if (saved.kind === "file") this.safety.push(saved.content);
				this.drop(node);
				return {};
			}
			case "save": {
				const node = this.find(action.path!);
				if (!node || node.content !== action.hash || !item || cloud.standing(item.id) !== "ready") return null;
				if (item.readOnly || item.version !== action.version) return null;
				if (item.denies) return this.deny(action);
				this.take_as(node, item.id);
				cloud.save(item.id, without_line_ends(node.content));
				return { version: item.version, hash: item.content };
			}
			case "send-new":
			case "send-folder": {
				const node = this.find(action.path!);
				const parentId = action.parentId!;
				if (node?.kind !== (action.do === "send-new" ? "file" : "folder")) return null;
				if (file_id(node) !== action.fileId) return null;
				if (node.kind === "file" && node.content !== action.hash) return null;
				if (cloud.standing(parentId) !== "ready" || !cloud.free(parentId, action.name!)) return null;
				expect(is_clean(action.name!)).toBe(true);
				expect(node.content.endsWith("|bin"), "a file that is no text was sent").toBe(false);
				if (parentId !== null && cloud.items.get(parentId)!.denies) return this.deny(action);
				this.check_folder(node, parentId);
				// A private edit must not become a new file in a place that is open for others.
				if (node.id !== undefined && (!node.movedByUser || this.savedFileIds.get(node.id) === node.fileId)) {
					const known = this.view.get(node.id);
					// A file that only has a skipped name is not lost.
					if (known)
						expect(this.view_standing(node.id, false), "an edit of a lost file was sent again").not.toBe("away");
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
				const node = this.find(action.path!);
				if (!node || file_id(node) !== action.fileId) return null;
				// The user can put a new file at the place that they gave to the old one before.
				const { localPlace } = this.base.get(item.id)!;
				const isSamePlace = localPlace?.parentId === parentId && this.fold(localPlace.name) === this.fold(name);
				// While its name was skipped, its folder can go to the Trash and be sent again as a new one. That looks like
				// a move by the user.
				const hasNewFolder = this.wasSkipped.has(item.id) && this.base.get(item.id)!.name === name;
				const isByUser = node.movedByUser || isSamePlace || hasNewFolder;
				expect(isByUser, `${action.path} moved in the cloud, but the user did not move it`).toBe(true);
				this.check_folder(node, parentId);
				if (item.denies) return this.deny(action);
				Object.assign(item, { parentId, name });
				cloud.count++;
				return {};
			}
			case "trash": {
				if (!item || cloud.standing(item.id) !== "ready") return null;
				// The user can take the delete back after the plan.
				const there = action.path === undefined ? undefined : this.find(action.path);
				if (there?.kind === action.kind && file_id(there!) !== action.there) return null;
				// The real client lists a folder before it deletes it.
				const inside = (id: string): CloudNode[] => cloud.inside(id).flatMap((child) => [child, ...inside(child.id)]);
				const all = [item, ...inside(item.id)];
				for (const each of all) {
					const row = this.base.get(each.id);
					if (!row || row.version !== each.version || row.parentId !== each.parentId || row.name !== each.name)
						return null;
				}
				if (all.some((each) => each.denies)) return this.deny(action);
				for (const each of all) this.check_user_deleted(each);
				for (const node of this.all()) if (all.some((each) => each.id === node.id)) this.leave_sync(node);
				item.state = "trash";
				cloud.count++;
				return {};
			}
			default:
				throw new Error(`Unknown action ${action.do}`);
		}
	}

	/**
	 * After "Replace" in the app, the old file must not go before the new one is here.
	 */
	check_not_replaced(node: DiskNode, id: string | undefined) {
		const isTrash = this.inTrash.get(id!) || (this.view.has(id!) && this.view_standing(id!) === "trash");
		// After a stop, the bytes can be the ones of the new file, and that one can be lost.
		if (node.kind !== "file" || !isTrash || this.stale || this.base.get(id!)?.writing?.id) return;
		const parentId = node.parent === this.root ? null : node.parent!.id;
		const [next, ...others] = [...this.view.values()].filter(
			(item) =>
				item.parentId === parentId &&
				this.fold(item.name) === this.fold(node.name) &&
				!["trash", "away"].includes(item.state),
		);
		// Two items can want this name on a disk that ignores upper and lower case.
		if (next === undefined || others.length > 0 || next.kind !== "file" || next.name !== node.name) return;
		if (!["ready", "pending"].includes(this.view_standing(next.id))) return;
		// After a stop, only the row still knows a new file that sync set aside.
		const isHere = this.all().some((each) => each.id === next.id) || this.base.get(next.id)?.here;
		expect(isHere, `${this.path(node)} went before the new file was here`).toBe(true);
	}

	view_standing(id: string | null, skipCounts = true): State {
		if (id === null) return "ready";
		const item = this.view.get(id);
		if (!item) return "away";
		const parent = this.view_standing(item.parentId, skipCounts);
		const isHidden = item.hidden && (skipCounts || item.hidden !== "skipped");
		if (item.state === "away" || item.state === "locked" || isHidden || parent === "away") return "away";
		return parent === "trash" ? "trash" : item.state;
	}

	/**
	 * A file that the user moved into a skipped folder is not synced any more. Later it is a new file.
	 */
	leave_sync(node: DiskNode) {
		if (!this.outside.has(node)) return;
		node.id = undefined;
		this.moved.add(node.content);
	}

	/**
	 * Sync may take a file for an item only when it has the file id or the path of that item.
	 */
	take_as(node: DiskNode, id: string) {
		const isExpected = this.expected.get(this.fold(this.path(node)))?.includes(id);
		if (node.id === id) return;
		if (this.options.fileIds && !isExpected && this.base.get(id)?.fileId !== node.fileId)
			throw new Error(`${this.path(node)} is not ${id}`);
		this.set_id(node, id);
	}

	folders_of(node: DiskNode) {
		const above: DiskNode[] = [];
		for (let folder = node.parent; folder; folder = folder.parent) above.push(folder);
		return above;
	}

	set_id(node: DiskNode, id: string) {
		for (const other of this.all()) if (other.id === id) other.id = undefined;
		node.id = id;
	}

	/**
	 * A file of a private space must not go to another folder that only has the same path now.
	 */
	check_folder(node: DiskNode, parentId: string | null) {
		const id = node.parent!.id;
		if (id !== undefined) expect(parentId, `${this.path(node)} went to another folder`).toBe(id);
	}

	/**
	 * Only a delete by the user may put a cloud item into the Trash.
	 */
	check_user_deleted(item: CloudNode) {
		const node = this.all().find((each) => each.id === item.id);
		if (!node) return;
		// The user moved it, and then a program replaced it. That is a delete plus a new file.
		if (node.movedByUser && node.fileId !== this.base.get(item.id)?.fileId) return;
		// Sync does not look into a skipped folder, so a move into it is a delete.
		const path = this.planned.get(item.id);
		if (path === undefined) {
			// The user renamed it, deleted it, and took the delete back after the plan. It is a new file now.
			node.id = undefined;
			return;
		}
		const folders = path.split("/").slice(0, -1);
		if (folders.some((name) => this.is_skipped(name))) return;
		// The user put this file over another known file. Sync then reads it as an edit of that file.
		const replaces = this.expected.get(path)?.find((id) => id !== item.id);
		const replaced = replaces === undefined ? undefined : this.base.get(replaces);
		// A row whose file never landed here is not known to the user.
		const isReplaced = replaced !== undefined && (replaced.kind === "folder" || replaced.localHash !== null);
		expect(isReplaced || node.kind !== item.kind, `${item.id} went to the Trash, but it is at ${path}`).toBe(true);
	}

	/**
	 * The path where sync expects an item. A folder can be a new one that the user put at the old path.
	 */
	row_path(row: Row, below: Row[] = []): string {
		const { parentId, name } = row.localPlace ?? row;
		const folderFileId = row.localPlace?.folderFileId;
		if (folderFileId != null) {
			const folder = this.all().find((node) => node.fileId === folderFileId && !this.is_outside(node));
			if (folder) return this.path(folder) + "/" + name.split("/").at(-1);
		}
		if (parentId === null) return name;
		const parent = this.base.get(parentId);
		const is_folder = (node: DiskNode) =>
			node.id === parentId || (this.options.fileIds && node.fileId === parent?.fileId);
		const folder = this.all().find(is_folder);
		// Two folders can name each other as parent when sync stopped while the user turned them inside out.
		const isKnown = parent !== undefined && !below.includes(parent);
		return `${folder ? this.path(folder) : isKnown ? this.row_path(parent, [...below, row]) : "?"}/${name}`;
	}
}

/**
 * What happened in the last seed, to read a failure.
 */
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

/**
 * Every text that the user wrote and that is on this disk or in its safety folder.
 */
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

/**
 * Run plans until nothing is left to do. `chaos` changes things between two actions and stops the client.
 */
function sync(pc: Pc, chaos?: Chaos, unsure?: string[]) {
	pc.inTrash.clear();
	pc.left.clear();
	pc.isShared = false;
	pc.read_cloud();
	for (let turn = 0; ; turn++) {
		if (turn > 300) throw new Error(`The plan never becomes empty. Last actions:\n${pc.log.slice(-12).join("\n")}`);
		const calm = !chaos || turn > 60;
		const extra: Parameters<Pc["plan"]>[0] = { unsure };
		if (!calm && chaos.random.chance(0.1)) {
			const node = chaos.random.pick([pc.root, ...pc.all()]);
			if (chaos.random.chance(0.5)) extra.busy = pc.path(node);
			else extra.unsure = [pc.path(node)];
		}
		const plan = pc.plan(extra);
		if (plan.actions.length === 0) {
			if (extra.busy !== undefined || extra.unsure !== unsure || pc.stale) {
				pc.read_cloud();
				continue;
			}
			return { ...plan, notes: [...plan.notes, ...pc.left.values()] };
		}

		for (const [index, action] of plan.actions.entries()) {
			if (!calm && chaos.random.chance(0.12)) {
				chaos.between();
				pc.stale = true;
			}
			const stop = !calm && chaos.stops && chaos.random.chance(0.12) ? chaos.random.pick(["before", "after"]) : null;
			const texts = user_texts(pc);
			const bytes = action.do === "write" ? pc.download(action) : undefined;
			const changes = bytes === null ? [] : before_action(action, pc.base, pc.view, bytes);
			const oldRows = changes.map((change) => ({ ...change, row: pc.base.get(change.id) ?? null }) as Change);
			pc.save_changes(changes);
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
				if (stop) {
					pc.fetched.clear();
					pc.inTrash.clear();
					pc.left.clear();
					pc.isShared = false;
				} else pc.save_changes(oldRows);
				// Without the answer, sync cannot know which cloud file this is.
				if (stop && (action.do.startsWith("send-") || action.do === "join") && done)
					pc.find(action.path!)!.id = undefined;
				// The next download gets another file id.
				if (stop === "before" && action.do === "write") pc.count++;
				// `before_action` saves the parked name.
				const unsaved =
					stop === "after" && action.do === "rename" && done
						? pc.find(action.to!)
						: stop === "before" && action.do === "park"
							? pc.find(action.from!)
							: undefined;
				if (unsaved) unsaved.isUnsaved = true;
				// Things also change while the client is off.
				if (stop) pc.wasStopped = true;
				if (stop) for (let index = chaos!.random.int(4); index > 0; index--) chaos!.between();
				pc.read_cloud();
				break;
			}
			if (action.do !== "check-trash") pc.save_changes(after_action(action, done, pc.base, pc.view));
		}
	}
}

/**
 * Run plans while the questions of sync wait for an answer.
 */
function run_without_answer(pc: Pc) {
	for (;;) {
		const action = pc.plan({ confirmed: [] }).actions[0];
		if (!action) return;
		pc.save_changes(before_action(action, pc.base, pc.view, undefined));
		pc.save_changes(after_action(action, pc.run(action)!, pc.base, pc.view));
	}
}

/**
 * A synced folder "d" with two files.
 */
function start(twoWay: boolean, lists = false) {
	const cloud = new Cloud();
	const d = cloud.add("folder", null, "d");
	const a = cloud.add("file", d, "a.md", "cloud-a");
	const b = cloud.add("file", d, "b.md", "cloud-b");
	const pc = new Pc(cloud, { device: "pc1", twoWay, fileIds: true, lists });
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

/**
 * The user gives each of two files in "d" the name of the other one.
 */
function swap(pc: Pc, one: string, two: string) {
	rename(pc, `d/${one}`, "swapped");
	rename(pc, `d/${two}`, one);
	rename(pc, "d/swapped", two);
}

function remove(pc: Pc, path: string) {
	pc.drop(pc.find(path)!);
}

/**
 * What sync did, from its log.
 */
function actions(pc: Pc) {
	return pc.log.map((line) => (JSON.parse(line.slice(line.indexOf("{"))) as Action).do);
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

/**
 * The rows of the case table in the sync plan. Without `twoWay` both directions end the same.
 */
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
		title: "9: a folder with `restricted` inside a folder that is in the Trash, changed here",
		change: ({ cloud, pc, d }) => {
			const secret = cloud.add("folder", d, "secret");
			cloud.items.get(secret)!.restricted = true;
			cloud.add("file", secret, "plan.md", "cloud-plan");
			sync(pc);
			cloud.items.get(d)!.state = "trash";
			edit(pc, "d/secret/plan.md", "user-plan");
		},
		oneWay: { disk: [], safety: ["user-plan"] },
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
		title: "11: a folder deleted here, with a skipped file inside",
		change: ({ pc }) => {
			pc.skip("b.md");
			remove(pc, "d");
		},
		oneWay: { disk: ["d/", "d/a.md=cloud-a"], cloud: BOTH },
		twoWay: { disk: ["d/", "d/a.md=cloud-a"], cloud: BOTH },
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
		title: "12: a folder deleted here, renamed in the cloud",
		change: ({ cloud, pc, d }) => {
			remove(pc, "d");
			cloud.items.get(d)!.name = "e";
		},
		oneWay: { disk: ["e/", "e/a.md=cloud-a", "e/b.md=cloud-b"] },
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
		title: "17: moved here into a new folder with a name that the cloud refuses",
		change: ({ pc, folder }) => {
			const node = pc.find("d/a.md")!;
			pc.move(node, pc.add(folder, "New folder", "folder"), "a.md");
			node.movedByUser = true;
		},
		oneWay: { disk: ["d/", "d/New folder/", ...BOTH.slice(1)], cloud: BOTH, why: ["only-here"] },
		twoWay: {
			disk: ["d/", "d/New folder/", "d/New folder/a.md=cloud-a", "d/b.md=cloud-b"],
			cloud: BOTH,
			why: ["bad-name", "only-here"],
		},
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
		title: "20: new on both sides, only other line ends",
		change: ({ cloud, pc, d, folder }) => {
			pc.add(folder, "c.md", "file", "cloud-c|crlf");
			cloud.add("file", d, "c.md", "cloud-c");
		},
		oneWay: { disk: [...BOTH, "d/c.md=cloud-c|crlf"], cloud: [...BOTH, "d/c.md=cloud-c"] },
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
		title: "27: access lost while a new file with its path is still uploading",
		change: ({ cloud, a, d }) => {
			cloud.items.get(a)!.state = "away";
			cloud.add("file", d, "a.md", "cloud-a2", "pending");
		},
		oneWay: { disk: ONLY_B, why: ["pending"] },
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
		const big = cloud.add("file", null, "big.md", "cloud-big");
		sync(pc);
		cloud.save(big, "cloud-big2");
		cloud.items.get(d)!.state = "locked";
		pc.read_cloud();

		expect(pc.plan().actions.map((action) => action.do)).toEqual(["remove", "remove", "write"]);
	});

	test("2: other line ends are not sent", () => {
		const { pc } = start(true);
		edit(pc, "d/a.md", "cloud-a|crlf");
		sync(pc);

		expect(actions(pc)).not.toContain("save");
	});

	test("9: a folder in the Trash stays while it holds a link", () => {
		const { cloud, pc, d } = start(true);
		cloud.items.get(d)!.state = "trash";
		remove(pc, "d/a.md");
		remove(pc, "d/b.md");
		sync(pc, undefined, ["d/link"]);

		// The scan does not list a link, so only this path tells that the folder is not empty.
		expect(on_disk(pc)).toEqual(["d/"]);
	});

	test("15: a program replaced a file, and then the user renamed it", () => {
		const { pc, folder, a } = start(true);
		remove(pc, "d/a.md");
		pc.add(folder, "a.md", "file", "cloud-a", a);
		sync(pc);
		rename(pc, "d/a.md", "c.md");
		pc.log = [];
		sync(pc);

		expect(actions(pc)).toEqual(["move"]);
	});

	test("15: two folders turned inside out here", () => {
		const { cloud, pc, d } = start(true);
		cloud.add("folder", d, "e");
		sync(pc);
		const [outer, inner] = [pc.find("d")!, pc.find("d/e")!];
		pc.move(inner, pc.root, "e");
		pc.move(outer, inner, "d");
		outer.movedByUser = inner.movedByUser = true;
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["e/", "e/d/", "e/d/a.md=cloud-a", "e/d/b.md=cloud-b"]);
		expect(on_disk(pc)).toEqual(in_cloud(cloud));
	});

	test("28: a file that is still written is not sent", () => {
		const { pc } = start(true);
		edit(pc, "d/a.md", "user-half");
		pc.read_cloud();

		expect(pc.plan({ busy: "d/a.md" }).actions).toEqual([]);
	});

	test("28: a new file that is still written keeps its name when the cloud gets a file with it", () => {
		const { cloud, pc, d, folder } = start(true);
		pc.add(folder, "c.md", "file", "user-half");
		const c = cloud.add("file", d, "c.md", "cloud-c");
		pc.read_cloud();
		pc.fetched.set(c, { version: cloud.items.get(c)!.version!, hash: "cloud-c" });

		expect(pc.plan({ busy: "d/c.md" }).actions).toEqual([]);
	});

	test("a file keeps its name while the folder that it goes to has a skipped name here", () => {
		const { cloud, pc, d, a } = start(true);
		const c = cloud.add("file", null, "c.md", "cloud-c");
		sync(pc);
		pc.skip("x");
		rename(pc, "d", "x");
		cloud.items.get(c)!.parentId = d;
		cloud.items.get(a)!.name = "e.md";
		cloud.add("folder", null, "c.md");
		sync(pc);

		expect(on_disk(pc)).toEqual(["c.md=cloud-c", "x/", "x/a.md=cloud-a", "x/b.md=cloud-b"]);
	});

	test.each([true, false])("a file renamed to a skipped name does not go to the Trash (two-way %s)", (twoWay) => {
		const { cloud, pc, a } = start(twoWay);
		pc.skip("a.tmp");
		rename(pc, "d/a.md", "a.tmp");
		const { notes } = sync(pc);

		expect(in_cloud(cloud)).toEqual(BOTH);
		// One-way brings the file back, as after a delete. Two-way cannot know what the user wants.
		expect(on_disk(pc)).toEqual(
			twoWay
				? ["d/", "d/a.tmp=cloud-a", "d/b.md=cloud-b"]
				: [...ONLY_B, ...["d/a.md=cloud-a", "d/a.tmp=cloud-a"]].sort(),
		);
		expect(notes).toEqual(twoWay ? [{ why: "skipped", id: a }] : []);
	});

	test.each(["d/a.md", "d"])("a delete of %s that the user takes back before its turn is not sent", (path) => {
		const { cloud, pc, d } = start(true);
		// The new child was never on this PC.
		cloud.add("file", d, "new.md", "cloud-new");
		const node = pc.find(path)!;
		pc.drop(node);
		pc.read_cloud();
		const trash = pc.plan().actions.find((action) => action.do === "trash");
		expect(trash).toMatchObject({ path: "d/a.md", there: null });
		pc.put_back(node);

		expect(pc.run(trash!)).toBeNull();
		sync(pc);
		expect(in_cloud(cloud)).toEqual([...BOTH, "d/new.md=cloud-new"]);
	});

	test("15: a folder goes back when the folder that it went into cannot leave it", () => {
		const { cloud, pc, d } = start(true);
		const inner = cloud.add("folder", d, "e");
		cloud.items.get(inner)!.readOnly = true;
		sync(pc);
		pc.move(pc.find("d/e")!, pc.root, "e");
		pc.move(pc.find("d")!, pc.find("e")!, "d");
		sync(pc);

		expect(on_disk(pc)).toEqual([...BOTH, "d/e/"]);
		expect(in_cloud(cloud)).toEqual([...BOTH, "d/e/"]);
	});

	test("17: a folder comes out of a refused folder when the folder around that one moves into it", () => {
		const { cloud, pc, d, folder } = start(true);
		const other = cloud.add("folder", null, "e");
		sync(pc);
		const node = pc.find("e")!;
		pc.move(node, pc.add(folder, "My folder", "folder"), "e");
		node.movedByUser = true;
		cloud.items.get(d)!.parentId = other;
		sync(pc);

		expect(on_disk(pc)).toEqual(["e/", "e/d/", "e/d/My folder/", "e/d/a.md=cloud-a", "e/d/b.md=cloud-b"]);
	});

	test("a file that the user put over another one keeps its item while the delete waits", () => {
		const { cloud, pc, a, b, folder } = start(true);
		remove(pc, "d/b.md");
		pc.move(pc.find("d/a.md")!, folder, "b.md");
		pc.find("d/b.md")!.movedByUser = true;
		pc.lastDay = { deletes: 200, sends: 0 };
		pc.read_cloud();
		run_without_answer(pc);
		rename(pc, "d/b.md", "c.md");
		sync(pc);

		expect(cloud.items.get(a)!.state).toBe("trash");
		expect(cloud.items.get(b)).toMatchObject({ state: "ready", name: "c.md", content: "cloud-a" });
	});

	test("8: a lost edit is not set aside when a new cloud file has its name", () => {
		const { cloud, pc, d, a } = start(false);
		edit(pc, "d/a.md", "user-a");
		cloud.items.get(a)!.state = "away";
		cloud.add("folder", d, "a.md");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md/", "d/b.md=cloud-b"]);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("8: a new file in a lost folder is not sent when sync stops after the first action", () => {
		const { cloud, pc } = start(true);
		const lost = cloud.add("folder", null, "e");
		sync(pc);
		pc.add(pc.find("e")!, "new.md", "file", "user-new");
		cloud.items.get(lost)!.state = "locked";
		stop_at_first_action(pc, "saved");
		sync(pc);

		expect(in_cloud(cloud)).toEqual(BOTH);
		expect(pc.safety).toEqual(["user-new"]);
	});

	test("15: a file that the user moved into a lost folder goes back", () => {
		const { cloud, pc } = start(true);
		const lost = cloud.add("folder", null, "e");
		sync(pc);
		pc.move(pc.find("d/a.md")!, pc.find("e")!, "a.md");
		cloud.items.get(lost)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("13: a file that gets a free name and new bytes", () => {
		const { cloud, pc, a, b } = start(false);
		cloud.items.get(a)!.name = "c.md";
		cloud.items.get(b)!.name = "a.md";
		cloud.save(b, "cloud-b2");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-b2", "d/c.md=cloud-a"]);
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

/**
 * Do the first action of the next plan and stop: before the work, before its result is saved, or after that.
 */
function stop_at_first_action(pc: Pc, moment: "before" | "unsaved" | "saved" = "unsaved") {
	pc.read_cloud();
	const action = pc.plan().actions[0]!;
	const bytes = action.do === "write" ? pc.download(action)! : undefined;
	pc.save_changes(before_action(action, pc.base, pc.view, bytes));
	const done = moment === "before" ? null : pc.run(action);
	expect(done === null).toBe(moment === "before");
	if (done && moment === "saved") pc.save_changes(after_action(action, done, pc.base, pc.view));
	pc.fetched.clear();
	return action.do;
}

describe("plan_sync after a stop", () => {
	test("a file that sync wrote right before a stop can be renamed", () => {
		const { cloud, pc, a } = start(true);
		cloud.save(a, "cloud-a2");
		expect(stop_at_first_action(pc)).toBe("write");
		rename(pc, "d/a.md", "c.md");
		sync(pc);

		expect(cloud.items.get(a)).toMatchObject({ state: "ready", name: "c.md", content: "cloud-a2" });
		expect(in_cloud(cloud)).toEqual(["d/", "d/b.md=cloud-b", "d/c.md=cloud-a2"]);
	});

	test("without file ids, a new file that sync wrote right before a stop is not loaded again", () => {
		const cloud = new Cloud();
		cloud.add("file", null, "a.md", "cloud-a");
		const pc = new Pc(cloud, { device: "pc1", twoWay: false, fileIds: false });
		expect(stop_at_first_action(pc)).toBe("write");
		pc.log = [];
		sync(pc);

		expect(actions(pc)).toEqual(["settle"]);
	});

	test("a conflict copy of a file with a free name gets the real name", () => {
		const { cloud, pc, a, b } = start(false);
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		expect(stop_at_first_action(pc, "saved")).toBe("park");
		const parked = pc.all().find((node) => node.name.startsWith(".parked"))!;
		parked.content = "user-edit";
		cloud.items.get(parked.id!)!.state = "trash";
		sync(pc);

		const copy = pc.all().find((node) => node.content === "user-edit")!;
		expect(["a.conflict.md", "b.conflict.md"]).toContain(without_count(copy.name));
	});

	test("a new file at the old place of a file that sync moved is no edit of it", () => {
		const { cloud, pc, a, folder } = start(true);
		cloud.items.get(a)!.name = "c.md";
		expect(stop_at_first_action(pc)).toBe("rename");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "trash";
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=user-new", "d/b.md=cloud-b"]);
		expect(in_cloud(cloud)).toEqual(on_disk(pc));
	});

	test("a new file at the old place of a file that sync moved can be an edit of it when the access is lost", () => {
		const { cloud, pc, a, folder } = start(true);
		cloud.items.get(a)!.name = "c.md";
		expect(stop_at_first_action(pc)).toBe("rename");
		pc.add(folder, "a.md", "file", "user-a");
		cloud.items.get(a)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(ONLY_B);
		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("the same when the file went into a private space that is in the Trash now", () => {
		const { cloud, pc, a, folder, secret } = start_with_secret();
		cloud.items.get(a)!.parentId = secret;
		expect(stop_at_first_action(pc)).toBe("rename");
		pc.add(folder, "a.md", "file", "user-a");
		cloud.items.get(secret)!.state = "trash";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("a folder that did not get its free name gets it in the next plan", () => {
		const { cloud, pc, d } = start(false);
		const inner = cloud.add("folder", d, "e");
		sync(pc);
		Object.assign(cloud.items.get(inner)!, { parentId: null, name: "d" });
		Object.assign(cloud.items.get(d)!, { parentId: inner, name: "e" });
		expect(stop_at_first_action(pc, "before")).toBe("park");
		sync(pc);

		expect(on_disk(pc)).toEqual(in_cloud(cloud));
	});

	test("a note tells when a file keeps the free name because its place is on hold", () => {
		const { cloud, pc, a, b } = start(true);
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		expect(stop_at_first_action(pc, "saved")).toBe("park");
		const other = pc.find("d/a.md") ? "a.md" : "b.md";
		rename(pc, "d/" + other, "draft.tmp");
		pc.skip("draft.tmp");
		const { notes } = sync(pc);

		const parked = pc.all().find((node) => node.name.startsWith(".parked"))!;
		const taken = notes.filter((note) => note.why === "name-taken");
		expect(taken).toEqual([{ why: "name-taken", id: parked.id, path: pc.path(parked) }]);
	});

	test("a file that sync removed comes back after a restore, and does not go to the Trash", () => {
		const { cloud, pc, a } = start(true);
		cloud.items.get(a)!.state = "trash";
		expect(stop_at_first_action(pc)).toBe("remove");
		cloud.items.get(a)!.state = "ready";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("a file that sync wrote is not sent as a new one after the access is lost", () => {
		const { cloud, pc, d } = start(true);
		const id = cloud.add("file", d, "secret.md", "cloud-secret");
		expect(stop_at_first_action(pc)).toBe("write");
		cloud.items.get(id)!.state = "away";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("new bytes that sync wrote are not kept as an edit after the access is lost", () => {
		const { cloud, pc, a } = start(true);
		cloud.save(a, "cloud-a2");
		expect(stop_at_first_action(pc)).toBe("write");
		cloud.items.get(a)!.state = "away";
		sync(pc);

		expect(on_disk(pc)).toEqual(ONLY_B);
		expect(pc.safety).toEqual([]);
	});

	test.each(["before", "unsaved", "saved"] as const)(
		"a missing folder goes to Trash only after its children (stop: %s)",
		(moment) => {
			const { cloud, pc } = start(true);
			remove(pc, "d");
			expect(stop_at_first_action(pc, moment)).toBe("trash");
			expect(in_cloud(cloud)).toEqual(moment === "before" ? BOTH : ONLY_B);
			sync(pc);

			const kept = moment === "before" ? ["d/", "d/a.md=cloud-a"] : [];
			expect(on_disk(pc)).toEqual(kept);
			expect(in_cloud(cloud)).toEqual(kept);
		},
	);

	test("a file deleted here does not go to the Trash again after a restore", () => {
		const { cloud, pc, a } = start(true);
		remove(pc, "d/a.md");
		expect(stop_at_first_action(pc)).toBe("trash");
		cloud.items.get(a)!.state = "ready";
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("the name of a conflict copy is not sent as a rename", () => {
		const { cloud, pc, a } = start(true);
		cloud.save(a, "cloud-a2");
		edit(pc, "d/a.md", "user-a");
		pc.read_cloud();
		pc.fetched.set(a, { version: cloud.items.get(a)!.version!, hash: "cloud-a2" });
		expect(stop_at_first_action(pc)).toBe("set-aside");
		sync(pc);

		expect(on_disk(pc)).toEqual(CONFLICT);
		expect(cloud.items.get(a)).toMatchObject({ name: "a.md", content: "cloud-a2" });
	});

	test("a file with a free name stays the same file when the user renames it and a program replaces it", () => {
		const { cloud, pc, a, b, folder } = start(false);
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		for (const action of ["park", "settle", "rename"]) expect(stop_at_first_action(pc, "saved")).toBe(action);
		pc.add(folder, "a.md", "file", "user-new");
		sync(pc, undefined, ["d/a.md"]);
		const node = pc.all().find((each) => each.name.startsWith(".parked"))!;
		rename(pc, pc.path(node), "x.md");
		sync(pc, undefined, ["d/a.md"]);
		pc.drop(node);
		pc.add(node.parent!, "x.md", "file", "user-edit", node.id);
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.conflict.md=user-new", "d/a.md=user-edit", "d/b.md=cloud-a"]);
	});

	test("the next edit after a save is no conflict", () => {
		const { cloud, pc } = start(true);
		edit(pc, "d/a.md", "user-a1");
		expect(stop_at_first_action(pc)).toBe("save");
		edit(pc, "d/a.md", "user-a");
		sync(pc);

		expect(on_disk(pc)).toEqual(EDITED);
		expect(in_cloud(cloud)).toEqual(EDITED);
	});

	test("an edit that the user takes back after a save is saved again", () => {
		const { cloud, pc } = start(true);
		edit(pc, "d/a.md", "user-a");
		expect(stop_at_first_action(pc)).toBe("save");
		edit(pc, "d/a.md", "cloud-a");
		sync(pc);

		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("a new cloud folder keeps its name when a folder in the Trash still has it here", () => {
		const { cloud, pc, d } = start(true);
		const e = cloud.add("folder", null, "e");
		sync(pc);
		cloud.items.get(d)!.name = "e";
		cloud.items.get(e)!.name = "d";
		expect(stop_at_first_action(pc, "before")).toBe("park");
		cloud.items.get(e)!.state = "trash";
		cloud.items.get(d)!.name = "f";
		const next = cloud.add("folder", null, "e");
		// The cloud refuses this name, so the folder in the Trash stays here.
		pc.add(pc.find("e")!, "My folder", "folder");
		sync(pc);

		expect(cloud.items.get(next)).toMatchObject({ state: "ready", name: "e" });
	});

	test("a file renamed to the name of a file that never arrived stays the same file", () => {
		const { cloud, pc, d, a } = start(true);
		cloud.add("file", d, "new.md", "cloud-new");
		expect(stop_at_first_action(pc, "before")).toBe("write");
		rename(pc, "d/a.md", "new.md");
		sync(pc);

		expect(cloud.items.get(a)).toMatchObject({ state: "ready", content: "cloud-a" });
		expect(on_disk(pc)).toEqual([...BOTH, "d/new.md=cloud-new"]);
	});

	test("files of a private space do not go to a new open folder with its new name", () => {
		const { cloud, pc, secret, plan } = start_with_secret();
		cloud.add("folder", null, "reports");
		expect(stop_at_first_action(pc, "before")).toBe("make-folder");
		rename(pc, "secret", "reports");
		sync(pc);

		expect(cloud.items.get(plan)!.parentId).toBe(secret);
	});

	test("a file that sync moved out of a private space goes back, also when the user deleted that folder", () => {
		const { cloud, pc, secret, plan } = start_with_secret();
		cloud.items.get(plan)!.parentId = null;
		expect(stop_at_first_action(pc)).toBe("rename");
		cloud.items.get(plan)!.parentId = secret;
		remove(pc, "secret");
		sync(pc);

		expect(cloud.items.get(plan)!.parentId).toBe(secret);
		expect(on_disk(pc)).toEqual([...BOTH, "secret/", "secret/plan.md=cloud-plan"]);
	});

	test("a new private file does not go into a file that sync moved to an open folder", () => {
		const { cloud, pc, d, plan, secret } = start_with_secret();
		cloud.items.get(plan)!.parentId = d;
		expect(stop_at_first_action(pc)).toBe("rename");
		pc.add(pc.find("secret")!, "plan.md", "file", "user-private");
		cloud.items.get(secret)!.restricted = false;
		sync(pc);

		expect(in_cloud(cloud)).toEqual([...BOTH, "d/plan.md=cloud-plan", "secret/", "secret/plan.md=user-private"]);
	});

	test("an edit of a new file that is lost is not sent, also when a program replaced the file", () => {
		const { cloud, pc, d, folder } = start(true);
		const plan = cloud.add("file", d, "plan.md", "cloud-plan");
		expect(stop_at_first_action(pc)).toBe("write");
		remove(pc, "d/plan.md");
		pc.add(folder, "plan.md", "file", "user-plan", plan);
		cloud.items.get(plan)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(BOTH);
		expect(pc.safety).toEqual(["user-plan"]);
	});

	test("a file that a program replaced before sync renamed it is not sent as a new one", () => {
		const { cloud, pc, a, folder } = start(true);
		remove(pc, "d/a.md");
		pc.add(folder, "a.md", "file", "user-a", a);
		cloud.items.get(a)!.name = "c.md";
		expect(stop_at_first_action(pc)).toBe("rename");
		cloud.items.get(a)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test.each(["trash", "locked"] as const)("a new folder comes after a stop right before a park (%s)", (state) => {
		const { cloud, pc, d, a, b } = start(false);
		cloud.items.get(b)!.state = "trash";
		sync(pc);
		cloud.items.get(d)!.state = state;
		const fresh = cloud.add("folder", null, "d");
		cloud.items.get(a)!.parentId = fresh;
		expect(stop_at_first_action(pc, "before")).toBe("park");
		cloud.add("file", fresh, "later.md", "cloud-later");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-a", "d/later.md=cloud-later"]);
	});

	test("the change of another person is not undone after a save that never arrived", () => {
		const { cloud, pc, a } = start(true);
		edit(pc, "d/a.md", "user-a");
		expect(stop_at_first_action(pc, "before")).toBe("save");
		edit(pc, "d/a.md", "cloud-a");
		sync(pc);
		cloud.save(a, "user-a");
		sync(pc);
		expect(in_cloud(cloud)).toEqual(EDITED);

		// The same with another save in between, with the same text on both sides.
		edit(pc, "d/a.md", "user-1");
		expect(stop_at_first_action(pc, "before")).toBe("save");
		cloud.save(a, "user-2");
		edit(pc, "d/a.md", "user-2");
		sync(pc);
		cloud.save(a, "user-1");
		sync(pc);
		expect(on_disk(pc)).toEqual(["d/", "d/a.md=user-1", "d/b.md=cloud-b"]);
	});

	test("a file that a program replaced can be renamed right after its save", () => {
		const { cloud, pc, a, folder } = start(true);
		remove(pc, "d/a.md");
		pc.add(folder, "a.md", "file", "user-a", a);
		expect(stop_at_first_action(pc, "saved")).toBe("save");
		rename(pc, "d/a.md", "c.md");
		sync(pc);

		expect(cloud.items.get(a)).toMatchObject({ state: "ready", name: "c.md", content: "user-a" });
	});

	test("the change of another person after our own save arrives here", () => {
		const { cloud, pc, a } = start(true);
		edit(pc, "d/a.md", "user-a");
		expect(stop_at_first_action(pc)).toBe("save");
		edit(pc, "d/a.md", "cloud-a");
		cloud.save(a, "cloud-a2");
		sync(pc);

		expect(on_disk(pc)).toEqual(SAVED);
	});

	test.each(["here", "in the cloud"])("our own save is no conflict when the file is then renamed %s", (where) => {
		const { cloud, pc, a } = start(true);
		edit(pc, "d/a.md", "user-a");
		expect(stop_at_first_action(pc)).toBe("save");
		edit(pc, "d/a.md", "user-a2");
		if (where === "here") rename(pc, "d/a.md", "c.md");
		else cloud.items.get(a)!.name = "c.md";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["d/", "d/b.md=cloud-b", "d/c.md=user-a2"]);
	});
});

describe("plan_sync with a lost file that is at another place here", () => {
	test.each([true, false])("a renamed file goes, also when a new one has its old name (two-way %s)", (twoWay) => {
		const { cloud, pc, a, folder } = start(twoWay);
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "away";
		sync(pc);

		expect(on_disk(pc)).toEqual(ONLY_B);
		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(pc.safety).toEqual(["user-new"]);
	});

	test.each([true, false])("no copy of it goes to the safety folder inside a new folder (two-way %s)", (twoWay) => {
		const { cloud, pc, d, folder } = start(twoWay);
		const old = pc.add(folder, "old", "folder");
		pc.move(pc.find("d/a.md")!, old, "a.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(d)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual([]);
		expect(pc.safety).toEqual(["user-new"]);
	});

	test.each(["locked", "hidden"])("the other file stays when the user swapped their names (%s)", (why) => {
		const { cloud, pc, a } = start(true);
		edit(pc, "d/b.md", "user-b");
		rename(pc, "d/a.md", "tmp");
		rename(pc, "d/b.md", "a.md");
		rename(pc, "d/tmp", "b.md");
		Object.assign(cloud.items.get(a)!, why === "locked" ? { state: "locked" } : { hidden: "name-refused" });
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=user-b", "d/b.md=cloud-b"]);
		expect(cloud.items.get(a)!.content).toBe("cloud-a");
		expect(pc.safety).toEqual([]);
	});

	test.each([
		["trash", "a.md"],
		// A locked item keeps its name in the cloud, so the file goes back to its own name.
		["locked", "b.md"],
	] as const)("a file with the same bytes that gets its name stays (%s)", (state, name) => {
		const { cloud, pc, a, b } = start(true);
		cloud.save(b, "cloud-a");
		sync(pc);
		remove(pc, "d/a.md");
		rename(pc, "d/b.md", "a.md");
		cloud.items.get(a)!.state = state;
		sync(pc);

		expect(cloud.items.get(b)!.state).toBe("ready");
		expect(on_disk(pc)).toEqual(["d/", `d/${name}=cloud-a`]);
	});

	test("a file with the same bytes at its path goes when its own item is not here any more", () => {
		const { cloud, pc, a, b } = start(false);
		cloud.save(b, "cloud-a");
		sync(pc);
		swap(pc, "a.md", "b.md");
		cloud.items.get(a)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/b.md=cloud-a"]);
		expect(pc.safety).toEqual([]);
	});

	test.each([true, false])("it goes when the user swapped two names and swapped them back (two-way %s)", (twoWay) => {
		const { cloud, pc, b } = start(false);
		swap(pc, "a.md", "b.md");
		sync(pc);
		swap(pc, "a.md", "b.md");
		pc.options.twoWay = twoWay;
		cloud.items.get(b)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-a"]);
	});

	test.each(["a.md", "a-old.md"])("nothing happens while one of the two files is still being written (%s)", (busy) => {
		const { cloud, pc, a, folder } = start(true);
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "locked";
		pc.read_cloud();

		expect(pc.plan({ busy: "d/" + busy }).actions).toEqual([]);
	});

	test("its folder is not made again when the folder is in the Trash", () => {
		const { cloud, pc, d, a, folder } = start(true);
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "locked";
		cloud.items.get(d)!.state = "trash";
		sync(pc);

		expect(in_cloud(cloud)).toEqual([]);
		expect(on_disk(pc)).toEqual([]);
	});

	test("a new version that sync wrote right before a stop goes too", () => {
		const { cloud, pc, a, folder } = start(true);
		cloud.save(a, "cloud-a2");
		expect(stop_at_first_action(pc)).toBe("write");
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(ONLY_B);
		expect(in_cloud(cloud)).toEqual(ONLY_B);
	});

	test("a folder in the Trash is not made again for a conflict copy of a lost file", () => {
		const { cloud, pc, d, a, b } = start(true);
		cloud.items.get(b)!.state = "trash";
		sync(pc);
		edit(pc, "d/a.md", "user-a");
		cloud.save(a, "cloud-a2");
		pc.fetched.set(a, { version: cloud.items.get(a)!.version!, hash: "cloud-a2" });
		expect(stop_at_first_action(pc, "saved")).toBe("set-aside");
		cloud.items.get(a)!.state = "locked";
		cloud.items.get(d)!.state = "trash";
		sync(pc);

		expect(in_cloud(cloud)).toEqual([]);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("its text is not set aside for a cloud folder that wants its place", () => {
		const { cloud, pc, d, a, folder } = start(true);
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.state = "locked";
		cloud.add("folder", d, "a-old.md");
		sync(pc);

		expect(actions(pc)).not.toContain("set-aside");
		expect(on_disk(pc)).toEqual(["d/", "d/a-old.md/", "d/b.md=cloud-b"]);
	});

	test("two rows with one file id take it away once", () => {
		const { cloud, pc, a, b, folder } = start(true);
		remove(pc, "d/b.md");
		rename(pc, "d/a.md", "c.md");
		pc.base.get(b)!.fileId = pc.base.get(a)!.fileId;
		cloud.items.get(a)!.state = "locked";
		cloud.items.get(b)!.state = "locked";
		pc.add(folder, "a.md", "file", "user-a");
		pc.add(folder, "b.md", "file", "user-b");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/"]);
		expect(actions(pc).filter((action) => action === "remove")).toEqual(["remove"]);
	});

	test("its edit is not sent when its folder and the folder around it change places", () => {
		const { cloud, pc, d, a } = start(true);
		const e = cloud.add("folder", d, "e");
		sync(pc);
		const node = pc.find("d/e")!;
		pc.move(node, pc.root, "e");
		node.movedByUser = true;
		cloud.items.get(e)!.parentId = null;
		cloud.items.get(e)!.name = "d";
		cloud.items.get(d)!.parentId = e;
		// A program saves the file as a new one.
		edit(pc, "d/a.md", "user-a");
		pc.find("d/a.md")!.fileId = "new";
		cloud.items.get(a)!.state = "locked";
		sync(pc);

		expect(in_cloud(cloud).filter((path) => path.includes("user-a"))).toEqual([]);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("a lost folder with only a link in it stays", () => {
		const { cloud, pc, d } = start(false);
		cloud.items.get(d)!.state = "locked";
		const { notes } = sync(pc, undefined, ["d/link"]);

		expect(on_disk(pc)).toEqual(["d/"]);
		expect(notes.map((note) => note.why)).toContain("folder-kept");
	});

	test("an open file goes back when the user put it into a new folder inside a lost one", () => {
		const { cloud, pc, d, folder } = start(true);
		cloud.add("file", null, "open.md", "cloud-open");
		sync(pc);
		const outer = pc.add(folder, "My folder", "folder");
		pc.move(pc.find("open.md")!, pc.add(outer, "inner", "folder"), "open.md");
		cloud.items.get(d)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual(["open.md=cloud-open"]);
		expect(in_cloud(cloud)).toEqual(["open.md=cloud-open"]);
	});

	test("an edit in it goes to the safety folder", () => {
		const { cloud, pc, d, folder } = start(true);
		edit(pc, "d/a.md", "user-a");
		rename(pc, "d/a.md", "a-old.md");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(d)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual([]);
		expect(pc.safety.sort()).toEqual(["user-a", "user-new"]);
	});

	test("its text is not saved in the file that the user put it over", () => {
		const { cloud, pc, b, folder } = start(true);
		remove(pc, "d/a.md");
		pc.move(pc.find("d/b.md")!, folder, "a.md");
		cloud.items.get(b)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["d/", "d/a.md=cloud-a"]);
		expect(on_disk(pc)).toEqual(in_cloud(cloud));
	});

	test("a conflict copy goes to the safety folder when the new version cannot be loaded any more", () => {
		const { cloud, pc, a } = start(true);
		edit(pc, "d/a.md", "user-a");
		cloud.save(a, "cloud-a2");
		pc.fetched.set(a, { version: cloud.items.get(a)!.version!, hash: "cloud-a2" });
		expect(stop_at_first_action(pc, "saved")).toBe("set-aside");
		cloud.items.get(a)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test.each(["trash", "away"] as const)("another file that the user put over it is renamed (%s)", (state) => {
		const { cloud, pc, a, b, folder } = start(true);
		const node = pc.find("d/b.md")!;
		remove(pc, "d/a.md");
		pc.move(node, folder, "a.md");
		node.movedByUser = true;
		cloud.items.get(a)!.state = state;
		sync(pc);

		expect(cloud.items.get(b)).toMatchObject({ state: "ready", name: "a.md", content: "cloud-b" });
	});
});

describe("plan_sync with a folder that is gone in the cloud and stays here", () => {
	test("a lost folder with a skipped file is not sent under another name", () => {
		const { cloud, pc, secret } = start_with_secret();
		pc.skip("plan.md");
		cloud.items.get(secret)!.state = "away";
		cloud.add("folder", null, "secret");
		sync(pc);
		pc.skip(null);
		const lost = pc.all().find((node) => node.name === "plan.md")!;
		pc.drop(lost);
		pc.add(lost.parent!, "plan.md", "file", "user-plan");
		sync(pc);

		expect(in_cloud(cloud)).toEqual([...BOTH, "secret/"]);
		expect(pc.safety).toEqual(["user-plan"]);
	});

	test("a folder in the Trash with a skipped file gives its name away, and gets it back after a restore", () => {
		const { cloud, pc, d } = start(true);
		pc.add(pc.find("d")!, "desktop.ini", "file", "junk");
		pc.skip("desktop.ini");
		cloud.items.get(d)!.state = "trash";
		const next = cloud.add("file", null, "d", "cloud-d");
		sync(pc);
		expect(in_cloud(cloud)).toEqual(["d=cloud-d"]);
		expect(pc.find("d")!.content).toBe("cloud-d");

		cloud.items.get(next)!.state = "trash";
		cloud.items.get(d)!.state = "ready";
		sync(pc);
		expect(in_cloud(cloud)).toEqual(BOTH);
		expect(pc.find("d/desktop.ini")).toBeDefined();
	});

	test("a file in it stays known when a new folder takes its place", () => {
		const { cloud, pc, d, a } = start(false);
		edit(pc, "d/a.md", "user-a");
		cloud.items.get(d)!.state = "trash";
		sync(pc);
		cloud.add("folder", null, "d");
		sync(pc);
		// A program writes the file again, and then the access is lost.
		pc.find("d/a.md")!.fileId = "new";
		cloud.items.get(a)!.state = "locked";
		pc.options.twoWay = true;
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["d/"]);
		expect(pc.safety).toEqual(["user-a"]);
	});

	test("a folder in the Trash gives its name away also when only the cloud name of a file in it is skipped", () => {
		const { cloud, pc, d } = start(false);
		rename(pc, "d/a.md", "c.md");
		pc.skip("a.md");
		cloud.items.get(d)!.state = "trash";
		cloud.add("file", null, "d", "cloud-d");
		const { notes } = sync(pc);

		expect(pc.find("d")!.content).toBe("cloud-d");
		expect(pc.all().map((node) => node.name)).toContain("c.md");
		expect(notes.map((note) => note.why)).toEqual(["folder-kept", "skipped"]);
	});

	test("the folder gets its name back also when sync stopped right after it gave the name away", () => {
		const { cloud, pc, d } = start(true);
		pc.add(pc.find("d")!, "draft.tmp", "file", "junk");
		pc.skip("draft.tmp");
		cloud.items.get(d)!.state = "trash";
		const next = cloud.add("file", null, "d", "cloud-d");
		expect(stop_at_first_action(pc, "saved")).toBe("remove");
		expect(stop_at_first_action(pc, "saved")).toBe("remove");
		expect(stop_at_first_action(pc)).toBe("set-aside");
		sync(pc);
		cloud.items.get(next)!.state = "trash";
		cloud.items.get(d)!.state = "ready";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("a lost folder that must stay does not block the folder around it", () => {
		const { cloud, pc, d } = start(true);
		const secret = cloud.add("folder", d, "secret");
		cloud.items.get(secret)!.restricted = true;
		sync(pc);
		pc.add(pc.find("d/secret")!, "draft.tmp", "file", "junk");
		pc.skip("draft.tmp");
		cloud.items.get(d)!.state = "trash";
		pc.add(pc.find("d")!, "new.md", "file", "user-new");
		cloud.items.get(secret)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["d/", "d/new.md=user-new"]);
	});

	test("an edited file inside goes to its new place in the cloud, not to the safety folder", () => {
		const { cloud, pc, d, a, folder } = start(true);
		const e = cloud.add("folder", null, "e");
		sync(pc);
		// The cloud refuses this name.
		const node = pc.find("d/a.md")!;
		pc.move(node, pc.add(folder, "New folder", "folder"), "a.md");
		node.movedByUser = true;
		sync(pc);
		edit(pc, "d/New folder/a.md", "user-a");
		cloud.items.get(a)!.parentId = e;
		cloud.items.get(d)!.state = "away";
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["e/", "e/a.md=user-a"]);
		expect(pc.safety).toEqual([]);
	});
});

/**
 * Also a private space "secret" with one file.
 */
function start_with_secret() {
	const state = start(true);
	const { cloud, pc } = state;
	const secret = cloud.add("folder", null, "secret");
	cloud.items.get(secret)!.restricted = true;
	const plan = cloud.add("file", secret, "plan.md", "cloud-plan");
	sync(pc);
	return { ...state, secret, plan };
}

describe("plan_sync with a private space", () => {
	test("nothing goes to the cloud, the changes wait, and downloads go on", () => {
		const { cloud, pc, folder, a } = start_with_secret();
		edit(pc, "d/b.md", "user-b");
		pc.add(folder, "new.md", "file", "user-new");
		remove(pc, "secret");
		cloud.save(a, "cloud-a2");
		const before = in_cloud(cloud);
		const { waiting } = sync(pc);

		expect(in_cloud(cloud)).toEqual(before);
		expect(pc.find("d/a.md")!.content).toBe("cloud-a2");
		expect(waiting.map(({ id, path }) => path ?? cloud.path(id!)).sort()).toEqual(["d/b.md", "d/new.md"]);
		expect(pc.find("secret/plan.md")!.content).toBe("cloud-plan");
	});

	test("the changes go when the folder is open again", () => {
		const { cloud, pc, secret } = start_with_secret();
		edit(pc, "d/b.md", "user-b");
		sync(pc);
		cloud.items.get(secret)!.restricted = false;
		sync(pc);

		expect(in_cloud(cloud)).toContain("d/b.md=user-b");
	});

	test("a skipped file stays in a folder that comes back restricted, also when a new folder had its place", () => {
		const { cloud, pc, d, a } = start(true);
		pc.skip("a.md");
		cloud.items.get(d)!.state = "trash";
		cloud.add("folder", null, "d");
		sync(pc);
		Object.assign(cloud.items.get(d)!, { state: "ready", name: "old", restricted: true });
		pc.skip(null);
		sync(pc);

		expect(cloud.items.get(a)!.parentId).toBe(d);
	});

	test("nothing new lands in an open folder that swaps the name after the plan", () => {
		const { cloud, pc, secret, plan, a } = start_with_secret();
		cloud.add("file", secret, "new.md", "cloud-new");
		cloud.add("folder", secret, "sub");
		cloud.items.get(plan)!.name = "plan-2.md";
		cloud.save(a, "cloud-a2");
		pc.read_cloud();
		const { actions } = pc.plan();
		const [open, closed] = [pc.find("d")!.fileId, pc.find("secret")!.fileId];
		expect(actions.map((action) => [action.do, action.folderFileId]).sort()).toEqual([
			["make-folder", closed],
			["rename", closed],
			["write", open],
			["write", closed],
		]);

		rename(pc, "secret", "tmp");
		rename(pc, "d", "secret");
		rename(pc, "tmp", "d");
		for (const action of actions) expect(pc.run(action), action.do).toBeNull();
	});
});

describe("plan_sync with names and ids of the disk", () => {
	test("a refused delete also explains the new file at the cloud name", () => {
		const { cloud, pc, a, folder } = start(true);
		rename(pc, "d/a.md", "My file");
		sync(pc);
		remove(pc, "d/My file");
		pc.add(folder, "a.md", "file", "user-new");
		cloud.items.get(a)!.denies = true;
		expect(sync(pc).notes).toContainEqual({ why: "name-taken", path: "d/a.md" });
		expect(pc.find("d/a.md")!.content).toBe("user-new");
		expect(cloud.items.get(a)!.state).toBe("ready");
	});

	test("a file follows a folder with a refused name when the user renames it", () => {
		const { pc, a, folder } = start(true);
		const node = pc.find("d/a.md")!;
		pc.move(node, pc.add(folder, "New folder", "folder"), "a.md");
		node.movedByUser = true;
		sync(pc);
		rename(pc, "d/New folder", "done");
		expect(pc.row_path(pc.base.get(a)!)).toBe("d/done/a.md");
	});

	test("two hard links with the same old name cannot be told apart by name", () => {
		const { pc } = start(true);
		const first = pc.find("d/a.md")!;
		const second = pc.add(pc.root, "a.md", "file", first.content);
		second.fileId = first.fileId;
		sync(pc);
		const next = pc.add(pc.root, "next", "folder");
		pc.move(first, next, "other.md");
		pc.move(second, next, "a.md");
		first.movedByUser = true;
		second.movedByUser = true;
		expect(sync(pc).waiting).toHaveLength(2);
	});

	test("two hard links are two files, and nothing is planned for ever", () => {
		const { cloud, pc, a, b } = start(true);
		edit(pc, "d/b.md", "cloud-a");
		pc.find("d/b.md")!.fileId = pc.find("d/a.md")!.fileId;
		sync(pc);

		expect(in_cloud(cloud)).toEqual(["d/", "d/a.md=cloud-a", "d/b.md=cloud-a"]);
		// The renamed link comes first in the scan after a restart.
		rename(pc, "d/a.md", "aa.md");
		const link = pc.find("d/b.md")!;
		pc.drop(link);
		pc.put_back(link);
		rename(pc, "d", "moved");
		sync(pc);
		expect(cloud.items.get(a)).toMatchObject({ name: "aa.md", state: "ready" });
		expect(cloud.items.get(b)).toMatchObject({ name: "b.md", state: "ready" });
		expect(in_cloud(cloud)).toEqual(["moved/", "moved/aa.md=cloud-a", "moved/b.md=cloud-a"]);

		// Move both names into the root together.
		for (const name of ["aa.md", "b.md"]) {
			const node = pc.find("moved/" + name)!;
			pc.move(node, pc.root, name);
			node.movedByUser = true;
		}
		sync(pc);
		expect(cloud.items.get(a)).toMatchObject({ parentId: null, name: "aa.md", state: "ready" });
		expect(cloud.items.get(b)).toMatchObject({ parentId: null, name: "b.md", state: "ready" });

		rename(pc, "aa.md", "one.md");
		rename(pc, "b.md", "two.md");
		expect(sync(pc).waiting).toHaveLength(2);
		expect(in_cloud(cloud)).toEqual(["aa.md=cloud-a", "b.md=cloud-a", "moved/"]);
		rename(pc, "one.md", "aa.md");
		sync(pc);
		expect(cloud.items.get(a)).toMatchObject({ name: "aa.md", state: "ready" });
		expect(cloud.items.get(b)).toMatchObject({ name: "two.md", state: "ready" });
	});

	test("upper and lower case are two files on a disk that can hold both", () => {
		const cloud = new Cloud();
		cloud.add("file", null, "a.md", "cloud-a");
		cloud.add("file", null, "A.md", "cloud-A");
		const pc = new Pc(cloud, { device: "pc1", twoWay: true, fileIds: true, caseSensitive: true });

		expect(sync(pc).notes).toEqual([]);
		expect(on_disk(pc)).toEqual(["A.md=cloud-A", "a.md=cloud-a"]);
	});

	test("5,000 files that all get the next name move in one plan", () => {
		const cloud = new Cloud();
		const pc = new Pc(cloud, { device: "pc1", twoWay: false, fileIds: true });
		for (let index = 0; index < 5_000; index++) {
			const id = cloud.add("file", null, `${index}.md`, "cloud");
			const { fileId } = pc.add(pc.root, `${index}.md`, "file", "cloud", id);
			const { version } = cloud.items.get(id)!;
			const bytes = { version, cloudHash: "cloud", localHash: "cloud", fileId };
			const state = { here: true, leaving: false, localPlace: null, writing: null, sending: null, skipped: false };
			pc.base.set(id, { id, kind: "file", parentId: null, name: `${index}.md`, ...bytes, ...state });
			cloud.items.get(id)!.name = `${index + 1}.md`;
		}
		pc.read_cloud();

		expect(pc.plan().actions).toHaveLength(5_000);
	});

	test("a file that gets the old name of a deleted file does not go to the Trash", () => {
		const { cloud, pc, a, b } = start(true);
		remove(pc, "d/a.md");
		Object.assign(cloud.items.get(a)!, { state: "pending", name: "c.md" });
		cloud.items.get(b)!.name = "a.md";
		sync(pc);

		expect(cloud.items.get(b)).toMatchObject({ state: "ready", name: "a.md", content: "cloud-b" });
		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-b"]);
	});

	test("a file takes a name only after the file with this name could leave", () => {
		const { cloud, pc, d } = start(false);
		const first = cloud.add("file", null, "1.md", "cloud-1");
		const second = cloud.add("file", null, "2.md", "cloud-2");
		sync(pc);
		cloud.items.get(d)!.name = "e";
		Object.assign(cloud.items.get(first)!, { parentId: d });
		cloud.items.get(second)!.name = "1.md";
		sync(pc);

		expect(on_disk(pc)).toEqual(in_cloud(cloud));
	});
});

describe("plan_sync waits for what is on hold", () => {
	test("a busy file with an edit is not set aside", () => {
		const { cloud, pc, d, a } = start(false);
		edit(pc, "d/a.md", "user-a");
		cloud.items.get(a)!.state = "trash";
		cloud.add("file", d, "a.md", "cloud-new");
		pc.read_cloud();

		expect(pc.plan({ busy: "d/a.md" }).actions).toEqual([]);
		expect(pc.plan().actions.map((action) => action.do)).toContain("fetch");
	});

	test("a rename is not undone while the folder that had the name cannot be read", () => {
		const { cloud, pc } = start(true);
		cloud.add("folder", null, "e");
		sync(pc);
		rename(pc, "e", "f");
		rename(pc, "d", "e");
		pc.read_cloud();

		expect(pc.plan({ unsure: ["f"] }).actions).toEqual([]);
	});

	test("a busy file that the user moved gets no other place in its row", () => {
		const { cloud, pc, a, b } = start(true);
		rename(pc, "d/a.md", "c.md");
		cloud.items.get(a)!.name = "z.md";
		cloud.items.get(b)!.name = "a.md";
		pc.read_cloud();

		expect(pc.plan({ busy: "d/c.md" }).actions).toEqual([]);
	});

	test("a long chain of renamed folders that cannot be read yet", () => {
		const cloud = new Cloud();
		const pc = new Pc(cloud, { device: "pc1", twoWay: true, fileIds: true });
		const names = Array.from({ length: 5_000 }, (_, index) => `f${index}`);
		for (const name of names) {
			const id = cloud.add("folder", null, name);
			const { fileId } = pc.add(pc.root, name, "folder", "", id);
			const bytes = { version: null, cloudHash: null, localHash: null, fileId };
			const state = { here: true, leaving: false, localPlace: null, writing: null, sending: null, skipped: false };
			pc.base.set(id, { id, kind: "folder", parentId: null, name, ...bytes, ...state });
		}
		for (const [index, name] of [...names.entries()].reverse()) rename(pc, name, `f${index + 1}`);
		pc.read_cloud();

		expect(pc.plan({ unsure: names.slice(2) }).actions).toEqual([]);
	});

	test("a link here keeps its name when the cloud has a file with it", () => {
		const { cloud, pc, d } = start(false);
		cloud.add("file", d, "c.md", "cloud-c");
		sync(pc, undefined, ["d/c.md"]);

		expect(on_disk(pc)).toEqual(BOTH);
	});

	test("files keep their names while a link is at the place that one of them goes to", () => {
		const { cloud, pc, a, b } = start(false);
		cloud.items.get(a)!.name = "c.md";
		cloud.items.get(b)!.name = "a.md";
		sync(pc, undefined, ["d/c.md"]);

		expect(on_disk(pc)).toEqual(BOTH);
	});

	test("a move is not sent while the old place cannot be read", () => {
		const { pc } = start(true);
		rename(pc, "d/a.md", "c.md");
		pc.read_cloud();

		expect(pc.plan({ unsure: ["d/a.md"] }).actions).toEqual([]);
	});

	test("a missing folder with an uncertain child never sends child deletes", () => {
		const { pc, cloud } = start(true);
		remove(pc, "d");
		pc.read_cloud();
		expect(pc.plan({ unsure: ["d/b.md"] }).actions.filter(is_send)).toEqual([]);
		sync(pc, undefined, ["d/b.md"]);
		sync(pc);
		expect(on_disk(pc)).toEqual(BOTH);
		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test("a folder that got a skipped name stays in the cloud, also when a new folder has its old name", () => {
		const { cloud, pc } = start(true);
		pc.skip("old");
		rename(pc, "d", "old");
		pc.add(pc.root, "d", "folder");
		sync(pc);

		expect(in_cloud(cloud)).toEqual(BOTH);
	});

	test.each([true, false])("a skipped file that the user puts over another one is its edit (two-way %s)", (twoWay) => {
		const { cloud, pc, b, folder } = start(twoWay);
		pc.skip("a.md");
		const node = pc.find("d/a.md")!;
		remove(pc, "d/b.md");
		pc.move(node, folder, "b.md");
		const { notes } = sync(pc);

		expect(cloud.items.get(b)!.content).toBe(twoWay ? "cloud-a" : "cloud-b");
		expect(notes.some((note) => note.why === "changed-here" && note.id === b)).toBe(!twoWay);
	});

	test("a note names what does not come because of a skipped name", () => {
		const { cloud, pc, d, a } = start(false);
		pc.skip("a.md");
		cloud.items.get(a)!.name = "c.md";
		expect(sync(pc).notes).toEqual([{ why: "skipped", id: a }]);
		cloud.items.get(a)!.name = "a.md";

		rename(pc, "d/a.md", "c.md");
		const fresh = cloud.add("file", d, "c.md", "cloud-new");
		expect(sync(pc).notes).toEqual([
			{ why: "skipped", id: a, path: "d/c.md" },
			{ why: "name-taken", id: fresh, path: "d/c.md" },
		]);
	});

	test("the text of a lost file with a skipped name is not saved in the file that the user put it over", () => {
		const { cloud, pc, a, b, folder } = start(true);
		pc.skip("a.md");
		const node = pc.find("d/a.md")!;
		remove(pc, "d/b.md");
		pc.move(node, folder, "b.md");
		cloud.items.get(a)!.state = "locked";
		const { notes } = sync(pc);

		expect(in_cloud(cloud)).toEqual(ONLY_B);
		expect(notes).toEqual([
			{ why: "skipped", id: a, path: "d/b.md" },
			{ why: "name-taken", id: b, path: "d/b.md" },
		]);
	});

	test("a note tells that a file keeps the free name because the folder it goes into got a skipped name", () => {
		const { cloud, pc, d } = start(true);
		const fresh = cloud.add("folder", null, "d");
		Object.assign(cloud.items.get(d)!, { parentId: fresh, name: "old" });
		for (const action of ["park", "settle", "make-folder"]) expect(stop_at_first_action(pc, "saved")).toBe(action);
		rename(pc, "d", "x");
		pc.skip("x");

		expect(sync(pc).notes.filter((note) => note.id === d)).toEqual([
			{ why: "name-taken", id: d, path: `.parked-${d}` },
		]);
	});

	test("a note names an item that waits for the old place of a file with a skipped name", () => {
		const { cloud, pc, a, b } = start(true);
		rename(pc, "d/a.md", "c.md");
		pc.skip("c.md");
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";

		expect(sync(pc).notes).toEqual([
			{ why: "skipped", id: a },
			{ why: "name-taken", id: b, path: "d/b.md" },
		]);
	});

	test("a file goes back when the item that has its new name in the cloud has a skipped name here", () => {
		const { cloud, pc, d, a, b, folder } = start(true);
		const c = cloud.add("file", d, "c.md", "cloud-c");
		sync(pc);
		pc.skip("a.md");
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		const node = pc.find("d/c.md")!;
		remove(pc, "d/b.md");
		pc.move(node, folder, "b.md");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-a", "d/c.md=cloud-c"]);
		expect(cloud.items.get(c)!.name).toBe("c.md");
	});

	test("a lost file from a folder that got a skipped name goes also from the place of another file", () => {
		const { cloud, pc, d, folder } = start(true);
		const old = cloud.add("folder", d, "old");
		const lost = cloud.add("file", old, "lost.md", "cloud-lost");
		sync(pc);
		const node = pc.find("d/old/lost.md")!;
		remove(pc, "d/b.md");
		pc.move(node, folder, "b.md");
		rename(pc, "d/old", "x.tmp");
		pc.skip("x.tmp");
		cloud.items.get(lost)!.state = "locked";
		sync(pc);

		expect(on_disk(pc)).toEqual([...BOTH, "d/x.tmp/"]);
	});

	test("files in a folder that got a skipped name do not count as deleted", () => {
		const { pc } = start(true);
		rename(pc, "d", "draft.tmp");
		pc.skip("draft.tmp");
		pc.lastDay = { deletes: 200, sends: 0 };
		pc.read_cloud();

		expect(pc.plan({ confirmed: [] })).toMatchObject({ actions: [], asks: [] });
	});

	test("a delete that waits for an answer stays a delete when another file wants its place", () => {
		const { cloud, pc, a, b } = start(true);
		rename(pc, "d/a.md", "c.md");
		cloud.items.get(a)!.denies = true;
		sync(pc);
		remove(pc, "d/c.md");
		cloud.items.get(b)!.name = "c.md";
		pc.lastDay = { deletes: 200, sends: 0 };
		pc.left.clear();
		pc.read_cloud();
		run_without_answer(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/c.md=cloud-b"]);
		expect(pc.plan({ confirmed: [] })).toMatchObject({ actions: [], asks: [{ ask: "mass-delete", files: 201 }] });
	});
});

describe("plan_sync after an action that failed", () => {
	test("a folder that could not get its new name keeps its old path, and the files in it still change", () => {
		const { cloud, pc, d, a, b } = start(false);
		cloud.items.get(d)!.name = "e";
		cloud.items.get(a)!.state = "locked";
		Object.assign(cloud.items.get(b)!, { version: "new", content: "cloud-b2" });
		pc.read_cloud();
		const { actions } = pc.plan({ is_left: (action) => action.id === d });
		expect(actions.map((action) => [action.do, action.path])).toEqual([
			["remove", "d/a.md"],
			["write", "d/b.md"],
		]);
	});

	test("other files still change their names with each other", () => {
		const { cloud, pc, d, a, b } = start(false);
		const c = cloud.add("file", d, "c.md", "cloud-c");
		sync(pc);
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		cloud.items.get(c)!.name = "z.md";
		pc.read_cloud();
		const { actions } = pc.plan({ is_left: (action) => action.id === c });
		expect(actions.map((action) => action.do)).toEqual(["park", "park"]);
	});

	test("a deleted folder that could not make its name free is not planned again", () => {
		const { cloud, pc, d, a } = start(false);
		// A new folder has the name now, and a file of the old one goes into it.
		cloud.items.get(d)!.state = "trash";
		cloud.items.get(a)!.parentId = cloud.add("folder", null, "d");
		pc.read_cloud();
		const steps: string[] = [];
		const is_left = (action: Action) => action.id === d && steps.push(action.do) > 0;
		let { actions } = pc.plan({ is_left });
		while (actions.length > 0) {
			for (const action of actions) {
				pc.save_changes(before_action(action, pc.base, pc.view));
				pc.save_changes(after_action(action, pc.run(action)!, pc.base, pc.view));
			}
			({ actions } = pc.plan({ is_left }));
		}
		expect(steps).toContain("park");
		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-a"]);
	});

	test("an item that waits for the failed one gets no other name, and has a note", () => {
		const { cloud, pc, d, a, b } = start(false);
		const is_left = (action: Action) => action.id === a;
		cloud.items.get(a)!.name = "b.md";
		cloud.items.get(b)!.name = "a.md";
		pc.read_cloud();
		expect(pc.plan({ is_left })).toMatchObject({ actions: [], notes: [{ why: "waiting", id: b, path: "d/b.md" }] });

		// In a chain, only the first file can go.
		cloud.items.get(a)!.name = "a.md";
		cloud.items.get(b)!.name = "z.md";
		const c = cloud.add("file", d, "c.md", "cloud-c");
		sync(pc);
		cloud.items.get(b)!.name = "y.md";
		cloud.items.get(c)!.name = "z.md";
		pc.read_cloud();
		const { actions } = pc.plan({ is_left: (action) => action.id === c });
		expect(actions.map((action) => [action.do, action.id])).toEqual([["rename", b]]);

		// The new folder of a file could not be made.
		cloud.items.get(c)!.name = "c.md";
		const folder = cloud.add("folder", null, "e");
		sync(pc, undefined);
		expect(pc.plan({ is_left }).actions).toEqual([]);
		remove(pc, "e");
		cloud.items.get(c)!.parentId = folder;
		pc.read_cloud();
		const { notes } = pc.plan({ is_left: (action) => action.id === folder });
		expect(notes).toEqual([{ why: "waiting", id: c, path: "d/c.md" }]);
	});
});

describe("plan_sync with two names that are one on this disk", () => {
	test("the file that is here keeps its name", () => {
		const { cloud, pc, d } = start(false);
		const older = cloud.add("file", d, "c.md", "cloud-c", "locked");
		const newer = cloud.add("file", d, "C.md", "cloud-C");
		sync(pc);
		finish_upload(cloud, cloud.items.get(older)!);
		const { notes } = sync(pc);
		expect(on_disk(pc)).toEqual(["d/", "d/C.md=cloud-C", "d/a.md=cloud-a", "d/b.md=cloud-b"]);
		expect(notes).toEqual([{ why: "name-clash", id: older }]);
		expect(cloud.items.get(newer)!.state).toBe("ready");
	});

	test("the file that is here keeps its name when another one gets it in the cloud", () => {
		const { cloud, pc, a, b } = start(false);
		cloud.items.get(a)!.name = "B.md";
		const { notes } = sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/b.md=cloud-b"]);
		expect(notes).toEqual([{ why: "name-clash", id: a }]);
		expect(cloud.items.get(b)!.state).toBe("ready");
	});

	test("a missing folder keeps its files when another folder takes the same name in capital letters", () => {
		const { cloud, pc, d, a } = start(true);
		cloud.add("folder", null, "e");
		sync(pc);
		remove(pc, "d");
		rename(pc, "e", "D");
		pc.add(pc.find("D")!, "a.md", "file", "user-new");
		cloud.add("file", d, "c.md", "cloud-c");
		sync(pc);

		expect(cloud.items.get(a)!.state).toBe("ready");
		expect(cloud.items.get(a)!.content).toBe("cloud-a");
	});

	test("a conflict copy does not get the name of a cloud file", () => {
		const { cloud, pc, d, a } = start(false);
		edit(pc, "d/a.md", "user-a");
		cloud.save(a, "cloud-a2");
		pc.fetched.set(a, { version: cloud.items.get(a)!.version!, hash: "cloud-a2" });
		pc.read_cloud();
		const aside = () => pc.plan().actions.find((action) => action.do === "set-aside")!.to!;
		const first = aside();
		cloud.add("file", d, first.slice(2), "cloud-c");
		pc.read_cloud();

		expect(aside()).not.toBe(first);
	});
});

describe("plan_sync after Replace in the app", () => {
	test("files that must leave go first, then the questions, and nothing is loaded before the answers", () => {
		const { cloud, pc, d, a, b } = start(false, true);
		const [c, e] = [cloud.add("file", d, "c.md", "cloud-c"), cloud.add("file", d, "e.md", "cloud-e")];
		sync(pc);
		cloud.save(b, "cloud-b2");
		for (const [id, name] of [
			[a, "a.md"],
			[e, "e.md"],
		] as const) {
			cloud.items.get(id)!.state = "trash";
			cloud.add("file", d, name, "cloud-new");
		}
		cloud.items.get(c)!.state = "locked";
		pc.read_cloud();
		const done = () => pc.plan().actions.map((action) => [action.do, action.path]);

		expect(done()).toEqual([
			["remove", "d/c.md"],
			["check-trash", "d/a.md"],
			["check-trash", "d/e.md"],
		]);
		pc.inTrash.set(a, true).set(e, false);
		expect(done()).toEqual([
			["remove", "d/c.md"],
			["remove", "d/e.md"],
			["write", "d/a.md"],
			["write", "d/b.md"],
		]);
	});

	test("a new file with other capital letters gets its own name", () => {
		const { cloud, pc, d, a } = start(false, true);
		cloud.items.get(a)!.state = "trash";
		cloud.add("file", d, "A.md", "cloud-a2");
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/A.md=cloud-a2", "d/b.md=cloud-b"]);
	});

	test("a known file with a skipped name that moves over the old one is left alone", () => {
		const { cloud, pc, d, a, b } = start(false, true);
		pc.skip("b.md");
		cloud.items.get(a)!.state = "trash";
		Object.assign(cloud.items.get(b)!, { parentId: d, name: "a.md" });
		const { notes } = sync(pc);

		expect(on_disk(pc)).toEqual(ONLY_B);
		expect(notes.map((note) => note.why)).toEqual(["skipped"]);
	});

	function lose(cloud: Cloud, id: string) {
		const parentId = cloud.add("folder", null, "secret", "", "locked");
		Object.assign(cloud.items.get(id)!, { state: "ready", parentId });
	}

	test("after two stops, the old file is no edit of the user when its access is lost", () => {
		const { cloud, pc, d, a } = start(false, true);
		cloud.save(a, "cloud-a2");
		expect(stop_at_first_action(pc)).toBe("write");
		cloud.items.get(a)!.state = "trash";
		cloud.add("file", d, "a.md", "cloud-next");
		pc.inTrash.set(a, true);
		expect(stop_at_first_action(pc, "before")).toBe("write");
		lose(cloud, a);
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-next", "d/b.md=cloud-b"]);
		expect(pc.safety).toEqual([]);
	});

	test("after a stop, the old file is found at its new name when a program had saved it again", () => {
		const { cloud, pc, d, a } = start(false, true);
		pc.find("d/a.md")!.fileId = "new";
		cloud.items.get(a)!.state = "trash";
		cloud.add("file", d, "a.md", "cloud-next");
		pc.inTrash.set(a, true);
		expect(stop_at_first_action(pc, "before")).toBe("write");
		rename(pc, "d/a.md", "x.md");
		lose(cloud, a);
		sync(pc);

		expect(on_disk(pc)).toEqual(["d/", "d/a.md=cloud-next", "d/b.md=cloud-b"]);
	});

	test("after a stop, the bytes of the new file go when the old one is back with another name", () => {
		const { cloud, pc, d, a } = start(false, true);
		cloud.items.get(a)!.state = "trash";
		cloud.add("file", d, "a.md", "cloud-next");
		pc.inTrash.set(a, true);
		expect(stop_at_first_action(pc)).toBe("write");
		Object.assign(cloud.items.get(a)!, { state: "ready", name: "a2.md" });
		pc.read_cloud();

		expect(pc.plan().actions[0]).toMatchObject({ do: "remove", path: "d/a.md" });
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

	test("more than 200 deletes wait, also when they are a small part of all files", () => {
		const { cloud, pc, d } = start(true);
		for (let index = 0; index < 220; index++) cloud.add("file", d, `n${index}.md`, `cloud-${index}`);
		sync(pc);
		remove(pc, "d/a.md");

		pc.lastDay = { deletes: 199, sends: 0 };
		expect(pc.plan({ confirmed: [] }).asks).toEqual([]);

		pc.lastDay = { deletes: 200, sends: 0 };
		expect(pc.plan({ confirmed: [] })).toMatchObject({ actions: [], asks: [{ ask: "mass-delete", files: 201 }] });
	});

	test("an editor replacement keeps its ID while many sends wait", () => {
		const { cloud, pc, a } = start(true);
		pc.lastDay = { deletes: 0, sends: 100 };
		edit(pc, "d/a.md", "user-a");
		pc.find("d/a.md")!.fileId = "new";
		run_without_answer(pc);
		expect(pc.plan({ confirmed: [] }).asks).toEqual([{ ask: "many-sends", files: 101 }]);
		rename(pc, "d/a.md", "c.md");
		sync(pc);
		expect(cloud.items.get(a)).toMatchObject({ name: "c.md", content: "user-a", state: "ready" });
	});

	test("many sends wait, and the count is for the whole day", () => {
		const { pc, folder } = start(true);
		pc.add(folder, "new.md", "file", "user-new");
		edit(pc, "d/a.md", "user-a");
		pc.lastDay = { deletes: 0, sends: 98 };
		expect(pc.plan({ confirmed: [] }).asks).toEqual([]);

		pc.lastDay = { deletes: 0, sends: 99 };
		expect(pc.plan({ confirmed: [] })).toMatchObject({ actions: [], asks: [{ ask: "many-sends", files: 101 }] });
	});
});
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
	const taken = folder.children.get(pc.fold(name));
	const text = `user-${pc.options.device}-${++pc.count}`;
	const action = random.int(12);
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
		const { parent, id, movedByUser, isUnsaved } = node;
		pc.drop(node);
		pc.add(parent!, node.name, "file", text, isUnsaved ? undefined : id).movedByUser = movedByUser;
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
		pc.drop(taken);
		pc.move(node, folder, name);
		mark_moved(node);
	} else if (action === 9) {
		pc.deleted.push(node);
		pc.drop(node);
	} else if (action === 10) {
		const back = pc.deleted.pop();
		if (!back || ![pc.root, ...pc.all()].includes(back.parent!) || back.parent!.children.has(pc.fold(back.name)))
			return;
		pc.put_back(back);
		mark_moved(back);
		for (const each of [back, ...pc.all(back)]) {
			// Sync knows this file only while its row still waits for it.
			const row = pc.base.get(each.id ?? "");
			if (row?.fileId !== each.fileId || (!row.here && each.kind === "folder")) each.id = undefined;
		}
	} else {
		const other = random.pick(nodes);
		const contains = (a: DiskNode, b: DiskNode) => [a, ...pc.all(a)].includes(b);
		if (contains(node, other) || contains(other, node)) return;
		const [first, second] = [node.parent!, other.parent!];
		const [firstName, secondName] = [node.name, other.name];
		first.children.delete(pc.fold(firstName));
		second.children.delete(pc.fold(secondName));
		Object.assign(node, { parent: second, name: secondName });
		Object.assign(other, { parent: first, name: firstName });
		second.children.set(pc.fold(secondName), node);
		first.children.set(pc.fold(firstName), other);
		mark_moved(node);
		mark_moved(other);
	}
}

/**
 * After a calm sync, the disk and the cloud must agree, except for what the notes name.
 */
function check_result(pc: Pc, plan: Plan) {
	const { cloud } = pc;
	expect(plan.actions).toEqual([]);
	const noted = new Set(
		[...plan.notes, ...plan.waiting].flatMap(({ path }) => (path === undefined ? [] : [pc.fold(path)])),
	);
	const parked = pc.all().filter((node) => node.name.startsWith(".parked"));
	// The user can skip a name while an item is parked, and then its place does not become free.
	const waiting = pc.skippedName === null ? [] : plan.notes.filter((note) => note.why === "name-taken");
	const is_named = ({ id, name }: DiskNode) =>
		waiting.some((note) => note.id === id || note.path?.startsWith(`${name}/`));
	expect(parked.filter((node) => !is_named(node)).map((node) => node.name)).toEqual([]);
	// After the access is lost, no unchanged copy stays here.
	for (const node of pc.all()) {
		if (node.kind !== "file" || node.id === undefined || !node.content.startsWith("cloud")) continue;
		// The user can copy the same bytes to another file. Sync knows a file that the user moved only by its id.
		const isKnown = pc.options.fileIds && pc.savedFileIds.get(node.id) === node.fileId;
		if (!isKnown && (node.movedByUser || pc.moved.has(node.content))) continue;
		// Without file ids, a stop and a change in the cloud at the same moment can leave an old copy.
		if (!pc.options.fileIds && pc.wasStopped) continue;
		const isSkipped = pc.is_outside(node) || pc.base.get(node.id)?.skipped;
		if (node.content.endsWith("|crlf") || isSkipped) continue;
		expect(cloud.standing(node.id), `${pc.path(node)} is still here`).not.toBe("away");
	}
	if (pc.skippedName !== null) return;
	// A folder can lose its name to another item and stay, because it holds a file that exists only here.
	const clashes = new Set(
		plan.notes.flatMap((note) => (["name-clash", "folder-kept"].includes(note.why) ? [note.id!] : [])),
	);
	// An item with a place of its own explains only what is inside of it. So does a change that waits.
	const waitingNotes = plan.notes.filter((note) => note.why === "waiting");
	const waitingIds = [...pc.left.values(), ...plan.waiting, ...waitingNotes].flatMap(({ id }) => id ?? []);
	const keptNames = new Set([
		...[...pc.base.values()].flatMap((row) => (row.localPlace ? [row.id] : [])),
		...waitingIds,
	]);
	const is_kept = (id: string | null): boolean =>
		id !== null && (keptNames.has(id) || is_kept(cloud.items.get(id)!.parentId));
	for (const row of pc.base.values()) {
		// The next save that the server takes also repairs the row.
		if (!row.localPlace?.parked || pc.left.has(row.id)) continue;
		expect(pc.find(row.localPlace.name), `${row.id} is parked in its row and not on the disk`).toBeDefined();
	}

	const disk = new Map(pc.all().map((node) => [pc.path(node), node]));
	const has_clash = (id: string | null): boolean =>
		id !== null && (clashes.has(id) || has_clash(cloud.items.get(id)!.parentId));

	const wanted = new Map<string, string>();
	for (const item of cloud.items.values()) {
		if (!cloud.visible().has(cloud.path(item.id)) || has_clash(item.id) || cloud.standing(item.id) !== "ready")
			continue;
		if (is_kept(item.id)) continue;
		wanted.set(cloud.path(item.id), item.kind === "folder" ? "/" : item.content);
	}

	for (const [path, content] of wanted) {
		const node = disk.get(path) ?? pc.find(path);
		expect(node, `${path} is missing on the disk`).toBeDefined();
		if (noted.has(pc.fold(path))) continue;
		expect(node!.kind === "folder" ? "/" : without_line_ends(node!.content), path).toBe(content);
	}
	const known = new Set([...wanted.keys()].map((path) => pc.fold(path)));
	for (const [path, node] of disk) {
		const isExplained =
			path.split("/").some((_, index, names) => noted.has(pc.fold(names.slice(0, index + 1).join("/")))) ||
			[...noted].some((inside) => inside.startsWith(`${pc.fold(path)}/`)) ||
			[node, ...pc.all(node), ...pc.folders_of(node)].some((each) => each.id !== undefined && keptNames.has(each.id));
		expect(known.has(pc.fold(path)) || isExplained, `${path} is only on the disk, without a note`).toBe(true);
	}

	// Without file ids, a stop and a change in the cloud at the same moment can leave an old copy.
	for (const node of pc.options.fileIds ? pc.all() : []) {
		if (node.kind !== "file" || node.id !== undefined || !node.content.startsWith("cloud")) continue;
		const mayStay = node.content.endsWith("|crlf") || pc.moved.has(node.content);
		expect(mayStay, `${pc.path(node)} is an unchanged copy that sync does not know`).toBe(true);
	}
	for (const content of pc.options.fileIds || !pc.wasStopped ? pc.safety : []) {
		const mayStay = content.startsWith("user") || content.endsWith("|crlf") || pc.moved.has(content);
		expect(mayStay, `${content} is in the safety folder`).toBe(true);
	}
}

/**
 * An unchanged file that is gone in the cloud stays only for its new file, and each round names it.
 */
function check_kept(pc: Pc, plan: Plan) {
	if (pc.skippedName !== null) return;
	for (const node of pc.all()) {
		const isGone = node.id !== undefined && !["ready", "pending"].includes(pc.view_standing(node.id));
		if (node.kind !== "file" || !isGone || !node.content.startsWith("cloud")) continue;
		const path = pc.fold(pc.path(node));
		// The user can put it over another file, and that one is still in the cloud with the same bytes.
		const is_known_as = (row: Row) =>
			row.localHash === node.content &&
			pc.fold(pc.row_path(row)) === path &&
			(!pc.options.fileIds || row.fileId === node.fileId);
		if ([...pc.base.values()].some(is_known_as)) continue;
		const isNamed = [...plan.notes, ...plan.waiting].some((note) => note.path && pc.fold(note.path) === path);
		expect(isNamed, `${pc.path(node)} is gone in the cloud and stays without a note`).toBe(true);
	}
}

function run_seed(seed: number) {
	story = [];
	const random = random_from(seed);
	const cloud = new Cloud();
	const twoWay = random.chance(0.6);
	// The client refuses two-way on a disk without file ids.
	const fileIds = twoWay || random.chance(0.6);
	const pcs = ["pc1", "pc2"].slice(0, twoWay && random.chance(0.5) ? 2 : 1);
	const caseSensitive = seed % 4 === 0;
	const lists = !twoWay && seed % 3 !== 0;
	const clients = pcs.map((device) => new Pc(cloud, { device, twoWay, fileIds, caseSensitive, lists }));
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
			if (random.chance(0.1)) pc.skip(pc.skippedName === null ? random.pick(["b.md", "x", "readme.md"]) : null);
			const between = () => (random.chance(0.5) ? change_disk(pc, random) : change_cloud(cloud, random));
			check_kept(pc, sync(pc, random.chance(0.7) ? { random, between, stops } : undefined));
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
	// Use SYNC_SEEDS and SYNC_FIRST_SEED for a long run or to repeat one seed. SYNC_TRACE is a file that gets the
	// number of each seed, to find one that never ends.
	const first = Number(process.env.SYNC_FIRST_SEED ?? 1);
	const seeds = Number(process.env.SYNC_SEEDS ?? 10_000);

	test(
		"comes to rest, loses no edit, sends no lost file, deletes only what the user deleted",
		{ timeout: 3_600_000 },
		() => {
			const failures: string[] = [];
			for (let seed = first; seed < first + seeds; seed++) {
				try {
					if (process.env.SYNC_TRACE) writeFileSync(process.env.SYNC_TRACE, String(seed));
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
