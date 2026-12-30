import "./files-share-modal.css";

import { usePaginatedQuery, useQuery } from "convex/react";
import { Link2, Plug, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { memo, useRef, useState } from "react";
import { toast } from "sonner";

import { CopyIconButton } from "@/components/copy-icon-button.tsx";
import { CopyPathIcon } from "@/components/copy-path-icon.tsx";
import { FilesNameHeading } from "@/components/files/files-name-heading.tsx";
import { MyAvatar, MyAvatarFallback, MyAvatarImage } from "@/components/my-avatar.tsx";
import { MyBadge } from "@/components/my-badge.tsx";
import { MyButton, type MyButton_ClassNames } from "@/components/my-button.tsx";
import { MyIconButton } from "@/components/my-icon-button.tsx";
import { MyInput, MyInputArea, MyInputBackground, MyInputBox, MyInputControl } from "@/components/my-input.tsx";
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
import { PrincipalPicker, type PrincipalPicker_Principal } from "@/components/principal-picker.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import {
	app_convex,
	app_convex_api,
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

// #region entry row
type FilesShareModalEntry_ClassNames =
	| "FilesShareModalEntry"
	| "FilesShareModalEntry-icon"
	| "FilesShareModalEntry-main"
	| "FilesShareModalEntry-name"
	| "FilesShareModalEntry-meta"
	| "FilesShareModalEntry-hint"
	| "FilesShareModalEntry-actions"
	| "FilesShareModalEntry-level-trigger";

type FilesShareModalEntry_Props = {
	principal: PrincipalPicker_Principal;
	name: string;
	/** The person's picture. Undefined for a role or an app, and for a person without one. */
	avatarUrl: string | undefined;
	/** Shown under the name, e.g. what the level means or why this row cannot change. */
	meta: string;
	/** Says when another source gives more than this row, e.g. "Can manage through workspace role". */
	hint: string | null;
	level: access_control_FileShareLevel | null;
	/** `false` renders the row read-only, with no select and no Remove. */
	editable: boolean;
	/** This row is the one being saved. */
	pending: boolean;
	/** A write is running somewhere in the dialog, so no control here may start a second one. */
	busy: boolean;
	onLevelChange: (principal: PrincipalPicker_Principal, level: access_control_FileShareLevel) => void;
	onRemove: (principal: PrincipalPicker_Principal) => void;
};

const FilesShareModalEntry = memo(function FilesShareModalEntry(props: FilesShareModalEntry_Props) {
	const {
		principal,
		name,
		avatarUrl,
		meta,
		hint,
		level,
		editable,
		pending,
		busy,
		onLevelChange,
		onRemove,
	} = props;

	// `data-share-principal` is the only stable way a browser test can find one row: names are free
	// text and ids from `useId()` change on every render. It is listed as a selector in
	// `.agents/skills/app-playwriter-harness/references/app-map.md`.
	return (
		<li
			className={"FilesShareModalEntry" satisfies FilesShareModalEntry_ClassNames}
			data-share-principal={PrincipalPicker.value(principal)}
			data-share-level={level ?? undefined}
		>
			{principal.kind === "user" ? (
				<MyAvatar size="32px" className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames}>
					<MyAvatarImage src={avatarUrl} alt={name} fallbackDelay={false} />
					<MyAvatarFallback>{compute_fallback_user_name(name)}</MyAvatarFallback>
				</MyAvatar>
			) : (
				<div className={"FilesShareModalEntry-icon" satisfies FilesShareModalEntry_ClassNames} aria-hidden>
					{principal.kind === "role" ? <ShieldCheck /> : <Plug />}
				</div>
			)}

			<div className={"FilesShareModalEntry-main" satisfies FilesShareModalEntry_ClassNames}>
				<span className={"FilesShareModalEntry-name" satisfies FilesShareModalEntry_ClassNames}>{name}</span>
				<span className={"FilesShareModalEntry-meta" satisfies FilesShareModalEntry_ClassNames}>{meta}</span>
				{hint ? (
					<span className={"FilesShareModalEntry-hint" satisfies FilesShareModalEntry_ClassNames}>{hint}</span>
				) : null}
			</div>

			<div className={"FilesShareModalEntry-actions" satisfies FilesShareModalEntry_ClassNames}>
				{level === null ? (
					<MyBadge variant="secondary">Full access</MyBadge>
				) : editable ? (
					<MySelect
						value={level}
						setValue={(value) => onLevelChange(principal, value as access_control_FileShareLevel)}
					>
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
									<MySelectItem
										key={levelKey}
										value={levelKey}
										data-share-level={levelKey}
									>
										{access_control_FILE_SHARE_LEVELS[levelKey].label}
										{level === levelKey ? <MySelectItemIndicator /> : null}
									</MySelectItem>
								))}
							</MySelectPopoverContent>
						</MySelectPopover>
					</MySelect>
				) : (
					<MyBadge variant="outline">
						{/* Hidden text, not `aria-label`: ARIA forbids naming a plain span. */}
						<span className="sr-only">Access: </span>
						{access_control_FILE_SHARE_LEVELS[level].label}
					</MyBadge>
				)}

				{editable && level !== null ? (
					<MyIconButton
						variant="ghost_destructive"
						tooltip={`Remove ${name}`}
						disabled={busy && !pending}
						aria-busy={pending || undefined}
						onClick={() => onRemove(principal)}
					>
						<Trash2 aria-hidden />
					</MyIconButton>
				) : null}
			</div>
		</li>
	);
});
// #endregion entry row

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
	| "FilesShareModalSkeleton-general-level"
	| "FilesShareModalSkeleton-link-switch"
	| "FilesShareModalSkeleton-copy-field";

