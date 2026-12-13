import "./channels-search.css";
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import { CatchBoundary, type ErrorComponentProps } from "@tanstack/react-router";
import { usePaginatedQuery, useQuery } from "convex/react";
import { z } from "zod";
import { MyButton } from "@/components/my-button.tsx";
import { MyPopover, MyPopoverContent, MyPopoverTrigger } from "@/components/my-popover.tsx";
import {
	MyInput,
	MyInputArea,
	MyInputBackground,
	MyInputBox,
	MyInputControl,
	MyInputLabel,
	MyInputHelperText,
} from "@/components/my-input.tsx";
import {
	MySelect,
	MySelectLabel,
	MySelectTrigger,
	MySelectPopover,
	MySelectPopoverScrollableArea,
	MySelectPopoverContent,
	MySelectItem,
	MySelectItemContent,
	MySelectItemContentPrimary,
	MySelectItemIndicator,
	MySelectOpenIndicator,
} from "@/components/my-select.tsx";
import {
	MySearchSelect,
	MySearchSelectItem,
	MySearchSelectLabel,
	MySearchSelectList,
	MySearchSelectPopover,
	MySearchSelectPopoverContent,
	MySearchSelectPopoverScrollableArea,
	MySearchSelectSearch,
	MySearchSelectTrigger,
} from "@/components/my-search-select.tsx";
import { MyAvatar, MyAvatarFallback, MyAvatarImage } from "@/components/my-avatar.tsx";
import { AppAuthProvider } from "@/components/app-auth.tsx";
import { AppChannelsProvider } from "@/lib/app-channels-context.tsx";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { useFn } from "@/hooks/utils-hooks.ts";
import { cn, compute_fallback_user_name } from "@/lib/utils.ts";
import type { AppClassName } from "@/lib/dom-utils.ts";
import { channels_search_query_schema } from "../../../shared/channels.ts";
import { ChannelsFeedMessage } from "./channels-feed.tsx";
import { useChannelsDirectName, useChannelsProfiles } from "./channels-people.ts";
import { ChannelsPickerError } from "./channels-picker.tsx";
import { useChannelsNamedPages } from "./channels-picker-hooks.ts";

export type ChannelsSearchFilters = {
	q?: string;
	channel?: string;
	from?: string;
	attachments?: "true" | "false";
	since?: string;
	until?: string;
};
type ChannelsSearchView_ClassNames =
	| "ChannelsSearchView"
	| "ChannelsSearchView-form"
	| "ChannelsSearchView-filters"
	| "ChannelsSearchView-field"
	| "ChannelsSearchView-value"
	| "ChannelsSearchView-person-status"
	| "ChannelsSearchView-results";

/**
 * People per page in the Person filter. "Show more people" reads the next page.
 */
const PEOPLE_PAGE_SIZE = 20;

const SearchFilter = memo(function SearchFilter(props: {
	label: string;
	value: string;
	options: { value: string; label: ReactNode }[];
	onChange: (value: string) => void;
}) {
	const { label, value, options, onChange } = props;
	return (
		<div className={"ChannelsSearchView-field" satisfies ChannelsSearchView_ClassNames}>
			<MySelect value={value} setValue={(value) => onChange(value as string)}>
				<MySelectLabel>{label}</MySelectLabel>
				<MySelectTrigger>
					<MyButton type="button" variant="outline">
						<span className={"ChannelsSearchView-value" satisfies ChannelsSearchView_ClassNames}>
							{options.find((option) => option.value === value)?.label ?? "Unavailable"}
						</span>
						<MySelectOpenIndicator />
					</MyButton>
				</MySelectTrigger>
				<MySelectPopover unmountOnHide sameWidth>
					<MySelectPopoverScrollableArea>
						<MySelectPopoverContent>
							{options.map((option) => (
								<MySelectItem key={option.value} value={option.value}>
									<MySelectItemContent>
										<MySelectItemContentPrimary>{option.label}</MySelectItemContentPrimary>
									</MySelectItemContent>
									<MySelectItemIndicator />
								</MySelectItem>
							))}
						</MySelectPopoverContent>
					</MySelectPopoverScrollableArea>
				</MySelectPopover>
			</MySelect>
		</div>
	);
});

