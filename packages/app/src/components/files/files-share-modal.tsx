import "./files-share-modal.css";

import { usePaginatedQuery, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { Link2, LogOut, Plug, Plus, Trash2 } from "lucide-react";
import { memo, useId, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";

import { CopyIconButton } from "@/components/copy-icon-button.tsx";
import { CopyPathIcon } from "@/components/copy-path-icon.tsx";
import { FilesClipboardProvider } from "@/components/files/files-clipboard.tsx";
import { FilesNameHeading } from "@/components/files/files-name-heading.tsx";
import { FilesSpaceIcon } from "@/components/files/files-space-icon.tsx";
import { MyAvatar, MyAvatarFallback, MyAvatarImage } from "@/components/my-avatar.tsx";
import { MyBadge } from "@/components/my-badge.tsx";
import { MyButton, type MyButton_ClassNames } from "@/components/my-button.tsx";
import { MyIconButton } from "@/components/my-icon-button.tsx";
import {
	MyInput,
	MyInputArea,
	MyInputBackground,
	MyInputBox,
	MyInputControl,
	MyInputLabel,
} from "@/components/my-input.tsx";
import { MyLink } from "@/components/my-link.tsx";
import {
	MyModal,
	MyModalCloseTrigger,
	MyModalDescription,
	MyModalFooter,
	MyModalHeader,
	MyModalHeading,
	MyModalPopover,
	MyModalScrollableArea,
} from "@/components/my-modal.tsx";
import {
	MySelect,
	MySelectItem,
	MySelectItemIndicator,
	MySelectOpenIndicator,
	MySelectPopover,
	MySelectPopoverContent,
	MySelectTrigger,
} from "@/components/my-select.tsx";
import { MySkeleton } from "@/components/my-skeleton.tsx";
import { MySwitch } from "@/components/my-switch.tsx";
import { PrincipalPicker } from "@/components/principal-picker.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import {
	app_convex,
	app_convex_api,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { format_time } from "@/lib/date.ts";
import { url_path_file_by_node_id, url_share_link } from "@/lib/urls.ts";
import { cn, compute_fallback_user_name } from "@/lib/utils.ts";
import {
	access_control_FILE_SHARE_LEVEL_KEYS,
	access_control_FILE_SHARE_LEVELS,
	type access_control_FileShareLevel,
} from "../../../shared/access-control.ts";
import { files_normalize_name } from "../../../shared/files.ts";

// #region entry row
type FilesShareModalEntry_ClassNames =
	| "FilesShareModalEntry"
	| "FilesShareModalEntry-icon"
	| "FilesShareModalEntry-main"
	| "FilesShareModalEntry-name"
	| "FilesShareModalEntry-meta"
	| "FilesShareModalEntry-actions"
	| "FilesShareModalEntry-level-trigger";

type FilesShareModalEntry_Props = {
	userId: app_convex_Id<"users">;
	name: string;
	/** Shown under the name, e.g. what the level means or why this row cannot change. */
	meta: string;
	/** Null for the organization owner, who always has full access. */
	level: access_control_FileShareLevel | null;
	/** `read` shows no control. `remove` is a person who left the workspace: they can only be removed. */
	mode: "edit" | "remove" | "read";
	/** This row is the one being saved. */
	pending: boolean;
	/** A write is running somewhere in the dialog, so no control here may start a second one. */
	busy: boolean;
	onLevelChange: (userId: app_convex_Id<"users">, level: access_control_FileShareLevel) => void;
	onRemove: (userId: app_convex_Id<"users">) => void;
	/** The person page opens, so the dialog can close. */
	onOpenPerson: () => void;
};

const FilesShareModalEntry = memo(function FilesShareModalEntry(props: FilesShareModalEntry_Props) {
	const { userId, name, meta, level, mode, pending, busy, onLevelChange, onRemove, onOpenPerson } = props;

	const { organizationName, workspaceName } = AppTenantProvider.useContext();

	// `data-share-principal` is the only stable way a browser test can find one row: names are free
	// text and ids from `useId()` change on every render. It is listed as a selector in
	// `.agents/skills/app-playwriter-harness/references/app-map.md`.
	return (
		<li
			className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}
			data-share-principal={PrincipalPicker.value({ kind: "user", userId })}
			data-share-level={level ?? undefined}
		>
			<MyAvatar size="32px" className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames}>
				<MyAvatarImage alt={name} fallbackDelay={false} />
				<MyAvatarFallback>{compute_fallback_user_name(name)}</MyAvatarFallback>
			</MyAvatar>

			<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
				{mode === "remove" ? (
					<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>{name}</span>
				) : (
					<MyLink
						className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}
						to="/w/$organizationName/$workspaceName/users/$userId"
						params={{ organizationName, workspaceName, userId }}
						onClick={onOpenPerson}
					>
						{name}
					</MyLink>
				)}
				<span className={"FilesShareModalEntry-meta" satisfies FilesShareModalEntry_ClassNames}>{meta}</span>
			</div>

			<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
				{level === null ? (
					<MyBadge variant="secondary">Full access</MyBadge>
				) : mode === "edit" ? (
					<MySelect value={level} setValue={(value) => onLevelChange(userId, value as access_control_FileShareLevel)}>
						{/* The row being saved keeps its value and uses `aria-disabled`, not `disabled`. A real
						    `disabled` drops keyboard focus to the page, and the user loses their place in the
						    list. `aria-disabled` keeps focus, and the trigger does not open while it is set.
						    `aria-busy` gives the wait cursor (`MyButton` CSS). */}
						<MySelectTrigger disabled={busy && !pending}>
							<MyButton
								type="button"
								variant="outline"
								className={cn(
									"FilesShareModalEntry-level-trigger" satisfies FilesShareModalEntry_ClassNames,
									pending && ("MyButton-state-disabled" satisfies MyButton_ClassNames),
								)}
								aria-label={`Access level for ${name}`}
								aria-disabled={pending || undefined}
								aria-busy={pending || undefined}
							>
								<span>{access_control_FILE_SHARE_LEVELS[level].label}</span>
								<MySelectOpenIndicator />
							</MyButton>
						</MySelectTrigger>
						{/* `unmountOnHide` because the popover portals out of this row: without it every closed
						    row's option list stays in the DOM and a test matching on level names finds many. */}
						<MySelectPopover unmountOnHide>
							<MySelectPopoverContent>
								{access_control_FILE_SHARE_LEVEL_KEYS.map((levelKey) => (
									<MySelectItem key={levelKey} value={levelKey} data-share-level={levelKey}>
										{access_control_FILE_SHARE_LEVELS[levelKey].label}
										{level === levelKey ? <MySelectItemIndicator /> : null}
									</MySelectItem>
								))}
							</MySelectPopoverContent>
						</MySelectPopover>
					</MySelect>
				) : mode === "remove" ? null : (
					<MyBadge variant="outline">
						{/* Hidden text, not `aria-label`: ARIA forbids naming a plain span. */}
						<span className="sr-only">Access: </span>
						{access_control_FILE_SHARE_LEVELS[level].label}
					</MyBadge>
				)}

				{mode !== "read" ? (
					<MyIconButton
						variant="ghost_destructive"
						tooltip={`Remove ${name}`}
						disabled={busy && !pending}
						aria-busy={pending || undefined}
						onClick={() => onRemove(userId)}
					>
						<Trash2 aria-hidden />
					</MyIconButton>
				) : null}
			</div>
		</li>
	);
});
// #endregion entry row

