import "./files-invitations.css";
import { CatchBoundary, type ErrorComponentProps } from "@tanstack/react-router";
import { useConvex, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { memo, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MyButton } from "@/components/my-button.tsx";
import { MyContextMenu, MyContextMenuPopover, MyContextMenuTrigger } from "@/components/my-context-menu.tsx";
import { MyInput, MyInputArea, MyInputBackground, MyInputBox, MyInputControl } from "@/components/my-input.tsx";
import { MyMenuPopoverContent } from "@/components/my-menu.tsx";
import {
	MySelect,
	MySelectItem,
	MySelectItemIndicator,
	MySelectOpenIndicator,
	MySelectPopover,
	MySelectPopoverContent,
	MySelectTrigger,
} from "@/components/my-select.tsx";
import { useFilesPaginatedQuery } from "@/hooks/files-paginated-query-hooks.ts";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { format_time } from "@/lib/date.ts";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { FilesTreeProvider } from "@/lib/files-tree-context.tsx";
import { cn } from "@/lib/utils.ts";
import { access_control_display_role_label, type access_control_RoleRef } from "../../../shared/access-control.ts";

type Invitation = FunctionReturnType<typeof app_convex_api.files_tree.list_invitations>["page"][number];
type Subject = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	role: access_control_RoleRef | null;
};
type Role = { id: access_control_RoleRef; name: string };

type SharedProps = {
	openingRef: RefObject<HTMLButtonElement | null>;
	onOpen: (nodeId: string, kind: string) => void;
	renderMenu: (
		node: NonNullable<FunctionReturnType<typeof app_convex_api.files_tree.get_file_node_for_membership>>,
		buttonRef: RefObject<HTMLButtonElement | null>,
		host: HTMLElement,
	) => ReactNode;
};

function handle_list_error(error: unknown) {
	console.error("[FilesInvitations.handle_list_error] Failed to load invitations", { error });
}

const FilesInvitationsError = memo(function FilesInvitationsError(props: ErrorComponentProps) {
	const { reset } = props;

	return (
		<div role="alert">
			Could not load invitations.{" "}
			<MyButton variant="ghost" onClick={reset}>
				Retry
			</MyButton>
		</div>
	);
});

type FilesInvitationMenu_CustomAttributes = {
	"data-files-sidebar-tree-context": "";
};

type FilesInvitationMenu_Props = Pick<SharedProps, "renderMenu"> & {
	host: HTMLElement;
	request: Subject & { grantId: Invitation["id"] };
	buttonRef: RefObject<HTMLButtonElement | null>;
};

// Subscribe only while the menu is open. An invitation label never supplies a name or path for an action.
const FilesInvitationMenu = memo(function FilesInvitationMenu(props: FilesInvitationMenu_Props) {
	const { host, request, buttonRef, renderMenu } = props;
	const target = useQuery(app_convex_api.files_tree.open_invitation, request);
	const node = useQuery(
		app_convex_api.files_tree.get_file_node_for_membership,
		target ? { membershipId: request.membershipId, fileNodeId: target.nodeId } : "skip",
	);
	// Mount the action menu with its items ready so a keyboard open selects the first enabled one.
	if (target && node && node.archiveOperationId === null) return renderMenu(node, buttonRef, host);
	return createPortal(
		<MyContextMenuPopover
			unmountOnHide
			{...({ "data-files-sidebar-tree-context": "" } satisfies FilesInvitationMenu_CustomAttributes)}
		>
			<MyMenuPopoverContent>
				{target === null || node === null || node?.archiveOperationId ? "Unavailable" : "Loading…"}
			</MyMenuPopoverContent>
		</MyContextMenuPopover>,
		host,
		"invitation-status",
	);
});

type FilesInvitationRow_ClassNames =
	| "FilesInvitationRow"
	| "FilesInvitationRow-button"
	| "FilesInvitationRow-label"
	| "FilesInvitationRow-state";

type FilesInvitationRow_CustomAttributes = {
	"data-shared-row-id": string;
};

type FilesInvitationRow_Props = SharedProps & {
	subject: Subject;
	invitation: Invitation;
	host: HTMLElement | null;
};

