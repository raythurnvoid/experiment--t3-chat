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
import { FilesTreeProvider } from "@/lib/files-tree-context.tsx";
import { access_control_display_role_label, type access_control_RoleRef } from "../../../shared/access-control.ts";

type Invitation = FunctionReturnType<typeof app_convex_api.files_tree.list_invitations>["page"][number];
type Subject = {
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	role: access_control_RoleRef | null;
};
type FilesInvitations_Props = {
	openingRef: RefObject<HTMLButtonElement | null>;
	onOpen: (nodeId: string, kind: string) => void;
	renderMenu: (
		node: NonNullable<FunctionReturnType<typeof app_convex_api.files_tree.get_file_node_for_membership>>,
		buttonRef: RefObject<HTMLButtonElement | null>,
		host: HTMLElement,
	) => ReactNode;
};
type FilesInvitations_ClassNames =
	| "FilesInvitations"
	| "FilesInvitations-tabs"
	| "FilesInvitations-role"
	| "FilesInvitations-state"
	| "FilesInvitations-row"
	| "FilesInvitations-label"
	| "FilesInvitations-more";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function FilesInvitationsError({ reset }: ErrorComponentProps) {
	return (
		<div role="alert">
			Could not load invitations.{" "}
			<MyButton variant="ghost" onClick={reset}>
				Retry
			</MyButton>
		</div>
	);
}

// Subscribe only while the menu is open. An invitation label never supplies a name or path for an action.
function FilesInvitationMenu(
	props: Pick<FilesInvitations_Props, "renderMenu"> & {
		host: HTMLElement;
		request: Subject & { grantId: Invitation["id"] };
		buttonRef: RefObject<HTMLButtonElement | null>;
	},
) {
	const { request, buttonRef, renderMenu } = props;
	const target = useQuery(app_convex_api.files_tree.open_invitation, request);
	const node = useQuery(
		app_convex_api.files_tree.get_file_node_for_membership,
		target ? { membershipId: request.membershipId, fileNodeId: target.nodeId } : "skip",
	);
	// Mount the action menu with its items ready so a keyboard open selects the first enabled one.
	if (target && node && node.archiveOperationId === null) return renderMenu(node, buttonRef, props.host);
	return createPortal(
		<MyContextMenuPopover unmountOnHide data-files-sidebar-tree-context="">
			<MyMenuPopoverContent>
				{target === null || node === null || node?.archiveOperationId ? "Unavailable" : "Loading…"}
			</MyMenuPopoverContent>
		</MyContextMenuPopover>,
		props.host,
		"invitation-status",
	);
}

const FilesInvitationRow = memo(function FilesInvitationRow(
	props: FilesInvitations_Props & {
		subject: Subject;
		invitation: Invitation;
		host: HTMLElement | null;
	},
) {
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
		const target = await convex.query(app_convex_api.files_tree.open_invitation, request).catch(() => undefined);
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
		<li>
			<MyContextMenu setOpen={setMenuOpen}>
				<MyContextMenuTrigger>
					<MyButton
						ref={buttonRef}
						variant="ghost-highlightable"
						className={"FilesInvitations-row" satisfies FilesInvitations_ClassNames}
						data-shared-row-id={invitation.id}
						aria-busy={status === "opening" || undefined}
						onClick={open}
					>
						<span className={"FilesInvitations-label" satisfies FilesInvitations_ClassNames} title={invitation.label}>
							{invitation.label}
						</span>
						<time dateTime={new Date(invitation.date).toISOString()}>{dateFormat.format(invitation.date)}</time>
					</MyButton>
				</MyContextMenuTrigger>
				{host && menuOpen && (
					<FilesInvitationMenu host={host} request={request} buttonRef={buttonRef} renderMenu={renderMenu} />
				)}
			</MyContextMenu>
			{status && (
				<div role="status" className={"FilesInvitations-state" satisfies FilesInvitations_ClassNames}>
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

function FilesInvitationList(
	props: FilesInvitations_Props & {
		subject: Subject;
		prefix: string;
		searchRef: RefObject<HTMLInputElement | null>;
	},
) {
	const { subject, prefix, searchRef, onOpen, renderMenu } = props;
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
		const buttons = list.current?.querySelectorAll<HTMLButtonElement>("[data-shared-row-id]");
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
				onFocus={(event) => {
					const index = Array.from(event.currentTarget.querySelectorAll("[data-shared-row-id]")).indexOf(event.target);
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
						openingRef={props.openingRef}
						onOpen={onOpen}
						renderMenu={renderMenu}
					/>
				))}
			</ul>
			{(status === "LoadingFirstPage" || (status === "Exhausted" && results.length === 0)) && (
				<p role="status" className={"FilesInvitations-state" satisfies FilesInvitations_ClassNames}>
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
					className={"FilesInvitations-more" satisfies FilesInvitations_ClassNames}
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
}

type Role = { id: access_control_RoleRef; name: string };
function FilesInvitationTabs(
	props: FilesInvitations_Props & {
		roles: Role[];
		membershipId: Subject["membershipId"];
		restoreFocus: RefObject<boolean>;
	},
) {
	const { roles, membershipId, onOpen, renderMenu, restoreFocus } = props;
	const personal = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		const tab = personal.current;
		if (restoreFocus.current) tab?.focus();
		return () => {
			restoreFocus.current = !!tab?.closest("section")?.contains(document.activeElement);
		};
	}, [restoreFocus]);
	const [rolesTab, setRolesTab] = useState(false);
	const [roleId, setRoleId] = useState(roles[0]?.id);
	const [prefix, setPrefix] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const role = roles.find((item) => item.id === roleId);
	const subject = { membershipId, role: rolesTab ? (role?.id ?? null) : null };
	const scope = JSON.stringify([rolesTab, roleId, prefix]);
	const id = useId();
	return (
		<>
			<div
				role="tablist"
				aria-label="Invitations"
				className={"FilesInvitations-tabs" satisfies FilesInvitations_ClassNames}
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
								className={"FilesInvitations-role" satisfies FilesInvitations_ClassNames}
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
									placeholder="Search invitations"
									value={prefix}
									onChange={(event) => setPrefix(event.currentTarget.value)}
								/>
							</MyInputArea>
							<MyInputBox />
						</MyInput>
						<CatchBoundary key={scope} getResetKey={() => scope} errorComponent={FilesInvitationsError}>
							<FilesInvitationList
								subject={subject}
								prefix={prefix}
								searchRef={searchRef}
								openingRef={props.openingRef}
								onOpen={onOpen}
								renderMenu={renderMenu}
							/>
						</CatchBoundary>
					</>
				)}
			</div>
		</>
	);
}

function FilesInvitationSubjects(props: FilesInvitations_Props) {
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
			{...props}
		/>
	);
}

export function FilesInvitations(props: FilesInvitations_Props & { selectedNodeId: string | null }) {
	const { membershipId } = AppTenantProvider.useContext();
	const title = useId();
	const { openingRef, selectedNodeId } = props;
	useLayoutEffect(() => {
		openingRef.current = null;
	}, [openingRef, selectedNodeId]);
	if (FilesTreeProvider.useIsOwner() !== false) return null;
	return (
		<section aria-labelledby={title} className={"FilesInvitations" satisfies FilesInvitations_ClassNames}>
			<h2 id={title}>Shared with you</h2>
			<CatchBoundary key={membershipId} getResetKey={() => membershipId} errorComponent={FilesInvitationsError}>
				<FilesInvitationSubjects {...props} />
			</CatchBoundary>
		</section>
	);
}