// #region account row
type FilesShareModalAccount_ClassNames = "FilesShareModalAccount";

type FilesShareModalAccount_Props = {
	serviceAccountId: app_convex_Id<"access_control_service_accounts">;
	/**
	 * Null when the account was revoked.
	 */
	name: string | null;
	pluginName: string | null;
	level: access_control_FileShareLevel;
};

/**
 * A service account in the member list. It has no controls: changing an account needs the permission
 * to manage service accounts, and that page has them.
 */
const FilesShareModalAccount = memo(function FilesShareModalAccount(props: FilesShareModalAccount_Props) {
	const { serviceAccountId, name, pluginName, level } = props;

	return (
		<li
			className={cn(
				"FilesShareModalAccount" satisfies FilesShareModalAccount_ClassNames,
				"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames,
			)}
			data-share-principal={PrincipalPicker.value({ kind: "service_account", serviceAccountId })}
			data-share-level={level}
		>
			<div className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames}>
				<Plug aria-hidden />
			</div>
			<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
				<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>
					{name ?? "Revoked account"}
				</span>
				<span className={"FilesShareModalEntry-meta" satisfies FilesShareModalEntry_ClassNames}>
					{name === null
						? "This account was revoked, so it has no access."
						: `${pluginName === null ? "Service account" : `Service account of plugin ${pluginName}`}. Change its access in Service accounts.`}
				</span>
			</div>
			<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
				<MyBadge variant="outline">{access_control_FILE_SHARE_LEVELS[level].label}</MyBadge>
			</div>
		</li>
	);
});
// #endregion account row

// #region add
type FilesShareModalAdd_ClassNames = "FilesShareModalAdd" | "FilesShareModalAdd-level-trigger";

type FilesShareModalAdd_CustomAttributes = {
	"data-share-level": access_control_FileShareLevel;
};

type FilesShareModalAdd_Props = {
	inputRef: RefObject<HTMLInputElement | null>;
	ownerUserId: app_convex_Id<"users">;
	takenValues: ReadonlySet<string>;
	busy: boolean;
	/** `onDone` runs only when the server said yes, so a refusal keeps the choice. */
	onAdd: (userId: app_convex_Id<"users">, level: access_control_FileShareLevel, onDone: () => void) => void;
};

/**
 * The row that adds one person to a space. Key it by the space, so a choice for one space never goes
 * to another one.
 */
const FilesShareModalAdd = memo(function FilesShareModalAdd(props: FilesShareModalAdd_Props) {
	const { inputRef, ownerUserId, takenValues, busy, onAdd } = props;

	const [principalValue, setPrincipalValue] = useState("");
	/** The text in the add field. A pick puts the picked name here. */
	const [principalText, setPrincipalText] = useState("");
	const [level, setLevel] = useState<access_control_FileShareLevel>("read");
	const selected = PrincipalPicker.fromValue(principalValue);

	const handleAdd = useFn(() => {
		if (selected?.kind !== "user") return;
		onAdd(selected.userId, level, () => {
			setPrincipalValue("");
			setPrincipalText("");
			setLevel("read");
		});
	});

	return (
		<div className={"FilesShareModalAdd" satisfies FilesShareModalAdd_ClassNames}>
			<PrincipalPicker
				ref={inputRef}
				label="Person to add to the space"
				placeholder="Add a person…"
				text={principalText}
				selectedValue={principalValue}
				takenValues={takenValues}
				ownerUserId={ownerUserId}
				roles={[]}
				disabled={busy}
				onTextChange={(text) => {
					setPrincipalText(text);
					setPrincipalValue("");
				}}
				onPick={(value, name) => {
					setPrincipalValue(value);
					setPrincipalText(name);
				}}
			/>
			<MySelect value={level} setValue={(value) => setLevel(value as access_control_FileShareLevel)}>
				<MySelectTrigger disabled={busy}>
					<MyButton
						variant="outline"
						className={"FilesShareModalAdd-level-trigger" satisfies FilesShareModalAdd_ClassNames}
						aria-label="New member access"
						{...({ "data-share-level": level } satisfies FilesShareModalAdd_CustomAttributes)}
					>
						{access_control_FILE_SHARE_LEVELS[level].label}
						<MySelectOpenIndicator />
					</MyButton>
				</MySelectTrigger>
				<MySelectPopover unmountOnHide>
					<MySelectPopoverContent>
						{access_control_FILE_SHARE_LEVEL_KEYS.map((key) => (
							<MySelectItem key={key} value={key}>
								{access_control_FILE_SHARE_LEVELS[key].label}
								{level === key && <MySelectItemIndicator />}
							</MySelectItem>
						))}
					</MySelectPopoverContent>
				</MySelectPopover>
			</MySelect>
			<MyButton disabled={busy || selected?.kind !== "user"} onClick={handleAdd}>
				<Plus aria-hidden />
				Add
			</MyButton>
		</div>
	);
});
// #endregion add

// #region leave
type FilesShareModalLeave_Props = {
	spaceName: string;
	callerLevel: access_control_FileShareLevel;
	isOrganizationOwner: boolean;
	/** The server lets the caller leave only when they name another manager. */
	needsManager: boolean;
	/** Another manager from the loaded part of the member list. Null when none is loaded yet. */
	otherManager: { userId: app_convex_Id<"users">; name: string } | null;
	membersStatus: "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
	pending: boolean;
	busy: boolean;
	onLoadMoreMembers: () => void;
	onLeave: (otherManagerUserId: app_convex_Id<"users"> | null) => void;
};

/**
 * The caller's own level, and the way out of the space. Key it by the space, so an open question is
 * never about another one.
 */
const FilesShareModalLeave = memo(function FilesShareModalLeave(props: FilesShareModalLeave_Props) {
	const {
		spaceName,
		callerLevel,
		isOrganizationOwner,
		needsManager,
		otherManager,
		membersStatus,
		pending,
		busy,
		onLoadMoreMembers,
		onLeave,
	} = props;

	const [open, setOpen] = useState(false);
	const missesManager = needsManager && !otherManager;

	return open ? (
		<div
			className={"FilesShareModal-confirm" satisfies FilesShareModal_ClassNames}
			role="group"
			aria-label="Leave this space"
		>
			<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames}>
				{isOrganizationOwner
					? `Leave “${spaceName}”? You own the organization, so you can still open it.`
					: `Leave “${spaceName}”? You can no longer open anything in it. Only a manager can add you again.`}
			</p>
			{needsManager ? (
				<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames} role="status">
					{otherManager
						? `${otherManager.name} stays as a manager.`
						: membersStatus === "Exhausted"
							? "You are the last manager of this space. Give another person Can manage, then leave."
							: membersStatus === "CanLoadMore"
								? "Another manager must stay. The part of the list you loaded has none. Load more people to find one."
								: "Looking for another manager…"}
				</p>
			) : null}
			<div className={"FilesShareModal-section-actions" satisfies FilesShareModal_ClassNames}>
				{missesManager && membersStatus !== "Exhausted" ? (
					<MyButton variant="outline" disabled={busy || membersStatus !== "CanLoadMore"} onClick={onLoadMoreMembers}>
						Load more people
					</MyButton>
				) : null}
				<MyButton
					variant="destructive"
					disabled={busy || missesManager}
					aria-busy={pending || undefined}
					onClick={() => onLeave(needsManager && otherManager ? otherManager.userId : null)}
				>
					Leave space
				</MyButton>
				<MyButton variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
					Cancel
				</MyButton>
			</div>
		</div>
	) : (
		<div className={"FilesShareModal-section-header" satisfies FilesShareModal_ClassNames}>
			<p
				className={cn(
					"FilesShareModal-section-main" satisfies FilesShareModal_ClassNames,
					"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames,
				)}
			>
				Your access: {access_control_FILE_SHARE_LEVELS[callerLevel].label}
			</p>
			<MyButton variant="outline" disabled={busy} onClick={() => setOpen(true)}>
				<LogOut aria-hidden />
				Leave
			</MyButton>
		</div>
	);
});
// #endregion leave

