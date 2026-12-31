import "./app-notifications.css";

import { usePaginatedQuery, useQueries, useQuery } from "convex/react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Bell, FileText, Mail, X } from "lucide-react";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { ActivityStatusIcon } from "@/components/activity-status-icon.tsx";
import { AppAuthProvider } from "@/components/app-auth.tsx";
import { FilesClipboardProvider } from "@/components/files/files-clipboard.tsx";
import { MyButton } from "@/components/my-button.tsx";
import { MyIcon } from "@/components/my-icon.tsx";
import { MyIconButton, MyIconButtonIcon } from "@/components/my-icon-button.tsx";
import { MyPopover, MyPopoverContent, MyPopoverTrigger } from "@/components/my-popover.tsx";
import { MyProgressBar } from "@/components/my-progress-bar.tsx";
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
import { MySkeleton } from "@/components/my-skeleton.tsx";
import { useFn } from "@/hooks/utils-hooks.ts";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { AppChannelsProvider } from "@/lib/app-channels-context.tsx";
import { ChannelsFeedMessage } from "@/components/channels/channels-feed.tsx";
import { useChannelsProfiles } from "@/components/channels/channels-people.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import {
	app_convex,
	app_convex_api,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
} from "@/lib/app-convex-client.ts";
import { format_relative_time } from "@/lib/date.ts";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { files_INDEX_WAIT_CODE, files_MOVE_REPAIR_STUCK_CODE, files_MOVE_WAIT_CODE } from "@/lib/files.ts";
import { cn } from "@/lib/utils.ts";
import { path_name_of } from "@/lib/paths.ts";
import { app_tenant_primary_workspace_for_organization } from "@/lib/urls.ts";

// #region list item
type AppNotificationsListItem_ClassNames =
	| "AppNotificationsListItem"
	| "AppNotificationsListItem-icon"
	| "AppNotificationsListItem-title"
	| "AppNotificationsListItem-meta"
	| "AppNotificationsListItem-actions";

type AppNotificationsListItem_Props = {
	notification: app_convex_FunctionReturnType<typeof app_convex_api.notifications.list_current_notifications>[number];
	organization: app_convex_FunctionReturnType<
		typeof app_convex_api.organizations_directory.list
	>["organizations"][number];
	workspace: app_convex_FunctionReturnType<
		typeof app_convex_api.organizations_directory.list
	>["organizationIdsWorkspacesDict"][app_convex_Id<"organizations">][number];
	actorName: string;
	onArchive: (notificationId: app_convex_Id<"notifications">) => void;
	onOpenWorkspace: (args: {
		notification: app_convex_FunctionReturnType<typeof app_convex_api.notifications.list_current_notifications>[number];
		organization: app_convex_FunctionReturnType<
			typeof app_convex_api.organizations_directory.list
		>["organizations"][number];
		workspace: app_convex_FunctionReturnType<
			typeof app_convex_api.organizations_directory.list
		>["organizationIdsWorkspacesDict"][app_convex_Id<"organizations">][number];
	}) => void;
};

const AppNotificationsListItem = memo(function AppNotificationsListItem(props: AppNotificationsListItem_Props) {
	const { notification, organization, workspace, actorName, onArchive, onOpenWorkspace } = props;

	const title = `${actorName} invited you to ${organization.name} / ${workspace.name}`;

	return (
		<article className={"AppNotificationsListItem" satisfies AppNotificationsListItem_ClassNames}>
			{/* A neutral icon, so invitations line up with the status icons of the job cards. */}
			<span className={"AppNotificationsListItem-icon" satisfies AppNotificationsListItem_ClassNames} aria-hidden>
				<Mail />
			</span>
			<h3 className={"AppNotificationsListItem-title" satisfies AppNotificationsListItem_ClassNames}>{title}</h3>
			<p className={"AppNotificationsListItem-meta" satisfies AppNotificationsListItem_ClassNames}>
				{format_relative_time(notification._creationTime)}
			</p>
			<div className={"AppNotificationsListItem-actions" satisfies AppNotificationsListItem_ClassNames}>
				<MyButton variant="secondary" onClick={() => onOpenWorkspace({ notification, organization, workspace })}>
					Open
				</MyButton>
				<MyButton variant="ghost" onClick={() => onArchive(notification._id)}>
					Dismiss
				</MyButton>
			</div>
		</article>
	);
});
// #endregion list item

// #region list
type AppNotificationsList_ClassNames = "AppNotificationsList" | "AppNotificationsList-empty";

type AppNotificationsList_Props = {
	notifications: app_convex_FunctionReturnType<typeof app_convex_api.notifications.list_current_notifications>;
	activities: app_convex_FunctionReturnType<typeof app_convex_api.activities_feed.list_page>["page"];
	organizationList: app_convex_FunctionReturnType<typeof app_convex_api.organizations_directory.list>;
	actorAnagraphicQueryResults: Record<
		string,
		app_convex_FunctionReturnType<typeof app_convex_api.users_anagraphics.get_anagraphic> | Error | undefined
	>;
	onArchiveNotification: (notificationId: app_convex_Id<"notifications">) => void;
	onOpenWorkspace: (args: {
		notification: app_convex_FunctionReturnType<typeof app_convex_api.notifications.list_current_notifications>[number];
		organization: app_convex_FunctionReturnType<
			typeof app_convex_api.organizations_directory.list
		>["organizations"][number];
		workspace: app_convex_FunctionReturnType<
			typeof app_convex_api.organizations_directory.list
		>["organizationIdsWorkspacesDict"][app_convex_Id<"organizations">][number];
	}) => void;
	onOpenFile: (fileNodeId: app_convex_Id<"files_nodes">) => void;
	onArchiveActivity: (activityId: app_convex_Id<"activities">) => void;
};