/**
 * Stands in for the dialog while it loads, in its most common shape: a file shared with nobody, so
 * the list has only the owner row, General access is the workspace, and the link is off.
 *
 * It uses the same section, add row, entry row, and General access classes as the loaded dialog, and
 * each bar is as tall as the text line or button it stands for. So that shape loads with no layout
 * shift. A list with added people, or a folder (no link section), still changes height when the data
 * arrives.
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
				<h3 className={"FilesShareModal-section-heading" satisfies FilesShareModal_ClassNames}>People with access</h3>
				<div className={"FilesShareModal-add" satisfies FilesShareModal_ClassNames}>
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
	| "FilesShareModal-subheading"
	| "FilesShareModal-add"
	| "FilesShareModal-add-level-trigger"
	| "FilesShareModal-list"
	| "FilesShareModal-unavailable";

export type FilesShareModal_Props = {
	/** The node the dialog is about. `null` keeps it closed. */
	nodeId: app_convex_Id<"files_nodes"> | null;
	onClose: () => void;
};

export const FilesShareModal = memo(function FilesShareModal(props: FilesShareModal_Props) {
	const { nodeId, onClose } = props;

	const { organizationName, workspaceName, membershipId } = AppTenantProvider.useContext();

	const viewNodeId = nodeId;
	const [addPrincipalValue, setAddPrincipalValue] = useState("");
	/** The text in the add field. A pick puts the picked name here. */
	const [addPrincipalText, setAddPrincipalText] = useState("");
	/** The level the user picked for the next add. Null until they pick one: the default depends on the item. */
	const [addLevel, setAddLevel] = useState<access_control_FileShareLevel | null>(null);
	/** The one row, or button, waiting for an answer. Every write here is a single small call. */
	const [pendingKey, setPendingKey] = useState<string | null>(null);
	/** Why the last public link write was refused, kept with the node it was about. */
	const [linkError, setLinkError] = useState<{ nodeId: app_convex_Id<"files_nodes">; message: string } | null>(null);
	/** Why the last public flag write was refused. Keyed by node, like `linkError`. */
	const [publicError, setPublicError] = useState<{ nodeId: app_convex_Id<"files_nodes">; message: string } | null>(
		null,
	);
	const dialogRef = useRef<HTMLDivElement>(null);
	const addPrincipalInputRef = useRef<HTMLInputElement>(null);

	const shareState = useQuery(
		app_convex_api.files_sharing.get_node_share_state,
		viewNodeId ? { membershipId, nodeId: viewNodeId } : "skip",
	);
	const canEditList = !!shareState?.spaceId && shareState.canManage && !shareState.inTrash;
	const members = usePaginatedQuery(
		app_convex_api.files_sharing.list_space_members,
		canEditList && shareState.spaceId ? { membershipId, nodeId: shareState.spaceId } : "skip",
		{ initialNumItems: 25 },
	);
	const creator = useQuery(
		app_convex_api.users_anagraphics.get_anagraphic,
		shareState?.link ? { userId: shareState.link.createdBy } : "skip",
	);
	const selected = PrincipalPicker.fromValue(addPrincipalValue);
	const taken = new Set(members.results.map(({ userId }) => PrincipalPicker.value({ kind: "user", userId })));
	const busy = pendingKey !== null;
	const loading = shareState === undefined;
	const trash = shareState?.inTrash;
	const nodeKindText = shareState?.nodeKind === "folder" ? "folder" : "file";
	const level = addLevel ?? "read";

	const handleClose = useFn(() => {
		if (pendingKey) {
			return;
		}

		setAddPrincipalValue("");
		setAddPrincipalText("");
		setAddLevel(null);
		setLinkError(null);
		setPublicError(null);
		onClose();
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

	const changeMember = useFn((principal: PrincipalPicker_Principal, next: access_control_FileShareLevel | null, addOnly = false) => {
		if (principal.kind !== "user" || !shareState?.spaceId || pendingKey) return;
		runShareWrite({
			key: PrincipalPicker.value(principal),
			request: app_convex.mutation(app_convex_api.files_sharing.set_space_member, {
				membershipId,
				nodeId: shareState.spaceId,
				userId: principal.userId,
				level: next,
				addOnly,
			}),
			successMessage: next ? "Space access updated" : "Removed from space",
			onDone: () => {
				setAddPrincipalValue("");
				setAddPrincipalText("");
				setAddLevel(null);
				addPrincipalInputRef.current?.focus();
			},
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
					<MyModalDescription>{`Access to this ${nodeKindText} follows its space.`}</MyModalDescription>
				</MyModalHeader>

				<MyModalScrollableArea>
					{loading ? (
						<FilesShareModalSkeleton />
					) : !shareState ? (
						<div className={"FilesShareModal-unavailable" satisfies FilesShareModal_ClassNames} role="alert">
							{/* `shareState` is null here, so its kind is unknown. Say neither. */}
							This is not available.
						</div>
					) : (
						<div className={"FilesShareModal-body" satisfies FilesShareModal_ClassNames}>
							<section className="FilesShareModal-section" aria-label="Space access">
								<h3 className="FilesShareModal-section-heading">
									{shareState.spaceId ? "Private space" : "General"}
								</h3>
								<p className="FilesShareModal-section-text">
									{!shareState.spaceId
										? "Workspace permissions apply here."
										: "Changes apply to the whole space, including deleted items. The organization owner always has access."}
								</p>
								{canEditList && (
									<>
										<div className="FilesShareModal-add">
											<PrincipalPicker
												ref={addPrincipalInputRef}
												label="Person to add to the space"
												placeholder="Add a person…"
												text={addPrincipalText}
												selectedValue={addPrincipalValue}
												takenValues={taken}
												ownerUserId={shareState.organizationOwnerUserId}
												roles={[]}
												canPickApps={false}
												disabled={busy}
												onTextChange={(text) => {
													setAddPrincipalText(text);
													setAddPrincipalValue("");
												}}
												onPick={(value, name) => {
													setAddPrincipalValue(value);
													setAddPrincipalText(name);
												}}
											/>
											<MySelect value={level} setValue={(value) => setAddLevel(value as access_control_FileShareLevel)}>
												<MySelectTrigger disabled={busy}>
													<MyButton variant="outline" aria-label="New member access" data-share-level={level}>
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
											<MyButton
												disabled={busy || selected?.kind !== "user"}
												onClick={() => selected && changeMember(selected, level, true)}
											>
												<Plus aria-hidden />
												Add
											</MyButton>
										</div>
										<ul className="FilesShareModal-list" aria-label="Space members">
											{members.results.map((entry) => (
												<FilesShareModalEntry
													key={entry.userId}
													principal={{ kind: "user", userId: entry.userId }}
													name={entry.name || "Workspace member"}
													avatarUrl={undefined}
													meta={access_control_FILE_SHARE_LEVELS[entry.level].description}
													hint={null}
													level={entry.level}
													editable={shareState.callerUserId !== entry.userId}
													pending={pendingKey === PrincipalPicker.value({ kind: "user", userId: entry.userId })}
													busy={busy}
													onLevelChange={changeMember}
													onRemove={(person) => changeMember(person, null)}
												/>
											))}
										</ul>
										{members.status === "CanLoadMore" && <MyButton onClick={() => members.loadMore(25)}>Show more</MyButton>}
									</>
								)}
							</section>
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

							{/* Every reader gets these. They follow `viewNodeId`, so after a step up they copy the
							    folder the dialog shows now. */}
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
