import "./files-space-icon.css";
import { Folder, UserRound } from "lucide-react";
import { memo } from "react";
import { cn } from "@/lib/utils.ts";
import { MyIcon, type MyIcon_Props } from "../my-icon.tsx";

type FilesSpaceIcon_ClassNames = "FilesSpaceIcon" | "FilesSpaceIcon-person";

type FilesSpaceIcon_Props = Omit<MyIcon_Props, "innerHtml" | "children">;

/**
 * The icon of a private space: a folder with a person in it.
 *
 * Do not use a lock for a space. A lock reads as "you are shut out", so it marks only an item the user
 * cannot open.
 *
 * Lucide has no such folder icon, so this one is made from `Folder` and `UserRound`, not drawn by
 * hand. Both use `currentColor`, so the icon keeps the contrast of the text around it.
 */
export const FilesSpaceIcon = memo(function FilesSpaceIcon(props: FilesSpaceIcon_Props) {
	const { ref, id, className, ...rest } = props;

	return (
		<MyIcon
			ref={ref}
			id={id}
			className={cn("FilesSpaceIcon" satisfies FilesSpaceIcon_ClassNames, className)}
			aria-hidden="true"
			{...rest}
		>
			<Folder />
			<UserRound className={"FilesSpaceIcon-person" satisfies FilesSpaceIcon_ClassNames} />
		</MyIcon>
	);
});