// #region link
type FilesShareModalLink_ClassNames =
	| "FilesShareModalLink"
	| "FilesShareModalLink-created"
	| "FilesShareModalLink-error"
	| "FilesShareModalLink-level-trigger"
	| "FilesShareModalLink-public"
	| "FilesShareModalLink-public-text"
	| "FilesShareModalLink-url";

type FilesShareModalLink_CustomAttributes = {
	"data-share-link": "on" | "off" | "hidden";
	"data-share-public": "on" | "off";
};

type FilesShareModalLink_Props = {
	/** The file's link. `hidden` when the caller does not manage the file, so they get no link select. */
	link: { token: string; createdAt: number; creatorName: string } | null | "hidden";
	/** The public flag of an image or video file, with its kind. Null for any other file. */
	publicFlag: { isPublic: boolean; canChange: boolean; mediaKind: "image" | "video" } | null;
	/** The link write is the one being saved. */
	pending: boolean;
	/** The public flag write is the one being saved. */
	publicPending: boolean;
	/** A write is running somewhere in the dialog, so this control may not start a second one. */
	busy: boolean;
	/** Why the last link write was refused. Shown here, beside the control, instead of in a toast. */
	error: string | null;
	/** Why the last public flag write was refused. */
	publicError: string | null;
	onEnabledChange: (enabled: boolean) => void;
	onPublicChange: (enabled: boolean) => void;
};

/**
 * Everything public about one file: its link, and for an image or video, whether public documents show
 * it. Folders have neither, so they get no section.
 */
const FilesShareModalLink = memo(function FilesShareModalLink(props: FilesShareModalLink_Props) {
	const { link, publicFlag, pending, publicPending, busy, error, publicError, onEnabledChange, onPublicChange } = props;

	const linkOn = link !== null && link !== "hidden";
	const publicLinkUrl = linkOn ? url_share_link({ token: link.token }) : null;

	return (
		<section
			aria-label="Public link"
			className={cn(
				"FilesShareModal-section" satisfies FilesShareModal_ClassNames,
				"FilesShareModalLink" satisfies FilesShareModalLink_ClassNames,
			)}
			{...({
				"data-share-link": link === "hidden" ? "hidden" : linkOn ? "on" : "off",
			} satisfies Partial<FilesShareModalLink_CustomAttributes>)}
		>
			{/* The switch sits beside the text, as the help button does in the Properties modal. */}
			<div className={"FilesShareModal-section-header" satisfies FilesShareModal_ClassNames}>
				<div className={"FilesShareModal-section-main" satisfies FilesShareModal_ClassNames}>
					<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>Public link</h3>
					{link === "hidden" ? null : (
						<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames}>
							{linkOn
								? "Anyone who has the link can view this file without signing in."
								: "Only people with access can open this file."}
						</p>
					)}
				</div>

				{link === "hidden" ? null : (
					<div className={"FilesShareModal-section-actions" satisfies FilesShareModal_ClassNames}>
						{/* The switch shows the saved value, so it moves when the write lands. It uses
						    `aria-disabled` while its own write runs, same reason as a row's level trigger. */}
						<MySwitch
							checked={linkOn}
							disabled={busy && !pending}
							aria-label="Public link"
							aria-disabled={pending || undefined}
							aria-busy={pending || undefined}
							onCheckedChange={onEnabledChange}
						/>
					</div>
				)}
			</div>

			{/* The link sits in the same read-only field as the path and app link below, with Copy beside it. */}
			{publicLinkUrl ? (
				<div className={"FilesShareModalLink-url" satisfies FilesShareModalLink_ClassNames}>
					{render_copy_field("Public link address", publicLinkUrl)}
					<CopyIconButton variant="ghost-highlightable" tooltipCopy="Copy public link" text={publicLinkUrl} />
				</div>
			) : null}

			{linkOn ? (
				<p className={"FilesShareModalLink-created" satisfies FilesShareModalLink_ClassNames}>
					Link created by {link.creatorName} on {format_time(link.createdAt)}.
				</p>
			) : null}

			{error ? (
				<p className={"FilesShareModalLink-error" satisfies FilesShareModalLink_ClassNames} role="alert">
					{error}
				</p>
			) : null}

			{/* An image or video can also show inside the public link pages of other files. */}
			{publicFlag ? (
				<div
					className={"FilesShareModalLink-public" satisfies FilesShareModalLink_ClassNames}
					{...({
						"data-share-public": publicFlag.isPublic ? "on" : "off",
					} satisfies Partial<FilesShareModalLink_CustomAttributes>)}
				>
					<p className={"FilesShareModalLink-public-text" satisfies FilesShareModalLink_ClassNames}>
						{publicFlag.isPublic
							? `Public documents that use this ${publicFlag.mediaKind} show it.`
							: `Public documents that use this ${publicFlag.mediaKind} show a gray box instead.`}
					</p>
					{publicFlag.canChange ? (
						<MySelect
							value={publicFlag.isPublic ? "on" : "off"}
							setValue={(value) => {
								const enabled = value === "on";
								// Choosing the value it already has changes nothing, so it sends nothing.
								if (enabled !== publicFlag.isPublic) {
									onPublicChange(enabled);
								}
							}}
						>
							{/* Uses `aria-disabled` while its own write runs, same reason as a row's level trigger. */}
							<MySelectTrigger disabled={busy && !publicPending}>
								<MyButton
									type="button"
									variant="outline"
									className={cn(
										"FilesShareModalLink-level-trigger" satisfies FilesShareModalLink_ClassNames,
										publicPending && ("MyButton-state-disabled" satisfies MyButton_ClassNames),
									)}
									aria-label="Inside public documents"
									aria-disabled={publicPending || undefined}
									aria-busy={publicPending || undefined}
								>
									<span>{publicFlag.isPublic ? "Shown" : "Not shown"}</span>
									<MySelectOpenIndicator />
								</MyButton>
							</MySelectTrigger>
							<MySelectPopover unmountOnHide>
								<MySelectPopoverContent>
									<MySelectItem value="on">
										Shown
										{publicFlag.isPublic ? <MySelectItemIndicator /> : null}
									</MySelectItem>
									<MySelectItem value="off">
										Not shown
										{!publicFlag.isPublic ? <MySelectItemIndicator /> : null}
									</MySelectItem>
								</MySelectPopoverContent>
							</MySelectPopover>
						</MySelect>
					) : null}
				</div>
			) : null}

			{publicError ? (
				<p className={"FilesShareModalLink-error" satisfies FilesShareModalLink_ClassNames} role="alert">
					{publicError}
				</p>
			) : null}
		</section>
	);
});
// #endregion link