/**
 * The people of the Person filter. It mounts only while the list is open, so the server search runs
 * only then, one page at a time.
 */
const SearchPersonOptions = memo(function SearchPersonOptions() {
	const { membershipId } = AppTenantProvider.useContext();
	const [text, setText] = useState("");
	const people = usePaginatedQuery(
		app_convex_api.organizations_member_names.search_workspace_members,
		{ membershipId, text },
		{ initialNumItems: PEOPLE_PAGE_SIZE },
	);
	return (
		<>
			<MySearchSelectSearch
				aria-label="Find person"
				placeholder="Person name…"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			<MySearchSelectList>
				<MySearchSelectItem value="">Anyone</MySearchSelectItem>
				{people.results.map((person) => {
					const name = person.displayName || "Unknown";
					return (
						<MySearchSelectItem key={person.userId} value={person.userId}>
							<MyAvatar size="28px">
								<MyAvatarImage src={person.avatarUrl ?? undefined} alt="" fallbackDelay={false} />
								<MyAvatarFallback>{compute_fallback_user_name(name)}</MyAvatarFallback>
							</MyAvatar>
							<span>{name}</span>
						</MySearchSelectItem>
					);
				})}
				{(people.status === "CanLoadMore" || people.status === "LoadingMore") && (
					<MySearchSelectItem
						value="show-more-people"
						disabled={people.status === "LoadingMore"}
						hideOnClick={false}
						setValueOnClick={false}
						onClick={() => people.loadMore(PEOPLE_PAGE_SIZE)}
					>
						{people.status === "LoadingMore" ? "Loading…" : "Show more people"}
					</MySearchSelectItem>
				)}
			</MySearchSelectList>
			{people.status === "LoadingFirstPage" ? (
				<p className={"ChannelsSearchView-person-status" satisfies ChannelsSearchView_ClassNames}>Searching…</p>
			) : people.results.length === 0 ? (
				<p className={"ChannelsSearchView-person-status" satisfies ChannelsSearchView_ClassNames}>No matches</p>
			) : null}
		</>
	);
});

const SearchPersonName = memo(function SearchPersonName(props: { userId: string }) {
	const { userId } = props;
	const profile = useChannelsProfiles([userId as app_convex_Id<"users">])[0];
	return profile === undefined ? "…" : (profile?.name ?? "Unavailable");
});

const SearchPersonFilter = memo(function SearchPersonFilter(props: {
	value: string;
	onChange: (value: string) => void;
}) {
	const { value, onChange } = props;
	return (
		<div className={"ChannelsSearchView-field" satisfies ChannelsSearchView_ClassNames}>
			<MySearchSelect value={value} setValue={(value) => onChange(value as string)}>
				<MySearchSelectLabel>Person</MySearchSelectLabel>
				<MySearchSelectTrigger>
					<MyButton type="button" variant="outline">
						<span className={"ChannelsSearchView-value" satisfies ChannelsSearchView_ClassNames}>
							{value ? <SearchPersonName userId={value} /> : "Anyone"}
						</span>
						<MySelectOpenIndicator />
					</MyButton>
				</MySearchSelectTrigger>
				<MySearchSelectPopover unmountOnHide sameWidth>
					<MySearchSelectPopoverScrollableArea>
						<MySearchSelectPopoverContent>
							<SearchPersonOptions />
						</MySearchSelectPopoverContent>
					</MySearchSelectPopoverScrollableArea>
				</MySearchSelectPopover>
			</MySearchSelect>
		</div>
	);
});