const FilesInvitationRow = memo(function FilesInvitationRow(props: FilesInvitationRow_Props) {
	const { subject, invitation, host, onOpen, renderMenu, openingRef } = props;
	const [menuOpen, setMenuOpen] = useState(false);
	const convex = useConvex();
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [status, setStatus] = useState<"opening" | "unavailable" | "error" | null>(null);
	const request = { ...subject, grantId: invitation.id };
	const open = async () => {
		const button = buttonRef.current;
		if (status === "opening") return;
		openingRef.current = button;
		setStatus("opening");
		const target = await convex.query(app_convex_api.files_tree.open_invitation, request).catch((error: unknown) => {
			console.error("[FilesInvitationRow.open] Failed to open invitation", { error, grantId: invitation.id });
			return undefined;
		});
		const current = openingRef.current === button;
		if (current) openingRef.current = null;
		// Revocation or a change of search, person or role removes the button.
		if (!button?.isConnected) return;
		if (!current) {
			setStatus(null);
			return;
		}
		setStatus(target === undefined ? "error" : target === null ? "unavailable" : null);
		if (target) onOpen(target.nodeId, target.kind);
	};
	return (
		<li className={"FilesInvitationRow" satisfies FilesInvitationRow_ClassNames}>
			<MyContextMenu setOpen={setMenuOpen}>
				<MyContextMenuTrigger>
					<MyButton
						ref={buttonRef}
						variant="ghost-highlightable"
						className={"FilesInvitationRow-button" satisfies FilesInvitationRow_ClassNames}
						{...({ "data-shared-row-id": invitation.id } satisfies FilesInvitationRow_CustomAttributes)}
						aria-busy={status === "opening" || undefined}
						onClick={open}
					>
						<span
							className={"FilesInvitationRow-label" satisfies FilesInvitationRow_ClassNames}
							title={invitation.label}
						>
							{invitation.label}
						</span>
						<time dateTime={new Date(invitation.date).toISOString()}>{format_time(invitation.date)}</time>
					</MyButton>
				</MyContextMenuTrigger>
				{host && menuOpen && (
					<FilesInvitationMenu host={host} request={request} buttonRef={buttonRef} renderMenu={renderMenu} />
				)}
			</MyContextMenu>
			{status && (
				<div role="status" className={"FilesInvitationRow-state" satisfies FilesInvitationRow_ClassNames}>
					{status === "opening" ? "Opening…" : status === "unavailable" ? "Unavailable" : "Could not open invitation."}
					{status !== "opening" && (
						<MyButton
							variant="ghost"
							onClick={() => {
								buttonRef.current?.focus();
								void open();
							}}
						>
							Retry
						</MyButton>
					)}
				</div>
			)}
		</li>
	);
});

type FilesInvitationList_ClassNames = "FilesInvitationList" | "FilesInvitationList-state" | "FilesInvitationList-more";

type FilesInvitationList_Props = SharedProps & {
	subject: Subject;
	prefix: string;
	searchRef: RefObject<HTMLInputElement | null>;
};