const AppNotificationsList = memo(function AppNotificationsList(props: AppNotificationsList_Props) {
	const {
		notifications,
		activities,
		organizationList,
		actorAnagraphicQueryResults,
		onArchiveNotification,
		onOpenWorkspace,
		onOpenFile,
		onArchiveActivity,
	} = props;

	// Keep active job controls before recent invitations and finished work.
	const feedItems = [
		...notifications.map((notification) => ({ kind: "invite" as const, notification })),
		...activities.map((activity) => ({ kind: "activity" as const, activity })),
	].sort((a, b) => {
		const aActive = a.kind === "activity" && a.activity.finishedAt === undefined;
		const bActive = b.kind === "activity" && b.activity.finishedAt === undefined;
		if (aActive !== bActive) return aActive ? -1 : 1;
		const aTime =
			a.kind === "invite" ? a.notification._creationTime : (a.activity.finishedAt ?? a.activity._creationTime);
		const bTime =
			b.kind === "invite" ? b.notification._creationTime : (b.activity.finishedAt ?? b.activity._creationTime);
		return bTime - aTime;
	});

	return (
		<div className={"AppNotificationsList" satisfies AppNotificationsList_ClassNames}>
			{feedItems.length === 0 ? (
				<div className={"AppNotificationsList-empty" satisfies AppNotificationsList_ClassNames}>
					No jobs or invitations
				</div>
			) : (
				feedItems.map((item) => {
					if (item.kind === "activity") {
						if (!("source" in item.activity)) {
							const { _id, _creationTime, finishedAt, status } = item.activity;
							const label = activity_status_labels[status];
							return (
								<article
									key={_id}
									className={"AppNotificationsActivityItem" satisfies AppNotificationsActivityItem_ClassNames}
								>
									<div
										className={
											"AppNotificationsActivityItem-title-group" satisfies AppNotificationsActivityItem_ClassNames
										}
									>
										<div
											className={"AppNotificationsActivityItem-title" satisfies AppNotificationsActivityItem_ClassNames}
										>
											An item you cannot open
										</div>
										<div
											role="status"
											className={"AppNotificationsActivityItem-meta" satisfies AppNotificationsActivityItem_ClassNames}
										>
											{label} · {format_relative_time(finishedAt ?? _creationTime)}
										</div>
									</div>
								</article>
							);
						}
						return (
							<AppNotificationsActivityItem
								key={item.activity._id}
								activity={item.activity}
								onOpenFile={onOpenFile}
								onArchive={onArchiveActivity}
							/>
						);
					}

					const notification = item.notification;
					const organization =
						organizationList.organizations.find((organization) => organization._id === notification.organizationId) ??
						null;
					const invitedWorkspace =
						organizationList.organizationIdsWorkspacesDict[notification.organizationId]?.find(
							(workspace) => workspace._id === notification.workspaceId,
						) ?? null;
					const defaultWorkspaceOfInvitedOrganization =
						// Keep organization-valid invites actionable after the originally invited workspace is deleted.
						organization
							? app_tenant_primary_workspace_for_organization({
									organization,
									workspaces: organizationList.organizationIdsWorkspacesDict[notification.organizationId] ?? [],
								})
							: null;
					const workspace = invitedWorkspace ?? defaultWorkspaceOfInvitedOrganization;
					const actorAnagraphicQueryResult = actorAnagraphicQueryResults[notification.actorUserId];
					const actorAnagraphic =
						actorAnagraphicQueryResult === undefined || actorAnagraphicQueryResult instanceof Error
							? null
							: actorAnagraphicQueryResult;
					const actorName = actorAnagraphic?.displayName?.trim() || "Someone";

					if (!organization || !workspace) {
						return null;
					}

					return (
						<AppNotificationsListItem
							key={notification._id}
							notification={notification}
							organization={organization}
							workspace={workspace}
							actorName={actorName}
							onArchive={onArchiveNotification}
							onOpenWorkspace={onOpenWorkspace}
						/>
					);
				})
			)}
		</div>
	);
});
// #endregion list

// #region messages
type AppNotificationsMessages_ClassNames =
	| "AppNotificationsMessages"
	| "AppNotificationsMessages-header"
	| "AppNotificationsMessages-title"
	| "AppNotificationsMessages-unread"
	| "AppNotificationsMessages-list";

type AppNotificationsMessages_Props = {
	entries: app_convex_FunctionReturnType<typeof app_convex_api.channels_inbox.list_my_inbox>["page"];
	unreadCount: number | null;
	onOpen: () => void;
};

