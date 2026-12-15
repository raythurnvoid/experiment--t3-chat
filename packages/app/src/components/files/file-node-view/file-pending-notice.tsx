import "./file-pending-notice.css";

import { memo, useState } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { MyButton } from "@/components/my-button.tsx";
import { AppActivitiesProvider } from "@/lib/app-activities-context.tsx";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { format_datetime } from "@/lib/date.ts";
import type { FunctionReturnType } from "convex/server";

type FilePendingNotice_PendingView = NonNullable<
	FunctionReturnType<typeof app_convex_api.files_pending_target.get_file_pending_target>
>;

type FileRestoreFolder_ClassNames = "FileRestoreFolder";
type FileRestoreFolder_Props = { folderId: app_convex_Id<"files_nodes"> };

export const FileRestoreFolder = memo(function FileRestoreFolder(props: FileRestoreFolder_Props) {
	const { folderId } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const { openArchiveRun } = AppActivitiesProvider.useContext();
	const convex = useConvex();
	const [busy, setBusy] = useState(false);

	const handleRestore = (targetId: app_convex_Id<"files_nodes">) => {
		setBusy(true);
		convex
			.mutation(app_convex_api.files_nodes.unarchive_nodes, { membershipId, nodeIds: [targetId] })
			.then((result) => {
				if (result._nay) {
					// The folder above is in Trash too. Offer it next, like the sidebar does.
					if (result._nay.name === "parent_in_trash" && result._nay.data?.folderId) {
						const parentFolderId = result._nay.data.folderId;
						toast.error(result._nay.message, {
							action: { label: "Restore folder", onClick: () => handleRestore(parentFolderId) },
						});
						return;
					}
					toast.error(result._nay.message);
					return;
				}
				if (result._yay) {
					const { runId } = result._yay;
					toast.info("Restoring in the background. See Activity.", {
						action: { label: "View", onClick: () => openArchiveRun(runId) },
					});
				}
			})
			.catch((error) => {
				console.error("[FileRestoreFolder.handleRestore] Failed to restore folder", { error, targetId });
				toast.error("Failed to restore. Try again.");
			})
			.finally(() => setBusy(false));
	};

	return (
		<div className={"FileRestoreFolder" satisfies FileRestoreFolder_ClassNames}>
			<p role="status">This folder is in Trash. Restore it first.</p>
			<MyButton variant="outline" disabled={busy} onClick={() => handleRestore(folderId)}>
				Restore folder
			</MyButton>
		</div>
	);
});

type FilePendingNotice_ClassNames = "FilePendingNotice";

type FilePendingNotice_CustomAttributes = {
	"data-recovery": "archived-parent";
	"data-copy-destination": true;
};

type FilePendingNotice_Props = {
	recovery?: FilePendingNotice_PendingView["recovery"];
	copyDestination?: FilePendingNotice_PendingView["copyDestination"];
};

export const FilePendingNotice = memo(function FilePendingNotice(props: FilePendingNotice_Props) {
	const { recovery, copyDestination } = props;
	const { organizationName, workspaceName } = AppTenantProvider.useContext();
	if (!recovery && !copyDestination) return null;
	return (
		<div
			className={"FilePendingNotice" satisfies FilePendingNotice_ClassNames}
			{...({
				"data-recovery": recovery ? "archived-parent" : undefined,
				"data-copy-destination": copyDestination ? true : undefined,
			} satisfies Partial<FilePendingNotice_CustomAttributes>)}
		>
			{copyDestination && (
				<>
					<p>
						Destination: {organizationName}/{workspaceName} · {copyDestination.folderPath}
					</p>
					<p>
						{copyDestination.replacement
							? "This replaces content and keeps the destination file's sharing rules."
							: "New copies use this folder's sharing rules. Source sharing is not copied."}
					</p>
					<p>
						{copyDestination.personal
							? "Saved copies here are private to you."
							: "The destination organization owner can read saved copies."}
					</p>
				</>
			)}
			{recovery && (
				<>
					<FileRestoreFolder folderId={recovery.savedParentId} />
					<p>You can copy or download your draft. Unsaved draft expires {format_datetime(recovery.expiresAt)}.</p>
				</>
			)}
		</div>
	);
});