// #region space links
type FilesShareModalSpaceLinks_ClassNames = "FilesShareModalSpaceLinks" | "FilesShareModalSpaceLinks-toggle";

type FilesShareModalSpaceLinks_CustomAttributes = {
	"data-share-link-node": string;
};

type FilesShareModalSpaceLinksItem_Props = {
	link: app_convex_FunctionReturnType<typeof app_convex_api.files_share_links.list_space_links>["page"][number];
	pending: boolean;
	busy: boolean;
	onTurnOff: (nodeId: app_convex_Id<"files_nodes">) => void;
};

const FilesShareModalSpaceLinksItem = memo(function FilesShareModalSpaceLinksItem(
	props: FilesShareModalSpaceLinksItem_Props,
) {
	const { link, pending, busy, onTurnOff } = props;

	const creator = useQuery(app_convex_api.users_anagraphics.get_anagraphic, { userId: link.createdBy });

	return (
		<li
			className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}
			{...({ "data-share-link-node": link.nodeId } satisfies Partial<FilesShareModalSpaceLinks_CustomAttributes>)}
		>
			<div className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames} aria-hidden>
				<Link2 />
			</div>
			<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
				<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>{link.path}</span>
				<span className={"FilesShareModalEntry-meta" satisfies FilesShareModalEntry_ClassNames}>
					Link created by {creator?.displayName ?? "Unknown"} on {format_time(link.createdAt)}.
				</span>
			</div>
			<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
				<MyButton
					variant="outline"
					aria-label={`Turn off the public link of ${link.path}`}
					aria-busy={pending || undefined}
					disabled={busy}
					onClick={() => onTurnOff(link.nodeId)}
				>
					Turn off
				</MyButton>
			</div>
		</li>
	);
});

type FilesShareModalSpaceLinks_Props = {
	/** Null for General. */
	space: { nodeId: app_convex_Id<"files_nodes">; name: string } | null;
	/** The key of the write that is running, or null. */
	pendingKey: string | null;
	onTurnOff: (nodeId: app_convex_Id<"files_nodes">) => void;
};

/**
 * Every public link of the space, for the people who manage it. It loads only after the user opens it.
 */
const FilesShareModalSpaceLinks = memo(function FilesShareModalSpaceLinks(props: FilesShareModalSpaceLinks_Props) {
	const { space, pendingKey, onTurnOff } = props;

	const { membershipId } = AppTenantProvider.useContext();
	const listId = useId();
	const [open, setOpen] = useState(false);
	const links = usePaginatedQuery(
		app_convex_api.files_share_links.list_space_links,
		open ? { membershipId, spaceId: space?.nodeId ?? null } : "skip",
		{ initialNumItems: 25 },
	);
	const spaceText = space ? `“${space.name}”` : "General";

	return (
		<section
			aria-label="Public links of the space"
			className={cn(
				"FilesShareModal-section" satisfies FilesShareModal_ClassNames,
				"FilesShareModalSpaceLinks" satisfies FilesShareModalSpaceLinks_ClassNames,
			)}
		>
			<MyButton
				variant="outline"
				className={"FilesShareModalSpaceLinks-toggle" satisfies FilesShareModalSpaceLinks_ClassNames}
				aria-expanded={open}
				aria-controls={listId}
				onClick={() => setOpen(!open)}
			>
				{open ? `Hide public links in ${spaceText}` : `Show all public links in ${spaceText}`}
			</MyButton>
			<div id={listId} hidden={!open}>
				{links.results.length > 0 ? (
					<ul
						className={"FilesShareModal-list" satisfies FilesShareModal_ClassNames}
						aria-label={`Public links in ${spaceText}`}
					>
						{links.results.map((link) => (
							<FilesShareModalSpaceLinksItem
								key={link.nodeId}
								link={link}
								pending={pendingKey === `link:${link.nodeId}`}
								busy={pendingKey !== null}
								onTurnOff={onTurnOff}
							/>
						))}
					</ul>
				) : (
					<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames}>
						{links.status === "LoadingFirstPage" ? "Loading links…" : `No public links in ${spaceText}.`}
					</p>
				)}
				{links.status === "CanLoadMore" ? (
					<MyButton variant="ghost" onClick={() => links.loadMore(25)}>
						Show more
					</MyButton>
				) : null}
			</div>
		</section>
	);
});
// #endregion space links

// #region new space
type FilesShareModalNewSpace_ClassNames = "FilesShareModalNewSpace" | "FilesShareModalNewSpace-list";

type FilesShareModalNewSpace_Props = {
	nodeName: string;
	nodeKind: "file" | "folder";
	nodePath: string;
	/** The private space the item leaves. Null in General. */
	fromSpaceName: string | null;
	defaultOpen: boolean;
	pending: boolean;
	busy: boolean;
	error: string | null;
	onCreate: (name: string) => void;
};

/**
 * Make a private space from the open item. It says what the Move changes before the user confirms.
 */
const FilesShareModalNewSpace = memo(function FilesShareModalNewSpace(props: FilesShareModalNewSpace_Props) {
	const { nodeName, nodeKind, nodePath, fromSpaceName, defaultOpen, pending, busy, error, onCreate } = props;

	const [open, setOpen] = useState(defaultOpen);
	const [name, setName] = useState(() => {
		const base = nodeKind === "file" ? nodeName.replace(/\.[^.]+$/u, "") : nodeName;
		return files_normalize_name("folder", `${base}-space`)._yay ?? "";
	});
	// The server cleans the name in the same way, so the user sees the real path.
	const folderName = name.trim() ? files_normalize_name("folder", name)._yay : undefined;

	return (
		<section
			aria-label="New space"
			className={cn(
				"FilesShareModal-section" satisfies FilesShareModal_ClassNames,
				"FilesShareModalNewSpace" satisfies FilesShareModalNewSpace_ClassNames,
			)}
		>
			{open ? (
				<form
					className={"FilesShareModal-confirm" satisfies FilesShareModal_ClassNames}
					onSubmit={(event) => {
						event.preventDefault();
						if (folderName && !busy) onCreate(folderName);
					}}
				>
					<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>
						New space from this {nodeKind}
					</h3>
					<MyInput layout="stacked">
						<MyInputLabel>Space name</MyInputLabel>
						<MyInputBackground />
						<MyInputArea>
							<MyInputControl
								type="text"
								required
								value={name}
								disabled={busy}
								onChange={(event) => setName(event.currentTarget.value)}
							/>
						</MyInputArea>
						<MyInputBox />
					</MyInput>
					<ul className={"FilesShareModalNewSpace-list" satisfies FilesShareModalNewSpace_ClassNames}>
						<li>
							{folderName
								? `“${nodeName}” moves from ${nodePath} to /${folderName}/${nodeName}.`
								: "Type a name without “..” to see the new path."}
						</li>
						<li>Only you and the organization owner can open the new space, until you add people.</li>
						{fromSpaceName ? <li>{`People in “${fromSpaceName}” lose access to it.`}</li> : null}
						<li>
							{nodeKind === "file"
								? "A public link to this file ends."
								: "Public links to files inside end. Deleted items of this folder move too."}
						</li>
					</ul>
					{error ? (
						<p className={"FilesShareModalLink-error" satisfies FilesShareModalLink_ClassNames} role="alert">
							{error}
						</p>
					) : null}
					<div className={"FilesShareModal-section-actions" satisfies FilesShareModal_ClassNames}>
						<MyButton type="submit" variant="accent" disabled={busy || !folderName} aria-busy={pending || undefined}>
							Create space and move
						</MyButton>
						<MyButton variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
							Cancel
						</MyButton>
					</div>
				</form>
			) : (
				<div className={"FilesShareModal-section-header" satisfies FilesShareModal_ClassNames}>
					<p
						className={cn(
							"FilesShareModal-section-main" satisfies FilesShareModal_ClassNames,
							"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames,
						)}
					>
						To limit who can open this {nodeKind}, move it into its own private space.
					</p>
					<MyButton variant="outline" disabled={busy} onClick={() => setOpen(true)}>
						<FilesSpaceIcon />
						New space from this
					</MyButton>
				</div>
			)}
		</section>
	);
});
// #endregion new space