const SearchChannelName = memo(function SearchChannelName(props: { channelId: app_convex_Id<"channels"> }) {
	const { channelId } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const { userId } = AppAuthProvider.useAuthenticated();
	const channel = useQuery(app_convex_api.channels.get_channel, { membershipId, channelId });
	const directName = useChannelsDirectName(
		channel?.channel.kind === "direct" ? channel.channel.participantUserIds.filter((id) => id !== userId) : [],
	);
	if (channel === undefined) return "Loading channel…";
	if (channel === null) return "Unavailable";
	return channel.channel.kind === "direct"
		? directName
		: channel.channel.kind === "file"
			? channel.file!.path
			: `#${channel.channel.name}`;
});

const SearchChannelNamedOptions = memo(function SearchChannelNamedOptions(props: {
	accessScopeKey: string;
	prefix: string;
	archived: boolean;
}) {
	const pages = useChannelsNamedPages(props);
	const [refusal, setRefusal] = useState<string | null>(null);
	return (
		<MySearchSelectList aria-busy={pages.loading}>
			{!pages.noRowsYet && (
				<MySearchSelectItem value="" disabled={pages.loading}>
					All readable channels
				</MySearchSelectItem>
			)}
			{pages.groups.map((group) => (
				<div key={group.name}>
					<h3>{group.name}</h3>
					{pages.noRowsYet ? (
						<p data-loading="true">Loading…</p>
					) : (
						<>
							{group.rows.map((row) => (
								<MySearchSelectItem
									key={row.memberId}
									value={row.state === "readable" ? row.channel._id : row.memberId}
									disabled={pages.loading}
									hideOnClick={row.state === "readable"}
									setValueOnClick={row.state === "readable"}
									onClick={() => {
										if (row.state !== "readable")
											setRefusal(
												row.state === "locked" ? "Permission denied" : "Couldn't select this channel. Try again.",
											);
									}}
								>
									{row.state === "readable" && (row.channel.kind === "public" || row.channel.kind === "private")
										? `#${row.channel.name}`
										: row.state === "locked"
											? "No access"
											: "Unavailable"}
									{row.state === "readable" &&
										(row.channel.kind === "public" || row.channel.kind === "private") &&
										row.channel.archived &&
										" · Archived"}
								</MySearchSelectItem>
							))}
							{!group.rows.length && <p>No matches</p>}
							{(group.status === "CanLoadMore" || group.status === "LoadingMore") && (
								<MySearchSelectItem
									value={`more:${group.name}`}
									aria-disabled={pages.loading || group.status === "LoadingMore"}
									hideOnClick={false}
									setValueOnClick={false}
									onClick={() => {
										if (!pages.loading && group.status === "CanLoadMore") group.loadMore(50);
									}}
								>
									{group.status === "LoadingMore" ? "Loading…" : `Show more ${group.name.toLowerCase()}`}
								</MySearchSelectItem>
							)}
						</>
					)}
				</div>
			))}
			{refusal && <p role="status">{refusal}</p>}
		</MySearchSelectList>
	);
});

const SearchChannelKindOptions = memo(function SearchChannelKindOptions(props: {
	accessScopeKey: string;
	kind: "direct" | "file";
}) {
	const { membershipId } = AppTenantProvider.useContext();
	const [refusal, setRefusal] = useState<string | null>(null);
	const channels = usePaginatedQuery(
		app_convex_api.channels.list_my_channel_kind,
		{ membershipId, ...props },
		{ initialNumItems: 50 },
	);
	return (
		<div>
			{channels.status === "LoadingFirstPage" ? (
				<p data-loading="true">Loading…</p>
			) : (
				<>
					<MySearchSelectItem value="">All readable channels</MySearchSelectItem>
					{channels.results.map((row) => (
						<MySearchSelectItem
							key={row.memberId}
							value={row.state === "readable" ? row.channel._id : row.memberId}
							hideOnClick={row.state === "readable"}
							setValueOnClick={row.state === "readable"}
							onClick={() => {
								if (row.state !== "readable")
									setRefusal(
										row.state === "locked" ? "Permission denied" : "Couldn't select this conversation. Try again.",
									);
							}}
						>
							{row.state === "readable" ? (
								<SearchChannelName channelId={row.channel._id} />
							) : row.state === "locked" ? (
								"No access"
							) : (
								"Unavailable"
							)}
						</MySearchSelectItem>
					))}
					{channels.results.length === 0 && <p>No matches</p>}
					{(channels.status === "CanLoadMore" || channels.status === "LoadingMore") && (
						<MySearchSelectItem
							value="more:kind"
							aria-disabled={channels.status === "LoadingMore"}
							hideOnClick={false}
							setValueOnClick={false}
							onClick={() => {
								if (channels.status === "CanLoadMore") channels.loadMore(50);
							}}
						>
							{channels.status === "LoadingMore" ? "Loading…" : "Show more"}
						</MySearchSelectItem>
					)}
				</>
			)}
			{refusal && <p role="status">{refusal}</p>}
		</div>
	);
});