const AppNotificationsMessages = memo(function AppNotificationsMessages(props: AppNotificationsMessages_Props) {
	const { entries, unreadCount, onOpen } = props;
	const { organizationName, workspaceName } = AppTenantProvider.useContext();

	return (
		<section className={"AppNotificationsMessages" satisfies AppNotificationsMessages_ClassNames} aria-label="Messages">
			<header className={"AppNotificationsMessages-header" satisfies AppNotificationsMessages_ClassNames}>
				<h3 className={"AppNotificationsMessages-title" satisfies AppNotificationsMessages_ClassNames}>Messages</h3>
				{unreadCount ? (
					<span className={"AppNotificationsMessages-unread" satisfies AppNotificationsMessages_ClassNames}>
						{unreadCount} unread
					</span>
				) : null}
				<Link
					to="/w/$organizationName/$workspaceName/messages/activity"
					params={{ organizationName, workspaceName }}
					onClick={onOpen}
				>
					View all
				</Link>
			</header>
			<div className={"AppNotificationsMessages-list" satisfies AppNotificationsMessages_ClassNames}>
				{entries.map((entry) =>
					entry.state === "readable" ? (
						<ChannelsFeedMessage
							key={entry.item._id}
							row={entry.message}
							kind={entry.item.kind}
							unread={entry.unread}
							threadRootId={entry.item.threadRootId}
							onOpen={onOpen}
						/>
					) : (
						<article key={entry.inboxId} data-inbox-id={entry.inboxId} data-channel-access={entry.state}>
							<MyButton
								onClick={() =>
									toast.error(entry.state === "locked" ? "Permission denied" : "Couldn't open this message. Try again.")
								}
							>
								{entry.state === "locked" ? "No access" : "Unavailable"}
							</MyButton>
						</article>
					),
				)}
			</div>
		</section>
	);
});
// #endregion messages

// #region skeleton
type AppNotificationsSkeleton_ClassNames =
	| "AppNotificationsSkeleton"
	| "AppNotificationsSkeleton-icon"
	| "AppNotificationsSkeleton-title"
	| "AppNotificationsSkeleton-meta";

/**
 * One job card made of skeleton bars. It has the height of a real card header, so the popover only
 * grows when the real rows arrive.
 */
const AppNotificationsSkeleton = memo(function AppNotificationsSkeleton() {
	return (
		<div
			role="status"
			aria-label="Loading notifications"
			aria-busy="true"
			className={"AppNotificationsList" satisfies AppNotificationsList_ClassNames}
		>
			<div
				className={cn(
					"AppNotificationsSkeleton" satisfies AppNotificationsSkeleton_ClassNames,
					"AppNotificationsActivityItem" satisfies AppNotificationsActivityItem_ClassNames,
				)}
			>
				<div className={"AppNotificationsActivityItem-header" satisfies AppNotificationsActivityItem_ClassNames}>
					<MySkeleton className={"AppNotificationsSkeleton-icon" satisfies AppNotificationsSkeleton_ClassNames} />
					<div className={"AppNotificationsActivityItem-title-group" satisfies AppNotificationsActivityItem_ClassNames}>
						<MySkeleton className={"AppNotificationsSkeleton-title" satisfies AppNotificationsSkeleton_ClassNames} />
						<MySkeleton className={"AppNotificationsSkeleton-meta" satisfies AppNotificationsSkeleton_ClassNames} />
					</div>
				</div>
			</div>
		</div>
	);
});
// #endregion skeleton

// #region activity item
type AppNotificationsActivityItem_ClassNames =
	| "AppNotificationsActivityItem"
	| "AppNotificationsActivityItem-header"
	| "AppNotificationsActivityItem-title-group"
	| "AppNotificationsActivityItem-title"
	| "AppNotificationsActivityItem-meta"
	| "AppNotificationsActivityItem-dismiss"
	| "AppNotificationsActivityItem-error"
	| "AppNotificationsActivityItem-job"
	| "AppNotificationsActivityItem-job-bar"
	| "AppNotificationsActivityItem-job-line"
	| "AppNotificationsActivityItem-job-line-action-needed"
	| "AppNotificationsActivityItem-targets"
	| "AppNotificationsActivityItem-target"
	| "AppNotificationsActivityItem-target-icon"
	| "AppNotificationsActivityItem-target-name";

const activity_status_labels = {
	queued: "Queued",
	running: "Running",
	awaiting_input: "Action needed",
	stopping: "Stopping",
	succeeded: "Completed",
	partial: "Partly completed",
	failed: "Failed",
	canceled: "Stopped",
	timed_out: "Timed out",
};

type AppNotificationsActivityItem_Props = {
	activity: Extract<AppNotificationsList_Props["activities"][number], { source: unknown }>;
	onOpenFile: (fileNodeId: app_convex_Id<"files_nodes">) => void;
	onArchive: (activityId: app_convex_Id<"activities">) => void;
};