// #region new space move
type FilesShareModalNewSpaceMove_CustomAttributes = {
	"data-share-move": "running" | "paused" | "stopped";
};

type FilesShareModalNewSpaceMove_Props = {
	nodeName: string;
	spaceName: string;
	/** Undefined while it loads. */
	activity:
		| NonNullable<app_convex_FunctionReturnType<typeof app_convex_api.files_transfer_status.get>>["activity"]
		| undefined;
	onOpenRun: () => void;
	onBack: () => void;
};

/**
 * Stands in for the dialog body until the item is in its new space. A change to any member list before
 * that stops the Move, so this offers no such control.
 */
const FilesShareModalNewSpaceMove = memo(function FilesShareModalNewSpaceMove(
	props: FilesShareModalNewSpaceMove_Props,
) {
	const { nodeName, spaceName, activity, onOpenRun, onBack } = props;

	const state =
		activity?.finishedAt !== undefined ? "stopped" : activity?.status === "awaiting_input" ? "paused" : "running";
	const oldAccessText = `“${nodeName}” is still in its old place. The same people can open it, and public links still work.`;

	return (
		<section
			aria-label="Move into the new space"
			className={"FilesShareModal-section" satisfies FilesShareModal_ClassNames}
			{...({ "data-share-move": state } satisfies Partial<FilesShareModalNewSpaceMove_CustomAttributes>)}
		>
			<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>
				{state === "running"
					? `Moving “${nodeName}” into “${spaceName}”…`
					: state === "paused"
						? "The Move is paused"
						: "The Move did not finish"}
			</h3>
			<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames} role="status">
				{state === "running"
					? "You can add people when the Move finishes. Until then, the same people as before can open it."
					: state === "paused"
						? `${oldAccessText} Open the Move to see why it waits.`
						: `${oldAccessText} The new space “${spaceName}” is empty.`}
			</p>
			{activity?.errorMessage ? (
				<p className={"FilesShareModalLink-error" satisfies FilesShareModalLink_ClassNames} role="alert">
					{activity.errorMessage}
				</p>
			) : null}
			{state === "running" ? null : (
				<div className={"FilesShareModal-section-actions" satisfies FilesShareModal_ClassNames}>
					<MyButton variant="outline" onClick={onOpenRun}>
						Open the Move
					</MyButton>
					{state === "stopped" ? (
						<MyButton variant="ghost" onClick={onBack}>
							Back to “{nodeName}”
						</MyButton>
					) : null}
				</div>
			)}
		</section>
	);
});
// #endregion new space move

// #region copy
type FilesShareModalCopy_ClassNames =
	| "FilesShareModalCopy"
	| "FilesShareModalCopy-field"
	| "FilesShareModalCopy-control";

type FilesShareModalCopy_Props = {
	nodeKindText: "file" | "folder";
	path: string;
	link: string;
};

const render_copy_field = (label: string, value: string) => (
	<MyInput className={"FilesShareModalCopy-field" satisfies FilesShareModalCopy_ClassNames}>
		<MyInputBackground />
		<MyInputArea>
			{/* Select all on focus, so one click and Ctrl+C copies the whole text, like Google Drive. A mouse
			    press puts the caret where it clicks after the focus event, which would undo the selection. So
			    the first press focuses the field by hand, and later presses place the caret as usual. */}
			<MyInputControl
				type="text"
				readOnly
				value={value}
				aria-label={label}
				className={"FilesShareModalCopy-control" satisfies FilesShareModalCopy_ClassNames}
				onFocus={(event) => event.currentTarget.select()}
				onMouseDown={(event) => {
					if (document.activeElement !== event.currentTarget) {
						event.preventDefault();
						event.currentTarget.focus();
					}
				}}
			/>
		</MyInputArea>
		<MyInputBox />
	</MyInput>
);

/**
 * The item's path and its app link. Each row shows the exact text that its button copies, in a
 * read-only field, so the user can also scroll it and select part of it. The app link opens only for
 * people with access. The public link above is the one for everybody else.
 */
const FilesShareModalCopy = memo(function FilesShareModalCopy(props: FilesShareModalCopy_Props) {
	const { nodeKindText, path, link } = props;

	return (
		<section
			aria-label="Path and link"
			className={cn(
				"FilesShareModal-section" satisfies FilesShareModal_ClassNames,
				"FilesShareModalCopy" satisfies FilesShareModalCopy_ClassNames,
			)}
		>
			<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>Path and link</h3>
			<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames}>
				{`The link opens this ${nodeKindText} only for people with access.`}
			</p>

			{/* The rows use the people row layout, so the icons and text line up with the list above. */}
			<ul className={"FilesShareModal-list" satisfies FilesShareModal_ClassNames}>
				<li className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}>
					<div className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames} aria-hidden>
						<CopyPathIcon />
					</div>
					<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
						<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>Path</span>
						{render_copy_field("Path", path)}
					</div>
					<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
						<CopyIconButton variant="ghost-highlightable" tooltipCopy="Copy path" text={path} />
					</div>
				</li>
				<li className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}>
					<div className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames} aria-hidden>
						<Link2 />
					</div>
					<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
						<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>Link</span>
						{render_copy_field("Link", link)}
					</div>
					<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
						<CopyIconButton variant="ghost-highlightable" tooltipCopy="Copy link" text={link} />
					</div>
				</li>
			</ul>
		</section>
	);
});
// #endregion copy

// #region skeleton
type FilesShareModalSkeleton_ClassNames =
	| "FilesShareModalSkeleton"
	| "FilesShareModalSkeleton-add-principal"
	| "FilesShareModalSkeleton-add-level"
	| "FilesShareModalSkeleton-add-button"
	| "FilesShareModalSkeleton-icon"
	| "FilesShareModalSkeleton-name"
	| "FilesShareModalSkeleton-meta"
	| "FilesShareModalSkeleton-text"
	| "FilesShareModalSkeleton-link-switch"
	| "FilesShareModalSkeleton-copy-field";

/**
 * Stands in for the dialog while it loads, in the shape of a file in a private space.
 *
 * It uses the same section, add row and entry row classes as the loaded dialog, and each bar is as
 * tall as the text line or button it stands for. Other shapes, such as an item in General or a folder
 * (no link section), still change height when the data arrives.
 */