const SearchChannelOptions = memo(function SearchChannelOptions() {
	const { membershipId } = AppTenantProvider.useContext();
	const { accessScopeKey, status } = AppChannelsProvider.useContext();
	const [kind, setKind] = useState<"named" | "direct" | "file">("named");
	const [prefix, setPrefix] = useState("");
	const [archived, setArchived] = useState(false);
	return (
		<>
			<div>
				{(
					[
						["named", "Channels"],
						["direct", "Direct messages"],
						["file", "Files"],
					] as const
				).map(([value, label]) => (
					<MyButton key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>
						{label}
					</MyButton>
				))}
			</div>
			{kind === "named" && (
				<>
					<MySearchSelectSearch
						aria-label="Find channel"
						placeholder="Channel name…"
						value={prefix}
						onChange={(event) => setPrefix(event.target.value)}
					/>
					<MyButton aria-pressed={archived} onClick={() => setArchived(!archived)}>
						{archived ? "Show active channels" : "Show archived channels"}
					</MyButton>
				</>
			)}
			{accessScopeKey === null ? (
				<p>
					{status === "error"
						? "Couldn't load channels. Try again."
						: status === "unavailable"
							? "Channels unavailable"
							: "Loading…"}
				</p>
			) : (
				<CatchBoundary
					getResetKey={() => `${membershipId}:${accessScopeKey}:${kind}`}
					errorComponent={ChannelsPickerError}
				>
					{kind === "named" ? (
						<SearchChannelNamedOptions
							key={`${membershipId}:${accessScopeKey}:named`}
							accessScopeKey={accessScopeKey}
							prefix={prefix}
							archived={archived}
						/>
					) : (
						<SearchChannelKindOptions
							key={`${membershipId}:${accessScopeKey}:${kind}`}
							accessScopeKey={accessScopeKey}
							kind={kind}
						/>
					)}
				</CatchBoundary>
			)}
		</>
	);
});

const SearchChannelFilter = memo(function SearchChannelFilter(props: {
	value: string;
	onChange: (value: string) => void;
}) {
	return (
		<div className={"ChannelsSearchView-field" satisfies ChannelsSearchView_ClassNames}>
			<MySearchSelect value={props.value} setValue={(value) => props.onChange(value as string)}>
				<MySearchSelectLabel>Channel</MySearchSelectLabel>
				<MySearchSelectTrigger>
					<MyButton type="button" variant="outline">
						<span className={"ChannelsSearchView-value" satisfies ChannelsSearchView_ClassNames}>
							{props.value ? (
								<SearchChannelName channelId={props.value as app_convex_Id<"channels">} />
							) : (
								"All readable channels"
							)}
						</span>
						<MySelectOpenIndicator />
					</MyButton>
				</MySearchSelectTrigger>
				<MySearchSelectPopover unmountOnHide sameWidth>
					<MySearchSelectPopoverScrollableArea>
						<MySearchSelectPopoverContent>
							<SearchChannelOptions />
						</MySearchSelectPopoverContent>
					</MySearchSelectPopoverScrollableArea>
				</MySearchSelectPopover>
			</MySearchSelect>
		</div>
	);
});

