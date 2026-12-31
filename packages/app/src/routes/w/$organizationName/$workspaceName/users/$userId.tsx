import "./$userId.css";

import { createFileRoute } from "@tanstack/react-router";
import { usePaginatedQuery, useQuery } from "convex/react";
import { ArrowLeft } from "lucide-react";
import { memo, useState } from "react";
import { toast } from "sonner";

import { AppAuthProvider } from "@/components/app-auth.tsx";
import { FilesSpaceIcon } from "@/components/files/files-space-icon.tsx";
import { MyBadge } from "@/components/my-badge.tsx";
import { MyButton, type MyButton_ClassNames } from "@/components/my-button.tsx";
import { MyLink } from "@/components/my-link.tsx";
import {
	MySelect,
	MySelectItem,
	MySelectItemIndicator,
	MySelectOpenIndicator,
	MySelectPopover,
	MySelectPopoverContent,
	MySelectTrigger,
} from "@/components/my-select.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import {
	app_convex,
	app_convex_api,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { cn } from "@/lib/utils.ts";
import {
	access_control_FILE_SHARE_LEVEL_KEYS,
	access_control_FILE_SHARE_LEVELS,
	type access_control_FileShareLevel,
} from "../../../../../../shared/access-control.ts";

const SPACES_PAGE_SIZE = 25;

const NO_ACCESS_LABEL = "No access";

// #region space
type RouteUserSpacesItem_ClassNames =
	| "RouteUserSpacesItem"
	| "RouteUserSpacesItem-icon"
	| "RouteUserSpacesItem-name"
	| "RouteUserSpacesItem-level-trigger";

type RouteUserSpacesItem_CustomAttributes = {
	"data-space-id": app_convex_Id<"files_nodes">;
	"data-share-level": access_control_FileShareLevel | "none";
};

type RouteUserSpacesItem_Props = {
	space: app_convex_FunctionReturnType<typeof app_convex_api.files_sharing.list_person_spaces>["page"][number];
	personName: string;
	/** False for the caller's own row: another manager must change it. */
	canChange: boolean;
	pending: boolean;
	busy: boolean;
	onLevelChange: (spaceId: app_convex_Id<"files_nodes">, level: access_control_FileShareLevel | null) => void;
};

const RouteUserSpacesItem = memo(function RouteUserSpacesItem(props: RouteUserSpacesItem_Props) {
	const { space, personName, canChange, pending, busy, onLevelChange } = props;

	const { organizationName, workspaceName } = AppTenantProvider.useContext();
	const levelLabel = space.level ? access_control_FILE_SHARE_LEVELS[space.level].label : NO_ACCESS_LABEL;

	return (
		<li
			className={"RouteUserSpacesItem" satisfies RouteUserSpacesItem_ClassNames}
			{...({
				"data-space-id": space.spaceId,
				"data-share-level": space.level ?? "none",
			} satisfies RouteUserSpacesItem_CustomAttributes)}
		>
			<FilesSpaceIcon className={"RouteUserSpacesItem-icon" satisfies RouteUserSpacesItem_ClassNames} />
			<MyLink
				className={"RouteUserSpacesItem-name" satisfies RouteUserSpacesItem_ClassNames}
				to="/w/$organizationName/$workspaceName/files"
				params={{ organizationName, workspaceName }}
				search={{ nodeId: space.spaceId }}
			>
				{space.name}
			</MyLink>
			{space.inTrash ? <MyBadge variant="secondary">In Trash</MyBadge> : null}
			{canChange && !space.inTrash ? (
				<MySelect
					value={space.level ?? ""}
					setValue={(value) =>
						onLevelChange(space.spaceId, value === "" ? null : (value as access_control_FileShareLevel))
					}
				>
					<MySelectTrigger disabled={busy && !pending}>
						{/* Keep the focus on the row while it saves, so use `aria-disabled` and not `disabled`. */}
						<MyButton
							type="button"
							variant="outline"
							className={cn(
								"RouteUserSpacesItem-level-trigger" satisfies RouteUserSpacesItem_ClassNames,
								pending && ("MyButton-state-disabled" satisfies MyButton_ClassNames),
							)}
							aria-label={`Access of ${personName} to ${space.name}`}
							aria-disabled={pending || undefined}
							aria-busy={pending || undefined}
						>
							<span>{levelLabel}</span>
							<MySelectOpenIndicator />
						</MyButton>
					</MySelectTrigger>
					<MySelectPopover unmountOnHide>
						<MySelectPopoverContent>
							{access_control_FILE_SHARE_LEVEL_KEYS.map((level) => (
								<MySelectItem key={level} value={level}>
									{access_control_FILE_SHARE_LEVELS[level].label}
									{space.level === level ? <MySelectItemIndicator /> : null}
								</MySelectItem>
							))}
							<MySelectItem value="">
								{NO_ACCESS_LABEL}
								{space.level === null ? <MySelectItemIndicator /> : null}
							</MySelectItem>
						</MySelectPopoverContent>
					</MySelectPopover>
				</MySelect>
			) : (
				<MyBadge variant="outline">{levelLabel}</MyBadge>
			)}
		</li>
	);
});
// #endregion space

// #region root
type RouteUserSpaces_ClassNames =
	| "RouteUserSpaces"
	| "RouteUserSpaces-title"
	| "RouteUserSpaces-email"
	| "RouteUserSpaces-text"
	| "RouteUserSpaces-list"
	| "RouteUserSpaces-load-more";