const FilesShareModalSkeleton = memo(function FilesShareModalSkeleton() {
	return (
		<div
			className={cn(
				"FilesShareModal-body" satisfies FilesShareModal_ClassNames,
				"FilesShareModalSkeleton" satisfies FilesShareModalSkeleton_ClassNames,
			)}
			role="status"
			aria-label="Loading sharing"
			aria-busy
		>
			<section className={"FilesShareModal-section" satisfies FilesShareModal_ClassNames}>
				<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>Who has access</h3>
				<div className={"FilesShareModalAdd" satisfies FilesShareModalAdd_ClassNames}>
					<MySkeleton
						className={"FilesShareModalSkeleton-add-principal" satisfies FilesShareModalSkeleton_ClassNames}
					/>
					<MySkeleton className={"FilesShareModalSkeleton-add-level" satisfies FilesShareModalSkeleton_ClassNames} />
					<MySkeleton className={"FilesShareModalSkeleton-add-button" satisfies FilesShareModalSkeleton_ClassNames} />
				</div>
				<div className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}>
					<MySkeleton className={"FilesShareModalSkeleton-icon" satisfies FilesShareModalSkeleton_ClassNames} />
					<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
						<MySkeleton className={"FilesShareModalSkeleton-name" satisfies FilesShareModalSkeleton_ClassNames} />
						<MySkeleton className={"FilesShareModalSkeleton-meta" satisfies FilesShareModalSkeleton_ClassNames} />
					</div>
				</div>
			</section>

			<section className={"FilesShareModal-section" satisfies FilesShareModal_ClassNames}>
				<div className={"FilesShareModal-section-header" satisfies FilesShareModal_ClassNames}>
					<div className={"FilesShareModal-section-main" satisfies FilesShareModal_ClassNames}>
						<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>Public link</h3>
						<MySkeleton className={"FilesShareModalSkeleton-text" satisfies FilesShareModalSkeleton_ClassNames} />
					</div>
					<div className={"FilesShareModal-section-actions" satisfies FilesShareModal_ClassNames}>
						<MySkeleton
							className={"FilesShareModalSkeleton-link-switch" satisfies FilesShareModalSkeleton_ClassNames}
						/>
					</div>
				</div>
			</section>

			<section className={"FilesShareModal-section" satisfies FilesShareModal_ClassNames}>
				<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>Path and link</h3>
				<MySkeleton className={"FilesShareModalSkeleton-text" satisfies FilesShareModalSkeleton_ClassNames} />
				<div className={"FilesShareModal-list" satisfies FilesShareModal_ClassNames}>
					{["path", "link"].map((row) => (
						<div key={row} className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}>
							<MySkeleton className={"FilesShareModalSkeleton-icon" satisfies FilesShareModalSkeleton_ClassNames} />
							<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
								<MySkeleton className={"FilesShareModalSkeleton-name" satisfies FilesShareModalSkeleton_ClassNames} />
								<MySkeleton
									className={"FilesShareModalSkeleton-copy-field" satisfies FilesShareModalSkeleton_ClassNames}
								/>
							</div>
						</div>
					))}
				</div>
			</section>
		</div>
	);
});
// #endregion skeleton

// #region root
type FilesShareModal_ClassNames =
	| "FilesShareModal"
	| "FilesShareModal-body"
	| "FilesShareModal-section"
	| "FilesShareModal-section-header"
	| "FilesShareModal-section-main"
	| "FilesShareModal-section-heading"
	| "FilesShareModal-section-text"
	| "FilesShareModal-section-actions"
	| "FilesShareModal-confirm"
	| "FilesShareModal-list"
	| "FilesShareModal-unavailable";

type FilesShareModal_CustomAttributes = {
	/**
	 * The id of the private space whose access the dialog shows, or `general`.
	 */
	"data-share-space": app_convex_Id<"files_nodes"> | "general";
};

export type FilesShareModal_Props = {
	/** The node the dialog is about. `null` keeps it closed. */
	nodeId: app_convex_Id<"files_nodes"> | null;
	/** Open the "New space from this" form at once. */
	startWithNewSpace?: boolean;
	onClose: () => void;
};