const FilesInvitationList = memo(function FilesInvitationList(props: FilesInvitationList_Props) {
	const { subject, prefix, searchRef, openingRef, onOpen, renderMenu } = props;
	const {
		results: pageRows,
		status,
		loadMore,
		splitting,
	} = useFilesPaginatedQuery(
		app_convex_api.files_tree.list_invitations,
		{ ...subject, prefix },
		{ initialNumItems: 50, fresh: true },
	);
	// Keep the full list and its buttons while a split loads. Scope changes remount this list.
	const [complete, setComplete] = useState(pageRows);
	if (!splitting && complete !== pageRows) setComplete(pageRows);
	const results = splitting ? complete : pageRows;
	const [host, setHost] = useState<HTMLElement | null>(null);
	const list = useRef<HTMLUListElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const previous = useRef<Set<string> | null>(null);
	const focused = useRef<{ id: string; index: number } | null>(null);
	useLayoutEffect(() => {
		if (status === "LoadingMore" || status === "LoadingFirstPage") return;
		const buttons = list.current?.querySelectorAll<HTMLButtonElement>(
			`[${"data-shared-row-id" satisfies keyof FilesInvitationRow_CustomAttributes}]`,
		);
		if (!buttons) return;
		const before = previous.current;
		previous.current = null;
		if (before && (document.activeElement === more.current || document.activeElement === document.body)) {
			const first = results.findIndex((entry) => !before.has(entry.id));
			(buttons[first] ?? more.current ?? buttons[buttons.length - 1] ?? searchRef.current)?.focus();
		} else if (focused.current) {
			// A split can temporarily remove a focused row, or insert more rows before it.
			const current = focused.current;
			const index = results.findIndex((entry) => entry.id === current.id);
			if (index !== -1) current.index = index;
			if (document.activeElement === document.body) {
				(buttons[current.index] ?? buttons[buttons.length - 1] ?? more.current ?? searchRef.current)?.focus();
			}
		}
	}, [results, status, searchRef]);
	return (
		<>
			<ul
				ref={list}
				className={"FilesInvitationList" satisfies FilesInvitationList_ClassNames}
				onFocus={(event) => {
					const index = Array.from(
						event.currentTarget.querySelectorAll(
							`[${"data-shared-row-id" satisfies keyof FilesInvitationRow_CustomAttributes}]`,
						),
					).indexOf(event.target);
					const entry = results[index];
					focused.current = entry ? { id: entry.id, index } : null;
				}}
				onBlur={(event) => {
					if (event.relatedTarget) focused.current = null;
				}}
			>
				{results.map((invitation) => (
					<FilesInvitationRow
						key={invitation.id}
						invitation={invitation}
						subject={subject}
						host={host}
						openingRef={openingRef}
						onOpen={onOpen}
						renderMenu={renderMenu}
					/>
				))}
			</ul>
			{(status === "LoadingFirstPage" || (status === "Exhausted" && results.length === 0)) && (
				<p role="status" className={"FilesInvitationList-state" satisfies FilesInvitationList_ClassNames}>
					{status === "LoadingFirstPage"
						? "Loading invitations…"
						: prefix
							? "No matching invitations."
							: "No invitations yet."}
				</p>
			)}
			{(status === "CanLoadMore" || status === "LoadingMore") && (
				<MyButton
					ref={more}
					variant="ghost"
					className={"FilesInvitationList-more" satisfies FilesInvitationList_ClassNames}
					aria-busy={status === "LoadingMore" || undefined}
					onClick={() => {
						if (status !== "CanLoadMore") return;
						previous.current = new Set(results.map((entry) => entry.id));
						loadMore(50);
					}}
				>
					{status === "LoadingMore" ? "Loading…" : "Show more"}
				</MyButton>
			)}
			<div ref={setHost} />
		</>
	);
});

type FilesInvitationTabs_ClassNames = "FilesInvitationTabs" | "FilesInvitationTabs-role";

type FilesInvitationTabs_Props = SharedProps & {
	roles: Role[];
	membershipId: Subject["membershipId"];
	restoreFocus: RefObject<boolean>;
};

const FilesInvitationTabs = memo(function FilesInvitationTabs(props: FilesInvitationTabs_Props) {
	const { roles, membershipId, openingRef, onOpen, renderMenu, restoreFocus } = props;
	const personal = useRef<HTMLButtonElement>(null);
	const [rolesTab, setRolesTab] = useState(false);
	const [roleId, setRoleId] = useState(roles[0]?.id);
	const [prefix, setPrefix] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const role = roles.find((item) => item.id === roleId);
	const subject = { membershipId, role: rolesTab ? (role?.id ?? null) : null };
	const scope = JSON.stringify([rolesTab, roleId, prefix]);
	const id = useId();
	useLayoutEffect(() => {
		const tab = personal.current;
		if (restoreFocus.current) tab?.focus();
		return () => {
			restoreFocus.current = !!tab?.closest("section")?.contains(document.activeElement);
		};
	}, [restoreFocus]);
	return (
		<>
			<div
				role="tablist"
				aria-label="Invitations"
				className={"FilesInvitationTabs" satisfies FilesInvitationTabs_ClassNames}
			>
				{["Personal", "Roles"].map((label, index) => {
					const selected = rolesTab === (index === 1);
					return (
						<MyButton
							key={label}
							ref={index === 0 ? personal : undefined}
							role="tab"
							id={id + label}
							aria-controls={id}
							aria-selected={selected}
							variant="ghost-highlightable"
							tabIndex={selected ? 0 : -1}
							onClick={() => setRolesTab(index === 1)}
							onKeyDown={(event) => {
								if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
								event.preventDefault();
								const next = event.key === "Home" ? false : event.key === "End" ? true : !rolesTab;
								setRolesTab(next);
								document.getElementById(id + (next ? "Roles" : "Personal"))?.focus();
							}}
						>
							{label}
						</MyButton>
					);
				})}
			</div>
			<div role="tabpanel" id={id} aria-labelledby={id + (rolesTab ? "Roles" : "Personal")}>
				{rolesTab && role && (
					<MySelect value={role.id} setValue={(value) => setRoleId(value as access_control_RoleRef)}>
						<MySelectTrigger>
							<MyButton
								variant="outline"
								aria-label="Invitation role"
								className={"FilesInvitationTabs-role" satisfies FilesInvitationTabs_ClassNames}
							>
								<span>{role.name}</span>
								<MySelectOpenIndicator />
							</MyButton>
						</MySelectTrigger>
						<MySelectPopover unmountOnHide>
							<MySelectPopoverContent>
								{roles.map((item) => (
									<MySelectItem key={item.id} value={item.id}>
										{item.name}
										{item.id === role.id && <MySelectItemIndicator />}
									</MySelectItem>
								))}
							</MySelectPopoverContent>
						</MySelectPopover>
					</MySelect>
				)}
				{rolesTab && !role ? (
					<p>No roles assigned.</p>
				) : (
					<>
						<MyInput>
							<MyInputBackground />
							<MyInputArea>
								<MyInputControl
									ref={searchRef}
									type="search"
									aria-label="Search invitations"
									placeholder="Search"
									value={prefix}
									onChange={(event) => setPrefix(event.currentTarget.value)}
								/>
							</MyInputArea>
							<MyInputBox />
						</MyInput>
						<CatchBoundary
							key={scope}
							getResetKey={() => scope}
							onCatch={handle_list_error}
							errorComponent={FilesInvitationsError}
						>
							<FilesInvitationList
								subject={subject}
								prefix={prefix}
								searchRef={searchRef}
								openingRef={openingRef}
								onOpen={onOpen}
								renderMenu={renderMenu}
							/>
						</CatchBoundary>
					</>
				)}
			</div>
		</>
	);
});