type RouteUserSpaces_Props = {
	/** The person from the URL. Any text can be there. */
	personParam: string;
};

/**
 * One person with their private spaces. The organization owner sees every space of the person. A
 * manager sees the spaces that manager manages, also those where the person has no access.
 */
const RouteUserSpaces = memo(function RouteUserSpaces(props: RouteUserSpaces_Props) {
	const { personParam } = props;

	const { organizationName, workspaceName, organizationId, workspaceId, membershipId } = AppTenantProvider.useContext();
	const auth = AppAuthProvider.useAuth();

	const [pendingSpaceId, setPendingSpaceId] = useState<app_convex_Id<"files_nodes"> | null>(null);

	const view = useQuery(app_convex_api.files_sharing.get_people_view, { membershipId, person: personParam });
	const userId = view?.personUserId ?? null;
	// Ask only with a checked id. The server throws on any other text.
	const member = useQuery(
		app_convex_api.users_anagraphics.get_workspace_member_anagraphic,
		userId ? { organizationId, workspaceId, userId } : "skip",
	);
	const person = userId ? member : null;
	const isOwner = userId !== null && view?.organizationOwnerUserId === userId;
	const spaces = usePaginatedQuery(
		app_convex_api.files_sharing.list_person_spaces,
		userId && person && !isOwner ? { membershipId, userId } : "skip",
		{ initialNumItems: SPACES_PAGE_SIZE },
	);

	const handleLevelChange = useFn(
		(spaceId: app_convex_Id<"files_nodes">, level: access_control_FileShareLevel | null) => {
			const current = spaces.results.find((space) => space.spaceId === spaceId);
			if (!userId || pendingSpaceId || !current || current.level === level) return;

			setPendingSpaceId(spaceId);
			app_convex
				.mutation(app_convex_api.files_sharing.set_space_member, { membershipId, nodeId: spaceId, userId, level })
				.then((result) => {
					if (result._nay) {
						console.error("[RouteUserSpaces.handleLevelChange] Failed to change space access", {
							error: result._nay,
							spaceId,
							userId,
						});
						toast.error(result._nay.message);
						return;
					}

					toast.success(level ? "Space access updated" : "Removed from space");
				})
				.catch((error: unknown) => {
					console.error("[RouteUserSpaces.handleLevelChange] Failed to change space access", {
						error,
						spaceId,
						userId,
					});
					toast.error("Failed to change space access");
				})
				.finally(() => {
					setPendingSpaceId(null);
				});
		},
	);

	const isLoading = view === undefined || person === undefined;
	const text = isLoading
		? "Loading spaces…"
		: view === null
			? "Only the organization owner and managers of a space can see this page."
			: person === null
				? "This person is not in this workspace."
				: isOwner
					? "This person owns the organization, so they always have access to every space."
					: spaces.status === "LoadingFirstPage"
						? "Loading spaces…"
						: view.kind === "managed"
							? "These are the private spaces you manage. You do not see other spaces of this person."
							: spaces.results.length === 0
								? "This person is in no private space. To add them, open Share on a space."
								: "These are all private spaces of this person. To add them to another one, open Share on that space.";

	return (
		<main
			className={cn("RouteUserSpaces" satisfies RouteUserSpaces_ClassNames, "app-scrollable" satisfies AppClassName)}
		>
			<MyLink
				variant="button-ghost"
				to="/w/$organizationName/$workspaceName/users"
				params={{ organizationName, workspaceName }}
			>
				<ArrowLeft aria-hidden />
				All users
			</MyLink>
			<h1 className={"RouteUserSpaces-title" satisfies RouteUserSpaces_ClassNames}>
				{view && person ? `Spaces of ${person.displayName}` : "Spaces"}
			</h1>
			{view && person?.email ? (
				<p className={"RouteUserSpaces-email" satisfies RouteUserSpaces_ClassNames}>{person.email}</p>
			) : null}
			<p className={"RouteUserSpaces-text" satisfies RouteUserSpaces_ClassNames} role="status">
				{text}
			</p>
			{person && spaces.results.length > 0 ? (
				<ul
					className={"RouteUserSpaces-list" satisfies RouteUserSpaces_ClassNames}
					aria-label={`Spaces of ${person.displayName}`}
				>
					{spaces.results.map((space) => (
						<RouteUserSpacesItem
							key={space.spaceId}
							space={space}
							personName={person.displayName}
							canChange={userId !== auth.userId}
							pending={pendingSpaceId === space.spaceId}
							busy={pendingSpaceId !== null}
							onLevelChange={handleLevelChange}
						/>
					))}
				</ul>
			) : null}
			{spaces.status === "CanLoadMore" ? (
				<MyButton
					variant="outline"
					className={"RouteUserSpaces-load-more" satisfies RouteUserSpaces_ClassNames}
					onClick={() => spaces.loadMore(SPACES_PAGE_SIZE)}
				>
					Show more
				</MyButton>
			) : null}
		</main>
	);
});
// #endregion root

const Route = createFileRoute("/w/$organizationName/$workspaceName/users/$userId")({
	component: function RouteUserSpacesPage() {
		const { userId } = Route.useParams();
		// A new person starts with a fresh page.
		return <RouteUserSpaces key={userId} personParam={userId} />;
	},
});

export { Route };