export const FilesShareModal = memo(function FilesShareModal(props: FilesShareModal_Props) {
	const { nodeId, startWithNewSpace = false, onClose } = props;

	const { organizationName, workspaceName, membershipId } = AppTenantProvider.useContext();
	const { watchRun, openRun } = FilesClipboardProvider.useContext();

	/** The space just made from an item, with the Move that fills it. */
	const [createdSpace, setCreatedSpace] = useState<{
		fromNodeId: app_convex_Id<"files_nodes">;
		fromNodeName: string;
		spaceId: app_convex_Id<"files_nodes">;
		spaceName: string;
		runId: app_convex_Id<"files_transfer_runs">;
	} | null>(null);
	const newSpace = createdSpace?.fromNodeId === nodeId ? createdSpace : null;
	const newSpaceRun = useQuery(
		app_convex_api.files_transfer_status.get,
		newSpace ? { membershipId, runId: newSpace.runId } : "skip",
	);
	// The server lists the item here once it is in the new space. A Move can end without moving it, for
	// example when the user skips the item, so the run's status is not enough.
	const isMovedToNewSpace = !!newSpaceRun && newSpaceRun.movedNodeIds.length > 0;
	// Null means the run is gone. Then show the item in the place it has now.
	const waitsForNewSpace = !!newSpace && !isMovedToNewSpace && newSpaceRun !== null;
	const viewNodeId = newSpace && isMovedToNewSpace ? newSpace.spaceId : nodeId;
	/** The one row, or button, waiting for an answer. Every write here is a single small call. */
	const [pendingKey, setPendingKey] = useState<string | null>(null);
	/** Why the last public link write was refused, kept with the node it was about. */
	const [linkError, setLinkError] = useState<{ nodeId: app_convex_Id<"files_nodes">; message: string } | null>(null);
	/** Why the last public flag write was refused. Keyed by node, like `linkError`. */
	const [publicError, setPublicError] = useState<{ nodeId: app_convex_Id<"files_nodes">; message: string } | null>(
		null,
	);
	/** Why the last "New space from this" was refused. Keyed by node, like `linkError`. */
	const [newSpaceError, setNewSpaceError] = useState<{
		nodeId: app_convex_Id<"files_nodes">;
		message: string;
	} | null>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const addPrincipalInputRef = useRef<HTMLInputElement>(null);

	const shareState = useQuery(
		app_convex_api.files_sharing.get_node_share_state,
		viewNodeId ? { membershipId, nodeId: viewNodeId } : "skip",
	);
	const space = shareState?.space ?? null;
	const canEditList = !!space && !!shareState?.canManage && !shareState.inTrash && !waitsForNewSpace;
	const members = usePaginatedQuery(
		app_convex_api.files_sharing.list_space_members,
		canEditList ? { membershipId, nodeId: space.nodeId } : "skip",
		{ initialNumItems: 25 },
	);
	const creator = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		shareState?.link ? { userId: shareState.link.createdBy } : "skip",
	);
	const owner = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		canEditList ? { userId: shareState.organizationOwnerUserId } : "skip",
	);
	const people = members.results.filter((entry) => entry.userId !== undefined);
	// A person without a name left the workspace. When they are back, a manager can add them again.
	const taken = new Set(
		people.flatMap(({ userId, name }) => (name === null ? [] : [PrincipalPicker.value({ kind: "user", userId })])),
	);
	const otherManager = people.find(
		({ userId, name, level }) => level === "manage" && name !== null && userId !== shareState?.callerUserId,
	);
	const busy = pendingKey !== null;
	const loading = shareState === undefined;
	const trash = shareState?.inTrash;
	const nodeKindText = shareState?.nodeKind === "folder" ? "folder" : "file";
	const isOrganizationOwner = !!shareState && shareState.callerUserId === shareState.organizationOwnerUserId;

	const resetAndClose = useFn(() => {
		setLinkError(null);
		setPublicError(null);
		setNewSpaceError(null);
		setCreatedSpace(null);
		onClose();
	});

	const handleClose = useFn(() => {
		if (!pendingKey) resetAndClose();
	});

	/** Every write here answers the same way, so they all report through this. */
	const runShareWrite = useFn(
		(args: {
			key: string;
			request: Promise<{ _nay?: { message: string } }>;
			successMessage: string;
			/** Runs only when the server said yes, so a refusal leaves the form as the user left it. */
			onDone?: () => void;
			/** Shows a refusal beside its control instead of in a toast. */
			onRefused?: (message: string) => void;
		}) => {
			setPendingKey(args.key);
			args.request
				.then((result) => {
					if (result._nay) {
						console.error("[FilesShareModal.runShareWrite] Failed to change sharing:", {
							error: result._nay,
							nodeId: viewNodeId,
							key: args.key,
						});
						// The server message is the real reason: the last manager, a level the caller cannot give
						// away, or a person who left the workspace. A generic "Failed" would leave them stuck.
						if (args.onRefused) {
							args.onRefused(result._nay.message);
						} else {
							toast.error(result._nay.message);
						}
						return;
					}

					toast.success(args.successMessage);
					args.onDone?.();
				})
				.catch((error) => {
					console.error("[FilesShareModal.runShareWrite] Failed to change sharing:", {
						error,
						nodeId: viewNodeId,
						key: args.key,
					});
					toast.error("Failed to change sharing");
				})
				.finally(() => {
					setPendingKey(null);
				});
		},
	);

	const changeMember = useFn(
		(
			userId: app_convex_Id<"users">,
			next: access_control_FileShareLevel | null,
			/** Set for a new person. Runs when they are on the list. */
			onAdded: (() => void) | null,
		) => {
			if (!space || pendingKey) return;
			runShareWrite({
				key: PrincipalPicker.value({ kind: "user", userId }),
				request: app_convex.mutation(app_convex_api.files_sharing.set_space_member, {
					membershipId,
					nodeId: space.nodeId,
					userId,
					level: next,
					addOnly: onAdded !== null,
				}),
				successMessage: next ? "Space access updated" : "Removed from space",
				onDone: () => {
					// A level change keeps the focus on its row. Add and Remove take away the control that had it.
					if (next && !onAdded) return;
					onAdded?.();
					addPrincipalInputRef.current?.focus();
				},
			});
		},
	);

	const handleAdd = useFn<FilesShareModalAdd_Props["onAdd"]>((userId, level, onDone) => {
		changeMember(userId, level, onDone);
	});

	const handleLeave = useFn((otherManagerUserId: app_convex_Id<"users"> | null) => {
		if (!space || pendingKey) return;
		runShareWrite({
			key: "leave",
			request: app_convex.mutation(app_convex_api.files_sharing.leave_space, {
				membershipId,
				nodeId: space.nodeId,
				otherManagerUserId,
			}),
			successMessage: `You left “${space.name}”`,
			onDone: () => {
				// The owner still has access, so the dialog stays open for them.
				if (!isOrganizationOwner) resetAndClose();
			},
		});
	});

	const handleCreateSpace = useFn((name: string) => {
		if (!viewNodeId || !shareState || pendingKey) return;
		setNewSpaceError(null);
		runShareWrite({
			key: "new-space",
			request: app_convex
				.mutation(app_convex_api.files_sharing.create_space_from_node, {
					membershipId,
					nodeId: viewNodeId,
					name,
					requestId: crypto.randomUUID(),
				})
				.then((result) => {
					if (result._yay) {
						// The Move runs in the background. Its own toast says when it ends, or why it stopped.
						watchRun({
							runId: result._yay.runId,
							kind: "move",
							subject: `“${shareState.nodeName}”`,
							onFinish: null,
						});
						setCreatedSpace({
							fromNodeId: viewNodeId,
							fromNodeName: shareState.nodeName,
							spaceId: result._yay.spaceId,
							spaceName: name,
							runId: result._yay.runId,
						});
					}
					return result;
				})
				.catch((error: unknown) => {
					// The server throws when the Move cannot start, so the new space goes away too.
					if (error instanceof ConvexError && typeof error.data?.message === "string") {
						return { _nay: { message: error.data.message as string } };
					}
					throw error;
				}),
			successMessage: "Space created",
			// The form is gone, so keep the focus in the dialog.
			onDone: () => dialogRef.current?.focus(),
			onRefused: (message) => setNewSpaceError({ nodeId: viewNodeId, message }),
		});
	});

	const handleTurnOffLink = useFn((linkNodeId: app_convex_Id<"files_nodes">) => {
		if (pendingKey) return;
		runShareWrite({
			key: `link:${linkNodeId}`,
			request: app_convex.mutation(app_convex_api.files_share_links.set_node_share_link, {
				membershipId,
				nodeId: linkNodeId,
				enabled: false,
			}),
			successMessage: "Public link turned off",
		});
	});

	const handleLinkEnabledChange = useFn((enabled: boolean) => {
		if (!viewNodeId || pendingKey) {
			return;
		}

		setLinkError(null);
		runShareWrite({
			key: "link",
			request: app_convex.mutation(app_convex_api.files_share_links.set_node_share_link, {
				membershipId,
				nodeId: viewNodeId,
				enabled,
			}),
			successMessage: enabled ? "Public link created" : "Public link turned off",
			// Turning a link on can be refused for this file only (a running job, or the workspace cap). Keep
			// that reason next to the select, so the user sees why it stayed off.
			onRefused: (message) => setLinkError({ nodeId: viewNodeId, message }),
		});
	});

	const handlePublicEnabledChange = useFn((enabled: boolean) => {
		if (!viewNodeId || pendingKey) {
			return;
		}

		setPublicError(null);
		runShareWrite({
			key: "public",
			request: app_convex.mutation(app_convex_api.files_sharing.set_node_public, {
				membershipId,
				nodeId: viewNodeId,
				enabled,
			}),
			successMessage: enabled ? "Shown inside public documents" : "Not shown in public documents",
			onRefused: (message) => setPublicError({ nodeId: viewNodeId, message }),
		});
	});

	return (
		<MyModal open={nodeId !== null} setOpen={(open) => !open && handleClose()}>
			{/* Escape must not close a dialog that is mid-write: `pendingKey` would stay set and the next
			    dialog would open frozen. Same rule as the role editor. */}
			<MyModalPopover
				ref={dialogRef}
				className={"FilesShareModal" satisfies FilesShareModal_ClassNames}
				hideOnEscape={!busy}
				data-files-share-modal=""
				unmountOnHide
			>
				<MyModalHeader>
					{shareState ? (
						<FilesNameHeading before="Share “" name={shareState.nodeName} after="”" />
					) : (
						<MyModalHeading>Share</MyModalHeading>
					)}
					<MyModalDescription>
						{space && shareState && space.nodeId !== shareState.nodeId
							? `This ${nodeKindText} is in the space “${space.name}”. Access is for the whole space.`
							: space
								? "Access is for the whole space."
								: `Access to this ${nodeKindText} follows its space.`}
					</MyModalDescription>
				</MyModalHeader>

				<MyModalScrollableArea>
					{newSpace && waitsForNewSpace ? (
						<div className={"FilesShareModal-body" satisfies FilesShareModal_ClassNames}>
							<FilesShareModalNewSpaceMove
								nodeName={newSpace.fromNodeName}
								spaceName={newSpace.spaceName}
								activity={newSpaceRun?.activity}
								onOpenRun={() => openRun(newSpace.runId)}
								onBack={() => setCreatedSpace(null)}
							/>
						</div>
					) : loading ? (
						<FilesShareModalSkeleton />
					) : !shareState ? (
						<div className={"FilesShareModal-unavailable" satisfies FilesShareModal_ClassNames} role="alert">
							{/* `shareState` is null here, so its kind is unknown. Say neither. */}
							This is not available.
						</div>
					) : (
						<div className={"FilesShareModal-body" satisfies FilesShareModal_ClassNames}>
							<section
								className={"FilesShareModal-section" satisfies FilesShareModal_ClassNames}
								aria-label="Space access"
								{...({ "data-share-space": space?.nodeId ?? "general" } satisfies FilesShareModal_CustomAttributes)}
							>
								<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>
									{space ? `Who has access to “${space.name}”` : "General"}
								</h3>
								<p className={"FilesShareModal-section-text" satisfies FilesShareModal_ClassNames}>
									{!space
										? "People with View workspace content can open General."
										: trash
											? "This item is in Trash. Restore it first to change who has access."
											: canEditList
												? "This list is for the whole space, with its deleted items."
												: "Only the managers of this space can see and change the member list."}
								</p>
								{canEditList && (
									<>
										<FilesShareModalAdd
											key={space.nodeId}
											inputRef={addPrincipalInputRef}
											ownerUserId={shareState.organizationOwnerUserId}
											takenValues={taken}
											busy={busy}
											onAdd={handleAdd}
										/>
										<ul
											className={"FilesShareModal-list" satisfies FilesShareModal_ClassNames}
											aria-label="Space members"
										>
											<FilesShareModalEntry
												userId={shareState.organizationOwnerUserId}
												name={owner?.displayName ?? "Organization owner"}
												meta="Organization owner. Always has access."
												level={null}
												mode="read"
												pending={false}
												busy={busy}
												onLevelChange={(userId, next) => changeMember(userId, next, null)}
												onRemove={(userId) => changeMember(userId, null, null)}
												onOpenPerson={resetAndClose}
											/>
											{members.results.map((entry) =>
												entry.serviceAccountId !== undefined ? (
													<FilesShareModalAccount
														key={entry.serviceAccountId}
														serviceAccountId={entry.serviceAccountId}
														name={entry.name}
														pluginName={entry.pluginName}
														level={entry.level}
													/>
												) : (
													<FilesShareModalEntry
														key={entry.userId}
														userId={entry.userId}
														name={entry.name === null ? "Former member" : entry.name || "Workspace member"}
														meta={
															entry.name === null
																? "Left the workspace, so they have no access."
																: shareState.callerUserId === entry.userId
																	? "This is you."
																	: access_control_FILE_SHARE_LEVELS[entry.level].description
														}
														level={entry.level}
														mode={
															entry.name === null
																? "remove"
																: shareState.callerUserId === entry.userId
																	? "read"
																	: "edit"
														}
														pending={pendingKey === PrincipalPicker.value({ kind: "user", userId: entry.userId })}
														busy={busy}
														onLevelChange={(userId, next) => changeMember(userId, next, null)}
														onRemove={(userId) => changeMember(userId, null, null)}
														onOpenPerson={resetAndClose}
													/>
												),
											)}
										</ul>
										{members.status === "CanLoadMore" && (
											<MyButton variant="ghost" onClick={() => members.loadMore(25)}>
												Show more
											</MyButton>
										)}
									</>
								)}

								{space?.callerLevel && !trash ? (
									<FilesShareModalLeave
										key={space.nodeId}
										spaceName={space.name}
										callerLevel={space.callerLevel}
										isOrganizationOwner={isOrganizationOwner}
										needsManager={space.leaveNeedsManager}
										otherManager={
											otherManager
												? { userId: otherManager.userId, name: otherManager.name || "Workspace member" }
												: null
										}
										membersStatus={members.status}
										pending={pendingKey === "leave"}
										busy={busy}
										onLoadMoreMembers={() => members.loadMore(25)}
										onLeave={handleLeave}
									/>
								) : null}
							</section>

							{shareState.canCreateSpace ? (
								<FilesShareModalNewSpace
									key={shareState.nodeId}
									nodeName={shareState.nodeName}
									nodeKind={shareState.nodeKind}
									nodePath={shareState.nodePath}
									fromSpaceName={space?.name ?? null}
									defaultOpen={startWithNewSpace}
									pending={pendingKey === "new-space"}
									busy={busy}
									error={newSpaceError?.nodeId === viewNodeId ? newSpaceError.message : null}
									onCreate={handleCreateSpace}
								/>
							) : null}

							{/* A link opens one file, never a folder, and only a manager may turn it on or off. An
							    image or video also shows its public flag to anybody who may edit it. A file in Trash
							    has no link (moving it there deleted the link), and its sharing is read-only. */}
							{shareState.nodeKind === "file" && !trash && (shareState.canManage || shareState.public?.canChange) ? (
								<FilesShareModalLink
									link={
										!shareState.canManage
											? "hidden"
											: shareState.link
												? {
														token: shareState.link.token,
														createdAt: shareState.link.createdAt,
														creatorName: creator?.displayName ?? "Unknown",
													}
												: null
									}
									publicFlag={shareState.public}
									pending={pendingKey === "link"}
									publicPending={pendingKey === "public"}
									busy={busy}
									error={linkError?.nodeId === viewNodeId ? linkError.message : null}
									publicError={publicError?.nodeId === viewNodeId ? publicError.message : null}
									onEnabledChange={handleLinkEnabledChange}
									onPublicChange={handlePublicEnabledChange}
								/>
							) : null}

							{shareState.canManage && !trash ? (
								<FilesShareModalSpaceLinks
									key={space?.nodeId ?? "general"}
									space={space}
									pendingKey={pendingKey}
									onTurnOff={handleTurnOffLink}
								/>
							) : null}

							{/* Every reader gets these. They follow `viewNodeId`, so for a new space they copy the
							    space. */}
							<FilesShareModalCopy
								nodeKindText={nodeKindText}
								path={shareState.nodePath}
								link={`${window.location.origin}${url_path_file_by_node_id({ organizationName, workspaceName, nodeId: shareState.nodeId })}`}
							/>
						</div>
					)}
				</MyModalScrollableArea>

				<MyModalFooter>
					<MyButton disabled={busy} onClick={handleClose}>
						Done
					</MyButton>
				</MyModalFooter>
				<MyModalCloseTrigger disabled={busy} />
			</MyModalPopover>
		</MyModal>
	);
});
// #endregion root