export const ChannelsSearchView = memo(function ChannelsSearchView(props: {
	filters: ChannelsSearchFilters;
	onSearch: (filters: ChannelsSearchFilters) => void;
}) {
	const { filters, onSearch } = props;
	const [draft, setDraft] = useState({
		q: filters.q ?? "",
		channel: filters.channel ?? "",
		from: filters.from ?? "",
		attachments: filters.attachments ?? "",
		since: filters.since ?? "",
		until: filters.until ?? "",
	});
	const [showErrors, setShowErrors] = useState(false);
	const [filtersOpen, setFiltersOpen] = useState(false);
	const query = channels_search_query_schema.safeParse(draft.q);
	const validationMessage = query.success ? undefined : query.error.issues[0]!.message;
	const dateValidationMessage =
		(draft.since && !z.iso.date().safeParse(draft.since).success) ||
		(draft.until && !z.iso.date().safeParse(draft.until).success)
			? "Choose valid dates"
			: draft.since && draft.until && draft.since >= draft.until
				? "Since must be before Until"
				: undefined;
	const submit = useFn<NonNullable<ComponentProps<"form">["onSubmit"]>>((event) => {
		event.preventDefault();
		setShowErrors(true);
		if (!event.currentTarget.checkValidity() || !query.success || dateValidationMessage) return;
		onSearch({
			q: query.data,
			channel: draft.channel || undefined,
			from: draft.from || undefined,
			attachments: draft.attachments === "true" || draft.attachments === "false" ? draft.attachments : undefined,
			since: draft.since || undefined,
			until: draft.until || undefined,
		});
	});
	const resetKey = useFn(() => JSON.stringify(filters));
	const catchError = useFn((error: unknown) =>
		console.error("[ChannelsSearchView] Failed to search messages", { error }),
	);
	return (
		<section
			className={cn(
				"ChannelsSearchView" satisfies ChannelsSearchView_ClassNames,
				"app-scrollable" satisfies AppClassName,
			)}
			aria-label="Search messages"
		>
			<form noValidate className={"ChannelsSearchView-form" satisfies ChannelsSearchView_ClassNames} onSubmit={submit}>
				<MyInput layout="stacked" displayValidationMessage={showErrors ? validationMessage : undefined}>
					<MyInputLabel>Search words</MyInputLabel>
					<MyInputBackground />
					<MyInputArea>
						<MyInputControl
							type="search"
							required
							maxLength={512}
							value={draft.q}
							validationMessage={validationMessage}
							onChange={(event) => setDraft({ ...draft, q: event.target.value })}
						/>
					</MyInputArea>
					<MyInputBox />
					<MyInputHelperText>
						{showErrors ? validationMessage : "Search message text with 1–16 words"}
					</MyInputHelperText>
				</MyInput>
				<div className="ChannelsSearchView-actions">
					<MyButton type="submit">Search</MyButton>
					<MyPopover open={filtersOpen} setOpen={setFiltersOpen}>
						<MyPopoverTrigger>
							<MyButton aria-expanded={filtersOpen}>Filters</MyButton>
						</MyPopoverTrigger>
						<MyPopoverContent
							aria-label="Search filters"
							className={"ChannelsSearchView-filters" satisfies ChannelsSearchView_ClassNames}
						>
							<SearchChannelFilter value={draft.channel} onChange={(channel) => setDraft({ ...draft, channel })} />
							<SearchPersonFilter value={draft.from} onChange={(from) => setDraft({ ...draft, from })} />
							<SearchFilter
								label="Attachments"
								value={draft.attachments}
								options={[
									{ value: "", label: "Any" },
									{ value: "true", label: "With attachments" },
									{ value: "false", label: "Without attachments" },
								]}
								onChange={(attachments) => setDraft({ ...draft, attachments })}
							/>
							<MyInput layout="stacked">
								<MyInputLabel>Since (UTC)</MyInputLabel>
								<MyInputBackground />
								<MyInputArea>
									<MyInputControl
										type="date"
										value={draft.since}
										onChange={(event) => setDraft({ ...draft, since: event.target.value })}
									/>
								</MyInputArea>
								<MyInputBox />
							</MyInput>
							<MyInput layout="stacked" displayValidationMessage={showErrors ? dateValidationMessage : undefined}>
								<MyInputLabel>Until (UTC, exclusive)</MyInputLabel>
								<MyInputBackground />
								<MyInputArea>
									<MyInputControl
										type="date"
										value={draft.until}
										validationMessage={dateValidationMessage}
										onChange={(event) => setDraft({ ...draft, until: event.target.value })}
									/>
								</MyInputArea>
								<MyInputBox />
							</MyInput>
							<MyButton onClick={() => setFiltersOpen(false)}>Done</MyButton>
						</MyPopoverContent>
					</MyPopover>
				</div>
				{showErrors && dateValidationMessage && <p role="alert">{dateValidationMessage}</p>}
				<div className="ChannelsSearchView-chips">
					{(["channel", "from", "attachments", "since", "until"] as const)
						.filter((key) => filters[key])
						.map((key) => (
							<MyButton
								key={key}
								aria-label={`Remove ${key} filter`}
								onClick={() => {
									setDraft({ ...draft, [key]: "" });
									onSearch({ ...filters, [key]: undefined });
								}}
							>
								{key === "channel" ? (
									<SearchChannelName channelId={filters.channel as app_convex_Id<"channels">} />
								) : key === "from" ? (
									<>
										From <SearchPersonName userId={filters.from ?? ""} />
									</>
								) : key === "attachments" ? (
									filters.attachments === "true" ? (
										"With attachments"
									) : (
										"Without attachments"
									)
								) : (
									`${key === "since" ? "Since" : "Until"} ${filters[key]}`
								)}{" "}
								×
							</MyButton>
						))}
				</div>
			</form>
			<CatchBoundary getResetKey={resetKey} onCatch={catchError} errorComponent={SearchError}>
				<SearchResults key={JSON.stringify(filters)} filters={filters} />
			</CatchBoundary>
		</section>
	);
});