function count_label(count: number, unit: "files" | "items") {
	return `${count} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

const AppNotificationsActivityItem = memo(function AppNotificationsActivityItem(
	props: AppNotificationsActivityItem_Props,
) {
	const { activity, onOpenFile, onArchive } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const { openRun } = FilesClipboardProvider.useContext();
	const { stop, pendingStopSourceIds, openReviewRun, openArchiveRun } = AppActivitiesProvider.useContext();
	const transferRun = activity.source.kind === "files_transfer_run" ? activity.source : null;
	const reviewRun = activity.source.kind === "files_pending_update_run" ? activity.source : null;
	const writePolicyRun = activity.source.kind === "files_write_policy_run" ? activity.source : null;
	const archiveRun = activity.source.kind === "files_archive_run" ? activity.source : null;
	const isStopPending = pendingStopSourceIds.has(activity.source.id);
	const progress = activity.progress;
	const isActive = activity.finishedAt === undefined;
	// The files already moved, but a cleanup step keeps failing. The server keeps trying.
	const isRepairStuck = isActive && activity.errorCode === files_MOVE_REPAIR_STUCK_CODE;
	const isWaitingForMove = isActive && activity.errorCode === files_MOVE_WAIT_CODE;
	const isWaitingForIndex = isActive && activity.errorCode === files_INDEX_WAIT_CODE;
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!isActive || activity.expectedFinishAt === undefined) return;
		// Passing an estimate does not write to the database, so the card needs its own timer.
		const timer = setTimeout(() => setNow(Date.now()), Math.max(0, activity.expectedFinishAt - Date.now()) + 1);
		return () => clearTimeout(timer);
	}, [activity.expectedFinishAt, isActive]);

	const handleStop = useFn(() => {
		if (!activity.controls.canStop || isStopPending) return;

		stop({ activityId: activity._id, sourceId: activity.source.id })
			.then((result) => {
				if (result._nay) toast.error(result._nay.message);
			})
			.catch((error) => {
				console.error("[AppNotificationsActivityItem.handleStop] Failed to stop activity", { error });
				toast.error("Stop was not confirmed. Reconnect and try again.");
			});
	});

	const handleRetryRepair = useFn(() => {
		app_convex
			.mutation(app_convex_api.activities.retry_move_repair, { membershipId, activityId: activity._id })
			.then((result) => {
				if (result._nay) toast.error(result._nay.message);
			})
			.catch((error) => {
				console.error("[AppNotificationsActivityItem.handleRetryRepair] Failed to retry the Move cleanup", { error });
				toast.error("Retry was not confirmed. Reconnect and try again.");
			});
	});

	// A job with counts shows one block: a bar while it runs, and one result line when it ends.
	const job = transferRun
		? {
				verbs: transferRun.isRename
					? ["Renaming", "Renamed"]
					: transferRun.transferKind === "move"
						? ["Moving", "Moved"]
						: ["Copying", "Copied"],
				onOpen: () => openRun(transferRun.id),
			}
		: reviewRun
			? {
					verbs: reviewRun.operationKind === "accept" ? ["Saving", "Saved"] : ["Discarding", "Discarded"],
					onOpen: () => openReviewRun(reviewRun.id, reviewRun.operationKind),
				}
			: archiveRun
				? {
						verbs:
							archiveRun.archiveKind === "restore"
								? ["Restoring", "Restored"]
								: archiveRun.archiveKind === "purge"
									? ["Deleting", "Deleted"]
									: ["Moving", "Moved"],
						onOpen: () => openArchiveRun(archiveRun.id),
					}
				: writePolicyRun
					? { verbs: ["Updating", "Updated"], onOpen: null }
					: null;
	// Ordinary archive keeps its existing selected-root display. Forced partial archive and
	// bulk Read-only changes must say that some work remains.
	const isRefusalOnly =
		archiveRun?.archiveKind === "archive" &&
		!archiveRun.force &&
		activity.status === "partial" &&
		progress?.failed === 0 &&
		progress.canceled === 0;
	const displayStatus = isRefusalOnly ? "succeeded" : activity.status;

	const statusLabel =
		isStopPending && isActive && activity.status !== "stopping"
			? "Stop requested. Waiting for the server…"
			: isRepairStuck
				? "Needs help"
				: {
						...activity_status_labels,
						running:
							activity.expectedFinishAt !== undefined && activity.expectedFinishAt < now
								? "Overdue"
								: activity_status_labels.running,
						succeeded: job
							? "Completed"
							: {
									saved: "Saved",
									ready_for_review: "Ready for review",
									discarded: "Discarded",
									plugin_result: "Completed",
									bash_result: "Command finished",
								}[activity.resultKind],
					}[displayStatus];
	const stopLabel = reviewRun
		? "Stop and keep completed changes"
		: transferRun && (progress?.completed ?? 0) > 0
			? transferRun.transferKind === "move"
				? "Stop and keep completed moves"
				: "Stop and keep completed copies"
			: "Stop";

	const isAwaitingInput = activity.status === "awaiting_input";
	const handledCount = progress
		? progress.completed + progress.skipped + progress.failed + progress.blocked + progress.canceled
		: 0;
	// Skipped items were already in place or the person chose Skip, so the result line leaves them out.
	const missedCount = progress ? progress.failed + progress.blocked : 0;
	const trashSuffix = archiveRun?.archiveKind === "archive" ? " to Trash" : "";
	const jobLine =
		!job || !progress
			? null
			: isAwaitingInput
				? // Only name clashes pause a job. A restore asks about one clash at a time and counts none.
					`${Math.max(1, progress.blocked)} name ${progress.blocked > 1 ? "conflicts need" : "conflict needs"} your choice.`
				: isWaitingForMove
					? "Waiting for another Move in this workspace to finish."
					: isWaitingForIndex
						? "Waiting for search indexing in this workspace to finish."
						: isActive
							? progress.total === null
								? `${job.verbs[0]}${trashSuffix}…`
								: `${job.verbs[0]} ${handledCount} of ${count_label(progress.total, progress.unit)}${trashSuffix}…`
							: missedCount > 0
								? `${job.verbs[1]} ${progress.completed} of ${count_label(progress.completed + missedCount, progress.unit)}${trashSuffix}.`
								: `${job.verbs[1]} ${count_label(progress.completed, progress.unit)}${trashSuffix}.`;

	return (
		<article className={"AppNotificationsActivityItem" satisfies AppNotificationsActivityItem_ClassNames}>
			<div className={"AppNotificationsActivityItem-header" satisfies AppNotificationsActivityItem_ClassNames}>
				<ActivityStatusIcon activity={activity} isRefusalOnly={isRefusalOnly} />
				<div className={"AppNotificationsActivityItem-title-group" satisfies AppNotificationsActivityItem_ClassNames}>
					<h3
						className={"AppNotificationsActivityItem-title" satisfies AppNotificationsActivityItem_ClassNames}
						title={activity.title}
					>
						{activity.title}
					</h3>
					<p
						role="status"
						className={"AppNotificationsActivityItem-meta" satisfies AppNotificationsActivityItem_ClassNames}
					>
						{statusLabel} · {format_relative_time(activity.finishedAt ?? activity._creationTime)}
					</p>
				</div>
				{activity.controls.canDismiss ? (
					<MyIconButton
						variant="ghost-highlightable"
						tooltip="Dismiss"
						aria-label={`Dismiss ${activity.title}`}
						className={"AppNotificationsActivityItem-dismiss" satisfies AppNotificationsActivityItem_ClassNames}
						onClick={() => onArchive(activity._id)}
					>
						<MyIconButtonIcon>
							<X />
						</MyIconButtonIcon>
					</MyIconButton>
				) : null}
			</div>
			{activity.errorMessage ? (
				<p className={"AppNotificationsActivityItem-error" satisfies AppNotificationsActivityItem_ClassNames}>
					{activity.errorMessage}
				</p>
			) : null}
			{job && progress ? (
				<div className={"AppNotificationsActivityItem-job" satisfies AppNotificationsActivityItem_ClassNames}>
					{/* `total` stays null until the job has found every item, so the bar moves without a value. */}
					{isActive && !isAwaitingInput && !isRepairStuck ? (
						<MyProgressBar
							className={"AppNotificationsActivityItem-job-bar" satisfies AppNotificationsActivityItem_ClassNames}
							aria-label={`${activity.title} progress`}
							value={handledCount}
							max={progress.total}
						/>
					) : null}
					<p
						className={cn(
							"AppNotificationsActivityItem-job-line" satisfies AppNotificationsActivityItem_ClassNames,
							isAwaitingInput &&
								("AppNotificationsActivityItem-job-line-action-needed" satisfies AppNotificationsActivityItem_ClassNames),
						)}
					>
						{jobLine}
					</p>
					{job.onOpen ? (
						<MyButton variant={isAwaitingInput ? "secondary" : "ghost-highlightable"} onClick={job.onOpen}>
							{isAwaitingInput ? "Resolve" : isActive ? "View progress" : "Open"}
						</MyButton>
					) : null}
				</div>
			) : null}
			{isRepairStuck ? (
				<MyButton variant="secondary" onClick={handleRetryRepair}>
					Try again now
				</MyButton>
			) : null}
			{activity.controls.canStop ? (
				<MyButton
					variant="ghost"
					// Several bare "Stop" buttons can sit in one feed; the name says which one. The
					// longer labels keep their visible text as the name.
					aria-label={stopLabel === "Stop" ? `Stop ${activity.title}` : undefined}
					disabled={isStopPending}
					onClick={handleStop}
				>
					{stopLabel}
				</MyButton>
			) : null}
			{activity.targets.length > 0 ? (
				<ul className={"AppNotificationsActivityItem-targets" satisfies AppNotificationsActivityItem_ClassNames}>
					{activity.targets.map((target) => (
						<li key={target.id}>
							<button
								type="button"
								className={"AppNotificationsActivityItem-target" satisfies AppNotificationsActivityItem_ClassNames}
								title={target.path}
								onClick={() => onOpenFile(target.id)}
							>
								<MyIcon
									className={
										"AppNotificationsActivityItem-target-icon" satisfies AppNotificationsActivityItem_ClassNames
									}
								>
									<FileText />
								</MyIcon>
								<span
									className={
										"AppNotificationsActivityItem-target-name" satisfies AppNotificationsActivityItem_ClassNames
									}
								>
									{path_name_of(target.path)}
								</span>
							</button>
						</li>
					))}
				</ul>
			) : null}
		</article>
	);
});
// #endregion activity item

// #region root
type AppNotifications_ClassNames =
	| "AppNotifications-trigger"
	| "AppNotifications-badge"
	| "AppNotifications-popover"
	| "AppNotifications-header"
	| "AppNotifications-content"
	| "AppNotifications-title"
	| "AppNotifications-space"
	| "AppNotifications-notice"
	| "AppNotifications-alert";

export const AppNotifications = memo(function AppNotifications() {
	const navigate = useNavigate();
	const { membershipId, organizationName, workspaceName } = AppTenantProvider.useContext();
	const { userId } = AppAuthProvider.useAuthenticated();
	const { inboxUnreadCount, status: messagesStatus, retrySummary } = AppChannelsProvider.useContext();

	// Load everything the popover shows here, in the header that is always mounted, and not inside the
	// popover. So closing and opening the popover shows its rows at once. The rows inside the popover
	// ask for the same queries, and Convex answers them from these subscriptions without a new request.
	//
	// `useQueries` returns an error as a value, so a failing query does not break the whole header.
	// Each queries object is memoized because `useQueries` subscribes again when its identity changes.

	const notifications = useQuery(app_convex_api.notifications.list_current_notifications);
	const [open, setOpen] = useState(false);
	const [selectedSpaceId, setSelectedSpaceId] = useState("mine");
	const spaces = useFilesPaginatedQuery(app_convex_api.files_tree.list_my_spaces, open ? { membershipId } : "skip", {
		initialNumItems: 20,
	});
	const spaceOptions = [
		{ id: "mine", label: "My jobs" },
		...(spaces.firstPage?.general ? [{ id: "general", label: "General" }] : []),
		...spaces.results
			.filter((space) => space.archiveOperationId === null)
			.map((space) => ({ id: space._id, label: space.name })),
	];
	const currentSpace = spaceOptions.find((item) => item.id === selectedSpaceId) ?? spaceOptions[0]!;
	const spaceId =
		currentSpace.id === "mine"
			? undefined
			: currentSpace.id === "general"
				? null
				: (currentSpace.id as app_convex_Id<"files_nodes">);
	const myActive = usePaginatedQuery(
		app_convex_api.activities_feed.list_page,
		{ membershipId, section: "active" },
		{ initialNumItems: 50 },
	);
	const spaceActive = usePaginatedQuery(
		app_convex_api.activities_feed.list_page,
		spaceId === undefined ? "skip" : { membershipId, section: "active", spaceId },
		{ initialNumItems: 50 },
	);
	const activeActivities = spaceId === undefined ? myActive : spaceActive;
	const activityHistory = usePaginatedQuery(
		app_convex_api.activities_feed.list_page,
		{ membershipId, section: "history", spaceId },
		{ initialNumItems: 50 },
	);
	const activities = [...activeActivities.results, ...activityHistory.results];
	const organizationList = useQuery(app_convex_api.organizations_directory.list);
	const actorAnagraphicQueryResults = useQueries(
		useMemo(
			() =>
				Object.fromEntries(
					(notifications ?? []).map((notification) => [
						notification.actorUserId,
						{ query: app_convex_api.users_anagraphics.get_anagraphic, args: { userId: notification.actorUserId } },
					]),
				),
			[notifications],
		),
	) as AppNotificationsList_Props["actorAnagraphicQueryResults"];

	// The popover shows only the newest Messages. "View all" opens the full Activity page.
	const inbox = useQueries(
		useMemo(
			() => ({
				inbox: {
					query: app_convex_api.channels_inbox.list_my_inbox,
					args: { membershipId, paginationOpts: { numItems: 5, cursor: null } },
				},
			}),
			[membershipId],
		),
	).inbox as app_convex_FunctionReturnType<typeof app_convex_api.channels_inbox.list_my_inbox> | Error | undefined;
	const inboxEntries = inbox === undefined || inbox instanceof Error ? [] : inbox.page;
	// Join the ids as text, so a new inbox page with the same channels keeps the same queries object.
	const inboxChannelIdsText = [
		...new Set(inboxEntries.flatMap((entry) => (entry.state === "readable" ? [entry.item.channelId] : []))),
	].join(",");
	const inboxChannelQueryResults = useQueries(
		useMemo(
			() =>
				Object.fromEntries(
					(inboxChannelIdsText ? inboxChannelIdsText.split(",") : []).map((channelId) => [
						channelId,
						{
							query: app_convex_api.channels.get_channel,
							args: { membershipId, channelId: channelId as app_convex_Id<"channels"> },
						},
					]),
				),
			[inboxChannelIdsText, membershipId],
		),
	) as Record<string, app_convex_FunctionReturnType<typeof app_convex_api.channels.get_channel> | Error | undefined>;
	// A direct message row shows the names of the other people, so load those names here too.
	const directProfiles = useChannelsProfiles([
		...new Set(
			Object.values(inboxChannelQueryResults).flatMap((result) =>
				result && !(result instanceof Error) && result.channel.kind === "direct"
					? result.channel.participantUserIds.filter((participantUserId) => participantUserId !== userId)
					: [],
			),
		),
	]);

	// All or nothing: show the skeleton until every row of the popover is ready, then show all rows at once.
	const isFirstLoad =
		notifications === undefined ||
		activeActivities.status === "LoadingFirstPage" ||
		activityHistory.status === "LoadingFirstPage" ||
		organizationList === undefined ||
		Object.values(actorAnagraphicQueryResults).includes(undefined) ||
		inbox === undefined ||
		Object.values(inboxChannelQueryResults).includes(undefined) ||
		directProfiles.includes(undefined);
	// Show the skeleton only before the first full load of this workspace. Rows on screen must not
	// turn back into a skeleton when a new row arrives. A new message waits until its channel loads.
	const [loadedMembershipId, setLoadedMembershipId] = useState<typeof membershipId | null>(null);
	if (!isFirstLoad && loadedMembershipId !== membershipId) {
		setLoadedMembershipId(membershipId);
	}
	const readyInboxEntries = inboxEntries.filter(
		(entry) => entry.state !== "readable" || inboxChannelQueryResults[entry.item.channelId] !== undefined,
	);

	const [dismissing, setDismissing] = useState(false);
	const titleId = useId();

	const notificationItems = notifications ?? [];
	// Only unarchived notifications are fetched, so every listed one counts toward the badge.
	const notificationCount = notificationItems.length;
	// A job that waits on a name clash also counts, until the person answers it or the job ends.
	const badgeCount =
		inboxUnreadCount === null
			? null
			: notificationCount +
				myActive.results.filter((activity) => activity.status === "awaiting_input").length +
				inboxUnreadCount;
	const dismissableActivityCount = activities.filter((activity) => activity.finishedAt !== undefined).length;

	const onArchiveNotification = useFn((notificationId: app_convex_Id<"notifications">) => {
		app_convex
			.mutation(app_convex_api.notifications.archive_notification, { notificationId })
			.then((result) => {
				if (result._nay) {
					console.error("[AppNotifications.archiveNotification] Failed to archive notification", { result });
					toast.error(result._nay.message);
				}
			})
			.catch((error) => {
				console.error("[AppNotifications.archiveNotification] Unexpected archive error", { error, notificationId });
			});
	});

	const dismissAll = useFn(() => {
		if (dismissing) return;
		setDismissing(true);
		app_convex
			.mutation(app_convex_api.notifications.archive_all_notifications, {})
			.then(async (notificationsResult) => {
				if (notificationsResult._nay) {
					toast.error(notificationsResult._nay.message);
					return;
				}
				let cursor: string | null = null;
				do {
					const result: app_convex_FunctionReturnType<typeof app_convex_api.activities.archive_all_activities> =
						await app_convex.mutation(app_convex_api.activities.archive_all_activities, {
							membershipId,
							cursor,
							spaceId,
						});
					if (result._nay) {
						toast.error(result._nay.message);
						return;
					}
					cursor = result._yay.isDone ? null : result._yay.continueCursor;
				} while (cursor !== null);
			})
			.catch((error) => {
				console.error("[AppNotifications.dismissAll] Failed to dismiss notifications", { error });
				toast.error("Couldn't dismiss jobs and invites. Try again.");
			})
			.finally(() => setDismissing(false));
	});

	const handleOpenWorkspace = useFn(
		(args: {
			notification: app_convex_FunctionReturnType<
				typeof app_convex_api.notifications.list_current_notifications
			>[number];
			organization: app_convex_FunctionReturnType<
				typeof app_convex_api.organizations_directory.list
			>["organizations"][number];
			workspace: app_convex_FunctionReturnType<
				typeof app_convex_api.organizations_directory.list
			>["organizationIdsWorkspacesDict"][app_convex_Id<"organizations">][number];
		}) => {
			const { notification, workspace, organization } = args;

			onArchiveNotification(notification._id);
			setOpen(false);
			navigate({
				to: "/w/$organizationName/$workspaceName/chat",
				params: {
					organizationName: organization.name,
					workspaceName: workspace.name,
				},
			}).catch((error) => {
				console.error("[AppNotifications.handleOpenWorkspace] Failed to navigate to invite target", {
					error,
					notificationId: notification._id,
				});
			});
		},
	);

	const onArchiveActivity = useFn((activityId: app_convex_Id<"activities">) => {
		if (
			!activities.some(
				(activity) => activity._id === activityId && "controls" in activity && activity.controls.canDismiss,
			)
		)
			return;

		app_convex
			.mutation(app_convex_api.activities.archive_activity, { membershipId, activityId })
			.then((result) => {
				if (result._nay) {
					console.error("[AppNotifications.archiveActivity] Failed to archive activity", { result });
					toast.error(result._nay.message);
				}
			})
			.catch((error) => {
				console.error("[AppNotifications.archiveActivity] Unexpected archive error", { error, activityId });
			});
	});

	const handleClose = useFn(() => setOpen(false));

	const handleOpenFile = useFn((fileNodeId: app_convex_Id<"files_nodes">) => {
		setOpen(false);
		navigate({
			to: "/w/$organizationName/$workspaceName/files",
			params: { organizationName, workspaceName },
			search: { nodeId: fileNodeId },
		}).catch((error) => {
			console.error("[AppNotifications.handleOpenFile] Failed to navigate to activity target", {
				error,
				fileNodeId,
			});
		});
	});

	return (
		<MyPopover
			open={open}
			setOpen={(value) => {
				setOpen(value);
				if (!value) setSelectedSpaceId("mine");
			}}
		>
			<MyPopoverTrigger>
				<MyIconButton
					variant="ghost-highlightable"
					aria-label={messagesStatus === "updating" ? "Notifications, Messages Updating" : "Notifications"}
					tooltip={
						messagesStatus === "updating"
							? "Messages Updating…"
							: messagesStatus === "delayed"
								? "Counts may be delayed"
								: messagesStatus === "error"
									? "Couldn't load unread message counts. Try again."
									: messagesStatus === "unavailable"
										? "Messages unavailable"
										: "Loading Messages counts…"
					}
					data-messages-status={messagesStatus}
					className={"AppNotifications-trigger" satisfies AppNotifications_ClassNames}
				>
					<MyIconButtonIcon>
						<Bell />
					</MyIconButtonIcon>
					{badgeCount !== null && badgeCount > 0 ? (
						<span
							className={"AppNotifications-badge" satisfies AppNotifications_ClassNames}
							title="Jobs and invites plus unread Messages. Counts may be delayed."
						>
							{badgeCount}
						</span>
					) : null}
				</MyIconButton>
			</MyPopoverTrigger>
			<MyPopoverContent
				unmountOnHide
				className={"AppNotifications-popover" satisfies AppNotifications_ClassNames}
				aria-labelledby={titleId}
			>
				<header className={"AppNotifications-header" satisfies AppNotifications_ClassNames}>
					<h2 id={titleId} className={"AppNotifications-title" satisfies AppNotifications_ClassNames}>
						Notifications
					</h2>
					<MyButton
						variant="ghost"
						disabled={
							dismissing || (!notificationCount && !dismissableActivityCount && activityHistory.status === "Exhausted")
						}
						aria-busy={dismissing}
						aria-label={spaceId === undefined ? undefined : `Dismiss jobs in ${currentSpace.label} and invites`}
						onClick={dismissAll}
					>
						{spaceId === undefined ? "Dismiss jobs and invites" : "Dismiss space jobs and invites"}
					</MyButton>
				</header>

				<div
					className={cn(
						"AppNotifications-content" satisfies AppNotifications_ClassNames,
						"app-scrollable" satisfies AppClassName,
					)}
				>
					<MySelect value={currentSpace.id} setValue={(value) => setSelectedSpaceId(value as string)}>
						<MySelectTrigger disabled={dismissing}>
							<MyButton
								className={"AppNotifications-space" satisfies AppNotifications_ClassNames}
								variant="outline"
								aria-label={`Jobs in ${currentSpace.label}`}
							>
								<span>{currentSpace.label}</span>
								<MySelectOpenIndicator />
							</MyButton>
						</MySelectTrigger>
						<MySelectPopover unmountOnHide>
							<MySelectPopoverContent>
								{spaceOptions.map((item) => (
									<MySelectItem key={item.id} value={item.id}>
										{item.label}
										{item.id === currentSpace.id ? <MySelectItemIndicator /> : null}
									</MySelectItem>
								))}
							</MySelectPopoverContent>
						</MySelectPopover>
					</MySelect>
					{currentSpace.id !== selectedSpaceId && (
						<p className={"AppNotifications-notice" satisfies AppNotifications_ClassNames} role="status">
							That space is unavailable. Showing My jobs.
						</p>
					)}
					{spaces.status === "CanLoadMore" && (
						<MyButton variant="ghost" onClick={() => spaces.loadMore(20)}>
							More spaces
						</MyButton>
					)}
					{/* Show only problems here. The normal "counts may be delayed" state stays in the bell tooltip. */}
					{messagesStatus === "error" ? (
						<div role="alert" className={"AppNotifications-alert" satisfies AppNotifications_ClassNames}>
							<p>Couldn't load unread message counts. Try again.</p>
							<MyButton variant="secondary" onClick={retrySummary}>
								Retry
							</MyButton>
						</div>
					) : null}
					{inbox instanceof Error ? (
						<div role="alert" className={"AppNotifications-alert" satisfies AppNotifications_ClassNames}>
							<p>Couldn't load your message activity. Try again.</p>
						</div>
					) : null}
					{loadedMembershipId !== membershipId || notifications === undefined || organizationList === undefined ? (
						<AppNotificationsSkeleton />
					) : (
						<>
							{readyInboxEntries.length > 0 ? (
								<AppNotificationsMessages
									entries={readyInboxEntries}
									unreadCount={inboxUnreadCount}
									onOpen={handleClose}
								/>
							) : null}
							<AppNotificationsList
								notifications={notifications}
								activities={activities}
								organizationList={organizationList}
								actorAnagraphicQueryResults={actorAnagraphicQueryResults}
								onArchiveNotification={onArchiveNotification}
								onOpenWorkspace={handleOpenWorkspace}
								onOpenFile={handleOpenFile}
								onArchiveActivity={onArchiveActivity}
							/>
						</>
					)}
					{activeActivities.status === "CanLoadMore" || activeActivities.status === "LoadingMore" ? (
						<MyButton
							variant="ghost"
							disabled={activeActivities.status === "LoadingMore"}
							onClick={() => activeActivities.loadMore(50)}
						>
							{activeActivities.status === "LoadingMore" ? "Loading active jobs…" : "Load more active jobs"}
						</MyButton>
					) : null}
					{activityHistory.status === "CanLoadMore" || activityHistory.status === "LoadingMore" ? (
						<MyButton
							variant="ghost"
							disabled={activityHistory.status === "LoadingMore"}
							onClick={() => activityHistory.loadMore(50)}
						>
							{activityHistory.status === "LoadingMore" ? "Loading history…" : "Load more history"}
						</MyButton>
					) : null}
				</div>
			</MyPopoverContent>
		</MyPopover>
	);
});
// #endregion root