const FilesInvitationSubjects = memo(function FilesInvitationSubjects(props: SharedProps) {
	const { openingRef, onOpen, renderMenu } = props;
	const { membershipId, organizationId, workspaceId } = AppTenantProvider.useContext();
	const restoreFocus = useRef(false);
	const directory = useQuery(app_convex_api.organizations_directory.list, {});
	const homeId = directory?.organizations.find((org) => org._id === organizationId)?.defaultWorkspaceId;
	const current = useQuery(app_convex_api.access_control.get_current_user_role, { organizationId, workspaceId });
	const home = useQuery(
		app_convex_api.access_control.get_current_user_role,
		homeId && homeId !== workspaceId ? { organizationId, workspaceId: homeId } : "skip",
	);
	if (!directory) return <p>Loading invitations…</p>;
	if (
		!homeId ||
		!directory.workspaceIdsPermissionsDict[workspaceId] ||
		current?.kind === "owner" ||
		home?.kind === "owner"
	)
		return null;
	if (current === undefined || (homeId !== workspaceId && home === undefined)) return <p>Loading invitations…</p>;
	const roles: Role[] = [];
	for (const role of [current, home]) {
		if (!role) continue;
		const id = role.kind === "custom" ? role.roleId : role.role;
		if (!roles.some((item) => item.id === id)) roles.push({ id, name: access_control_display_role_label(role) });
	}
	return (
		<FilesInvitationTabs
			key={JSON.stringify([membershipId, ...roles.map((role) => role.id)])}
			restoreFocus={restoreFocus}
			roles={roles}
			membershipId={membershipId}
			openingRef={openingRef}
			onOpen={onOpen}
			renderMenu={renderMenu}
		/>
	);
});

type FilesInvitations_ClassNames = "FilesInvitations";

type FilesInvitations_Props = SharedProps & {
	selectedNodeId: string | null;
};

export const FilesInvitations = memo(function FilesInvitations(props: FilesInvitations_Props) {
	const { openingRef, selectedNodeId, onOpen, renderMenu } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const title = useId();
	useLayoutEffect(() => {
		openingRef.current = null;
	}, [openingRef, selectedNodeId]);
	if (FilesTreeProvider.useIsOwner() !== false) return null;
	return (
		<section
			aria-labelledby={title}
			className={cn("FilesInvitations" satisfies FilesInvitations_ClassNames, "app-scrollable" satisfies AppClassName)}
		>
			<h2 id={title}>Shared with you</h2>
			<CatchBoundary
				key={membershipId}
				getResetKey={() => membershipId}
				onCatch={handle_list_error}
				errorComponent={FilesInvitationsError}
			>
				<FilesInvitationSubjects openingRef={openingRef} onOpen={onOpen} renderMenu={renderMenu} />
			</CatchBoundary>
		</section>
	);
});