const SearchError = memo(function SearchError(props: ErrorComponentProps) {
	return (
		<div role="alert">
			<p>Couldn't search messages. Try again.</p>
			<MyButton onClick={props.reset}>Retry</MyButton>
		</div>
	);
});

const SearchResults = memo(function SearchResults(props: { filters: ChannelsSearchFilters }) {
	const { filters } = props;
	const { membershipId } = AppTenantProvider.useContext();
	const parsed = channels_search_query_schema.safeParse(filters.q ?? "");
	const validDates =
		(!filters.since || z.iso.date().safeParse(filters.since).success) &&
		(!filters.until || z.iso.date().safeParse(filters.until).success) &&
		(!filters.since || !filters.until || filters.since < filters.until);
	const results = usePaginatedQuery(
		app_convex_api.channels_messages.search_messages,
		parsed.success && validDates
			? {
					membershipId,
					query: parsed.data,
					channelId: filters.channel,
					authorUserId: filters.from,
					hasAttachments: filters.attachments === undefined ? undefined : filters.attachments === "true",
					since: filters.since ? Date.parse(filters.since) : undefined,
					until: filters.until ? Date.parse(filters.until) : undefined,
				}
			: "skip",
		{ initialNumItems: 50 },
	);
	if (!filters.q) return <p>Enter words to search message text</p>;
	if (!parsed.success || !validDates) return <p role="alert">Check your search words and dates</p>;
	return (
		<div
			className={"ChannelsSearchView-results" satisfies ChannelsSearchView_ClassNames}
			role="region"
			aria-label="Search results"
		>
			{results.results.map((row) => (
				<ChannelsFeedMessage key={row.message._id} row={row} />
			))}
			{results.status === "LoadingFirstPage" ? (
				<p>Searching…</p>
			) : results.results.length === 0 ? (
				<p>No readable matches in this page</p>
			) : null}
			{results.status === "CanLoadMore" && <MyButton onClick={() => results.loadMore(50)}>Load more results</MyButton>}
			{results.status === "LoadingMore" && <p>Loading more results…</p>}
		</div>
	);
});
