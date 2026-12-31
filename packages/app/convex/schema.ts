import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { doc } from "convex-helpers/validators";
import { vWorkId } from "@convex-dev/workpool";
import type { ai_chat_UiMessage } from "../src/lib/ai-chat.ts";
import { ai_chat_MODE_IDS, ai_chat_MODEL_IDS } from "../shared/ai-chat-ids.ts";
import {
	organizations_GLOBAL_ORGANIZATION_ID,
	organizations_GLOBAL_GITHUB_WORKSPACE_ID,
	organizations_GLOBAL_PLUGINS_WORKSPACE_ID,
} from "../shared/organizations.ts";
import { users_SYSTEM_AUTHOR } from "../shared/users.ts";
import { plugins_CAPABILITIES } from "../shared/plugins-capabilities.ts";

const plugins_capability_validator = v.union(...plugins_CAPABILITIES.map((capability) => v.literal(capability)));

/**
 * The full list of permissions. Users build roles out of these, but can never add a new one.
 **/
const access_control_permission_validator = v.union(
	v.literal("organization.update"),
	v.literal("organization.members.manage"),
	v.literal("organization.roles.manage"),
	v.literal("organization.billing.manage"),
	v.literal("organization.integrations_policy.manage"),
	v.literal("workspace.create"),
	v.literal("workspace.update"),
	v.literal("workspace.delete"),
	v.literal("workspace.members.manage"),
	v.literal("content.read"),
	v.literal("content.write"),
	v.literal("content.permissions.manage"),
	v.literal("workspace.channels.manage"),
	v.literal("workspace.service_accounts.manage"),
	v.literal("workspace.browser.use"),
	v.literal("workspace.mcp.use"),
);

const access_control_grant_permission_validator = v.union(
	access_control_permission_validator,
	v.literal("workspace.plugins.manage"),
	v.literal("plugin.run_as"),
);

const plugins_management_access_validator = v.union(v.literal("owner"), v.literal("selected"), v.literal("workspace"));

/**
 * A role you can give to someone: the name of a system role, or the id of a custom role.
 *
 * Owner cannot be given this way. The only source of ownership is `organizations.ownerUserId`, so
 * an owner has no role assignment doc.
 */
const access_control_role_ref_validator = v.union(
	v.literal("admin"),
	v.literal("member"),
	v.literal("viewer"),
	v.id("access_control_roles"),
);

/**
 * The run generation a write belongs to. Stop raises the run's generation, so every door that
 * checks this refuses the old generation inside the write's own transaction.
 */
export const ai_chat_run_fence_validator = v.object({
	runId: v.id("ai_chat_runs"),
	generation: v.number(),
});

export const ai_chat_workspaces_source_validator = v.object({
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	userId: v.id("users"),
	threadId: v.id("ai_chat_threads"),
	membershipId: v.id("organizations_workspaces_users"),
	membershipLifetime: v.number(),
	/**
	 * Set on the source of a tool call in a run. Missing for work that no run owns, such as a
	 * background job or a human read.
	 */
	run: v.optional(v.union(ai_chat_run_fence_validator, v.null())),
});

/**
 * The browser policy as it was when the user sent the message. Every agent browser door checks it.
 */
export const browser_intent_validator = v.object({
	policyRevision: v.number(),
});

export const ai_chat_browser_source_validator = v.object({
	...ai_chat_workspaces_source_validator.fields,
	sourceMessageId: v.id("ai_chat_threads_messages_aisdk_5"),
});

export const ai_chat_browser_resource_validator = v.union(
	v.object({
		provider: v.literal("cloud"),
		mode: v.union(v.literal("file"), v.literal("web")),
		sessionId: v.id("files_browser_sessions"),
		controlGen: v.number(),
		loadGen: v.number(),
		navGen: v.number(),
		tabId: v.union(v.string(), v.null()),
		tabGen: v.union(v.number(), v.null()),
	}),
	v.object({
		provider: v.literal("playwriter"),
		connectionId: v.id("playwriter_connections"),
		connectionGeneration: v.number(),
		targetRevision: v.number(),
		controlRevision: v.number(),
		navRevision: v.number(),
		confirmedTargetHandle: v.string(),
	}),
);

export const ai_chat_browser_result_validator = v.object({
	status: v.union(
		v.literal("succeeded"),
		v.literal("errored"),
		v.literal("cancelled"),
		v.literal("unknown"),
		v.literal("not_started"),
	),
	reason: v.union(v.string(), v.null()),
});

const playwriter_command_identity_validator = v.object({
	generation: v.number(),
	commandId: v.string(),
	operationHash: v.string(),
	source: v.object({ chatId: v.string(), sourceMessageId: v.string(), toolCallId: v.string() }),
	deadline: v.number(),
	receiptResolutionDeadline: v.number(),
	invocationId: v.id("ai_chat_browser_invocations"),
});

/**
 * Which MCP server a doc is about: a server a plugin declares, or a server a member added. Every doc
 * that names an MCP server keeps it in one `target` field, and indexes use its nested paths.
 */
export const plugins_mcp_target_validator = v.union(
	v.object({
		kind: v.literal("plugin"),
		installationId: v.id("plugins_workspace_installations"),
		/** The manifest server id. */
		serverId: v.string(),
	}),
	v.object({
		kind: v.literal("custom"),
		customServerId: v.id("mcp_custom_servers"),
	}),
);

/**
 * A value encrypted with `MCP_SECRETS_ENCRYPTION_KEY`. The doc that holds it names the additional
 * data, so a value copied to another doc fails to decrypt.
 */
const plugins_mcp_encrypted_value_validator = v.object({
	ciphertext: v.bytes(),
	nonce: v.bytes(),
	keyId: v.literal("v1"),
});

const plugins_mcp_oauth_client_kind_validator = v.union(v.literal("cimd"), v.literal("dcr"));

const plugins_mcp_oauth_token_endpoint_auth_method_validator = v.union(
	v.literal("none"),
	v.literal("client_secret_basic"),
	v.literal("client_secret_post"),
);

const organizations_integration_policy_mode_validator = v.union(v.literal("allow_all"), v.literal("allowlist"));

/**
 * A tool result too large to keep inline points at its stored full text. `ai_chat_tool_output_ref_schema`
 * in `shared/ai-chat-files.ts` is the Zod twin. The ref grants nothing: reads check an owner doc.
 */
const ai_chat_tool_output_ref_validator = v.object({
	outputId: v.id("ai_chat_output_objects"),
	/**
	 * Where Bash reads the full text: `/tool-output/<outputId>.txt`.
	 */
	path: v.string(),
	storedBytes: v.number(),
	/**
	 * The bytes the producer returned, before the cuts named in `cutBy`.
	 */
	sourceBytes: v.number(),
	/**
	 * Cuts that ran before the store saw the text. Those bytes are not in the stored text.
	 */
	cutBy: v.array(v.union(v.literal("mcp_binary_omitted"), v.literal("mcp_structured_dropped"))),
});

export const ai_chat_bash_result_validator = v.object({
	title: v.string(),
	output: v.string(),
	stdout: v.string(),
	stderr: v.string(),
	metadata: v.object({
		command: v.string(),
		/**
		 * The originating call's read-only recovery handle.
		 */
		toolCallId: v.optional(v.string()),
		cwd: v.string(),
		nextCwd: v.string(),
		exitCode: v.number(),
		stdoutTruncated: v.boolean(),
		stderrTruncated: v.boolean(),
		stdoutLength: v.number(),
		stderrLength: v.number(),
		pathIndexTruncated: v.boolean(),
		observedPaths: v.array(
			v.object({ workspace: v.union(v.literal("current"), v.literal("personal")), path: v.string() }),
		),
		observedPathsTruncated: v.boolean(),
		/**
		 * The jobs `wait` stopped polling for because their finish wakes the agent. The Bash tool
		 * ends the turn when this is present.
		 */
		waitingForJobs: v.optional(v.array(v.number())),
		/**
		 * The jobs this call launched. The chat keeps the call's tool card loading until they end.
		 */
		launchedJobNumbers: v.optional(v.array(v.number())),
		/**
		 * Set when the full output was stored. `output` then holds only its head and tail.
		 */
		output: v.optional(ai_chat_tool_output_ref_validator),
	}),
});

/**
 * The model a job wakeup runs with: the model of the chat call that armed the job.
 */
export const ai_chat_model_id_validator = v.union(...ai_chat_MODEL_IDS.map((modelId) => v.literal(modelId)));

/**
 * What a billed provider request was for.
 */
export const ai_model_call_purpose_validator = v.union(
	v.literal("chat_step"),
	v.literal("title"),
	v.literal("inline_ai"),
	v.literal("compaction"),
);

/**
 * One charge of a provider request. `queued` waits for the Polar pool; the other states are final.
 * `target_gone` means the payer's user doc or anonymous snapshot no longer existed, so nothing was
 * billed.
 */
const ai_model_call_charge_validator = v.object({
	amountCents: v.number(),
	externalId: v.string(),
	state: v.union(
		v.literal("skipped_zero"),
		v.literal("queued"),
		v.literal("delivered"),
		v.literal("delivery_failed"),
		v.literal("debited"),
		v.literal("target_gone"),
	),
});

/**
 * One app usage event for Polar. `billing.ingest_events` sends it; see the billing-system skill.
 */
export const billing_event_validator = v.union(
	v.object({
		name: v.literal("manual_credit"),
		externalCustomerId: v.id("users"),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
		}),
	}),
	v.object({
		name: v.literal("file_save"),
		externalCustomerId: v.id("users"),
		externalMemberId: v.optional(v.id("users")),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			actorUserId: v.id("users"),
			billedUserId: v.id("users"),
			organizationId: v.string(),
			workspaceId: v.string(),
			nodeId: v.string(),
			/**
			 * See the `version` tuple item in `AppCompositeIds.billing`.
			 */
			version: v.string(),
		}),
	}),
	v.object({
		name: v.literal("file_upload"),
		externalCustomerId: v.id("users"),
		externalMemberId: v.optional(v.id("users")),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			actorUserId: v.id("users"),
			billedUserId: v.id("users"),
			organizationId: v.id("organizations"),
			workspaceId: v.id("organizations_workspaces"),
			nodeId: v.union(v.id("files_nodes"), v.null()),
			assetId: v.id("files_r2_assets"),
			bytes: v.number(),
		}),
	}),
	v.object({
		name: v.literal("plugin_volume_file_write"),
		externalCustomerId: v.id("users"),
		externalMemberId: v.optional(v.id("users")),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			actorUserId: v.id("users"),
			billedUserId: v.id("users"),
			organizationId: v.id("organizations"),
			workspaceId: v.id("organizations_workspaces"),
			assetId: v.id("files_r2_assets"),
		}),
	}),
	v.object({
		name: v.literal("monthly_credit"),
		externalCustomerId: v.id("users"),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			subscriptionId: v.string(),
			productId: v.string(),
			productName: v.string(),
			periodStart: v.string(),
		}),
	}),
	v.object({
		name: v.literal("ai_usage"),
		externalCustomerId: v.id("users"),
		externalMemberId: v.optional(v.id("users")),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			actorUserId: v.id("users"),
			billedUserId: v.id("users"),
			organizationId: v.string(),
			workspaceId: v.string(),
			modelId: v.string(),
			/**
			 * The provider request this charge belongs to (`ai_model_call_receipts`).
			 */
			modelCallId: v.string(),
			purpose: ai_model_call_purpose_validator,
			/**
			 * `tokens` bills the request's tokens. `image` bills one finished picture.
			 */
			component: v.union(v.literal("tokens"), v.literal("image")),
			imageCallId: v.union(v.string(), v.null()),
			responseId: v.union(v.string(), v.null()),
			providerModelId: v.union(v.string(), v.null()),
			/**
			 * Null on an image charge. A tokens charge always has the reported numbers.
			 */
			inputTokens: v.union(v.number(), v.null()),
			outputTokens: v.union(v.number(), v.null()),
			/**
			 * `1` on an image charge, `0` on a tokens charge.
			 */
			generatedImages: v.number(),
			/**
			 * Null for inline AI, which has no chat thread.
			 */
			threadId: v.union(v.string(), v.null()),
		}),
	}),
	v.object({
		name: v.literal("browser_usage"),
		externalCustomerId: v.id("users"),
		externalMemberId: v.optional(v.id("users")),
		externalId: v.string(),
		metadata: v.object({
			amount: v.number(),
			actorUserId: v.id("users"),
			billedUserId: v.id("users"),
			organizationId: v.string(),
			workspaceId: v.string(),
			sessionId: v.string(),
			mode: v.union(v.literal("file"), v.literal("web")),
			/**
			 * The runner's real browser time for this session. `amount` charges every started minute.
			 */
			billedMs: v.number(),
		}),
	}),
);

/**
 * The one agent run in progress on a thread: a `/api/chat` request streaming, or a
 * `run_job_wakeup` action. A thread has at most one. The run clears it at its end; `expiresAt`
 * covers a run whose action was killed.
 */
export const ai_chat_thread_active_run_validator = v.object({
	kind: v.union(v.literal("chat"), v.literal("job_wakeup")),
	expiresAt: v.number(),
	runId: v.id("ai_chat_runs"),
	generation: v.number(),
});

/**
 * Saved content approved for capture or replacement. Compaction may change a snapshot asset
 * without changing the document's sequence or lineage.
 */
export const files_content_version_validator = v.union(
	v.object({
		kind: v.literal("asset"),
		assetId: v.id("files_r2_assets"),
		contentType: v.string(),
		textKind: v.union(v.literal("plain_text"), v.literal("rich_text"), v.null()),
		collaborationEnabled: v.union(v.literal(false), v.null()),
	}),
	v.object({
		kind: v.literal("yjs"),
		lastSequenceId: v.id("files_yjs_docs_last_sequences"),
		pendingContentVersion: v.number(),
		lineageGeneration: v.number(),
		sequence: v.number(),
		contentType: v.string(),
		textKind: v.union(v.literal("plain_text"), v.literal("rich_text")),
		collaborationEnabled: v.literal(true),
	}),
);

export const file_quote_validator = v.object({ fileNodeId: v.union(v.string(), v.null()), text: v.string() });

/**
 * The `errorCode` of one refused item in a public API files job (delete, restore, move, copy). It is
 * saved with the item, so a retry and `jobs/get` answer the same code. The plugin archive results use
 * these codes too.
 */
export const files_refused_error_code_validator = v.union(
	v.literal("not_empty"),
	v.literal("parent_in_trash"),
	v.literal("permission_denied"),
	v.literal("not_found"),
	v.literal("read_only"),
	v.literal("path_busy"),
	v.literal("move_busy"),
	v.literal("shared"),
	v.literal("conflict"),
);

export const files_pending_target_validator = v.union(
	v.object({ kind: v.literal("saved"), id: v.id("files_nodes") }),
	v.object({ kind: v.literal("private"), id: v.id("files_pending_nodes") }),
);

export const files_pending_parent_validator = v.union(
	...files_pending_target_validator.members,
	v.object({ kind: v.literal("root") }),
);

const files_type_query_key_validator = v.object({
	path: v.string(),
	createdAt: v.number(),
	target: files_pending_target_validator,
});

export const files_type_query_item_validator = v.object({
	target: files_pending_target_validator,
	path: v.string(),
	contentType: v.union(v.string(), v.null()),
});

export const files_type_query_denied_validator = v.object({
	target: files_pending_target_validator,
	path: v.string(),
});

const files_type_query_candidate_validator = v.object({
	key: files_type_query_key_validator,
	kind: v.union(v.literal("file"), v.literal("folder")),
});

export const files_move_view_validator = v.union(v.literal("before"), v.literal("after"));

export const files_view_mark_table_validator = v.union(
	v.literal("files_metadata_docs"),
	v.literal("files_plain_text_chunks"),
	v.literal("files_text_chunks"),
);

export const files_move_view_tag_validator = v.object({
	cohortId: v.id("files_move_cohorts"),
	view: files_move_view_validator,
});

export const files_index_view_tag_validator = v.object({
	cohortId: v.union(v.id("files_move_cohorts"), v.id("files_index_runs")),
	view: files_move_view_validator,
});

export const files_index_stream_validator = v.union(
	v.object({ kind: v.literal("normal"), generation: v.union(v.string(), v.literal(0)) }),
	v.object({
		kind: v.literal("cohort"),
		...files_index_view_tag_validator.fields,
		generation: v.union(v.string(), v.literal(0)),
	}),
);

export const files_saved_stream_validator = v.union(
	v.object({ kind: v.literal("normal"), generation: v.union(v.string(), v.literal(0)) }),
	v.object({
		kind: v.literal("cohort"),
		cohortId: v.id("files_move_cohorts"),
		view: files_move_view_validator,
		generation: v.union(v.string(), v.literal(0)),
	}),
);

export const files_directory_view_validator = v.union(v.null(), files_move_view_tag_validator);
export const files_index_directory_view_validator = v.union(v.null(), files_index_view_tag_validator);

const files_pending_update_plan_relation_kind_validator = v.union(
	...(
		["structure", "ordinary_parent", "copy_parent", "ordinary_media", "copy_media", "replacement", "archive"] as const
	).map((kind) => v.literal(kind)),
);

const files_move_clock_pin_validator = v.object({ id: v.id("files_media_validation_versions"), revision: v.number() });

const files_move_clock_pins_validator = v.object({
	organization: files_move_clock_pin_validator,
	workspace: files_move_clock_pin_validator,
	review: v.union(v.object({ id: v.id("files_pending_review_versions"), revision: v.number() }), v.null()),
});

const files_move_private_version_validator = v.union(
	v.object({ creationGeneration: v.number(), structuralRevision: v.number() }),
	v.null(),
);

const files_move_dependency_set_validator = v.union(
	v.object({ setId: v.id("files_media_dependency_sets"), generation: v.number() }),
	v.null(),
);

const files_saved_placement_fields = {
	parentId: v.union(v.id("files_nodes"), v.literal("root")),
	kind: v.union(v.literal("folder"), v.literal("file")),
	name: v.string(),
	sortName: v.string(),
	path: v.string(),
	treePath: v.string(),
	pathDepth: v.number(),
	lowercaseExtension: v.union(v.string(), v.null()),
	archiveOperationId: v.union(v.string(), v.null()),
	// Missing uses the normal Restore path limit.
	archivedPathLength: v.optional(v.number()),
	// Same as the `files_nodes` field.
	archivedPath: v.optional(v.string()),
	restrictedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
	nameSpaceId: v.optional(v.id("files_nodes")),
	isRestrictedScopeRoot: v.boolean(),
	// Same as the `files_nodes` fields.
	parentScopeNodeId: v.optional(v.union(v.id("files_nodes"), v.null())),
	extendedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
	parentExtendedScopeNodeId: v.optional(v.union(v.id("files_nodes"), v.null())),
	isPublic: v.optional(v.literal(true)),
	updatedAt: v.number(),
	updatedBy: v.union(v.id("users"), v.literal(users_SYSTEM_AUTHOR)),
	ancestor1: v.optional(v.id("files_nodes")),
	ancestor2: v.optional(v.id("files_nodes")),
	ancestor3: v.optional(v.id("files_nodes")),
	ancestor4: v.optional(v.id("files_nodes")),
	ancestor5: v.optional(v.id("files_nodes")),
	ancestor6: v.optional(v.id("files_nodes")),
	ancestor7: v.optional(v.id("files_nodes")),
	ancestor8: v.optional(v.id("files_nodes")),
	ancestor9: v.optional(v.id("files_nodes")),
	ancestor10: v.optional(v.id("files_nodes")),
	ancestor11: v.optional(v.id("files_nodes")),
	contentType: v.union(v.string(), v.null()),
	// Same as the `files_nodes` fields. Optional for the same reasons.
	contentTypeEssence: v.optional(v.union(v.string(), v.null())),
	contentTypeFamily: v.optional(v.union(v.string(), v.null())),
	assetId: v.union(v.id("files_r2_assets"), v.null()),
	pendingContentVersion: v.number(),
	contentByteSize: v.union(v.number(), v.null()),
	textKind: v.union(v.literal("rich_text"), v.literal("plain_text"), v.null()),
	collaborationEnabled: v.union(v.boolean(), v.null()),
	yjsSnapshotId: v.union(v.id("files_yjs_snapshots"), v.null()),
	yjsLastSequenceId: v.union(v.id("files_yjs_docs_last_sequences"), v.null()),
	statsId: v.union(v.id("file_stats"), v.null()),
	contentTooLargeByteSize: v.union(v.number(), v.null()),
	contentShapeMismatchAt: v.union(v.number(), v.null()),
	contentYjsStateTooLargeByteSize: v.union(v.number(), v.null()),
	publishedFromPrivateNodeId: v.optional(v.id("files_pending_nodes")),
};

/**
 * The three sealed Yjs states of one pending-update operation batch: the base the edit started
 * from, the staged content, and the unstaged content.
 *
 * Each state carries its own digest. The commit compares the stored digest with the one the caller
 * staged, so a state that changed in between is refused instead of committed.
 */
export const files_pending_updates_state_family_validator = v.object({
	operationBatchId: v.id("files_pending_update_operation_batches"),
	baseStateId: v.id("files_pending_update_yjs_states"),
	stagedStateId: v.id("files_pending_update_yjs_states"),
	unstagedStateId: v.id("files_pending_update_yjs_states"),
	baseStateDigest: v.string(),
	stagedStateDigest: v.string(),
	unstagedStateDigest: v.string(),
});

/**
 * The head of a running job's output, for `jobs -o N`. The worker keeps up to 32 KiB per stream
 * and flushes it into the job row on its 5-second poll tick when new bytes arrived.
 */
export const ai_chat_bash_job_live_output_validator = v.object({
	stdout: v.string(),
	stderr: v.string(),
	stdoutTruncated: v.boolean(),
	stderrTruncated: v.boolean(),
});

/**
 * A saved Bash interpreter state. It mirrors the engine's `InterpreterStateSnapshot` field by
 * field; `server/bash-utils.ts` compares the two types so a drift fails the type check. That check
 * has limits, named where it lives.
 * `env` is a pair list, not an object: Convex rejects object keys with non-ASCII characters, and
 * the env map holds associative-array keys. The cwd is not here; the shell row owns it.
 */
export const bash_shell_state_validator = v.object({
	env: v.array(v.object({ name: v.string(), value: v.string() })),
	arrays: v.array(
		v.object({
			name: v.string(),
			kind: v.union(v.literal("indexed"), v.literal("associative")),
			elements: v.array(v.object({ key: v.string(), value: v.string() })),
		}),
	),
	options: v.record(v.string(), v.boolean()),
	shoptOptions: v.record(v.string(), v.boolean()),
	readonlyVars: v.array(v.string()),
	associativeArrays: v.array(v.string()),
	namerefs: v.array(v.string()),
	boundNamerefs: v.array(v.string()),
	invalidNamerefs: v.array(v.string()),
	integerVars: v.array(v.string()),
	lowercaseVars: v.array(v.string()),
	uppercaseVars: v.array(v.string()),
	exportedVars: v.array(v.string()),
	declaredVars: v.array(v.string()),
	functions: v.array(v.object({ name: v.string(), text: v.string() })),
	previousDir: v.string(),
	directoryStack: v.array(v.string()),
	lastExitCode: v.number(),
	lastArg: v.string(),
	/**
	 * What `$!` reads. Optional because almost no stored state has it: a call drops it from the
	 * snapshot it saves, and so does the copy a job starts from. Only a job paused mid-script keeps it,
	 * so its next run can answer `$!`.
	 */
	lastBackgroundPid: v.optional(v.number()),
	openFileDescriptors: v.array(v.number()),
});

export const files_transfer_scope_validator = v.object({
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	membershipId: v.id("organizations_workspaces_users"),
	membershipLifetime: v.number(),
});

export const files_transfer_conflict_policy_validator = v.object({
	file: v.union(v.literal("ask"), v.literal("replace"), v.literal("skip"), v.literal("error")),
	folder: v.union(
		v.literal("ask"),
		v.literal("merge"),
		v.literal("replace_empty"),
		v.literal("skip"),
		v.literal("error"),
	),
});

export const files_transfer_source_version_validator = v.union(
	...files_content_version_validator.members,
	v.object({
		kind: v.literal("pending"),
		pendingUpdateId: v.id("files_pending_updates"),
		revision: v.number(),
		privateVersion: v.union(v.object({ creationGeneration: v.number(), structuralRevision: v.number() }), v.null()),
		savedVersion: v.union(files_content_version_validator, v.null()),
		contentType: v.string(),
		textKind: v.union(v.literal("plain_text"), v.literal("rich_text"), v.null()),
		collaborationEnabled: v.union(v.boolean(), v.null()),
	}),
);

export const files_media_dependency_validator = v.object({
	src: v.string(),
	target: files_pending_target_validator,
	assetId: v.id("files_r2_assets"),
	version: files_transfer_source_version_validator,
});

/**
 * A link that cross-workspace Copy cannot copy, such as missing, locked, or unselected media.
 * The copied text keeps it unchanged. It copies no bytes and grants no access.
 */
export const files_media_kept_link_validator = v.object({
	src: v.string(),
	keptLink: v.literal(true),
});

export const files_media_validation_versions_validator = v.object({
	versions: v.array(
		v.object({
			id: v.union(v.id("files_media_validation_versions"), v.id("files_content_versions")),
			revision: v.number(),
		}),
	),
	pendingVersions: v.array(v.object({ id: v.id("files_pending_review_versions"), revision: v.number() })),
});

export const files_metadata_entries_validator = v.array(
	v.object({ key: v.string(), value: v.union(v.string(), v.number(), v.boolean()) }),
);

/**
 * One metadata search plan, as `files_metadata_SearchPlan` in `shared/files-metadata.ts`. The agent's
 * `meta search` and the search box accept the same shape.
 */
export const files_metadata_search_plan_validator = v.union(
	v.object({ op: v.literal("exists"), fieldPath: v.string() }),
	v.object({
		op: v.literal("eq"),
		fieldPath: v.string(),
		value: v.union(v.string(), v.number(), v.boolean()),
	}),
	v.object({ op: v.literal("prefix"), fieldPath: v.string(), value: v.string() }),
	v.object({
		op: v.literal("range"),
		fieldPath: v.string(),
		valueKind: v.union(v.literal("number"), v.literal("maybe_date")),
		gte: v.optional(v.number()),
		gt: v.optional(v.number()),
		lte: v.optional(v.number()),
		lt: v.optional(v.number()),
	}),
);

/**
 * The ordered saved clauses. Check fields, duplicates and count with `files_sort_is_valid`.
 */
export const files_sort_validator = v.array(
	v.object({ field: v.string(), direction: v.union(v.literal("asc"), v.literal("desc")) }),
);

const files_sort_key_validator = v.array(v.union(v.string(), v.number(), v.boolean(), v.null()));

export const files_sort_row_key_validator = v.object({
	parts: v.array(v.union(files_sort_key_validator, v.null())),
	nameKey: v.array(v.string()),
});

export const files_table_filter_validator = v.union(
	v.object({ kind: v.literal("name"), field: v.literal("name"), op: v.literal("starts_with"), value: v.string() }),
	v.object({ kind: v.literal("extension"), field: v.literal("extension"), op: v.literal("is"), value: v.string() }),
	v.object({ kind: v.literal("extension"), field: v.literal("extension"), op: v.literal("missing") }),
	v.object({
		kind: v.literal("date"),
		field: v.union(v.literal("updated"), v.literal("created")),
		op: v.union(v.literal("on"), v.literal("before"), v.literal("after")),
		start: v.number(),
		end: v.number(),
	}),
	v.object({
		kind: v.literal("size"),
		field: v.literal("size"),
		op: v.union(v.literal("is"), v.literal("at_least"), v.literal("at_most")),
		value: v.number(),
	}),
	v.object({ kind: v.literal("size"), field: v.literal("size"), op: v.literal("missing") }),
	// "is" asks for one stored value with its type: the number 3 and the text "3" are two values.
	v.object({
		kind: v.literal("text"),
		field: v.string(),
		op: v.literal("is"),
		value: v.union(v.string(), v.number(), v.boolean()),
	}),
	v.object({ kind: v.literal("text"), field: v.string(), op: v.literal("starts_with"), value: v.string() }),
	v.object({ kind: v.literal("text"), field: v.string(), op: v.literal("present") }),
);

const files_pending_create_intent_validator = v.union(
	v.object({ kind: v.literal("folder") }),
	v.object({
		kind: v.literal("text"),
		contentType: v.string(),
		textKind: v.union(v.literal("plain_text"), v.literal("rich_text")),
		collaborationEnabled: v.boolean(),
	}),
	v.object({
		kind: v.literal("stored"),
		assetId: v.id("files_r2_assets"),
		size: v.number(),
		contentType: v.string(),
	}),
);

// Saved indexes also cover read-only mounts. Pending indexes always belong to a real owner and tenant.
const files_committed_index_fields = {
	moveView: v.optional(files_move_view_tag_validator),
	// The write wrapper assigns content owners. User metadata has no content owner.
	contentHeadId: v.optional(v.id("files_saved_content_heads")),
	organizationId: v.union(v.id("organizations"), v.literal(organizations_GLOBAL_ORGANIZATION_ID)),
	workspaceId: v.union(
		v.id("organizations_workspaces"),
		v.id("plugins_volumes"),
		v.literal(organizations_GLOBAL_GITHUB_WORKSPACE_ID),
		v.literal(organizations_GLOBAL_PLUGINS_WORKSPACE_ID),
	),
	sourceKind: v.literal("committed"),
	fileNodeId: v.id("files_nodes"),
	yjsSequence: v.optional(v.number()),
};

const files_pending_index_fields = {
	moveView: v.optional(files_move_view_tag_validator),
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	sourceKind: v.literal("pending"),
	target: files_pending_target_validator,
	userId: v.id("users"),
	pendingUpdateId: v.id("files_pending_updates"),
	proposalRevision: v.number(),
};

const files_metadata_index_fields = {
	treePath: v.string(),
	archiveOperationId: v.optional(v.string()),
	fieldPath: v.string(),
	/**
	 * Preserve the user's metadata map order. Frontmatter leaves this unset.
	 */
	entryIndex: v.optional(v.number()),
	docKind: v.union(v.literal("field"), v.literal("value")),
	valueKind: v.optional(
		v.union(v.literal("string"), v.literal("number"), v.literal("boolean"), v.literal("maybe_date")),
	),
	/**
	 * Field docs omit the scalar used by value docs.
	 */
	searchValue: v.optional(v.union(v.string(), v.number(), v.boolean())),
};

/**
 * Sort fields of a committed `field` doc, so the folder table can list the children of one folder
 * that have one key, ordered by its value. Value docs and pending docs never carry them.
 */
const files_metadata_committed_sort_fields = {
	/** The node's parent folder. */
	parentId: v.optional(v.union(v.id("files_nodes"), v.literal("root"))),
	nodeKind: v.optional(v.union(v.literal("folder"), v.literal("file"))),
	/** Copy of the node's flag. See `files_nodes.isRestrictedScopeRoot`. */
	isRestrictedScopeRoot: v.optional(v.boolean()),
	name: v.optional(v.string()),
	/** `files_sort_text_key(name)`. */
	sortName: v.optional(v.string()),
	/**
	 * `files_sort_value_of(values).sortValue`. A stored number or boolean keeps its type, and every
	 * other value is a text key. So one field orders as numbers, `false`, `true`, then text.
	 *
	 * Unset when the key has no plain value, such as a frontmatter map, so the row sorts as missing.
	 */
	sortValue: v.optional(v.union(v.string(), v.number(), v.boolean())),
	/**
	 * A short copy of the first plain value, shown in table cells. Set together with `sortValue`.
	 */
	sortDisplayValue: v.optional(v.union(v.string(), v.number(), v.boolean())),
	/**
	 * True when the display needs a full-value read. An absent flag means false.
	 * Other docs have no table preview.
	 */
	sortDisplayValueIsPreview: v.optional(v.boolean()),
};

/**
 * One row of `files_metadata_catalog`, and the change a delta makes to it. `server/files-metadata-catalog.ts`
 * explains the families and counts.
 */
const files_metadata_catalog_row_fields = {
	moveView: v.optional(files_index_view_tag_validator),
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	/**
	 * The `check_*` families are shadow copies that only the audit writes and reads
	 * (`check_metadata_catalog`); suggestion reads never read them.
	 */
	family: v.union(
		v.literal("key"),
		v.literal("value"),
		v.literal("parent"),
		v.literal("parent_restricted"),
		v.literal("check_key"),
		v.literal("check_value"),
		v.literal("check_parent"),
		v.literal("check_parent_restricted"),
	),
	/**
	 * Families `parent` and `parent_restricted`: the folder whose children have the key. `parent`
	 * counts the open children, `parent_restricted` the children that are their own restricted root.
	 */
	parentId: v.optional(v.union(v.id("files_nodes"), v.literal("root"))),
	/** `fieldPath` lowered one character at a time (`files_metadata_catalog_lower`), so a key prefix matches without case. */
	fieldPathLower: v.string(),
	fieldPath: v.string(),
	/** Family `value` (and `check_value`) only. */
	stringValue: v.optional(v.string()),
	/** Field docs (`key`, `parent`, `parent_restricted`) or string value docs (`value`). */
	count: v.number(),
	/** Family `key` (and `check_key`) only: value docs of each kind. */
	kindCounts: v.optional(
		v.object({ string: v.number(), number: v.number(), boolean: v.number(), maybe_date: v.number() }),
	),
};

const files_chunk_position_fields = {
	chunkIndex: v.number(),
	/** Character offsets in the full text content. */
	startIndex: v.number(),
	endIndex: v.number(),
	/** 1-based text line range covered by this chunk. */
	lineStart: v.number(),
	lineEnd: v.number(),
	chunkFlags: v.number(),
};

const files_text_chunk_fields = {
	...files_chunk_position_fields,
	textId: v.id("files_text_bodies"),
};

const files_plain_text_chunk_fields = {
	...files_chunk_position_fields,
	archiveOperationId: v.optional(v.string()),
	plainTextChunk: v.string(),
	hasChunkBelow: v.boolean(),
};

export const files_browser_session_control_validator = v.union(
	v.literal("starting"),
	v.literal("ready"),
	v.literal("human"),
	v.literal("pausing"),
	v.literal("closing"),
	v.literal("closed"),
);

export const files_browser_session_source_kind_validator = v.union(
	v.literal("saved"),
	v.literal("proposed"),
	v.literal("draft"),
);

const files_browser_session_shared_fields = {
	ownerId: v.id("users"),
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	/**
	 * Who pays for this session's browser time. Frozen at start, so a later ownership transfer or
	 * billing mode change does not move a running session to another payer.
	 */
	billedUserId: v.id("users"),
	/**
	 * `pending` until the runner's usage receipt is billed. A settled doc is always closed.
	 */
	billing: v.union(
		v.object({ state: v.literal("pending") }),
		v.object({
			state: v.literal("settled"),
			billedMs: v.number(),
			amountCents: v.number(),
			settledAt: v.number(),
		}),
	),
	navigationGeneration: v.number(),
	loadGen: v.number(),
	controlGen: v.number(),
	control: files_browser_session_control_validator,
	runnerSessionId: v.optional(v.string()),
	idleUntil: v.optional(v.number()),
	totalUntil: v.optional(v.number()),
	startingExpiresAt: v.optional(v.number()),
	closedAt: v.optional(v.number()),
	createdAt: v.number(),
	updatedAt: v.number(),
};

const files_subtree_op_shared_fields = {
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	userId: v.id("users"),
	/**
	 * A `queued` op waits for `blockedByOpId`. It has written nothing and has no step scheduled.
	 */
	status: v.union(v.literal("running"), v.literal("queued")),
	blockedByOpId: v.union(v.id("files_subtree_ops"), v.null()),
	rootNodeIds: v.array(v.id("files_nodes")),
	/**
	 * Where readers see the roots now: the `treePath` of each root, or, for a restore, at most 64 folder
	 * paths that hold its roots (up to `/`). A new op overlaps this op when one of its paths starts with
	 * one of these, or the other way around.
	 */
	treePaths: v.array(v.string()),
};

const files_pending_overlay_job_fields = {
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	reviewFactsPending: v.optional(v.boolean()),
	blockedByCohortId: v.optional(v.id("files_move_cohorts")),
	/**
	 * Names the job's input inside its kind.
	 */
	key: v.string(),
	/**
	 * Where the next run goes on. Null at the start.
	 */
	cursor: v.union(v.string(), v.null()),
	nextAttemptAt: v.number(),
	scheduledFunctionId: v.id("_scheduled_functions"),
	/**
	 * Recover cron retries so far.
	 */
	attempts: v.number(),
};

export const files_pending_prepared_state_family_validator = v.object({
	operationBatchId: v.id("files_pending_update_operation_batches"),
	baseStateId: v.id("files_pending_update_yjs_states"),
	stagedStateId: v.id("files_pending_update_yjs_states"),
	unstagedStateId: v.id("files_pending_update_yjs_states"),
	baseStateDigest: v.string(),
	stagedStateDigest: v.string(),
	unstagedStateDigest: v.string(),
});

const files_pending_prepared_content_fields = {
	membershipId: v.id("organizations_workspaces_users"),
	pendingUpdateId: v.id("files_pending_updates"),
	reviewedRevision: v.number(),
	billedUserId: v.id("users"),
	operationBatchIds: v.array(v.id("files_pending_update_operation_batches")),
};

// Large texts and Yjs states stay in owned batch docs, so review items stay bounded.
export const files_pending_prepared_content_validator = v.union(
	v.object({
		...files_pending_prepared_content_fields,
		kind: v.literal("saved_yjs"),
		nodeId: v.id("files_nodes"),
		expectedPendingContentVersion: v.number(),
		baseYjsSequence: v.number(),
		baseLineageGeneration: v.number(),
		expectedYjsLastSequenceId: v.id("files_yjs_docs_last_sequences"),
		trustedStageId: v.optional(v.id("files_yjs_trusted_update_stages")),
		partial: v.optional(
			v.object({
				...files_pending_prepared_state_family_validator.fields,
				unstagedTextInputId: v.id("files_pending_update_text_inputs"),
				unstagedTextChanged: v.boolean(),
			}),
		),
	}),
	v.object({
		...files_pending_prepared_content_fields,
		kind: v.literal("saved_asset"),
		nodeId: v.id("files_nodes"),
		expectedPendingContentVersion: v.number(),
		unchanged: v.optional(v.literal(true)),
		publish: v.union(
			v.object({
				textInputId: v.id("files_pending_update_text_inputs"),
				textSize: v.number(),
				versionSnapshotAssetId: v.id("files_r2_assets"),
			}),
			v.null(),
		),
		partial: v.optional(files_pending_prepared_state_family_validator),
	}),
	v.object({
		...files_pending_prepared_content_fields,
		kind: v.literal("private"),
		privateNodeId: v.id("files_pending_nodes"),
		creationGeneration: v.number(),
		structuralRevision: v.number(),
		operationBatchId: v.optional(v.id("files_pending_update_operation_batches")),
		prepared: v.optional(
			v.object({
				textInputId: v.id("files_pending_update_text_inputs"),
				contentAssetId: v.id("files_r2_assets"),
				yjsSnapshotAssetId: v.optional(v.id("files_r2_assets")),
			}),
		),
		partial: v.optional(
			v.object({
				family: files_pending_prepared_state_family_validator,
				unstagedTextInputId: v.id("files_pending_update_text_inputs"),
			}),
		),
	}),
	v.object({
		...files_pending_prepared_content_fields,
		kind: v.literal("replacement"),
		nodeId: v.id("files_nodes"),
		expectedPendingContentVersion: v.number(),
		stagedAssetId: v.id("files_r2_assets"),
		expectedYjsLastSequence: v.optional(
			v.object({ id: v.id("files_yjs_docs_last_sequences"), lastSequence: v.number() }),
		),
		backup: v.optional(v.object({ assetId: v.id("files_r2_assets"), size: v.number() })),
		contentAssetId: v.id("files_r2_assets"),
		contentSize: v.number(),
		contentType: v.string(),
		yjsRootKind: v.optional(v.union(v.literal("rich_text"), v.literal("plain_text"))),
		nonCollaborative: v.optional(v.boolean()),
		yjsSnapshot: v.optional(v.object({ assetId: v.id("files_r2_assets"), size: v.number() })),
		textInputId: v.optional(v.id("files_pending_update_text_inputs")),
	}),
);

export const files_pending_update_header_validator = v.object({
	organizationId: v.id("organizations"),
	workspaceId: v.id("organizations_workspaces"),
	userId: v.id("users"),
	target: files_pending_target_validator,
	/** Changes whenever the proposal's reviewed content or intent changes. */
	revision: v.number(),
	/**
	 * Initial type. A text draft is ready only with its sealed `content` group.
	 */
	createIntent: v.optional(files_pending_create_intent_validator),
	/** A reserved target is not ready until its worker seals `createIntent` and its content. */
	preparation: v.optional(v.object({ transferItemId: v.id("files_transfer_items"), creationGeneration: v.number() })),
	/**
	 * The three sealed branches share one base. Structural-only proposals have no content.
	 * A private new file has no saved sequence or asset to use as its base.
	 */
	content: v.optional(
		v.object({
			rootKind: v.union(v.literal("plain_text"), v.literal("rich_text")),
			base: v.union(
				v.object({ kind: v.literal("new") }),
				v.object({
					kind: v.literal("yjs"),
					sequence: v.number(),
					lineageGeneration: v.number(),
					pendingContentVersion: v.number(),
				}),
				v.object({
					kind: v.literal("asset"),
					assetId: v.id("files_r2_assets"),
					pendingContentVersion: v.number(),
				}),
			),
			baseStateId: v.id("files_pending_update_yjs_states"),
			stagedStateId: v.id("files_pending_update_yjs_states"),
			unstagedStateId: v.id("files_pending_update_yjs_states"),
		}),
	),
	/**
	 * Pending move or rename proposal. Ids are authoritative. `fromPath` is display and conflict metadata only.
	 */
	pendingMove: v.optional(
		v.object({
			destParent: files_pending_parent_validator,
			destName: v.string(),
			fromPath: v.string(),
			/**
			 * `mv -f` structural replacement: the active file node that owned the destination
			 * path at proposal time. The owner's view hides it. Accept requires this same
			 * target and content version. A later occupant needs a new review.
			 */
			replacesTarget: v.optional(files_pending_target_validator),
			replacesContentVersion: v.optional(v.union(files_content_version_validator, v.null())),
		}),
	),
	/**
	 * Pending delete proposal (`rm`): accepting archives the node (a folder archives its
	 * whole subtree, computed at accept time). The node id is authoritative; `fromPath` is
	 * display metadata only. Setting this clears `pendingMove` — a delete supersedes a move.
	 */
	pendingArchive: v.optional(
		v.object({
			fromPath: v.string(),
			/**
			 * Set when the agent ran `rm --ignore-read-only`. Accept then needs the user's approval on the
			 * review item. Missing means an ordinary delete.
			 */
			ignoreReadOnly: v.optional(v.literal(true)),
			// The saved parent. The draft lists in the Trash of this folder.
			parentId: v.union(v.id("files_nodes"), v.literal("root")),
			/**
			 * When the delete was asked for. `trash ls` lists the newest first.
			 */
			at: v.number(),
		}),
	),
	/**
	 * Copy provenance for the destination node of a pending copy (`cp`). Display metadata only.
	 */
	copiedFrom: v.optional(
		v.object({
			target: files_pending_target_validator,
			path: v.string(),
			/**
			 * Protection read from the source when the copy target was first made. A retry
			 * reuses the target and never overwrites these with later source rules.
			 */
			sourceReadOnly: v.optional(v.boolean()),
		}),
	),
	/**
	 * Whole-file replacement proposal (`cp` onto an app path). Accepting replaces the whole
	 * content state of the destination node with the staged asset: its bytes, its content
	 * type, its document shape, and its collaboration mode. The destination keeps its node id,
	 * name, permissions, and history. A doc with this field carries no Yjs content group.
	 */
	pendingReplacement: v.optional(
		v.object({
			/**
			 * The staged copy of the source content. The asset is already published under its
			 * final R2 key, so the unfinalized-asset sweeper leaves it alone while the proposal
			 * waits. Discard and expiry hand the key to the deletion ledger.
			 */
			assetId: v.id("files_r2_assets"),
			size: v.number(),
			contentType: v.string(),
			/**
			 * Absent for stored bytes: accepting turns the destination into a stored file.
			 */
			yjsRootKind: v.optional(v.union(v.literal("rich_text"), v.literal("plain_text"))),
			/**
			 * Text only. Absent means the destination becomes collaborative when accepted.
			 */
			nonCollaborative: v.optional(v.boolean()),
			/**
			 * The destination's content asset when the proposal was made. Accept refuses when
			 * another save changed the destination since, so a copy never overwrites text the
			 * reviewer never saw.
			 */
			baseAssetId: v.id("files_r2_assets"),
			/** Bind replacement to saved edits even before their asset is materialized. */
			baseContentVersion: files_content_version_validator,
		}),
	),
	/**
	 * Chat threads that touched this proposal (contributor set, deduped). Agent writes append
	 * their thread id; client-driven writes preserve the array. Unset for client-only docs.
	 */
	threadIds: v.optional(v.array(v.id("ai_chat_threads"))),
	/**
	 * While `revision` is `proposal`, the pending chunk and metadata docs carry `docs` as their
	 * `proposalRevision`. A bump that keeps the text sets this instead of patching thousands of docs.
	 * Read it with `files_pending_update_index_revision`.
	 */
	indexRevision: v.optional(v.object({ docs: v.number(), proposal: v.number() })),
	size: v.number(),
	updatedAt: v.number(),
	/**
	 * The draft may expire after this time, if its owner is also inactive.
	 * Each edit sets it to 4 hours after `updatedAt`. A finished Copy or review, or an expiry
	 * retry, can move it later. It never moves earlier.
	 */
	expiresAt: v.number(),
});

export const files_pending_review_header_validator = v.object({
	organizationId: files_pending_update_header_validator.fields.organizationId,
	workspaceId: files_pending_update_header_validator.fields.workspaceId,
	userId: files_pending_update_header_validator.fields.userId,
	target: files_pending_update_header_validator.fields.target,
	revision: files_pending_update_header_validator.fields.revision,
	createIntent: files_pending_update_header_validator.fields.createIntent,
	preparation: files_pending_update_header_validator.fields.preparation,
	content: files_pending_update_header_validator.fields.content,
	pendingMove: files_pending_update_header_validator.fields.pendingMove,
	pendingArchive: files_pending_update_header_validator.fields.pendingArchive,
	copiedFrom: files_pending_update_header_validator.fields.copiedFrom,
	pendingReplacement: files_pending_update_header_validator.fields.pendingReplacement,
	size: files_pending_update_header_validator.fields.size,
});

export const channels_inbox_kind_validator = v.union(
	v.literal("mention"),
	v.literal("reply"),
	v.literal("direct"),
	v.literal("threadReply"),
	v.literal("post"),
);

const app_convex_schema = defineSchema({
	// #region ai
	ai_chat_threads: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),

		/**
		 * Necessary to link the optimistic update to the persisted thread
		 **/
		clientGeneratedId: v.string(),
		title: v.union(v.string(), v.null()),
		archived: v.boolean(),
		starred: v.boolean(),

		/**
		 * Keep this stored value. It does not track the AI SDK major version.
		 * The messages table name below has the same `aisdk_5` in it.
		 */
		runtime: v.literal("aisdk_5"),

		createdBy: v.id("users"),
		updatedBy: v.id("users"),
		/**
		 * timestamp in milliseconds
		 **/
		updatedAt: v.number(),
		/**
		 * timestamp in milliseconds. Missing while the thread has no message yet.
		 **/
		lastMessageAt: v.optional(v.number()),
		/**
		 * Read cursor, timestamp in milliseconds.
		 * The thread is unread while `lastMessageAt > readAt`. Missing together with `lastMessageAt`.
		 **/
		readAt: v.optional(v.number()),
		/**
		 * The last background job number handed out in this thread. Job numbers are never reused,
		 * so this only grows. Missing means no job was ever started.
		 **/
		bashJobCounter: v.optional(v.number()),
		activeRun: v.optional(ai_chat_thread_active_run_validator),
		/**
		 * Set by Delete chat. From then on every thread door treats the chat as not found, and a
		 * scheduled drain deletes its data in small passes. The thread doc is deleted last.
		 **/
		deletingAt: v.optional(v.number()),
		/**
		 * Set on a branch copy until its messages are copied. Every thread door treats the chat as
		 * not found meanwhile, like `deletingAt`.
		 **/
		copyingAt: v.optional(v.number()),
		/**
		 * Owner docs of stored tool outputs in this thread. A new stored output is refused at 10,000.
		 **/
		outputOwnerCount: v.optional(v.number()),
		/**
		 * The newest message node. The chat shows the branch that ends below it when no branch is picked.
		 **/
		newestNodeId: v.union(v.id("ai_chat_threads_messages_aisdk_5"), v.null()),
	})
		.index("by_organization_workspace_archived_lastMessageAt", [
			"organizationId",
			"workspaceId",
			"archived",
			"lastMessageAt",
		])
		.index("by_organization_workspace_createdBy_archived_lastMessageAt", [
			"organizationId",
			"workspaceId",
			"createdBy",
			"archived",
			"lastMessageAt",
		])
		.index("by_createdBy", ["createdBy"]),

	/**
	 * One agent run execution on a thread: a `/api/chat` request or one `run_job_wakeup` action.
	 * The doc id is the run id. Each run answers one trigger node with one reply node. Each run ends
	 * its own doc. The `end expired chat runs` cron ends a doc whose lease passed without a run end.
	 * Thread deletion deletes these docs.
	 */
	ai_chat_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		kind: ai_chat_thread_active_run_validator.fields.kind,
		/**
		 * `stopping` after Stop: only the run's `finish` may still write for the old generation.
		 */
		status: v.union(v.literal("running"), v.literal("stopping"), v.literal("ended")),
		/**
		 * Stop raises it. Fenced doors refuse a write that carries an older generation.
		 */
		generation: v.number(),
		/**
		 * The node the run answers: a user message or a job finish message.
		 */
		triggerId: v.id("ai_chat_threads_messages_aisdk_5"),
		/**
		 * The run's reply node. Its parent is the trigger and never changes.
		 */
		replyId: v.id("ai_chat_threads_messages_aisdk_5"),
		modeId: v.union(...ai_chat_MODE_IDS.map((modeId) => v.literal(modeId))),
		modelId: ai_chat_model_id_validator,
		/**
		 * The last step save. The durable runs of phase F watch it.
		 */
		heartbeatAt: v.number(),
		/**
		 * When Stop was asked, for audits.
		 */
		stopRequestedAt: v.union(v.number(), v.null()),
		/**
		 * Steps saved so far. A resumed run of phase F reads it once as its step offset. Today each
		 * run is one model stream that starts at step 0.
		 */
		completedSteps: v.number(),
		leaseExpiresAt: v.number(),
		endedAt: v.union(v.number(), v.null()),
		/**
		 * The browser state of this turn, for the Bash `browser` command. `bindings` are the exact
		 * browser leases the agent learned in this run. A human change revokes the whole turn, and a
		 * turn allows 20 browser operations. Missing until the first `browser` command.
		 */
		browser: v.optional(
			v.object({
				bindings: v.array(ai_chat_browser_resource_validator),
				revoked: v.boolean(),
				operations: v.number(),
			}),
		),
	})
		.index("by_thread_status", ["threadId", "status"])
		.index("by_status_leaseExpiresAt", ["status", "leaseExpiresAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One model call of a run, saved as its own doc, so a long reply never has to fit in one
	 * message doc. The step's usage save plans the doc before any tool of the step runs. The step's
	 * end completes it. Thread deletion deletes these docs.
	 */
	ai_chat_run_steps: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		/**
		 * The reply node the step belongs to.
		 */
		messageId: v.id("ai_chat_threads_messages_aisdk_5"),
		runId: v.id("ai_chat_runs"),
		generation: v.number(),
		stepIndex: v.number(),
		/**
		 * The provider request of the step. Null for a step saved at Stop before its request finished.
		 */
		modelCallId: v.union(v.string(), v.null()),
		/**
		 * `partial`: Stop or an error ended the step early, and it keeps what arrived.
		 */
		status: v.union(v.literal("tools_running"), v.literal("done"), v.literal("partial")),
		/**
		 * The tool calls of the step, saved before the tools start. `opKey` names one operation for
		 * receipts and stored outputs. A large input keeps only its size and hash here; the finished
		 * step's parts hold it in full.
		 */
		toolCalls: v.array(
			v.object({
				providerToolCallId: v.string(),
				opKey: v.string(),
				toolName: v.string(),
				input: v.union(
					v.object({ kind: v.literal("inline"), value: v.any() }),
					v.object({ kind: v.literal("omitted"), bytes: v.number(), sha256: v.string() }),
				),
			}),
		),
		/**
		 * The step's UI message parts, starting with its `step-start` part. Empty while tools run.
		 */
		parts: v.array(v.any()),
		finishReason: v.union(v.string(), v.null()),
		bytes: v.number(),
	})
		.index("by_message_stepIndex", ["messageId", "stepIndex"])
		.index("by_thread", ["threadId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * A job finish waiting for the run that streams on its branch. The run claims it at a step
	 * boundary and shows it inside that step. The step commit deletes the doc. A doc still waiting
	 * when the run ends becomes a finish message under the run's reply.
	 */
	ai_chat_run_inbox: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		invocationId: v.id("ai_chat_bash_invocations"),
		text: v.string(),
		state: v.union(v.literal("waiting"), v.literal("claimed")),
		claim: v.union(v.object({ runId: v.id("ai_chat_runs"), generation: v.number(), stepIndex: v.number() }), v.null()),
	})
		.index("by_thread_state", ["threadId", "state"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * A model-written summary of a chat branch up to `tailNodeId`. The history walk for the model
	 * shows the summary in place of that node and everything older, so a long chat fits the model.
	 * The summary covers the older summary it read too, so the walk stops there. The messages the UI
	 * shows do not change. Thread deletion deletes these docs.
	 */
	ai_chat_compactions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		runId: v.id("ai_chat_runs"),
		/**
		 * The oldest message the summary call read. Kept for audits only.
		 */
		headNodeId: v.id("ai_chat_threads_messages_aisdk_5"),
		tailNodeId: v.id("ai_chat_threads_messages_aisdk_5"),
		summary: v.string(),
		bytes: v.number(),
	})
		.index("by_thread_tailNode", ["threadId", "tailNodeId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One tool operation with an effect but no receipt of its own (`edit_file`, metadata writes,
	 * `execute_code`). The same `opKey` never applies twice.
	 */
	ai_chat_tool_receipts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		opKey: v.string(),
		runId: v.id("ai_chat_runs"),
		generation: v.number(),
		toolName: v.string(),
		/**
		 * SHA-256 of the canonical JSON of the tool name and its input. A different input under the
		 * same `opKey` is refused.
		 */
		inputHash: v.string(),
		status: v.union(v.literal("started"), v.literal("finished")),
		/**
		 * The saved result of a finished operation. Null while started.
		 */
		result: v.any(),
	})
		.index("by_thread_opKey", ["threadId", "opKey"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One chat tool call that the member's open browser tab must answer: a `view_snapshot` of the
	 * screen, a `view_screenshot` picture, or a plugin page tool call.
	 *
	 * The chat runs on the server and cannot reach the browser. So the tool writes this doc, the tab
	 * that sent the chat message reads it, answers, and writes the result here. The waiting tool then
	 * reads the result and deletes the doc. A scheduled delete removes a doc that nobody deleted, so
	 * each doc lives at most a few minutes.
	 */
	ai_chat_ui_calls: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.id("ai_chat_threads"),
		/**
		 * The random id of the browser tab that sent the chat message. Only that tab answers, so a
		 * second open tab never takes the call.
		 */
		uiInstanceId: v.string(),
		toolCallId: v.string(),
		request: v.union(
			v.object({
				kind: v.literal("view_snapshot"),
				region: v.union(v.literal("screen"), v.literal("files_tree")),
				ref: v.union(v.string(), v.null()),
			}),
			v.object({
				kind: v.literal("page_tool"),
				installationId: v.id("plugins_workspace_installations"),
				pluginName: v.string(),
				pageId: v.string(),
				/**
				 * The tool name from the manifest, without the `page__` prefix.
				 */
				toolName: v.string(),
				inputJson: v.string(),
			}),
			v.object({
				kind: v.literal("view_screenshot"),
				/**
				 * Why the agent wants a picture, in the model's words (at most 200 characters). The card
				 * shows it as plain text.
				 */
				reason: v.string(),
			}),
		),
		/**
		 * `pending` until the tab takes it, `claimed` while the tab answers, `done` with a result.
		 */
		status: v.union(v.literal("pending"), v.literal("claimed"), v.literal("done")),
		result: v.union(
			v.object({
				ok: v.literal(true),
				/**
				 * The page tool's answer as JSON text, or the snapshot text.
				 */
				output: v.string(),
				/**
				 * Facts about a snapshot. Null for a page tool answer.
				 */
				snapshot: v.union(
					v.object({
						truncated: v.boolean(),
						buildMs: v.number(),
						plugins: v.array(v.object({ name: v.string(), answered: v.boolean() })),
					}),
					v.null(),
				),
			}),
			v.object({ ok: v.literal(false), error: v.string() }),
			/**
			 * One picture of the member's tab, for `view_screenshot`. The chat tool reads it once and
			 * deletes the doc, so the pixels stay here only for seconds.
			 */
			v.object({
				ok: v.literal(true),
				image: v.object({
					mediaType: v.union(v.literal("image/jpeg"), v.literal("image/png"), v.literal("image/webp")),
					base64: v.string(),
					width: v.number(),
					height: v.number(),
				}),
			}),
			/**
			 * Why no picture was sent. A fixed code, never text from the tab.
			 */
			v.object({
				ok: v.literal(false),
				reason: v.union(
					v.literal("declined"),
					v.literal("denied"),
					v.literal("unsupported"),
					v.literal("wrong_surface"),
					v.literal("failed"),
					v.literal("too_large"),
				),
			}),
			v.null(),
		),
		/**
		 * The last moment the tab can take the call. A screenshot call gives the member time to answer
		 * the card, then the chat tool waits a little longer for the picture.
		 */
		expiresAt: v.number(),
	})
		.index("by_user_instance_workspace_status", ["userId", "uiInstanceId", "workspaceId", "status"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_thread", ["threadId"]),

	/**
	 * The full text of one tool result that was too large to keep inline, stored in R2. The doc is
	 * also the quota hold: it holds its bytes and one object on the three chat output counters from
	 * the reservation until its R2 deletion job settles. Owner docs decide who may read it.
	 */
	ai_chat_output_objects: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/**
		 * The thread whose run reserved it. Delete chat releases its reservation or upload.
		 */
		threadId: v.id("ai_chat_threads"),
		/**
		 * `chat-outputs/<organizationId>/<workspaceId>/<objectId>`. Null while reserved.
		 */
		r2Key: v.union(v.string(), v.null()),
		/**
		 * The stored size and the bytes held after the reservation. Null while reserved.
		 */
		byteCount: v.union(v.number(), v.null()),
		sha256: v.union(v.string(), v.null()),
		contentType: v.union(v.literal("text/plain; charset=utf-8"), v.literal("application/json"), v.null()),
		ownerCount: v.number(),
		quotaIds: v.object({
			workspaceBytes: v.id("quotas"),
			userBytes: v.id("quotas"),
			workspaceObjects: v.id("quotas"),
		}),
		state: v.union(
			v.object({
				kind: v.literal("reserved"),
				runId: v.id("ai_chat_runs"),
				opKey: v.string(),
				/**
				 * The largest size the tool can store. Held until the upload shrinks it to the real size.
				 */
				reservedBytes: v.number(),
			}),
			v.object({
				kind: v.literal("uploading"),
				runId: v.id("ai_chat_runs"),
				opKey: v.string(),
				attemptId: v.string(),
				/**
				 * The signed PUT can still land until then, so a failed upload deletes again after it.
				 */
				putMayArriveUntil: v.number(),
			}),
			v.object({ kind: v.literal("ready") }),
			v.object({ kind: v.literal("deleting") }),
		),
		createdAt: v.number(),
	})
		.index("by_organization_workspace_state", ["organizationId", "workspaceId", "state.kind"])
		.index("by_thread_state", ["threadId", "state.kind"])
		.index("by_run_state", ["state.runId", "state.kind"])
		.index("by_state_putMayArriveUntil", ["state.kind", "state.putMayArriveUntil"])
		.index("by_workspaceBytesQuota", ["quotaIds.workspaceBytes"])
		.index("by_userBytesQuota", ["quotaIds.userBytes"])
		.index("by_workspaceObjectsQuota", ["quotaIds.workspaceObjects"]),

	/**
	 * One thread's right to read one stored output. A running tool attaches a `pending` owner; the
	 * reply save of the same run commits it. Run end removes the pending owners it left. Removing
	 * the last owner starts the object's deletion.
	 */
	ai_chat_output_owners: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.id("ai_chat_threads"),
		objectId: v.id("ai_chat_output_objects"),
		/**
		 * `sha256(runId:modelCallId:toolCallId)`: one tool call of one provider request of one run.
		 */
		opKey: v.string(),
		runId: v.id("ai_chat_runs"),
		state: v.union(v.literal("pending"), v.literal("committed")),
	})
		.index("by_thread_object", ["threadId", "objectId"])
		.index("by_thread", ["threadId"])
		.index("by_run_state", ["runId", "state"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One branch copy in progress. `thread_branch` creates the hidden target thread and this doc.
	 * Small steps first write the message ids from the anchor up to the root into pages, then copy
	 * the messages root first with their committed output owners, then publish the target. Publish
	 * deletes this doc. An aborted copy stays until the target's drain deletes it.
	 */
	ai_chat_thread_copies: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		sourceThreadId: v.id("ai_chat_threads"),
		targetThreadId: v.id("ai_chat_threads"),
		/**
		 * The creator and membership captured at the start. Every step checks them again.
		 */
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		state: v.union(
			v.object({
				kind: v.literal("building"),
				/**
				 * The next message to add while walking up. null when the root was added.
				 */
				nextMessageId: v.union(v.id("ai_chat_threads_messages_aisdk_5"), v.null()),
				pageCount: v.number(),
			}),
			v.object({
				kind: v.literal("copying"),
				/**
				 * Pages hold anchor-first ids, so copying walks from the last id of the last page down.
				 */
				page: v.number(),
				index: v.number(),
				/**
				 * The copy of the last copied message: the parent of the next copy.
				 */
				parentId: v.union(v.id("ai_chat_threads_messages_aisdk_5"), v.null()),
			}),
			v.object({ kind: v.literal("aborted") }),
		),
		expiresAt: v.number(),
	})
		.index("by_source", ["sourceThreadId"])
		.index("by_target", ["targetThreadId"])
		.index("by_state_expiresAt", ["state.kind", "expiresAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Message ids of one branch copy, anchor first, at most 1,000 per page. Convex caps arrays at
	 * 8,192 items, so one list cannot hold a long chat.
	 */
	ai_chat_thread_copy_pages: defineTable({
		copyId: v.id("ai_chat_thread_copies"),
		page: v.number(),
		messageIds: v.array(v.id("ai_chat_threads_messages_aisdk_5")),
	}).index("by_copy_page", ["copyId", "page"]),

	/**
	 * One named Bash shell of a creator-private thread.
	 * A thread has at most 10 shells. `state: null` means a fresh interpreter.
	 */
	ai_chat_bash_shells: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),
		threadId: v.id("ai_chat_threads"),
		name: v.string(),
		cwd: v.string(),
		cwdTarget: v.union(files_pending_target_validator, v.null()),
		state: v.union(bash_shell_state_validator, v.null()),
		/**
		 * Running totals over the transcript entries, so a trim never scans them.
		 */
		transcriptBytes: v.number(),
		transcriptEntries: v.number(),
		/**
		 * The next transcript entry sequence number.
		 */
		transcriptSeq: v.number(),
		updatedBy: v.id("users"),
		updatedAt: v.number(),
	})
		.index("by_thread_name", ["threadId", "name"])
		.index("by_cwdTarget", ["cwdTarget.kind", "cwdTarget.id"])
		.index("by_organization_workspace_thread", ["organizationId", "workspaceId", "threadId"]),

	/**
	 * One transcript entry of a shell: a call or a job, with its command and output. A transcript
	 * is up to 1 MiB, the same as one Convex document, so it cannot be one document.
	 */
	ai_chat_bash_shell_transcripts: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),
		threadId: v.id("ai_chat_threads"),
		shellId: v.id("ai_chat_bash_shells"),
		seq: v.number(),
		text: v.string(),
		/**
		 * UTF-8 bytes of `text`, measured with TextEncoder. Never a character count.
		 */
		bytes: v.number(),
	})
		.index("by_shell_seq", ["shellId", "seq"])
		.index("by_organization_workspace_thread", ["organizationId", "workspaceId", "threadId"]),

	/**
	 * Exact browser calls keep a safe receipt. Page data stays in the current turn.
	 */
	ai_chat_browser_invocations: defineTable({
		...ai_chat_browser_source_validator.fields,
		toolCallId: v.string(),
		operationHash: v.string(),
		mode: v.union(v.literal("file"), v.literal("web")),
		operationKind: v.union(v.literal("run"), v.literal("management")),
		runnerSessionId: v.union(v.string(), v.null()),
		openingSessionId: v.union(v.id("files_browser_sessions"), v.null()),
		browserIntent: browser_intent_validator,
		resource: v.union(ai_chat_browser_resource_validator, v.null()),
		commandId: v.string(),
		status: v.union(v.literal("running"), v.literal("interrupted"), v.literal("finished")),
		deadlineAt: v.number(),
		receiptResolutionDeadline: v.number(),
		createdAt: v.number(),
		finishedAt: v.optional(v.number()),
		resultExpiresAt: v.optional(v.number()),
		result: v.optional(ai_chat_browser_result_validator),
	})
		.index("by_thread_toolCall", ["threadId", "toolCallId"])
		.index("by_commandId", ["commandId"])
		.index("by_openingSession", ["openingSessionId"])
		.index("by_deadlineAt", ["deadlineAt"])
		.index("by_status_deadlineAt", ["status", "deadlineAt"])
		.index("by_resultExpiresAt", ["resultExpiresAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	ai_chat_bash_invocations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.id("ai_chat_threads"),
		toolCallId: v.string(),
		commandHash: v.string(),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		browserIntent: v.optional(browser_intent_validator),
		sourceMessageId: v.optional(v.id("ai_chat_threads_messages_aisdk_5")),
		/**
		 * The run and generation of a foreground call. Its writes are refused after Stop. Null on a
		 * background job: a job keeps running after its launching run ends.
		 */
		run: v.union(ai_chat_run_fence_validator, v.null()),
		/**
		 * The reply node whose tool call started this job, or its parent job's origin. The job's
		 * finish belongs to that branch. Null on a foreground call.
		 */
		originReplyId: v.union(v.id("ai_chat_threads_messages_aisdk_5"), v.null()),
		status: v.union(v.literal("running"), v.literal("interrupted"), v.literal("finished")),
		deadlineAt: v.number(),
		transferDeadlineAt: v.number(),
		finishedAt: v.optional(v.number()),
		/**
		 * When a background job stored its system finish message in the thread. Both the settle and a
		 * late worker result try to write. A settle during a run still stores the message; it only
		 * skips the wake run. This is what keeps them to one message. Missing means no finish message was
		 * stored. It cannot live inside `job`: the wake runs after the patch that empties `job`, and
		 * it holds the copy from before that patch, so a nested write would store `script` and
		 * `shellState` again.
		 */
		wakeNotifiedAt: v.optional(v.number()),
		resultExpiresAt: v.optional(v.number()),
		result: v.optional(ai_chat_bash_result_validator),
		/**
		 * Present on a background job row (`cmd &`), missing on a foreground call. `script` and
		 * `shellState` become `null` once the job ends, by the finish or by the settle: a patched document
		 * is validated again, so a required field cannot be removed, only emptied.
		 */
		job: v.optional(
			v.object({
				jobNumber: v.number(),
				shellId: v.id("ai_chat_bash_shells"),
				/**
				 * The call or job that launched this job.
				 */
				parentInvocationId: v.id("ai_chat_bash_invocations"),
				commandNumber: v.number(),
				script: v.union(v.string(), v.null()),
				/**
				 * Present after a pause: the statements the next run continues with. `script` keeps
				 * the whole script for the finish entry. Dropped when the job ends.
				 */
				resumeScript: v.optional(v.string()),
				/**
				 * Present after a pause: the command count the next run continues from. A launch and
				 * a file transfer are stored under a synthetic id made of this row and the command
				 * number, so a run that started counting at 0 again would find the earlier run's row
				 * and do nothing. Dropped when the job ends.
				 */
				resumeCommandNumber: v.optional(v.number()),
				/**
				 * Present after a pause: the jobs the earlier runs started. `wait` with no arguments
				 * waits for these, so a continuation would otherwise wait for nothing. Dropped when
				 * the job ends.
				 */
				resumeLaunchedJobNumbers: v.optional(v.array(v.number())),
				/**
				 * The cwd the next run starts in: the live cwd at the `&`, which can differ from the
				 * call's starting cwd, and after a pause the cwd the paused run ended in.
				 */
				startCwd: v.string(),
				startCwdTarget: v.union(files_pending_target_validator, v.null()),
				/**
				 * The state the next run seeds: a copy of the shell state at the `&`, and after a
				 * pause the snapshot the paused run ended with.
				 */
				shellState: v.union(bash_shell_state_validator, v.null()),
				allowDbFilesMkdir: v.boolean(),
				workId: v.union(vWorkId, v.null()),
				workerGeneration: v.number(),
				// Durable transfer waiting is excluded from the shell lifetime.
				excludedCopyWaitMs: v.optional(v.number()),
				// Keep the stored field name. Move uses the same continuation.
				copy: v.optional(
					v.union(
						v.object({
							phase: v.literal("admitting"),
							command: v.optional(v.literal("mv")),
							commandNumber: v.number(),
							lastArg: v.string(),
							sourceScope: files_transfer_scope_validator,
							destinationScope: files_transfer_scope_validator,
							sourceWorkspace: v.union(v.literal("current"), v.literal("personal")),
							destinationWorkspace: v.union(v.literal("current"), v.literal("personal")),
							targetParent: files_pending_parent_validator,
							targetPath: v.string(),
							targetName: v.union(v.string(), v.null()),
							missingParentNames: v.array(v.string()),
							conflictPolicy: files_transfer_conflict_policy_validator,
							expectedArgCount: v.number(),
							expectedSourceCount: v.number(),
							// Save expanded input before resolving source IDs.
							input: v.object({
								r2Key: v.string(),
								sha256: v.string(),
								byteCount: v.number(),
								sourceByteCount: v.number(),
								putMayArriveUntil: v.number(),
								recursive: v.boolean(),
								ready: v.boolean(),
								cursor: v.number(),
								startedAt: v.number(),
								lastSourceHash: v.union(v.string(), v.null()),
							}),
							pageCount: v.number(),
							argsCount: v.number(),
							sourcesCount: v.number(),
							sealed: v.boolean(),
							admissionDeadlineAt: v.number(),
							runId: v.union(v.id("files_transfer_runs"), v.null()),
						}),
						v.object({
							phase: v.literal("waiting"),
							command: v.optional(v.literal("mv")),
							commandNumber: v.number(),
							lastArg: v.string(),
							runId: v.id("files_transfer_runs"),
							waitStartedAt: v.number(),
						}),
						v.object({
							phase: v.literal("delivering"),
							command: v.optional(v.literal("mv")),
							commandNumber: v.number(),
							lastArg: v.string(),
							// Null when Copy admission refused before a transfer run existed.
							runId: v.union(v.id("files_transfer_runs"), v.null()),
							workId: vWorkId,
							result: v.object({ stdout: v.string(), stderr: v.string(), exitCode: v.number() }),
						}),
					),
				),
				find: v.optional(
					v.union(
						v.object({
							phase: v.literal("waiting"),
							queryId: v.id("files_type_queries"),
							step: v.number(),
							commandNumber: v.number(),
							expandedArgs: v.array(v.string()),
							lastArg: v.string(),
							shellPrefix: v.string(),
							dbPrefix: v.string(),
						}),
						v.object({
							phase: v.literal("delivering"),
							queryId: v.id("files_type_queries"),
							step: v.number(),
							commandNumber: v.number(),
							lastArg: v.string(),
							workId: vWorkId,
							result: v.object({ stdout: v.string(), stderr: v.string(), exitCode: v.number() }),
						}),
					),
				),
				watchdogId: v.union(v.id("_scheduled_functions"), v.null()),
				stopRequestedAt: v.union(v.number(), v.null()),
				/**
				 * Present only while the job runs and after its first flush. The settle that ends
				 * the job drops it: the result and the transcript carry the full output.
				 */
				liveOutput: v.optional(ai_chat_bash_job_live_output_validator),
				/**
				 * The model this job's wake run prefers: the launch set `wakeOnJobFinish`
				 * or a later `wait` armed it. Missing uses the default model. The finish
				 * message does not need this.
				 */
				wakeAgent: v.optional(v.object({ modelId: ai_chat_model_id_validator })),
				/**
				 * The run of the chat call that started this job, or of its parent job. Present only
				 * when that call could browse. The job's `browser` commands use this run's browser
				 * state, so they refuse once the run ends or is stopped.
				 */
				browserRun: v.optional(ai_chat_run_fence_validator),
			}),
		),
	})
		.index("by_thread_toolCall", ["threadId", "toolCallId"])
		.index("by_resultExpiresAt", ["resultExpiresAt"])
		// The user-deletion drain. Foreground rows have no `job`, so they sort first under a bare
		// `userId` prefix; query with `.gt("job.jobNumber", undefined)` to skip them.
		.index("by_user_job", ["userId", "job.jobNumber"])
		.index("by_organization_workspace_thread", ["organizationId", "workspaceId", "threadId"]),

	ai_chat_bash_job_copy_pages: defineTable({
		invocationId: v.id("ai_chat_bash_invocations"),
		commandNumber: v.number(),
		page: v.number(),
		sources: v.array(files_pending_target_validator),
	}).index("by_invocation_command_page", ["invocationId", "commandNumber", "page"]),

	ai_chat_bash_invocation_transfers: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		threadId: v.id("ai_chat_threads"),
		invocationId: v.id("ai_chat_bash_invocations"),
		commandNumber: v.number(),
		runId: v.id("files_transfer_runs"),
		activityId: v.id("activities"),
	})
		.index("by_invocation_commandNumber", ["invocationId", "commandNumber"])
		.index("by_organization_workspace_thread", ["organizationId", "workspaceId", "threadId"]),

	/**
	 * Each doc should be compatible with {@link ai_chat_UiMessage}.
	 *
	 * Keep this table name. It is stored data. It does not track the AI SDK major version.
	 * We removed the version from the TypeScript type names on purpose.
	 */
	ai_chat_threads_messages_aisdk_5: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),

		/**
		 * Root messages have `parentId: null`.
		 */
		parentId: v.union(v.id("ai_chat_threads_messages_aisdk_5"), v.null()),
		threadId: v.id("ai_chat_threads"),

		/**
		 * Necessary to link the optimistic update to the persisted message.
		 */
		clientGeneratedMessageId: v.string(),

		/**
		 * One {@link ai_chat_UiMessage}.
		 **/
		content: v.record(v.string(), v.any()),

		createdBy: v.id("users"),
		/** timestamp in milliseconds */
		updatedAt: v.number(),
		/**
		 * Set only on job finish messages: the invocation whose finish wrote this doc.
		 **/
		jobFinishInvocationId: v.optional(v.id("ai_chat_bash_invocations")),
		/**
		 * `streaming` while the reply node's run writes its steps. User and finish messages are
		 * `done` from the start.
		 */
		status: v.union(v.literal("streaming"), v.literal("done"), v.literal("stopped"), v.literal("failed")),
		/**
		 * The run of a reply node. A reply node keeps its parts in `ai_chat_run_steps`, and its
		 * `content` holds only the id, role and metadata. Null on user and finish messages.
		 */
		runId: v.union(v.id("ai_chat_runs"), v.null()),
		/**
		 * Raised by every step or status write of a reply node, so a client cache can tell a stale copy.
		 */
		version: v.number(),
		/**
		 * True on a job finish message that no run answered yet. The wake picks it later.
		 */
		wakePending: v.boolean(),
		/**
		 * The stored size of the node: its content, plus its steps for a reply node. History pages
		 * use it to stay within the model context and memory.
		 */
		bytes: v.number(),
	})
		.index("by_organization_workspace_thread", ["organizationId", "workspaceId", "threadId"])
		.index("by_thread_parent", ["threadId", "parentId"])
		.index("by_thread_wakePending", ["threadId", "wakePending"])
		.index("by_organization_workspace_thread_clientGeneratedMessageId", [
			"organizationId",
			"workspaceId",
			"threadId",
			"clientGeneratedMessageId",
		]),

	ai_chat_files: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),
		threadId: v.id("ai_chat_threads"),
		path: v.string(),
		kind: v.union(v.literal("file"), v.literal("directory"), v.literal("symlink")),
		/**
		 * POSIX mode bits from the scratch
		 * fs stat (e.g. 0o100644 file, 0o40755 directory),
		 * reapplied on hydrate
		 **/
		mode: v.number(),
		size: v.number(),
		/**
		 * Last-modified timestamp in milliseconds
		 * from the scratch fs stat, reapplied on hydrate
		 **/
		mtime: v.number(),
		/** Symlink target path,
		 * only present when kind is "symlink"
		 **/
		symlinkTargetPath: v.optional(v.string()),
	})
		.index("by_thread_path", ["threadId", "path"])
		.index("by_organization_workspace_thread_path", ["organizationId", "workspaceId", "threadId", "path"]),

	ai_chat_files_content: defineTable({
		organizationId: v.string(),
		workspaceId: v.string(),
		threadId: v.id("ai_chat_threads"),
		fileNodeId: v.id("ai_chat_files"),
		bytes: v.bytes(),
	})
		.index("by_fileNode", ["fileNodeId"])
		.index("by_organization_workspace_fileNode", ["organizationId", "workspaceId", "fileNodeId"])
		.index("by_thread_fileNode", ["threadId", "fileNodeId"]),

	// #endregion ai

	// #region ai code read budgets
	ai_chat_code_read_budgets: defineTable({
		threadId: v.id("ai_chat_threads"),
		userId: v.id("users"),
		remainingReadBytes: v.number(),
		expiresAt: v.number(),
	})
		.index("by_expiresAt", ["expiresAt"])
		.index("by_thread", ["threadId"])
		.index("by_user", ["userId"]),
	// #endregion ai code read budgets

	// #region public api
	public_api_grants: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.union(v.id("ai_chat_threads"), v.null()),
		principalKey: v.string(),
		tokenHash: v.string(),
		agentSource: v.union(ai_chat_workspaces_source_validator, v.null()),
		codeReadBudgetId: v.union(v.id("ai_chat_code_read_budgets"), v.null()),
		scopes: v.array(v.union(v.literal("files:list"), v.literal("files:read"), v.literal("files:download"))),
		remainingReadBytes: v.number(),
		pathPrefix: v.union(v.string(), v.null()),
		createdAt: v.number(),
		expiresAt: v.number(),
	})
		.index("by_tokenHash", ["tokenHash"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"])
		.index("by_thread", ["threadId"]),

	api_credentials: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		serviceAccountId: v.union(v.id("access_control_service_accounts"), v.null()),
		name: v.string(),
		keyId: v.string(),
		obfuscatedValue: v.string(),
		secretHash: v.string(),
		scopes: v.array(
			v.union(
				v.literal("files:list"),
				v.literal("files:read"),
				v.literal("files:write"),
				v.literal("files:permissions"),
				v.literal("files:read-only"),
				v.literal("files:publish"),
				v.literal("files:download"),
				v.literal("ai_chat:read"),
				v.literal("plugin_data:read"),
				v.literal("plugin_data:write"),
			),
		),
		createdAt: v.number(),
		revokedAt: v.union(v.number(), v.null()),
		/**
		 * Old usage time. New uses are written to `api_credentials_last_used`. The key list shows
		 * this value only when the key has no usage doc yet.
		 */
		lastUsedAt: v.union(v.number(), v.null()),
	})
		.index("by_keyId", ["keyId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_organization_workspace_user_revokedAt", ["organizationId", "workspaceId", "userId", "revokedAt"])
		.index("by_user", ["userId"]),

	/**
	 * When an API key was last used. It has its own table, so the once-a-minute write never touches
	 * the `api_credentials` doc that every file publish reads.
	 */
	api_credentials_last_used: defineTable({
		credentialId: v.id("api_credentials"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		lastUsedAt: v.number(),
	})
		.index("by_credential", ["credentialId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	/**
	 * In-flight `/api/v1/files/write` staging doc. Created with the asset docs before any R2 write,
	 * deleted atomically by the publish mutation. A surviving stage marks an unpublished write whose
	 * R2 objects and asset docs are safe to delete; publication deletes the stage first, so cleanup
	 * can never remove a published output. No `files_nodes` doc exists until publication.
	 */
	public_api_file_write_stages: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		force: v.boolean(),
		requestReadOnly: v.boolean(),
		/** Authoring user: the credential owner, or the plugin run's actorUserId. */
		userId: v.id("users"),
		/**
		 * Present only for plugin_run writes. Failure cleanup settles the linked started call.
		 */
		runId: v.optional(v.id("plugins_event_runs")),
		callId: v.optional(v.id("plugins_event_run_calls")),
		/**
		 * Present only for user_api_key writes. Publication revalidates the credential.
		 */
		credentialId: v.optional(v.id("api_credentials")),
		/**
		 * Present only for plugin_service writes; publication revalidates the sealed grant.
		 */
		grantId: v.optional(v.id("plugin_service_grants")),
		// Plugin writes require their accepted pair. API-key writes have no plugin pair.
		filePairId: v.optional(v.id("plugins_file_pairs")),
		/**
		 * Trusted own-file service preconditions, checked again with publication and its receipt.
		 */
		externalFileWrite: v.optional(
			v.object({
				writerId: v.id("plugins_external_file_writers"),
				writerGeneration: v.number(),
				operationId: v.string(),
				sequence: v.number(),
				contentHash: v.string(),
				expectedNodeId: v.union(v.id("files_nodes"), v.null()),
				expectedContentRevision: v.union(v.string(), v.null()),
				serviceSecretHash: v.string(),
				tokenHash: v.string(),
				contentType: v.string(),
				nonCollaborative: v.boolean(),
				requestReadOnly: v.boolean(),
				force: v.boolean(),
			}),
		),
		/**
		 * Normalized absolute target path. Parents are resolved again at publication.
		 */
		path: v.string(),
		/**
		 * The ID of the folder the caller expects right above the file, checked again at publication.
		 */
		expectedParentNodeId: v.optional(v.id("files_nodes")),
		/**
		 * True when the caller sent `unsharedOnly`, checked again at publication. Missing for every other write.
		 */
		unsharedOnly: v.optional(v.boolean()),
		overwrite: v.union(v.literal("replace"), v.literal("fail")),
		/**
		 * The type and document shape a created file gets. Settled at staging, so the publish
		 * mutation writes the same values the route built its content objects with.
		 */
		contentType: v.string(),
		yjsRootKind: v.union(v.literal("rich_text"), v.literal("plain_text")),
		yjsSnapshotAssetId: v.id("files_r2_assets"),
		/**
		 * Staged content. On publish it becomes the file's first version snapshot and the `node.assetId` target.
		 */
		contentSnapshotAssetId: v.id("files_r2_assets"),
		/**
		 * Stages older than this are crashed writes. The cleanup cron deletes them and their assets.
		 */
		expiresAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_expiresAt", ["expiresAt"])
		.index("by_run", ["runId"])
		.index("by_grant", ["grantId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),
	// #endregion public api

	// #region value store
	value_store: defineTable({
		value: v.string(),
		/**
		 * Copied here so reads need only this doc. Null means no expiry.
		 */
		expiresAt: v.union(v.number(), v.null()),
		metadataId: v.union(v.id("value_store_metadata"), v.null()),
		/**
		 * The owner. Values can hold private data, like file paths, so account deletion removes them.
		 */
		userId: v.id("users"),
	}).index("by_user", ["userId"]),
	/**
	 * Only expiring values have metadata, so cleanup scans small docs.
	 */
	value_store_metadata: defineTable({
		valueId: v.id("value_store"),
		expiresAt: v.number(),
	}).index("by_expiresAt", ["expiresAt"]),
	// #endregion value store

	// #region files
	files_index_states: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		contentRevision: v.number(),
		requestedRevision: v.number(),
		// Only the native Save door supplies a hash of the exact source bytes.
		nativeSave: v.union(v.object({ hash: v.string(), assetId: v.id("files_r2_assets") }), v.null()),
		requestedHeadId: v.union(v.id("files_saved_content_heads"), v.null()),
		publishedRevision: v.number(),
		publishedHeadId: v.union(v.id("files_saved_content_heads"), v.null()),
		// Move can publish rows it built outside the saved index worker.
		publishedInputs: v.union(
			v.object({
				contentRevision: v.number(),
				metadataMapId: v.union(v.id("files_metadata_maps"), v.null()),
				metadataRevision: v.union(v.number(), v.null()),
			}),
			v.null(),
		),
		activeRunId: v.union(v.id("files_index_runs"), v.null()),
		needsRun: v.boolean(),
		nextAttemptAt: v.number(),
		movePublication: v.union(
			v.object({
				cohortId: v.id("files_move_cohorts"),
				indexRevision: v.number(),
				contentRevision: v.number(),
				headId: v.union(v.id("files_saved_content_heads"), v.null()),
			}),
			v.null(),
		),
	})
		.index("by_fileNode", ["fileNodeId"])
		.index("by_needsRun_nextAttemptAt", ["needsRun", "nextAttemptAt"])
		.index("by_requestedHead", ["requestedHeadId"])
		.index("by_publishedHead", ["publishedHeadId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	files_index_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		indexRevision: v.number(),
		contentRevision: v.number(),
		contentHeadId: v.union(v.id("files_saved_content_heads"), v.null()),
		previousHeadId: v.union(v.id("files_saved_content_heads"), v.null()),
		rebuildText: v.boolean(),
		rebuildProperties: v.boolean(),
		textKind: files_saved_placement_fields.textKind,
		yjsSequence: v.optional(v.number()),
		placement: v.object({
			parentId: files_saved_placement_fields.parentId,
			kind: files_saved_placement_fields.kind,
			name: v.string(),
			sortName: v.string(),
			path: v.string(),
			treePath: v.string(),
			archiveOperationId: v.union(v.string(), v.null()),
			restrictedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
			isRestrictedScopeRoot: v.boolean(),
		}),
		phase: v.union(
			v.literal("prepare_candidates"),
			v.literal("ready"),
			v.literal("tag_text"),
			v.literal("tag_metadata"),
			v.literal("install_text"),
			v.literal("install_metadata"),
			v.literal("publish"),
			v.literal("cleanup_text"),
			v.literal("cleanup_metadata"),
			v.literal("cleanup_candidates"),
			v.literal("complete"),
		),
		cursor: v.union(v.string(), v.null()),
		nextPosition: v.number(),
		step: v.number(),
		generation: v.number(),
		nextAttemptAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
		admitted: v.boolean(),
		published: v.boolean(),
		aborting: v.boolean(),
		error: v.union(v.string(), v.null()),
	})
		.index("by_fileNode", ["fileNodeId"])
		.index("by_contentHead", ["contentHeadId"])
		.index("by_previousHead", ["previousHeadId"])
		.index("by_phase_nextAttemptAt", ["phase", "nextAttemptAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// A run freezes the full custom map. Deleting or recreating its source cannot change this copy.
	files_index_inputs: defineTable({
		runId: v.id("files_index_runs"),
		metadataMapId: v.union(v.id("files_metadata_maps"), v.null()),
		metadataRevision: v.union(v.number(), v.null()),
		entries: files_metadata_entries_validator,
	}).index("by_run", ["runId"]),

	// Detached docs never enter search indexes or metadata catalog counts.
	files_index_candidates: defineTable(
		v.union(
			v.object({
				runId: v.id("files_index_runs"),
				kind: v.literal("text"),
				position: v.number(),
				value: v.object({ ...files_plain_text_chunk_fields }),
			}),
			v.object({
				runId: v.id("files_index_runs"),
				kind: v.literal("metadata"),
				position: v.number(),
				value: v.object({ ...files_metadata_index_fields, ...files_metadata_committed_sort_fields }),
			}),
		),
	)
		.index("by_run_kind_position", ["runId", "kind", "position"])
		.index("by_run", ["runId"]),

	files_index_tickets: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		key: v.string(),
		/**
		 * The ticket's place in the queue: the time it was taken. Later roots of one Move, and later units of
		 * one Review, copy the place of the first one (`queueOrder` on their run). Tickets with the same
		 * place keep creation order.
		 */
		order: v.number(),
		owner: v.union(
			v.object({ kind: v.literal("index"), runId: v.id("files_index_runs") }),
			v.object({
				kind: v.literal("transfer"),
				runId: v.id("files_transfer_runs"),
				itemId: v.id("files_transfer_items"),
				fence: v.number(),
				attemptFence: v.number(),
			}),
			v.object({
				kind: v.literal("review"),
				runId: v.id("files_pending_update_runs"),
				unitId: v.id("files_pending_update_run_units"),
				planEpoch: v.number(),
				fence: v.number(),
				attemptFence: v.number(),
			}),
		),
	})
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_organization_workspace_order", ["organizationId", "workspaceId", "order"])
		.index("by_organization_workspace_key", ["organizationId", "workspaceId", "key"]),

	files_move_workspace_slots: defineTable(
		v.union(
			v.object({
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				cohortId: v.null(),
				indexRunId: v.id("files_index_runs"),
				visibleView: files_move_view_validator,
				migrationDirection: v.union(v.literal("to_cohort"), v.literal("to_normal")),
			}),
			v.object({
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				cohortId: v.null(),
			}),
			v.object({
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				cohortId: v.id("files_move_cohorts"),
				// Tree pages read this copy, so they do not run again on every Move step.
				visibleView: files_move_view_validator,
				migrationDirection: v.union(v.literal("to_cohort"), v.literal("to_normal")),
			}),
		),
	)
		.index("by_workspace", ["organizationId", "workspaceId"])
		.index("by_workspace_cohort", ["organizationId", "workspaceId", "cohortId"]),

	/**
	 * Saved search pages restart when this number changes. A Move changes it once per cleaned node, so
	 * it has its own doc: tree pages read the slot, and do not run again for each change.
	 */
	files_move_search_generations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		searchGeneration: v.number(),
	}).index("by_workspace", ["organizationId", "workspaceId"]),

	files_move_cohorts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		origin: v.union(
			v.object({
				kind: v.literal("transfer"),
				runId: v.id("files_transfer_runs"),
				itemId: v.id("files_transfer_items"),
			}),
			v.object({
				kind: v.literal("review"),
				runId: v.id("files_pending_update_runs"),
				unitId: v.id("files_pending_update_run_units"),
				planEpoch: v.number(),
			}),
		),
		fence: v.number(),
		attemptFence: v.number(),
		workId: v.union(vWorkId, v.null()),
		deadlineAt: v.number(),
		reviewDeadlineAt: v.number(),
		phase: v.union(
			...(
				["planning", "staging", "validating", "ready", "published", "aborting", "finishing", "complete"] as const
			).map((phase) => v.literal(phase)),
		),
		visibleView: files_move_view_validator,
		step: v.number(),
		// Absent when this group has no scheduled run. One action owns its whole chain.
		runJob: v.optional(v.object({ id: v.id("_scheduled_functions"), step: v.number(), generation: v.number() })),
		workPhase: v.union(
			...(
				[
					"items",
					"rename_parents",
					"descendants",
					"headers",
					"owners_collect",
					"owners_closure",
					"content",
					"media",
					"sides",
					"owners_stage",
					"validate",
					"publish",
					"finish_content",
					"finish_owners",
					"finish_sides",
					"finish_nodes",
					"release",
					"abort_content",
					"abort_owners",
					"abort_sides",
					"abort_nodes",
					"complete",
				] as const
			).map((phase) => v.literal(phase)),
		),
		operationTime: v.number(),
		publishedAt: v.union(v.number(), v.null()),
		itemCount: v.number(),
		stagedItemCount: v.number(),
		validatedItemCount: v.number(),
		pendingWorkCount: v.number(),
		affectedNodeCount: v.number(),
		materializedNodeCount: v.number(),
		proofEpoch: v.number(),
		clockPins: files_move_clock_pins_validator,
		billedUserId: v.id("users"),
		contentCostCents: v.number(),
		storedByteDelta: v.number(),
		storedFileCount: v.number(),
		billingApplied: v.boolean(),
		privateByteDelta: v.number(),
		privateNodeDelta: v.number(),
		privateAccountingApplied: v.boolean(),
		planningCursor: v.union(v.string(), v.null()),
		stagingCursor: v.union(v.string(), v.null()),
		validationCursor: v.union(v.string(), v.null()),
		cleanupCursor: v.union(v.string(), v.null()),
		errorCode: v.union(v.string(), v.null()),
		errorMessage: v.union(v.string(), v.null()),
		conflictItemId: v.union(v.id("files_move_cohort_items"), v.null()),
		/**
		 * Repair steps that failed in a row. Each one doubles the wait before the next try.
		 */
		repairFailureCount: v.optional(v.number()),
		/**
		 * A failed repair does not try again before this time.
		 */
		repairNextRetryAt: v.optional(v.number()),
		/**
		 * The error of the last failed repair step.
		 */
		repairLastError: v.optional(v.object({ name: v.string(), message: v.string() })),
	})
		.index("by_origin_run", ["origin.kind", "origin.runId"])
		.index("by_repair_failure_count", ["repairFailureCount"])
		.index("by_deadline", ["phase", "deadlineAt"])
		.index("by_user", ["userId"]),

	files_move_slot_claims: defineTable({
		cohortId: v.id("files_move_cohorts"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		parentId: files_saved_placement_fields.parentId,
		name: v.string(),
		beforeNodeId: v.union(v.id("files_nodes"), v.null()),
		afterNodeId: v.union(v.id("files_nodes"), v.null()),
	})
		.index("by_workspace_slot", ["organizationId", "workspaceId", "parentId", "name"])
		.index("by_cohort", ["cohortId"]),

	files_move_waiters: defineTable({
		cohortId: v.id("files_move_cohorts"),
		worker: v.union(
			v.object({ kind: v.literal("content"), id: v.id("files_content_materialization_jobs"), userId: v.id("users") }),
			v.object({
				kind: v.literal("content_cleanup"),
				logOwnerId: v.id("files_saved_content_heads"),
				id: v.id("files_yjs_docs_last_sequences"),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				nodeId: v.id("files_nodes"),
				throughSequence: v.number(),
			}),
			v.object({ kind: v.literal("yjs_task"), id: v.id("files_yjs_cleanup_tasks") }),
			v.object({ kind: v.literal("discard_head"), id: v.id("files_saved_content_heads") }),
			v.object({
				kind: v.literal("yjs_covered"),
				logOwnerId: v.id("files_saved_content_heads"),
				id: v.id("files_r2_assets"),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				nodeId: v.id("files_nodes"),
				throughSequence: v.number(),
				expectedActiveYjsLastSequenceId: v.optional(v.id("files_yjs_docs_last_sequences")),
				putMayArriveUntil: v.optional(v.number()),
			}),
			v.object({ kind: v.literal("subtree"), id: v.id("files_subtree_ops") }),
			v.object({ kind: v.literal("write_policy"), id: v.id("files_write_policy_runs") }),
			v.object({ kind: v.literal("review"), id: v.id("files_pending_update_runs"), fence: v.number() }),
			v.object({
				kind: v.literal("pending_hold_release"),
				id: v.id("files_pending_holds"),
				producer: v.union(
					v.object({ kind: v.literal("files_transfer_run"), id: v.id("files_transfer_runs") }),
					v.object({ kind: v.literal("files_pending_update_run"), id: v.id("files_pending_update_runs") }),
				),
			}),
			v.object({
				kind: v.literal("upload"),
				id: v.id("files_r2_assets"),
				resume: v.union(
					v.object({
						kind: v.literal("event"),
						r2Key: v.string(),
						size: v.number(),
						etag: v.optional(v.string()),
						eventId: v.string(),
					}),
					v.object({ kind: v.literal("conversion"), eventId: v.string() }),
				),
			}),
		),
		createdAt: v.number(),
	})
		.index("by_cohort", ["cohortId"])
		.index("by_worker", ["worker.kind", "worker.id"]),

	files_move_source_reservations: defineTable({
		cohortId: v.id("files_move_cohorts"),
		source: v.union(
			...files_pending_target_validator.members,
			v.object({ kind: v.literal("proposal"), id: v.id("files_pending_updates") }),
			v.object({ kind: v.literal("receipt"), id: v.id("files_pending_node_publish_receipts") }),
		),
		mode: v.union(
			v.literal("placement"),
			v.literal("children"),
			v.literal("subtree"),
			v.literal("proposal"),
			v.literal("receipt"),
		),
		userId: v.union(v.id("users"), v.null()),
		generation: v.number(),
	})
		.index("by_source", ["source.kind", "source.id"])
		.index("by_cohort", ["cohortId"]),

	// Stage each claim with its asset reference. Release it after every cohort-only reference is gone.
	files_move_asset_claims: defineTable({
		cohortId: v.id("files_move_cohorts"),
		assetId: v.id("files_r2_assets"),
	})
		.index("by_asset", ["assetId"])
		.index("by_cohort", ["cohortId"]),

	files_move_cohort_nodes: defineTable({
		cohortId: v.id("files_move_cohorts"),
		nodeId: v.id("files_nodes"),
		order: v.number(),
		role: v.union(
			v.literal("selected"),
			v.literal("descendant"),
			v.literal("replacement"),
			v.literal("anchor"),
			v.literal("allocated"),
			v.literal("derived"),
		),
		itemId: v.union(v.id("files_move_cohort_items"), v.null()),
		beforePlaceId: v.union(v.id("files_saved_places"), v.null()),
		afterPlaceId: v.union(v.id("files_saved_places"), v.null()),
		sourceContentVersion: v.union(files_content_version_validator, v.null()),
		status: v.union(
			v.literal("planned"),
			v.literal("reserved"),
			v.literal("staged"),
			v.literal("validated"),
			v.literal("materialized"),
		),
		validatedEpoch: v.union(v.number(), v.null()),
		sourceReservationId: v.union(v.id("files_move_source_reservations"), v.null()),
	})
		.index("by_cohort_node", ["cohortId", "nodeId"])
		.index("by_cohort_order", ["cohortId", "order"])
		.index("by_cohort_status_order", ["cohortId", "status", "order"]),

	files_move_cohort_items: defineTable({
		cohortId: v.id("files_move_cohorts"),
		order: v.number(),
		origin: v.union(
			v.object({ kind: v.literal("transfer"), itemId: v.id("files_transfer_items") }),
			v.object({ kind: v.literal("review"), itemId: v.id("files_pending_update_run_items") }),
		),
		pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
		reviewedRevision: v.union(v.number(), v.null()),
		selectedContentStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
		target: files_pending_target_validator,
		privateVersion: files_move_private_version_validator,
		nodeRecordId: v.id("files_move_cohort_nodes"),
		/**
		 * A delete the user approved ignoring Read-only. Its selected and descendant records skip only the
		 * Read-only flag.
		 */
		ignoreReadOnly: v.optional(v.literal(true)),
		afterProposal: v.union(files_pending_update_header_validator, v.null()),
		contentId: v.union(v.id("files_move_cohort_content"), v.null()),
		replacementItemId: v.union(v.id("files_move_cohort_items"), v.null()),
		status: v.union(v.literal("planned"), v.literal("staged"), v.literal("validated"), v.literal("materialized")),
		validatedEpoch: v.union(v.number(), v.null()),
		billingState: v.union(v.literal("none"), v.literal("pending"), v.literal("sent"), v.literal("payer_missing")),
	})
		.index("by_cohort_order", ["cohortId", "order"])
		.index("by_cohort_proposal", ["cohortId", "pendingUpdateId"])
		.index("by_cohort_target", ["cohortId", "target.kind", "target.id"])
		.index("by_cohort_status_order", ["cohortId", "status", "order"]),

	files_move_cohort_content: defineTable({
		cohortId: v.id("files_move_cohorts"),
		itemId: v.id("files_move_cohort_items"),
		operationBatchId: v.union(v.id("files_pending_update_operation_batches"), v.null()),
		nodeId: v.id("files_nodes"),
		// File Review captures both owners. Folders and completed unowned history have none.
		beforeHeadId: v.optional(v.id("files_saved_content_heads")),
		afterHeadId: v.optional(v.id("files_saved_content_heads")),
		// At most three states, two assets, and one private node. Captured before publication.
		// Present once preparation seals.
		consumedResources: v.optional(
			v.array(
				v.union(
					v.object({ kind: v.literal("state"), id: v.id("files_pending_update_yjs_states") }),
					v.object({ kind: v.literal("asset"), id: v.id("files_r2_assets"), r2Key: v.string() }),
					v.object({ kind: v.literal("node"), id: v.id("files_pending_nodes") }),
				),
			),
		),
		pendingUpdateId: v.id("files_pending_updates"),
		reviewedRevision: v.number(),
		selectedContentStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
		prepared: v.union(files_pending_prepared_content_validator, v.null()),
		phase: v.union(
			...(
				[
					"preparing",
					"sources",
					"text",
					"plain_text",
					"updates",
					"pending_text",
					"pending_plain_text",
					"metadata",
					"seal",
					"sealed",
				] as const
			).map((phase) => v.literal(phase)),
		),
		phaseCursor: v.union(v.string(), v.null()),
		nextChunkIndex: v.number(),
		/**
		 * The bounds of every chunk of the text that the current text phase saves, as 5 Uint32 values per
		 * chunk: start, end, first line, last line and flags. The first page chunks the whole text once, and
		 * later pages read their bounds here. Cleared when the phase moves on.
		 */
		chunkBounds: v.optional(v.bytes()),
		acceptedTextInputId: v.union(v.id("files_pending_update_text_inputs"), v.null()),
		unstagedTextInputId: v.union(v.id("files_pending_update_text_inputs"), v.null()),
		acceptedTextDigest: v.union(v.string(), v.null()),
		sourceSnapshotSequence: v.union(v.number(), v.null()),
		afterYjsSnapshotAssetId: v.union(v.id("files_r2_assets"), v.null()),
		preparationFence: v.number(),
		storageBytes: v.number(),
		storageResourceCount: v.number(),
		privateByteDelta: v.number(),
		privateNodeDelta: v.number(),
		privateAccountingAdded: v.boolean(),
		storedByteDelta: v.number(),
		storedUpload: v.boolean(),
		previousVersion: v.union(
			v.object({
				assetId: v.id("files_r2_assets"),
				size: v.number(),
				contentType: v.string(),
				yjsRootKind: v.union(v.literal("rich_text"), v.literal("plain_text"), v.null()),
				collaborationEnabled: v.boolean(),
			}),
			v.null(),
		),
		acceptedVersion: v.union(
			v.object({
				assetId: v.id("files_r2_assets"),
				size: v.number(),
				contentType: v.string(),
				yjsRootKind: v.union(v.literal("rich_text"), v.literal("plain_text"), v.null()),
				collaborationEnabled: v.boolean(),
			}),
			v.null(),
		),
		previousVersionSnapshotId: v.union(v.id("files_snapshots"), v.null()),
		acceptedVersionSnapshotId: v.union(v.id("files_snapshots"), v.null()),
		beforeContentVersion: v.union(files_content_version_validator, v.null()),
		afterContentVersion: v.union(files_content_version_validator, v.null()),
		afterSnapshotId: v.union(v.id("files_yjs_snapshots"), v.null()),
		afterStatsId: v.union(v.id("file_stats"), v.null()),
		afterAssetId: v.union(v.id("files_r2_assets"), v.null()),
		trustedStageId: v.union(v.id("files_yjs_trusted_update_stages"), v.null()),
		nextSequence: v.union(v.number(), v.null()),
		partialFamily: v.union(files_pending_prepared_state_family_validator, v.null()),
		sealed: v.boolean(),
		proofEpoch: v.number(),
		costCents: v.number(),
		afterSequence: v.union(
			v.object({
				lastSequenceId: v.id("files_yjs_docs_last_sequences"),
				lastSequence: v.number(),
				lineageGeneration: v.number(),
				unmaterializedUpdateCount: v.number(),
				unmaterializedUpdateBytes: v.number(),
			}),
			v.null(),
		),
		mediaProof: v.union(
			v.object({
				proofEpoch: v.number(),
				reviewedRevision: v.number(),
				selectedContentStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
				textDigest: v.string(),
				dependencySet: files_move_dependency_set_validator,
				expectedCount: v.number(),
				validatedCount: v.number(),
				sealed: v.boolean(),
			}),
			v.null(),
		),
		preparedMediaSet: files_move_dependency_set_validator,
	})
		.index("by_cohort_node", ["cohortId", "nodeId"])
		.index("by_cohort_proposal", ["cohortId", "pendingUpdateId"]),

	files_move_owner_work: defineTable({
		cohortId: v.id("files_move_cohorts"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		order: v.number(),
		pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
		reviewedRevision: v.union(v.number(), v.null()),
		privateVersion: files_move_private_version_validator,
		nodeRecordId: v.union(v.id("files_move_cohort_nodes"), v.null()),
		beforeHideId: v.union(v.id("files_pending_hides"), v.null()),
		afterHideId: v.union(v.id("files_pending_hides"), v.null()),
		beforePlaceId: v.union(v.id("files_pending_places"), v.null()),
		afterPlaceId: v.union(v.id("files_pending_places"), v.null()),
		status: v.union(
			v.literal("queued"),
			v.literal("planned"),
			v.literal("staged"),
			v.literal("validated"),
			v.literal("materialized"),
		),
		dependencyCursor: v.union(v.string(), v.null()),
		fieldCursor: v.union(v.string(), v.null()),
		generation: v.number(),
		validatedEpoch: v.union(v.number(), v.null()),
	})
		.index("by_cohort_owner_target", ["cohortId", "userId", "target.kind", "target.id"])
		.index("by_cohort_status_order", ["cohortId", "status", "order"])
		.index("by_cohort_order", ["cohortId", "order"]),

	files_move_work_ranges: defineTable({
		cohortId: v.id("files_move_cohorts"),
		key: v.string(),
		nodeRecordId: v.union(v.id("files_move_cohort_nodes"), v.null()),
		ownerWorkId: v.union(v.id("files_move_owner_work"), v.null()),
		order: v.number(),
		kind: v.union(
			...(
				[
					"saved_subtree",
					"source_owners",
					"owner_saved_folders",
					"pending_children",
					"pending_moves",
					"owner_prefix",
					"pathless",
					"metadata",
					"updater",
					"shares",
					"text",
					"plain_text",
					"yjs_updates",
					"hides",
					"places",
					"place_fields",
					"list_rows",
					"list_keys",
					"receipts",
					"links",
					"media",
					"finish",
				] as const
			).map((kind) => v.literal(kind)),
		),
		range: v.union(
			v.object({ kind: v.literal("node"), nodeId: v.id("files_nodes") }),
			v.object({ kind: v.literal("owner"), userId: v.id("users"), target: files_pending_target_validator }),
			v.object({ kind: v.literal("parent"), userId: v.id("users"), parent: files_pending_parent_validator }),
			v.object({ kind: v.literal("prefix"), userId: v.id("users"), prefix: v.string() }),
			v.object({ kind: v.literal("cohort") }),
		),
		phase: v.union(
			...(["collect", "plan", "stage", "validate", "abort", "finish", "wake", "frontier"] as const).map((phase) =>
				v.literal(phase),
			),
		),
		status: v.union(v.literal("queued"), v.literal("running"), v.literal("complete")),
		cursor: v.union(v.string(), v.null()),
		generation: v.number(),
		attemptFence: v.number(),
		workId: v.union(vWorkId, v.null()),
		nextAttemptAt: v.number(),
		processedCount: v.number(),
	})
		.index("by_cohort_key", ["cohortId", "key"])
		.index("by_cohort_phase_status_order", ["cohortId", "phase", "status", "order"])
		.index("by_cohort_order", ["cohortId", "order"]),

	files_move_owner_list_keys: defineTable({
		cohortId: v.id("files_move_cohorts"),
		userId: v.id("users"),
		listKey: v.union(v.literal("all"), v.literal("own"), v.id("ai_chat_threads")),
		beforeKeyId: v.union(v.id("files_pending_list_keys"), v.null()),
		afterKeyId: v.union(v.id("files_pending_list_keys"), v.null()),
	})
		.index("by_cohort_owner_key", ["cohortId", "userId", "listKey"])
		.index("by_cohort", ["cohortId"]),

	/**
	 * The `before` and `after` copy of each node a Move moves. Nodes store their path and the folders
	 * above them, so a big Move rewrites more docs than one transaction can write. A folder with places
	 * reads the copy that the workspace slot selects, and one small switch shows the whole Move at once.
	 *
	 * Do not replace this with parent links only. Search needs the stored ancestors, recursive reads need
	 * the stored paths, and access checks need the stored scopes. See "Why a Move stages two views" in
	 * the files-explorer-tree skill.
	 */
	files_saved_places: defineTable({
		cohortId: v.id("files_move_cohorts"),
		view: files_move_view_validator,
		nodeId: v.id("files_nodes"),
		// Files keep their content owner across location views. Folders have none.
		contentHeadId: v.optional(v.id("files_saved_content_heads")),
		nodeCreationTime: v.number(),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		...files_saved_placement_fields,
		contentId: v.union(v.id("files_move_cohort_content"), v.null()),
	})
		.index("by_organization_workspace_parent", ["organizationId", "workspaceId", "parentId"])
		.index("by_cohort_view_node", ["cohortId", "view", "nodeId"])
		.index("by_view_archive_tree", ["cohortId", "view", "archiveOperationId", "treePath"])
		.index("by_view_path_archive", ["cohortId", "view", "path", "archiveOperationId", "nodeCreationTime", "nodeId"])
		.index("by_view_parent_name", ["cohortId", "view", "parentId", "name", "nodeCreationTime", "nodeId"])
		.index("by_view_parent_archive_name", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_kind_name", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"kind",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_kind_ext_name", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"kind",
			"lowercaseExtension",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_restricted_kind_sort_name", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"sortName",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_restricted_kind_created", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_restricted_kind_updated", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"updatedAt",
			"sortName",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_restricted_kind_ext", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"lowercaseExtension",
			"sortName",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_restricted_kind_size", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"contentByteSize",
			"sortName",
			"name",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_parent_archive_updated", [
			"cohortId",
			"view",
			"parentId",
			"archiveOperationId",
			"updatedAt",
			"nodeCreationTime",
			"nodeId",
		])
		// The Move views of the `files_nodes.by_org_ws_scope_archive_*` indexes.
		.index("by_view_scope_archive_tree", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_scope_archive_kind_tree", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"kind",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_scope_archive_kind_ext_tree", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"kind",
			"lowercaseExtension",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_scope_archive_family_tree", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"contentTypeFamily",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_scope_archive_essence_tree", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"contentTypeEssence",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_scope_archive_updated", [
			"cohortId",
			"view",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"updatedAt",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_archive_contentTypeFamily_tree", [
			"cohortId",
			"view",
			"archiveOperationId",
			"contentTypeFamily",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_archive_contentTypeEssence_tree", [
			"cohortId",
			"view",
			"archiveOperationId",
			"contentTypeEssence",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_archive_restricted_tree", [
			"cohortId",
			"view",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.index("by_view_space_name", ["cohortId", "view", "archiveOperationId", "nameSpaceId", "name"])
		// The Move view of `files_nodes.by_org_ws_parentScope_archive_treePath`.
		.index("by_view_parentScope_archive_tree", [
			"cohortId",
			"view",
			"parentScopeNodeId",
			"archiveOperationId",
			"treePath",
			"nodeCreationTime",
			"nodeId",
		])
		.searchIndex("search_name", {
			searchField: "name",
			filterFields: [
				"cohortId",
				"view",
				"archiveOperationId",
				"kind",
				"ancestor1",
				"ancestor2",
				"ancestor3",
				"ancestor4",
				"ancestor5",
				"ancestor6",
				"ancestor7",
				"ancestor8",
				"ancestor9",
				"ancestor10",
				"ancestor11",
				"nameSpaceId",
			],
		}),

	// Null workspace covers organization-wide access changes without per-workspace writes.
	files_media_validation_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		revision: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// New files and replaced content advance this clock instead of the one above. Media proofs pin both.
	// A Move pins only the one above, so new files elsewhere in the workspace do not stop it.
	files_content_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		revision: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// A set owns its mapping docs, not the referenced media assets.
	files_media_dependency_sets: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		owner: v.union(
			v.object({ kind: v.literal("capture"), itemId: v.id("files_transfer_items") }),
			v.object({ kind: v.literal("cohort_content"), contentId: v.id("files_move_cohort_content") }),
			v.object({ kind: v.literal("cleanup") }),
		),
		generation: v.number(),
		expectedCount: v.number(),
		count: v.number(),
		sealed: v.boolean(),
		captureProof: v.optional(
			v.object({
				attempt: v.number(),
				workId: vWorkId,
				sourceTextDigest: v.string(),
				textDigest: v.union(v.string(), v.null()),
				validatedCount: v.number(),
				...files_media_validation_versions_validator.fields,
			}),
		),
	})
		.index("by_owner_kind", ["owner.kind"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	files_media_dependencies: defineTable({
		setId: v.id("files_media_dependency_sets"),
		order: v.number(),
		sourceSrc: v.string(),
		dependency: v.union(files_media_dependency_validator, files_media_kept_link_validator),
	})
		.index("by_set_order", ["setId", "order"])
		.index("by_set_sourceSrc", ["setId", "sourceSrc"])
		.index("by_set_src", ["setId", "dependency.src"])
		.index("by_target", ["dependency.target.kind", "dependency.target.id"]),

	/** A paged review must see the same owner's proposal set at its final fence. */
	files_pending_review_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		revision: v.number(),
	})
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"]),

	files_pending_review_facts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		pendingUpdateId: v.id("files_pending_updates"),
		proposalRevision: v.number(),
		target: files_pending_target_validator,
		cohortId: v.union(v.id("files_move_cohorts"), v.null()),
		view: v.union(v.literal("normal"), v.literal("before"), v.literal("after")),
		sourcePath: v.union(v.string(), v.null()),
		sourceTreePath: v.union(v.string(), v.null()),
		destinationPath: v.union(v.string(), v.null()),
		destinationTreePath: v.union(v.string(), v.null()),
		structuralKind: v.union(v.literal("none"), v.literal("move"), v.literal("archive")),
		/**
		 * No longer written: filling it read the fact state, which conflicted with review pin renewals.
		 * Old docs may still have it. Remove it in a later cleanup.
		 */
		sourcePlacementRevision: v.optional(v.number()),
	})
		.index("by_proposal_view", ["pendingUpdateId", "cohortId", "view"])
		.index("by_cohort_view", ["cohortId", "view"])
		.index("by_org_ws", ["organizationId", "workspaceId"]),

	files_pending_review_fact_state: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		structureRevision: v.number(),
		pendingJobCount: v.number(),
		/**
		 * When a review plan's pin on `structureRevision` ends. Saved-tree changes advance the revision
		 * only while a pin is live. Missing means no plan has pinned it yet.
		 */
		structurePinnedUntil: v.optional(v.number()),
	}).index("by_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One live indexed MIME search. Only requested searches own this state.
	 * Source docs stay shared; stream and resolver work live in separate docs.
	 */
	files_type_queries: defineTable({
		organizationId: files_committed_index_fields.organizationId,
		workspaceId: files_committed_index_fields.workspaceId,
		userId: v.id("users"),
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		// Present only for the exact temporary tree pinned by the plugin review host.
		pluginReviewRoot: v.optional(v.string()),
		overlay: v.boolean(),
		rootPath: v.string(),
		contentType: v.string(),
		directoriesOnly: v.boolean(),
		limit: v.number(),
		expiresAt: v.number(),
		state: v.union(v.literal("preparing"), v.literal("running"), v.literal("done"), v.literal("canceled")),
		root: v.union(files_pending_parent_validator, v.null()),
		pin: v.union(v.string(), v.null()),
		resolverGeneration: v.number(),
		step: v.number(),
		lease: v.union(v.object({ token: v.string(), until: v.number() }), v.null()),
	})
		.index("by_expiresAt", ["expiresAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	files_type_query_streams: defineTable({
		queryId: v.id("files_type_queries"),
		kind: v.union(v.literal("saved"), v.literal("content"), v.literal("move")),
		moveTargetId: v.union(v.id("files_nodes"), v.null()),
		savedPrefix: v.string(),
		ownerPrefix: v.string(),
		lastKey: v.union(files_type_query_key_validator, v.null()),
		done: v.boolean(),
		lowerPath: v.string(),
		lowerCreatedAt: v.number(),
		lowerTargetKind: v.string(),
		lowerTargetId: v.string(),
		// One native page per selected source, followed by their common safe frontier.
		readSource: v.number(),
		readPhase: v.number(),
		readCursor: v.union(v.string(), v.null()),
		batches: v.array(
			v.object({
				items: v.array(files_type_query_candidate_validator),
				frontier: v.union(files_type_query_key_validator, v.null()),
				done: v.boolean(),
			}),
		),
		buffer: v.array(files_type_query_candidate_validator),
		windowEnd: v.union(files_type_query_key_validator, v.null()),
		windowDone: v.boolean(),
	})
		.index("by_query_done_lower", [
			"queryId",
			"done",
			"lowerPath",
			"lowerCreatedAt",
			"lowerTargetKind",
			"lowerTargetId",
		])
		.index("by_query_kind_moveTarget", ["queryId", "kind", "moveTargetId"])
		.index("by_query", ["queryId"]),

	/**
	 * Keep retries on the same page, even when the response was lost.
	 */
	files_type_query_steps: defineTable({
		queryId: v.id("files_type_queries"),
		step: v.number(),
		items: v.array(files_type_query_item_validator),
		denied: v.array(files_type_query_denied_validator),
		sealed: v.boolean(),
		isDone: v.boolean(),
	}).index("by_query_step", ["queryId", "step"]),

	/**
	 * One bounded resolver frame or memo per key. The number of keys has no page cap.
	 */
	files_type_query_work: defineTable({
		queryId: v.id("files_type_queries"),
		key: v.string(),
		value: v.string(),
	}).index("by_query_key", ["queryId", "key"]),

	files_pending_holds: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		pendingUpdateId: v.id("files_pending_updates"),
		target: files_pending_target_validator,
		privateGeneration: v.union(v.number(), v.null()),
		producer: v.union(
			v.object({ kind: v.literal("files_transfer_run"), id: v.id("files_transfer_runs") }),
			v.object({ kind: v.literal("files_pending_update_run"), id: v.id("files_pending_update_runs") }),
		),
		role: v.union(
			v.literal("source"),
			v.literal("destination_parent"),
			v.literal("preparing_output"),
			v.literal("output"),
			v.literal("review"),
		),
	})
		.index("by_pendingUpdate", ["pendingUpdateId"])
		.index("by_target_role", ["target.kind", "target.id", "role"])
		.index("by_producer_pendingUpdate_role", ["producer.kind", "producer.id", "pendingUpdateId", "role"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	files_pending_update_plans: defineTable({
		runId: v.id("files_pending_update_runs"),
		fence: v.number(),
		epoch: v.number(),
		producerPhase: v.union(
			...(
				[
					"facts",
					"source_ancestors",
					"destination_ancestors",
					"final_source_ancestors",
					"final_destination_ancestors",
					"media",
					"sealed",
				] as const
			).map((phase) => v.literal(phase)),
		),
		producerCursor: v.union(v.string(), v.null()),
		producerOrder: v.number(),
		producerItemId: v.union(v.id("files_pending_update_plan_items"), v.null()),
		producerWalkParent: v.union(files_pending_parent_validator, v.null()),
		producerWalkStep: v.number(),
		producerMediaOffset: v.number(),
		factsStructureRevision: v.union(v.number(), v.null()),
		factsReviewVersion: v.union(v.number(), v.null()),
		phase: v.union(
			v.literal("items"),
			v.literal("relations"),
			v.literal("components"),
			v.literal("unit_edges"),
			v.literal("units"),
			v.literal("ready"),
		),
		step: v.number(),
		itemCount: v.number(),
		relationCount: v.number(),
		edgeCount: v.number(),
		assignedItemCount: v.number(),
		unitCount: v.number(),
		nextDfsIndex: v.number(),
		dfsTop: v.number(),
		componentTop: v.number(),
		returningChildId: v.union(v.id("files_pending_update_plan_items"), v.null()),
		poppingRootId: v.union(v.id("files_pending_update_plan_items"), v.null()),
		poppingUnitId: v.union(v.id("files_pending_update_run_units"), v.null()),
		edgeCursor: v.union(v.string(), v.null()),
		updatedAt: v.number(),
	})
		.index("by_run_epoch", ["runId", "epoch"])
		.index("by_phase_updatedAt", ["phase", "updatedAt"]),

	files_pending_update_plan_items: defineTable({
		planId: v.id("files_pending_update_plans"),
		runItemId: v.id("files_pending_update_run_items"),
		order: v.number(),
		target: files_pending_target_validator,
		sourceParent: v.union(files_pending_parent_validator, v.null()),
		sourceName: v.union(v.string(), v.null()),
		nodeKind: v.union(v.literal("file"), v.literal("folder"), v.null()),
		sourcePath: v.union(v.string(), v.null()),
		destinationParent: v.union(files_pending_parent_validator, v.null()),
		destinationName: v.union(v.string(), v.null()),
		destinationPath: v.union(v.string(), v.null()),
		structuralKind: v.union(v.literal("none"), v.literal("move"), v.literal("archive")),
		settlementOnly: v.boolean(),
		mode: v.union(v.literal("copy"), v.literal("ordinary")),
		deleteLast: v.boolean(),
		visited: v.boolean(),
		dfsIndex: v.union(v.number(), v.null()),
		lowlink: v.union(v.number(), v.null()),
		onStack: v.boolean(),
		unitId: v.union(v.id("files_pending_update_run_units"), v.null()),
		hardLinked: v.boolean(),
		errorCode: v.union(v.string(), v.null()),
		errorMessage: v.union(v.string(), v.null()),
	})
		.index("by_plan_runItem", ["planId", "runItemId"])
		.index("by_plan_target", ["planId", "target.kind", "target.id"])
		.index("by_plan_destination_slot", [
			"planId",
			"destinationParent.kind",
			"destinationParent.id",
			"destinationName",
			"order",
		])
		.index("by_plan_order", ["planId", "order"])
		.index("by_plan_visited_order", ["planId", "visited", "order"]),

	files_pending_update_plan_relations: defineTable({
		planId: v.id("files_pending_update_plans"),
		order: v.number(),
		fromItemId: v.id("files_pending_update_plan_items"),
		toItemId: v.id("files_pending_update_plan_items"),
		kind: files_pending_update_plan_relation_kind_validator,
	})
		.index("by_plan_order", ["planId", "order"])
		.index("by_plan_from_to_kind", ["planId", "fromItemId", "toItemId", "kind"]),

	files_pending_update_plan_edges: defineTable({
		planId: v.id("files_pending_update_plans"),
		order: v.number(),
		fromItemId: v.id("files_pending_update_plan_items"),
		toItemId: v.id("files_pending_update_plan_items"),
		kind: files_pending_update_plan_relation_kind_validator,
	})
		.index("by_plan_from_to_kind", ["planId", "fromItemId", "toItemId", "kind"])
		.index("by_plan_from_order", ["planId", "fromItemId", "order"])
		.index("by_plan", ["planId"]),

	files_pending_update_plan_frames: defineTable({
		planId: v.id("files_pending_update_plans"),
		stack: v.union(v.literal("dfs"), v.literal("component")),
		position: v.number(),
		itemId: v.id("files_pending_update_plan_items"),
		parentItemId: v.union(v.id("files_pending_update_plan_items"), v.null()),
		neighborOrder: v.number(),
	})
		.index("by_plan_stack_position", ["planId", "stack", "position"])
		.index("by_plan", ["planId"]),

	files_pending_update_plan_walks: defineTable({
		planId: v.id("files_pending_update_plans"),
		itemId: v.id("files_pending_update_plan_items"),
		kind: v.union(
			v.literal("source"),
			v.literal("destination"),
			v.literal("final_source"),
			v.literal("final_destination"),
		),
		target: files_pending_target_validator,
		step: v.number(),
	})
		.index("by_plan_item_kind_target", ["planId", "itemId", "kind", "target.kind", "target.id"])
		.index("by_plan", ["planId"]),

	files_pending_update_plan_components: defineTable({
		planId: v.id("files_pending_update_plans"),
		unitId: v.id("files_pending_update_run_units"),
		rootItemId: v.id("files_pending_update_plan_items"),
		kind: v.union(v.literal("singleton"), v.literal("cohort")),
		order: v.number(),
		itemCount: v.number(),
	})
		.index("by_plan_unit", ["planId", "unitId"])
		.index("by_plan_order", ["planId", "order"]),

	files_pending_update_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		requestId: v.string(),
		requestHash: v.string(),
		kind: v.union(v.literal("accept"), v.literal("discard")),
		step: v.union(v.literal("uploading"), v.literal("planning"), v.literal("running"), v.literal("finished")),
		expectedItemCount: v.number(),
		itemCount: v.number(),
		singleSaveLatestRunId: v.optional(v.id("files_pending_update_runs")),
		// Private creation bounds the whole chain at 256 nodes, including the leaf.
		singleSaveInput: v.optional(
			v.object({
				items: v.array(
					v.object({
						pendingUpdateId: v.id("files_pending_updates"),
						reviewedRevision: v.number(),
						selectedContentStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
					}),
				),
			}),
		),
		unitCount: v.number(),
		finishedUnitCount: v.number(),
		plannedItemCount: v.number(),
		planEpoch: v.number(),
		graphPlanId: v.union(v.id("files_pending_update_plans"), v.null()),
		plan: v.object({
			phase: v.union(v.literal("classify"), v.literal("blocking"), v.literal("atomic"), v.literal("ready")),
			cursor: v.union(v.string(), v.null()),
			atomicItemCount: v.number(),
		}),
		reviewVersion: v.number(),
		revalidateRemaining: v.boolean(),
		fence: v.number(),
		planningAttempts: v.number(),
		/**
		 * Set while a Review unit waits for its turn in the workspace queue. Keep the ticket just before
		 * the unit's own ticket (`ticketId`), and from the last deadline check the queue's first ticket
		 * (`headId`) and the job that holds the queue and its step. Keep the scheduled advance while a
		 * wake resumes this unit.
		 */
		queueWait: v.optional(
			v.object({
				ticketId: v.optional(v.id("files_index_tickets")),
				headId: v.optional(v.id("files_index_tickets")),
				holderId: v.optional(v.union(v.id("files_move_cohorts"), v.id("files_index_runs"))),
				step: v.optional(v.number()),
				advanceId: v.optional(v.id("_scheduled_functions")),
			}),
		),
		/**
		 * The place this Review took in the workspace publication queue. The first unit that takes a
		 * ticket sets it. Every later unit takes its ticket at the same place, so the Review waits behind
		 * the queue once, not once per unit. Unset until the first unit takes a ticket.
		 */
		queueOrder: v.optional(v.number()),
		outputReviewUntil: v.optional(v.number()),
		needsReviewIds: v.array(v.id("files_pending_updates")),
		updatedAt: v.number(),
	})
		.index("by_user_requestId", ["userId", "requestId"])
		.index("by_step_updatedAt", ["step", "updatedAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	files_pending_update_run_items: defineTable({
		runId: v.id("files_pending_update_runs"),
		order: v.number(),
		pendingUpdateId: v.id("files_pending_updates"),
		reviewedRevision: v.number(),
		reviewHeader: v.union(files_pending_review_header_validator, v.null()),
		reviewSource: v.union(
			v.object({
				parent: files_pending_parent_validator,
				name: v.string(),
				kind: v.union(v.literal("file"), v.literal("folder")),
				path: v.union(v.string(), v.null()),
				privateVersion: files_move_private_version_validator,
			}),
			v.null(),
		),
		selectedContentStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
		/** Discard only: remove this private folder only when it holds nothing else. */
		onlyIfEmpty: v.optional(v.literal(true)),
		/** Accept only: the user approved this delete ignoring Read-only, for this proposal revision. */
		ignoreReadOnly: v.optional(v.literal(true)),
		planKind: v.union(v.literal("atomic"), v.null()),
		privateVersion: v.union(v.object({ creationGeneration: v.number(), structuralRevision: v.number() }), v.null()),
		target: files_pending_target_validator,
		unitId: v.union(v.id("files_pending_update_run_units"), v.null()),
		billedUserId: v.union(v.id("users"), v.null()),
		prepared: v.union(files_pending_prepared_content_validator, v.null()),
		expectedPath: v.union(v.string(), v.null()),
		expectedDestinationParentPath: v.union(v.string(), v.null()),
	})
		.index("by_run_order", ["runId", "order"])
		.index("by_run_pendingUpdate", ["runId", "pendingUpdateId"])
		.index("by_run_planKind_order", ["runId", "planKind", "order"])
		.index("by_run_target", ["runId", "target.kind", "target.id"])
		.index("by_unit_order", ["unitId", "order"])
		.index("by_unit_targetKind_order", ["unitId", "target.kind", "order"])
		.index("by_target", ["target.kind", "target.id"]),

	files_pending_update_run_units: defineTable({
		runId: v.id("files_pending_update_runs"),
		order: v.number(),
		kind: v.union(v.literal("atomic"), v.literal("cohort")),
		planEpoch: v.number(),
		cohortId: v.union(v.id("files_move_cohorts"), v.null()),
		publicationRecorded: v.boolean(),
		remainingPrerequisiteCount: v.number(),
		dependentsSettled: v.boolean(),
		deleteLast: v.boolean(),
		itemCount: v.number(),
		status: v.union(
			v.literal("waiting"),
			v.literal("queued"),
			v.literal("preparing"),
			v.literal("completed"),
			v.literal("blocked"),
			v.literal("failed"),
			v.literal("canceled"),
		),
		attemptCount: v.number(),
		workId: v.union(vWorkId, v.null()),
		attemptFence: v.number(),
		attemptDeadlineAt: v.union(v.number(), v.null()),
		validatedReviewVersion: v.union(v.number(), v.null()),
		errorCode: v.union(v.string(), v.null()),
		errorMessage: v.union(v.string(), v.null()),
		finishedAt: v.union(v.number(), v.null()),
		privateDiscardRoots: v.array(
			v.object({
				privateNodeId: v.id("files_pending_nodes"),
				creationGeneration: v.number(),
				structuralRevision: v.number(),
				pendingUpdateId: v.id("files_pending_updates"),
				reviewedRevision: v.number(),
				/** Skip this folder when it still holds a draft or a move into it. */
				onlyIfEmpty: v.optional(v.literal(true)),
			}),
		),
	})
		.index("by_run_order", ["runId", "order"])
		.index("by_run_status_deleteLast_order", ["runId", "status", "deleteLast", "order"])
		.index("by_run_status_dependentsSettled_order", ["runId", "status", "dependentsSettled", "order"]),

	files_pending_update_run_dependencies: defineTable({
		runId: v.id("files_pending_update_runs"),
		unitId: v.id("files_pending_update_run_units"),
		requiredUnitId: v.id("files_pending_update_run_units"),
		kind: v.union(v.literal("parent"), v.literal("media")),
		settled: v.boolean(),
	})
		.index("by_run", ["runId"])
		.index("by_unit_required_kind", ["unitId", "requiredUnitId", "kind"])
		.index("by_required_settled", ["requiredUnitId", "settled"]),

	/**
	 * One file a chat tool is creating: a generated picture, a file a browser run emitted, or a file
	 * a code run emitted. One doc per file, not per call.
	 *
	 * The doc holds no file bytes. It ties one attempt's retries and its unfinished cleanup
	 * together. Once the file is committed the doc only stops a lost reply from creating a second
	 * file, and the file owns its own lifetime.
	 */
	files_ingestion_receipts: defineTable({
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		requestId: v.string(),
		path: v.string(),
		contentType: v.string(),
		size: v.number(),
		digest: v.string(),
		content: v.union(
			v.object({ kind: v.literal("stored") }),
			v.object({
				kind: v.literal("text"),
				textKind: v.union(v.literal("plain_text"), v.literal("rich_text")),
			}),
		),
		threadId: v.optional(v.id("ai_chat_threads")),
		state: v.union(
			v.object({
				kind: v.literal("preparing"),
				attemptId: v.string(),
				prepared: v.union(
					v.object({
						kind: v.literal("stored"),
						assetId: v.id("files_r2_assets"),
						r2Key: v.string(),
						putMayArriveUntil: v.number(),
					}),
					v.object({
						kind: v.literal("text"),
						privateNodeId: v.id("files_pending_nodes"),
						pendingUpdateId: v.id("files_pending_updates"),
						operationBatchId: v.id("files_pending_update_operation_batches"),
						expectedRevision: v.number(),
						createdNodes: v.array(
							v.object({
								privateNodeId: v.id("files_pending_nodes"),
								pendingUpdateId: v.id("files_pending_updates"),
								revision: v.number(),
								creationGeneration: v.number(),
								structuralRevision: v.number(),
							}),
						),
					}),
				),
			}),
			v.object({ kind: v.literal("completed"), target: files_pending_target_validator }),
			v.object({ kind: v.literal("aborted") }),
		),
		createdAt: v.number(),
		expiresAt: v.number(),
	})
		.index("by_organization_workspace_user_request", ["organizationId", "workspaceId", "userId", "requestId"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_thread_state", ["threadId", "state.kind"]),

	files_pending_nodes: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		kind: v.union(v.literal("file"), v.literal("folder")),
		name: v.string(),
		parent: files_pending_parent_validator,
		structuralRevision: v.number(),
		creationGeneration: v.number(),
		state: v.union(v.literal("active"), v.literal("published"), v.literal("discarded")),
		closedAt: v.union(v.number(), v.null()),
	})
		.index("by_org_ws_parent_state_name", [
			"organizationId",
			"workspaceId",
			"parent.kind",
			"parent.id",
			"state",
			"name",
		])
		.index("by_organization_workspace_user_parent_state_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"parent.kind",
			"parent.id",
			"state",
			"name",
		])
		.index("by_organization_workspace_user_state", ["organizationId", "workspaceId", "userId", "state"])
		.index("by_state_closedAt", ["state", "closedAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	files_pending_node_publish_receipts: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		privateNodeId: v.id("files_pending_nodes"),
		creationGeneration: v.number(),
		structuralRevision: v.number(),
		proposalRevision: v.number(),
		savedNodeId: v.id("files_nodes"),
		copiedReadOnlyDecisionId: v.optional(v.string()),
		copiedPath: v.optional(v.string()),
		createdAt: v.number(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_privateNode", ["privateNodeId", "moveView.cohortId", "moveView.view"])
		.index("by_savedNode", ["savedNodeId", "moveView.cohortId", "moveView.view"])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"])
		.index("by_organization_workspace", ["organizationId", "workspaceId", "moveView.cohortId", "moveView.view"]),

	/**
	 * Physical cleanup continues after a private Discard has closed the target. Each task owns exactly
	 * one scheduled job. The job runs at `nextAttemptAt`.
	 */
	files_pending_node_cleanup_tasks: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		privateNodeId: v.id("files_pending_nodes"),
		nextAttemptAt: v.number(),
		scheduledFunctionId: v.id("_scheduled_functions"),
	})
		.index("by_privateNode", ["privateNodeId"])
		.index("by_nextAttemptAt", ["nextAttemptAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	files_pending_updates: defineTable({
		...files_pending_update_header_validator.fields,
		moveCohortId: v.optional(v.id("files_move_cohorts")),
	})
		.index("by_organization_workspace_user_target", [
			"organizationId",
			"workspaceId",
			"userId",
			"target.kind",
			"target.id",
		])
		.index("by_organization_workspace_user_expiresAt", ["organizationId", "workspaceId", "userId", "expiresAt"])
		.index("by_user_target", ["userId", "target.kind", "target.id"])
		.index("by_target", ["target.kind", "target.id"])
		.index("by_target_replacement", ["target.kind", "target.id", "pendingReplacement.assetId"])
		// A root parent has no id, so the workspace must come first to keep root claims in one workspace.
		.index("by_org_ws_user_pendingMove_destParent_destName", [
			"organizationId",
			"workspaceId",
			"userId",
			"pendingMove.destParent.kind",
			"pendingMove.destParent.id",
			"pendingMove.destName",
		])
		// One user's draft deletes in one saved folder, newest first.
		.index("by_org_ws_user_pendingArchive_parent_at", [
			"organizationId",
			"workspaceId",
			"userId",
			"pendingArchive.parentId",
			"pendingArchive.at",
		])
		.index("by_copiedFrom_target", ["copiedFrom.target.kind", "copiedFrom.target.id"])
		.index("by_pendingMove_destParent", ["pendingMove.destParent.kind", "pendingMove.destParent.id"]),

	files_pending_updates_last_sequence_saved: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		fileNodeId: v.id("files_nodes"),
		lastSequenceSaved: v.number(),
		pendingContentVersion: v.number(),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_user_fileNode", ["organizationId", "workspaceId", "userId", "fileNodeId"])
		.index("by_organization_workspace_fileNode_user", ["organizationId", "workspaceId", "fileNodeId", "userId"])
		.index("by_user_fileNode", ["userId", "fileNodeId"]),

	/**
	 * One expiry check per owner and workspace. Its scheduled job removes the owner's due drafts.
	 * `nextCheckAt` is never later than the earliest draft `expiresAt`, except while the owner is
	 * active. Then it waits until 4 hours after the owner's last heartbeat.
	 */
	files_pending_update_expiry_checks: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		nextCheckAt: v.number(),
		scheduledFunctionId: v.id("_scheduled_functions"),
	})
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"])
		.index("by_nextCheckAt", ["nextCheckAt"]),

	/**
	 * Metadata for one paged pending-update Yjs state (one role: base, staged, or unstaged).
	 * The state bytes live in `files_pending_update_yjs_state_pages`; a full state can be larger
	 * than one Convex value, so it never travels or stores as a single value. The owner union says
	 * who is responsible for deleting the family: an active canonical state belongs to its pending
	 * update doc, a temporary state to an operation batch (expiry-swept), and a retired state to a
	 * durable cleanup task.
	 */
	files_pending_update_yjs_states: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		owner: v.union(
			v.object({ kind: v.literal("transfer_capture"), itemId: v.id("files_transfer_items") }),
			v.object({
				kind: v.literal("active"),
				pendingUpdateId: v.id("files_pending_updates"),
				role: v.union(v.literal("base"), v.literal("staged"), v.literal("unstaged")),
			}),
			v.object({
				kind: v.literal("temporary"),
				operationBatchId: v.id("files_pending_update_operation_batches"),
				phase: v.union(v.literal("input"), v.literal("output")),
				role: v.union(v.literal("base"), v.literal("staged"), v.literal("unstaged")),
				expiresAt: v.number(),
			}),
			v.object({
				kind: v.literal("cohort"),
				cohortId: v.id("files_move_cohorts"),
				contentId: v.id("files_move_cohort_content"),
				operationBatchId: v.id("files_pending_update_operation_batches"),
				phase: v.literal("output"),
				role: v.union(v.literal("base"), v.literal("staged"), v.literal("unstaged")),
			}),
			v.object({
				kind: v.literal("retired"),
				cleanupTaskId: v.id("files_pending_update_state_cleanup_tasks"),
			}),
		),
		/**
		 * Lineage generation of the live document this state was built against. Absent for a
		 * state built for a file with collaboration off, which has no Yjs document and no lineage.
		 */
		lineageGeneration: v.optional(v.number()),
		/** True once every page is written and the totals below describe the complete state. */
		sealed: v.boolean(),
		pageCount: v.number(),
		totalBytes: v.number(),
		/** Digest of the whole state bytes, so a reassembled state can be checked for torn pages. */
		digest: v.string(),
	})
		.index("by_organization_workspace_target", ["organizationId", "workspaceId", "target.kind", "target.id"])
		.index("by_user", ["userId"])
		.index("by_owner_pendingUpdate", ["owner.pendingUpdateId"])
		.index("by_owner_operationBatch", ["owner.operationBatchId"])
		.index("by_owner_cleanupTask", ["owner.cleanupTaskId"])
		.index("by_owner_transferItem", ["owner.itemId"])
		.index("by_owner_content", ["owner.contentId"])
		// Only the `temporary` owner variant has `expiresAt`, and Convex sorts docs without the
		// field BEFORE every number on this index. A TTL sweep must bound the range from below
		// (`q.gte("owner.expiresAt", 0)`), or it would also return every active and retired state.
		.index("by_owner_expiresAt", ["owner.expiresAt"]),

	/**
	 * One bounded page of a paged pending-update Yjs state. Pages are non-empty, at most
	 * `files_MAX_YJS_WIRE_BYTES`, and contiguous by `pageIndex` starting at 0.
	 */
	files_pending_update_yjs_state_pages: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		stateId: v.id("files_pending_update_yjs_states"),
		pageIndex: v.number(),
		bytes: v.bytes(),
	})
		.index("by_state_pageIndex", ["stateId", "pageIndex"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Durable cleanup task for a retired pending-state family. The final commit of a rebase
	 * re-owns the previous states to a task doc instead of deleting their pages inline, and a
	 * bounded scheduled continuation drains the pages, states, and then the task itself.
	 */
	files_pending_update_state_cleanup_tasks: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		createdAt: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One in-flight pending-state operation (upsert or rebase) for one user and file. Input and
	 * output states and text inputs hang off the batch. One active batch is allowed per
	 * user/node; a new batch-create by the same user takes over a batch idle past two minutes,
	 * and abandoned batches expire after 30 minutes so the sweeper deletes the family.
	 */
	files_pending_update_operation_batches: defineTable({
		cohortContentId: v.optional(v.id("files_move_cohort_content")),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/**
		 * Only agent edits carry source chat authority. Human review uses its own new batch.
		 */
		agentSource: v.optional(ai_chat_workspaces_source_validator),
		target: files_pending_target_validator,
		expectedPendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
		expectedRevision: v.union(v.number(), v.null()),
		expectedPendingContentVersion: v.union(v.number(), v.null()),
		expectedPrivateVersion: v.union(
			v.object({ creationGeneration: v.number(), structuralRevision: v.number() }),
			v.null(),
		),
		/**
		 * Only internal Save preparation sets this. Ordinary edit batches cannot use Save headroom.
		 */
		publication: v.optional(
			v.union(
				v.object({
					kind: v.literal("assets"),
					contentAssetId: v.id("files_r2_assets"),
					yjsSnapshotAssetId: v.optional(v.id("files_r2_assets")),
					backupAssetId: v.optional(v.id("files_r2_assets")),
				}),
				v.object({ kind: v.literal("update"), trustedStageId: v.id("files_yjs_trusted_update_stages") }),
				v.object({ kind: v.literal("review") }),
			),
		),
		/**
		 * Assigned with a new private file. Only this batch may seal its first content.
		 */
		initialCreation: v.optional(v.literal(true)),
		expiresAt: v.optional(v.number()),
		updatedAt: v.number(),
		/**
		 * When the batch last staged or sealed something. A new batch-create by the same user
		 * takes over a batch idle past the takeover window, so a crashed client does not lock
		 * the user out for the full TTL.
		 */
		lastActivityAt: v.number(),
	})
		.index("by_organization_workspace_user_target", [
			"organizationId",
			"workspaceId",
			"userId",
			"target.kind",
			"target.id",
		])
		.index("by_user", ["userId"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_agentThread_expiresAt", ["agentSource.threadId", "expiresAt"]),

	/**
	 * One staged text value (staged or unstaged content) for a pending-state operation batch, so
	 * no registered call has to carry two large values at once. Consumed by the batch's commit;
	 * expired leftovers are swept with the batch.
	 */
	files_pending_update_text_inputs: defineTable({
		cohortContentId: v.optional(v.id("files_move_cohort_content")),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		operationBatchId: v.id("files_pending_update_operation_batches"),
		role: v.union(v.literal("staged"), v.literal("unstaged")),
		text: v.string(),
		expiresAt: v.optional(v.number()),
	})
		.index("by_operationBatch", ["operationBatchId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"])
		.index("by_expiresAt", ["expiresAt"]),

	/**
	 * Saved nodes that one user's drafts remove from their saved parent and name: moved or renamed away
	 * to a destination that resolves, deleted in a draft, or name taken by a draft (a claim).
	 *
	 * Derived docs: only the overlay flush, its jobs and data deletion write them. One doc per (user,
	 * saved node) while the saved node is active and a cause holds. The other fields copy the saved
	 * node, so each index mirrors a saved index that an agent read subtracts from.
	 *
	 * They do not copy `updatedAt`, so a content Save or Restore never writes them. A read in update order
	 * checks the hide of each saved node by `by_savedNode_user` instead.
	 */
	files_pending_hides: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		savedNodeId: v.id("files_nodes"),
		parentId: v.union(v.id("files_nodes"), v.literal("root")),
		kind: v.union(v.literal("folder"), v.literal("file")),
		name: v.string(),
		lowercaseExtension: v.union(v.string(), v.null()),
		treePath: v.string(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_parent_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"parentId",
			"name",
		])
		.index("by_org_ws_user_treePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"treePath",
		])
		.index("by_org_ws_user_kind_treePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"kind",
			"treePath",
		])
		.index("by_org_ws_user_kind_ext_treePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"kind",
			"lowercaseExtension",
			"treePath",
		])
		.index("by_savedNode_user", ["savedNodeId", "userId", "moveView.cohortId", "moveView.view"])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"]),

	/**
	 * Where one user's draft puts a node: one doc per active private node and per saved node with a
	 * `pendingMove`. `parent`, `name` and `ownerTreePath` always describe the destination, also while
	 * the owner does not see the node there (`isVisible` false).
	 *
	 * Derived docs: only the overlay flush, its jobs and data deletion write them. Every read of a
	 * place checks access on `accessNodeId`, and every read that shows its path also on each of
	 * `destinationAccessNodeIds`.
	 */
	files_pending_places: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		pendingUpdateId: v.id("files_pending_updates"),
		/**
		 * The destination folder. A published private parent is replaced by its saved folder.
		 */
		parent: files_pending_parent_validator,
		name: v.string(),
		lowercaseExtension: v.union(v.string(), v.null()),
		kind: v.union(v.literal("folder"), v.literal("file")),
		updatedAt: v.number(),
		/**
		 * True when the reader found no path: a move cycle, a missing ancestor, or the 256-node stop.
		 * Then `ownerTreePath` holds the saved path only as a placeholder.
		 */
		isPathless: v.boolean(),
		/**
		 * The tree path at the destination: the own path of `parent` plus `name`.
		 */
		ownerTreePath: v.string(),
		/**
		 * Folders only: the path the folder's children build on. It is the saved path when a moved
		 * folder's destination is hidden or does not resolve, like the reader.
		 */
		childTreePath: v.union(v.string(), v.null()),
		/**
		 * True only when the owner's normal reader shows the target at this place.
		 */
		isVisible: v.boolean(),
		/**
		 * The saved node whose access decides if the owner may see this place: the moved saved node
		 * itself, or the nearest saved ancestor of a private node. Null for a private node at the root.
		 */
		accessNodeId: v.union(v.id("files_nodes"), v.null()),
		/**
		 * The saved nodes whose access decides the draft moves that `ownerTreePath` goes through, the
		 * nearest first: a move into a saved folder adds that folder, and a move into a private folder its
		 * nearest saved ancestor. Null means a move into General at the root.
		 * Usually empty or one id. When the owner cannot read one of them any more, the
		 * place is not shown, so its path never names a folder the owner cannot read.
		 */
		destinationAccessNodeIds: v.array(v.union(v.id("files_nodes"), v.null())),
		// Omitted in General.
		restrictedScopeNodeId: v.optional(v.id("files_nodes")),
		/**
		 * Bumped each time the flush schedules the place fields job for this place.
		 */
		fieldsVersion: v.number(),
		/**
		 * The published field copy. Missing for private drafts or fields built by Move.
		 */
		fieldsRefreshId: v.optional(v.string()),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_visible_parent_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"parent.kind",
			"parent.id",
			"name",
		])
		// The folders or files of one folder, for `tree -L`: one pass reads folders only.
		.index("by_org_ws_user_visible_parent_kind_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"parent.kind",
			"parent.id",
			"kind",
			"name",
		])
		.index("by_org_ws_user_visible_parent_kind_ext_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"parent.kind",
			"parent.id",
			"kind",
			"lowercaseExtension",
			"name",
		])
		.index("by_org_ws_user_visible_parent_updatedAt", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"parent.kind",
			"parent.id",
			"updatedAt",
		])
		.index("by_org_ws_user_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_target_kind_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"target.kind",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_target_kind_space_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"target.kind",
			"restrictedScopeNodeId",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_kind_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"kind",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_kind_ext_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"kind",
			"lowercaseExtension",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_updatedAt", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"updatedAt",
		])
		// Holds every user's places, so only the jobs and claim discovery read it, never a user read.
		.index("by_org_ws_parent_name", [
			"organizationId",
			"workspaceId",
			"moveView.cohortId",
			"moveView.view",
			"parent.kind",
			"parent.id",
			"name",
		])
		.index("by_target_user", ["target.kind", "target.id", "userId", "moveView.cohortId", "moveView.view"])
		.index("by_target", ["target.kind", "target.id"])
		.index("by_pendingUpdate", ["pendingUpdateId", "moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_isPathless", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isPathless",
		])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"])
		.searchIndex("search_name", {
			searchField: "name",
			filterFields: [
				"organizationId",
				"workspaceId",
				"userId",
				"moveView.cohortId",
				"moveView.view",
				"kind",
				"isVisible",
				"restrictedScopeNodeId",
			],
		}),

	/**
	 * Explicit pending file types and applied move references. Hidden and pathless docs keep
	 * the dependency that path jobs must revisit. Move-only docs never copy saved MIME.
	 */
	files_pending_type_entries: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		pendingUpdateId: v.id("files_pending_updates"),
		target: files_pending_target_validator,
		parent: files_pending_parent_validator,
		name: v.string(),
		kind: v.union(v.literal("file"), v.literal("folder")),
		sourceKind: v.union(v.literal("content"), v.literal("move")),
		ownerTreePath: v.string(),
		isPathless: v.boolean(),
		isVisible: v.boolean(),
		nodeCreationTime: v.number(),
		contentTypeEssence: v.union(v.string(), v.null()),
		contentTypeFamily: v.union(v.string(), v.null()),
	})
		.index("by_org_ws_user_visible_source_type_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"sourceKind",
			"contentTypeEssence",
			"ownerTreePath",
			"nodeCreationTime",
			"target.kind",
			"target.id",
		])
		.index("by_org_ws_user_visible_source_family_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"sourceKind",
			"contentTypeFamily",
			"ownerTreePath",
			"nodeCreationTime",
			"target.kind",
			"target.id",
		])
		.index("by_org_ws_user_visible_source_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"sourceKind",
			"ownerTreePath",
			"nodeCreationTime",
			"target.kind",
			"target.id",
		])
		.index("by_org_ws_user_ownerTreePath", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"ownerTreePath",
		])
		.index("by_org_ws_user_isPathless", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isPathless",
		])
		.index("by_org_ws_parent_name", [
			"organizationId",
			"workspaceId",
			"moveView.cohortId",
			"moveView.view",
			"parent.kind",
			"parent.id",
			"name",
		])
		.index("by_org_ws_user_parent_name", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"parent.kind",
			"parent.id",
			"name",
		])
		.index("by_target_user", ["target.kind", "target.id", "userId", "moveView.cohortId", "moveView.view"])
		.index("by_pendingUpdate", ["pendingUpdateId", "moveView.cohortId", "moveView.view"])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Metadata of places, so agent metadata search shows drafts at their new path. One doc per
	 * metadata doc the owner sees for a place. The other fields copy the place; a read drops a doc
	 * whose copy no longer matches its place.
	 *
	 * Derived docs: overlay field jobs, Move staging and data deletion write them.
	 */
	files_pending_place_fields: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		placeId: v.id("files_pending_places"),
		docKind: files_metadata_index_fields.docKind,
		fieldPath: files_metadata_index_fields.fieldPath,
		valueKind: files_metadata_index_fields.valueKind,
		stringValue: v.optional(v.string()),
		numberValue: v.optional(v.number()),
		booleanValue: v.optional(v.boolean()),
		parent: files_pending_parent_validator,
		ownerTreePath: v.string(),
		isVisible: v.boolean(),
		accessNodeId: v.union(v.id("files_nodes"), v.null()),
		fieldsVersion: v.number(),
		fieldsRefreshId: v.optional(v.string()),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_visible_docKind_field_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"docKind",
			"fieldPath",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_docKind_field_string_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"docKind",
			"fieldPath",
			"valueKind",
			"stringValue",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_docKind_field_number_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"docKind",
			"fieldPath",
			"valueKind",
			"numberValue",
			"ownerTreePath",
		])
		.index("by_org_ws_user_visible_docKind_field_boolean_tree", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"isVisible",
			"docKind",
			"fieldPath",
			"valueKind",
			"booleanValue",
			"ownerTreePath",
		])
		.index("by_place", ["placeId", "moveView.cohortId", "moveView.view"])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"]),

	/**
	 * The Pending tab list: one doc per (proposal, list key) while the proposal is listed.
	 * `listKey` is `"all"`, `"own"` (no chat touched the proposal) or a chat id.
	 *
	 * Derived docs: only the overlay flush, its jobs and data deletion write them.
	 */
	files_pending_list_rows: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		listKey: v.union(v.literal("all"), v.literal("own"), v.id("ai_chat_threads")),
		pendingUpdateId: v.id("files_pending_updates"),
		/**
		 * The proposal's `updatedAt`.
		 */
		updatedAt: v.number(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_listKey_updatedAt", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"listKey",
			"updatedAt",
		])
		.index("by_pendingUpdate", ["pendingUpdateId", "moveView.cohortId", "moveView.view"])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"]),

	/**
	 * The Pending tab chat dropdown: one doc per (user, list key) while the user has list rows with
	 * that key.
	 *
	 * Derived docs: only the overlay flush, its jobs and data deletion write them.
	 */
	files_pending_list_keys: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		listKey: v.union(v.literal("all"), v.literal("own"), v.id("ai_chat_threads")),
		/**
		 * The newest list row's `updatedAt`.
		 */
		lastUpdatedAt: v.number(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_org_ws_user_lastUpdatedAt", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"lastUpdatedAt",
		])
		.index("by_org_ws_user_listKey", [
			"organizationId",
			"workspaceId",
			"userId",
			"moveView.cohortId",
			"moveView.view",
			"listKey",
		])
		.index("by_user", ["userId", "moveView.cohortId", "moveView.view"]),

	/**
	 * Bounded resolver records for one real pending target or staged Move owner.
	 */
	files_pending_overlay_resolve_work: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: files_pending_target_validator,
		moveView: v.optional(files_move_view_tag_validator),
		key: v.string(),
		value: v.string(),
	})
		.index("by_target_user_key", ["target.kind", "target.id", "userId", "moveView.cohortId", "moveView.view", "key"])
		.index("by_user", ["userId"])
		.index("by_org_ws", ["organizationId", "workspaceId"])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"]),

	/**
	 * Durable task docs of the overlay jobs: one doc per (kind, key). A second schedule patches the
	 * doc and starts its cursor again, never a second chain. A recover cron restarts late docs.
	 */
	files_pending_overlay_jobs: defineTable(
		v.union(
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("saved_node"),
				savedNodeId: v.id("files_nodes"),
			}),
			/**
			 * Copies a saved node's scope onto its saved plain text chunks and metadata docs. Not a review
			 * job: it never sets `reviewFactsPending`.
			 */
			v.object({
				...files_pending_overlay_job_fields,
				// Saved docs also live in read-only mounts.
				organizationId: files_committed_index_fields.organizationId,
				workspaceId: files_committed_index_fields.workspaceId,
				kind: v.literal("saved_scope"),
				savedNodeId: v.id("files_nodes"),
			}),
			/**
			 * Refreshes copied dates and metadata on private places. It does not delay Review.
			 */
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("saved_places"),
				savedNodeId: v.id("files_nodes"),
				fieldsChanged: v.boolean(),
				metadataRevision: v.number(),
			}),
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("parent"),
				parent: files_pending_parent_validator,
			}),
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("owner_path"),
				userId: v.id("users"),
				/**
				 * One old path of the changed folder. The job walks the owner's places under it.
				 */
				prefix: v.string(),
			}),
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("repair_user"),
				userId: v.id("users"),
			}),
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("place_fields"),
				placeIds: v.array(v.id("files_pending_places")),
			}),
			v.object({
				...files_pending_overlay_job_fields,
				kind: v.literal("targets"),
				userId: v.id("users"),
				/**
				 * Targets of this user to recompute, sent here by a write to the drafts of many users. Each
				 * keeps the proposal id that was written, if any: a deleted proposal has no doc left.
				 */
				items: v.array(
					v.object({
						target: files_pending_target_validator,
						pendingUpdateId: v.union(v.id("files_pending_updates"), v.null()),
						/**
						 * A pending metadata doc of the target changed, so its place fields sync again.
						 */
						fieldsChanged: v.boolean(),
						/**
						 * The hide changed before its folder path was ready. Keep that follow-up until it is queued.
						 * Missing means no path follow-up was deferred.
						 */
						ownerPathPending: v.optional(v.boolean()),
					}),
				),
			}),
		),
	)
		.index("by_kind_key", ["kind", "key"])
		.index("by_blockedCohort", ["blockedByCohortId", "nextAttemptAt"])
		.index("by_nextAttemptAt", ["nextAttemptAt"])
		.index("by_org_ws", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	/**
	 * One doc per share: a file `content.read` grant to a user, a role or a service account, while its
	 * node is a scope root (restricted, or extended by added people) in the grant's workspace, active or
	 * archived. The other fields copy the node, so an index can list
	 * one principal's shares in a folder table order. A role share is one doc, not one per member, so a
	 * role membership change writes nothing.
	 *
	 * Derived docs: only the overlay flush (`server/files-pending-overlay.ts`, with the helpers in
	 * `server/files-share-rows.ts`) and data deletion write them.
	 */
	files_share_rows: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		/**
		 * `"user:<userId>"`, `"role:<role ref>"` or `"service_account:<serviceAccountId>"`, so one index
		 * serves every principal.
		 */
		principalKey: v.string(),
		grantId: v.id("access_control_permission_grants"),
		nodeId: v.id("files_nodes"),
		parentId: v.union(v.id("files_nodes"), v.literal("root")),
		kind: v.union(v.literal("folder"), v.literal("file")),
		archiveOperationId: v.union(v.string(), v.null()),
		sortName: v.string(),
		name: v.string(),
		treePath: v.string(),
		updatedAt: v.number(),
		lowercaseExtension: v.union(v.string(), v.null()),
		contentByteSize: v.union(v.number(), v.null()),
		/**
		 * Copy of the node's flag. True for a restricted root, false for an extended root.
		 */
		isRestrictedScopeRoot: v.boolean(),
		/**
		 * The node's `_creationTime`, so the created sort follows the node, not the share.
		 */
		nodeCreationTime: v.number(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		// The sidebar's "Shared with you" list: every share of one principal.
		.index("by_org_ws_principal_archive_sortName_name", [
			"organizationId",
			"workspaceId",
			"principalKey",
			"moveView.cohortId",
			"moveView.view",
			"archiveOperationId",
			"sortName",
			"name",
		])
		.index("by_node", ["nodeId", "moveView.cohortId", "moveView.view"])
		.index("by_grant", ["grantId", "moveView.cohortId", "moveView.view"]),

	/**
	 * The metadata catalog: saved metadata keys and short string values of one workspace, counted, so
	 * suggestion reads are one index range. Families: `key` (one row per key, with its kinds), `value`
	 * (one row per key and string value), `parent` (one row per folder and key of its open children)
	 * and `parent_restricted` (the same for its restricted children). Rows of a Move cohort's view
	 * carry its `moveView`, like share rows.
	 *
	 * Derived docs: only the compactor writes them. Savers insert deltas instead. Rows carry no
	 * access data, so only the organization owner reads them. See `server/files-metadata-catalog.ts`.
	 */
	files_metadata_catalog: defineTable(files_metadata_catalog_row_fields).index(
		"by_org_ws_family_parent_lower_field_value",
		[
			"organizationId",
			"workspaceId",
			"moveView.cohortId",
			"moveView.view",
			"family",
			"parentId",
			"fieldPathLower",
			"fieldPath",
			"stringValue",
		],
	),

	/**
	 * Changes to `files_metadata_catalog` rows that the compactor has not applied yet. Savers only
	 * insert them, so parallel saves of the same key never write the same doc.
	 */
	files_metadata_catalog_deltas: defineTable(files_metadata_catalog_row_fields).index("by_org_ws", [
		"organizationId",
		"workspaceId",
	]),

	/**
	 * One marker per workspace while its compactor chain runs. Every compactor run gets the marker's
	 * id, so deleting the marker stops the chain. Savers insert a `draining` marker and never patch
	 * it. Only the rebuild uses `clearing` and `reading_fields`.
	 */
	files_metadata_catalog_compactors: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		phase: v.union(v.literal("clearing"), v.literal("reading_fields"), v.literal("draining")),
	}).index("by_org_ws", ["organizationId", "workspaceId"]),

	/**
	 * Ordered full maps. Each owner keeps its own doc; empty maps have no doc.
	 * Copy captures keep their map until the transfer item is deleted.
	 */
	files_metadata_maps: defineTable({
		organizationId: files_committed_index_fields.organizationId,
		workspaceId: files_committed_index_fields.workspaceId,
		owner: v.union(
			v.object({ kind: v.literal("saved"), id: v.id("files_nodes") }),
			v.object({ kind: v.literal("pending"), id: v.id("files_pending_updates") }),
			v.object({ kind: v.literal("capture"), id: v.id("files_transfer_items") }),
		),
		entries: files_metadata_entries_validator,
		revision: v.number(),
	})
		.index("by_owner", ["owner.kind", "owner.id"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Indexed metadata docs for a file. Field docs support existence search for presence-only
	 * metadata. Value docs support string, number, boolean, and maybe_date search. Arrays insert one
	 * value doc for each primitive item. Date-like strings also insert a maybe_date companion whose
	 * epoch-millisecond timestamp uses searchValue for range search.
	 *
	 * Two field prefixes write here, and `fieldPath` says which one owns a doc:
	 * - `frontmatter.*` docs are extracted from a Markdown file's own YAML frontmatter. The index
	 *   worker rebuilds them when the saved text changes. A Save with the same text keeps them.
	 * - `metadata.*` docs are the file metadata a user or an agent wrote next to the file. They work
	 *   for every file kind, including binary uploads. The worker rebuilds them when the metadata map
	 *   changed, or when the last published inputs are unknown (for example after a Move).
	 *
	 * User-scoped draft rows live in files_pending_metadata_docs. Readers hide a saved row
	 * when the acting user's current draft replaces it.
	 */
	files_metadata_docs: defineTable(
		v.object({
			...files_committed_index_fields,
			moveView: v.optional(files_index_view_tag_validator),
			...files_metadata_index_fields,
			...files_metadata_committed_sort_fields,
			/**
			 * Copy of the node's `restrictedScopeNodeId` (its area), on field and value docs. The
			 * metadata catalog counts each doc in its area's rows.
			 */
			restrictedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
		}),
	)
		.index("by_organization_workspace_source_fileNode_fieldPath", [
			"organizationId",
			"workspaceId",
			"sourceKind",
			"fileNodeId",
			"moveView.cohortId",
			"moveView.view",
			"fieldPath",
		])
		// Saved-only metadata search: committed docs with one key, then by value, then in path order.
		// `eq` and `exists` fix the value, so one area of a folder is one `treePath` range. `prefix`
		// and `range` put their range on the value and take no folder. Committed docs have no `userId`.
		.index("by_org_ws_source_archive_docKind_field_value_tree", [
			"organizationId",
			"workspaceId",
			"sourceKind",
			"moveView.cohortId",
			"moveView.view",
			"archiveOperationId",
			"docKind",
			"fieldPath",
			"valueKind",
			"searchValue",
			"treePath",
		])
		.index("by_org_ws_source_archive_docKind_field_scope_value_tree", [
			"organizationId",
			"workspaceId",
			"sourceKind",
			"moveView.cohortId",
			"moveView.view",
			"archiveOperationId",
			"docKind",
			"fieldPath",
			"valueKind",
			"restrictedScopeNodeId",
			"searchValue",
			"treePath",
		])
		// The children of one folder that have one key, by value. Committed field docs only. The file id
		// ends the order, so a page can go on after one file: a save makes a new doc of the same file,
		// and a file in Trash can keep a doc with the same name and value as a live file.
		.index("by_org_ws_source_archive_docKind_field_parent_restricted_sort", [
			"organizationId",
			"workspaceId",
			"sourceKind",
			"moveView.cohortId",
			"moveView.view",
			"archiveOperationId",
			"docKind",
			"fieldPath",
			"parentId",
			"isRestrictedScopeRoot",
			"nodeKind",
			"sortValue",
			"sortName",
			"name",
			"fileNodeId",
		]),

	files_pending_metadata_docs: defineTable(v.object({ ...files_pending_index_fields, ...files_metadata_index_fields }))
		.index("by_pendingUpdate", ["pendingUpdateId", "moveView.cohortId", "moveView.view"])
		.index("by_organization_workspace_target_fieldPath", [
			"organizationId",
			"workspaceId",
			"target.kind",
			"target.id",
			"moveView.cohortId",
			"moveView.view",
			"fieldPath",
		])
		.index("by_pendingUpdate_fieldPath", ["pendingUpdateId", "moveView.cohortId", "moveView.view", "fieldPath"])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"]),

	// Current and prepared content owners. Location copies never choose their content fields.
	files_saved_content_heads: defineTable({
		organizationId: files_committed_index_fields.organizationId,
		workspaceId: files_committed_index_fields.workspaceId,
		fileNodeId: v.id("files_nodes"),
		// Exact source can change while its live Yjs log keeps the same owner.
		yjsContentHeadId: v.union(v.id("files_saved_content_heads"), v.null()),
		contentType: files_saved_placement_fields.contentType,
		assetId: files_saved_placement_fields.assetId,
		pendingContentVersion: files_saved_placement_fields.pendingContentVersion,
		contentByteSize: files_saved_placement_fields.contentByteSize,
		textKind: files_saved_placement_fields.textKind,
		collaborationEnabled: files_saved_placement_fields.collaborationEnabled,
		yjsSnapshotId: files_saved_placement_fields.yjsSnapshotId,
		// Review keeps the public sequence ID stable and stores each owner's counters below.
		yjsLastSequenceId: files_saved_placement_fields.yjsLastSequenceId,
		statsId: files_saved_placement_fields.statsId,
		contentTooLargeByteSize: files_saved_placement_fields.contentTooLargeByteSize,
		contentShapeMismatchAt: files_saved_placement_fields.contentShapeMismatchAt,
		contentYjsStateTooLargeByteSize: files_saved_placement_fields.contentYjsStateTooLargeByteSize,
		updatedAt: files_saved_placement_fields.updatedAt,
		updatedBy: files_saved_placement_fields.updatedBy,
		snapshotAssetId: v.union(v.id("files_r2_assets"), v.null()),
		sequence: v.union(
			v.object({
				lastSequence: v.number(),
				lineageGeneration: v.number(),
				unmaterializedUpdateCount: v.number(),
				unmaterializedUpdateBytes: v.number(),
			}),
			v.null(),
		),
		ready: v.boolean(),
		retired: v.boolean(),
	})
		.index("by_fileNode", ["fileNodeId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_yjsContentHead", ["yjsContentHeadId"])
		.index("by_stats", ["statsId"])
		.index("by_asset_retired", ["assetId", "retired"])
		.index("by_snapshotAsset_retired", ["snapshotAssetId", "retired"]),

	// Completed receipts stay until permanent file deletion so an old retry cannot publish again.
	files_content_save_requests: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		fileNodeId: v.id("files_nodes"),
		requestId: v.string(),
		requestHash: v.string(),
		textByteSize: v.number(),
		progress: v.union(
			v.object({
				state: v.literal("preparing"),
				generation: v.number(),
				headId: v.id("files_saved_content_heads"),
				assetId: v.id("files_r2_assets"),
				nextChunkIndex: v.number(),
				nextStartIndex: v.number(),
				stagedByteSize: v.number(),
			}),
			v.object({
				state: v.literal("ready"),
				generation: v.number(),
				headId: v.id("files_saved_content_heads"),
				assetId: v.id("files_r2_assets"),
			}),
			v.object({ state: v.literal("committed"), contentRevision: v.number(), committedAt: v.number() }),
			v.object({ state: v.literal("expired"), expiredAt: v.number() }),
		),
		expiresAt: v.union(v.number(), v.null()),
	})
		.index("by_user_workspace_request", ["userId", "workspaceId", "requestId"])
		.index("by_fileNode", ["fileNodeId"])
		.index("by_fileNode_state", ["fileNodeId", "progress.state"])
		.index("by_progress_head", ["progress.headId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_expiresAt", ["expiresAt"]),

	files_space_members: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		spaceId: v.id("files_nodes"),
		principal: v.union(
			v.object({ kind: v.literal("user"), id: v.id("users"), lifetime: v.number() }),
			v.object({ kind: v.literal("service_account"), id: v.id("access_control_service_accounts") }),
		),
		level: v.union(v.literal("read"), v.literal("write"), v.literal("manage")),
	})
		.index("by_space_principal", ["spaceId", "principal.id"])
		.index("by_workspace_principal_lifetime_level", ["workspaceId", "principal.id", "principal.lifetime", "level"])
		.index("by_space_level", ["spaceId", "level"])
		.index("by_principal", ["principal.id"])
		.index("by_organization_workspace_node", ["organizationId", "workspaceId", "spaceId"]),

	files_nodes: defineTable({
		// The space's own name appears in General. Its contents appear inside the space.
		nameSpaceId: v.optional(v.id("files_nodes")),
		moveCohortId: v.optional(v.id("files_move_cohorts")),
		// The write wrapper creates the head for each file. Folders have no head.
		contentHeadId: v.optional(v.id("files_saved_content_heads")),
		// Tenant
		organizationId: v.union(v.id("organizations"), v.literal(organizations_GLOBAL_ORGANIZATION_ID)),
		workspaceId: v.union(
			v.id("organizations_workspaces"),
			v.id("plugins_volumes"),
			v.literal(organizations_GLOBAL_GITHUB_WORKSPACE_ID),
			v.literal(organizations_GLOBAL_PLUGINS_WORKSPACE_ID),
		),
		// Tree identity
		/**
		 * The private draft node this saved file was published from.
		 *
		 * Keeps old private links valid after publication receipts expire. A publish receipt is
		 * deleted after a week, so this link is the only way left to turn an old private node id
		 * into the saved file it became.
		 */
		publishedFromPrivateNodeId: v.optional(v.id("files_pending_nodes")),
		/**
		 * "root" for root items, otherwise the parent folder id.
		 */
		parentId: v.union(v.id("files_nodes"), v.literal("root")),
		/**
		 * The folders above this node, top-level folder first: `ancestor1` is the folder at the
		 * workspace root, `ancestor2` the folder inside it, and so on down to the parent. So a node is
		 * under folder G exactly when `ancestor<G.pathDepth>` is G: one equality filter in `search_name`.
		 * Root items have none. The fields are optional on purpose: a missing `ancestor<N>` means
		 * the node has no folder at depth N. A node more than 12 folders deep keeps the top 12 only, so a
		 * folder deeper than 12 levels cannot scope a search.
		 *
		 * These fields are a workaround, not a good design. Convex limits force them. A search filter can
		 * only match one exact value: no prefix, no range, and no "the array contains X". So "name words
		 * inside a folder and all its subfolders" needs one field per folder depth. We checked the other
		 * ways in 2026-10: a word table on normal indexes, more search indexes, vector search, and Convex
		 * components. Each one scans, keeps a depth limit, or makes every Move write 20 to 40 times more
		 * rows. Delete these fields when an external search engine (Elasticsearch) takes over name search.
		 *
		 * Proposal: deleting them is also the first step toward removing `files_saved_places`. See "Why a
		 * Move stages two views" in the files-explorer-tree skill.
		 *
		 * Only the overlay flush (`server/files-pending-overlay.ts`) writes them.
		 */
		ancestor1: v.optional(v.id("files_nodes")),
		ancestor2: v.optional(v.id("files_nodes")),
		ancestor3: v.optional(v.id("files_nodes")),
		ancestor4: v.optional(v.id("files_nodes")),
		ancestor5: v.optional(v.id("files_nodes")),
		ancestor6: v.optional(v.id("files_nodes")),
		ancestor7: v.optional(v.id("files_nodes")),
		ancestor8: v.optional(v.id("files_nodes")),
		ancestor9: v.optional(v.id("files_nodes")),
		ancestor10: v.optional(v.id("files_nodes")),
		ancestor11: v.optional(v.id("files_nodes")),
		kind: v.union(v.literal("folder"), v.literal("file")),
		name: v.string(),
		/**
		 * `files_sort_text_key(name)`: the alphabetical key the folder table sorts by. Indexes put the
		 * raw `name` right after it, so names with the same key still have one fixed order.
		 */
		sortName: v.string(),
		/** Materialized absolute path used for path resolution */
		path: v.string(),
		/**
		 * Materialized subtree scan key used only for ordered tree range queries.
		 *
		 * Files and root use their canonical `path`. Non-root folders use `path + "/"`, so a range like
		 * `treePath >= "/docs/" && treePath < "/docs0"` returns `/docs` first
		 * followed by descendants, while excluding sibling-prefix paths such as `/docs-archive`.
		 */
		treePath: v.string(),
		/**
		 * Absolute path segment count. Root is 0.
		 */
		pathDepth: v.number(),
		/**
		 * Lowercase file extension without the dot. Folders and extensionless files use null.
		 */
		lowercaseExtension: v.union(v.string(), v.null()),
		// Content
		/**
		 * File content type. Folders store null.
		 *
		 * Store lowercase media types with optional semicolon parameters, e.g. `text/markdown;charset=utf-8`.
		 */
		contentType: v.union(v.string(), v.null()),
		/**
		 * `contentType` without parameters, like `image/png`, for the public files list type filter.
		 * Null for folders and for a type that does not parse. Every writer of `contentType` sets it with
		 * `files_content_type_index_fields`. Optional because nodes saved before this field have no value
		 * until the backfill runs, and raw test seeds leave it out. A missing value never matches a type filter.
		 */
		contentTypeEssence: v.optional(v.union(v.string(), v.null())),
		/**
		 * The part of `contentTypeEssence` before the slash, like `image`. Same rules as that field.
		 */
		contentTypeFamily: v.optional(v.union(v.string(), v.null())),
		assetId: v.union(v.id("files_r2_assets"), v.null()),
		/**
		 * Restore, replacement and history resets advance this without changing other users'
		 * drafts. Each saved draft base captures it. New nodes start at 1; folders leave it unused.
		 */
		pendingContentVersion: v.number(),
		/**
		 * Byte size of the `assetId` asset, copied here so the folder table can sort by size. Every
		 * write that changes `assetId` sets it too. Null for folders and for files whose bytes are not
		 * known yet.
		 */
		contentByteSize: v.union(v.number(), v.null()),
		/**
		 * Shape of this file's text: `rich_text` is the ProseMirror document Markdown files use,
		 * `plain_text` is a flat text document. Folders, stored blobs, and read-only mounts have no
		 * editable text and store null.
		 *
		 * A collaborative file stores this beside its Yjs pointers, and the two are always written
		 * together. A non-collaborative file has no Yjs pointers but still stores this field,
		 * because the shape decides which chunker runs, whether frontmatter is indexed, which
		 * editor opens. So this field, not the Yjs pointers, is what
		 * marks a node as an editable text file.
		 */
		textKind: v.union(v.literal("rich_text"), v.literal("plain_text"), v.null()),
		/**
		 * True for collaborative text, false for whole-text saves, null for non-text nodes.
		 * Keep this preference when live Yjs pointers are cleared, so replacing content preserves it.
		 */
		collaborationEnabled: v.union(v.boolean(), v.null()),
		/**
		 * Current compacted Yjs snapshot, or null without a live document.
		 */
		yjsSnapshotId: v.union(v.id("files_yjs_snapshots"), v.null()),
		/**
		 * Current Yjs sequence doc, or null without a live document.
		 */
		yjsLastSequenceId: v.union(v.id("files_yjs_docs_last_sequences"), v.null()),
		/**
		 * Content counts are kept separately so materialization does not invalidate node queries.
		 * Null for folders and until the file's stats are linked in the creation mutation.
		 */
		statsId: v.union(v.id("file_stats"), v.null()),
		// Content status
		/**
		 * Byte size of the last materialization that produced text over
		 * `files_MAX_TEXT_CONTENT_BYTES`. While set, the committed content stays at the last
		 * sequence that fit. Search and downloads serve that older text. Bash reads still rebuild
		 * the newest text from the Yjs log, so they and the committed readers disagree. Cleared by
		 * the next materialization that fits.
		 */
		contentTooLargeByteSize: v.union(v.number(), v.null()),
		/**
		 * Timestamp of the last materialization that refused because the Yjs document's shape did
		 * not match the node's `textKind`. While set, readers report a shape mismatch instead
		 * of content and the Yjs writers refuse more updates. Cleared by the next materialization
		 * that succeeds.
		 */
		contentShapeMismatchAt: v.union(v.number(), v.null()),
		/**
		 * Byte size of the last reconstructed Yjs state over
		 * `files_MAX_YJS_RECONSTRUCTED_STATE_BYTES`. While set, materialization does not advance,
		 * readers report the failure, and the Yjs writers refuse more updates until the operator
		 * repair rebuilds the state. Cleared by the next materialization that succeeds.
		 */
		contentYjsStateTooLargeByteSize: v.union(v.number(), v.null()),
		// Access and protection
		/**
		 * The nearest restricted folder above this node, or this node itself when it is the restricted
		 * one. Null means normal workspace access.
		 *
		 * A node is restricted exactly when `restrictedScopeNodeId === _id`. Permission grants are
		 * stored only on that node, so a restricted folder and everything inside it share one pointer.
		 *
		 * `files_sharing.ts` sets and clears it; creates and moves copy it from the new parent, so it
		 * stays right without walking up the tree. When a folder's scope changes, an op writes it to the
		 * items inside. See `files_subtree_ops_db_start_rebuild`.
		 */
		restrictedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
		/**
		 * True exactly when `restrictedScopeNodeId === _id`. Stored so the folder table indexes can
		 * split the children every folder reader may read from the restricted ones, which need their
		 * own access check. The restrict and unrestrict writers set it together with
		 * `restrictedScopeNodeId`, on this node and on its committed metadata field docs.
		 */
		isRestrictedScopeRoot: v.boolean(),
		/**
		 * Set only on a boundary between two access areas: a restricted root, or a folder that just
		 * stopped being one while its scope op still runs (`scopeOpId`). It holds the restricted scope of
		 * the parent, or null for an open parent. Missing means the node is not a boundary. A root in an
		 * open folder stores an explicit null, because an index tells missing and null apart.
		 */
		parentScopeNodeId: v.optional(v.union(v.id("files_nodes"), v.null())),
		/**
		 * The newest scope op started with this node as a root. Missing when none runs. The op's end
		 * removes `parentScopeNodeId` from a former root only while this still names that op.
		 */
		scopeOpId: v.optional(v.id("files_subtree_ops")),
		/**
		 * The nearest extended root at or above this node, below its restricted root, or null. An
		 * extended root is an open item that has its own added people ("Add people"). A restricted root
		 * always has null.
		 */
		extendedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
		/**
		 * Set only on an extended root: the parent's `extendedScopeNodeId`, so a permission check can
		 * follow the chain of extended roots up. Missing means the node is not an extended root.
		 */
		parentExtendedScopeNodeId: v.optional(v.union(v.id("files_nodes"), v.null())),
		/**
		 * Set on a file that public link pages may show as an embedded image or video. Missing means not
		 * public. Folders never have it. It never opens a file by id.
		 *
		 * New files and copies start not public. A file loses it when its restricted area changes.
		 */
		isPublic: v.optional(v.literal(true)),
		readOnly: v.boolean(),
		/**
		 * A new ID on each false-to-true change. Clearing the flag invalidates copy/Restore receipts.
		 */
		readOnlyDecisionId: v.union(v.string(), v.null()),
		// Lifecycle and authorship
		/**
		 * Archive operation id, or null for an active node. The id starts with the archive time
		 * (`files_archive_operation_id_new`).
		 */
		archiveOperationId: v.union(v.string(), v.null()),
		/**
		 * The first Archive path length, stored only when it is above 1,024. Missing means the normal
		 * 1,024-character Restore limit. Active nodes have no field. An archived child keeps this
		 * allowance even if its folder's Restore gives it a longer path.
		 */
		archivedPathLength: v.optional(v.number()),
		/**
		 * The path the node had when it moved to Trash. Set on every archived node, missing on active
		 * nodes. A node stamped again in Trash keeps it, and later renames above it do not change it.
		 * Restore follows the parent id. The owner list shows this old path.
		 */
		archivedPath: v.optional(v.string()),
		/**
		 * The purge run that is deleting this node for good. Set in its first delete step, and the
		 * node doc goes away with it. Missing: no purge has started on the node. Every write refuses
		 * a node that has it (`files_nodes_db_require_writable`).
		 */
		purgeRunId: v.optional(v.id("files_archive_runs")),
		/**
		 * Created by user ID. SYSTEM writes read-only external content.
		 */
		createdBy: v.union(v.id("users"), v.literal(users_SYSTEM_AUTHOR)),
		/**
		 * Updated by user ID. SYSTEM writes read-only external content.
		 */
		updatedBy: v.union(v.id("users"), v.literal(users_SYSTEM_AUTHOR)),
		/** timestamp in milliseconds when document was last updated */
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_parent_name_archiveOperation", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"name",
			"archiveOperationId",
		])
		// The purge walk pages children with this index. It has no `archiveOperationId`, so an archive
		// stamp does not move a child inside it. Convex adds `_creationTime` at the end.
		.index("by_organization_workspace_parent_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"name",
		])
		// One folder's children with one delete id, by name. The scope job walk (live children), the Restore
		// walk (`files_archive_runs.ts`) and the Move descendant pages (`files_move_pages.ts`,
		// `files_move_cohorts.ts`) page with it. Each walk reads one delete id and pages by name, so a child
		// that gets a new stamp leaves the range and is never read twice.
		.index("by_organization_workspace_parent_archiveOperation_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"name",
		])
		// One kind of one folder's active children, by name. `get_folder_readme` reads the folder's files.
		// `list_subtree` and `internal_list_children_saved` (`files_visible.ts`) page one kind at a time.
		// Move reads the live child folders of saved owner folders (`files_move_pages.ts`,
		// `files_move_owner_work.ts`).
		.index("by_organization_workspace_parent_archiveOperation_kind_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"kind",
			"name",
		])
		// The public files list pages one folder's direct files with one extension.
		.index("by_org_ws_parent_archive_kind_ext_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"kind",
			"lowercaseExtension",
			"name",
		])
		// The folder table sort indexes. Each one pages one kind of one folder's children, and only the
		// readable ones (`isRestrictedScopeRoot: false`) or only the restricted ones. `sortName, name`
		// at the end breaks ties by name. The created sort uses `_creationTime`, which Convex appends.
		.index("by_org_ws_parent_archive_restricted_kind_sortName_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"sortName",
			"name",
		])
		.index("by_org_ws_parent_archive_restricted_kind", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
		])
		.index("by_org_ws_parent_archive_restricted_kind_updatedAt_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"updatedAt",
			"sortName",
			"name",
		])
		.index("by_org_ws_parent_archive_restricted_kind_ext_sortName_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"lowercaseExtension",
			"sortName",
			"name",
		])
		.index("by_org_ws_parent_archive_restricted_kind_size_sortName_name", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"kind",
			"contentByteSize",
			"sortName",
			"name",
		])
		.index("by_organization_workspace_parent_archiveOperation_updatedAt", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentId",
			"archiveOperationId",
			"updatedAt",
		])
		.index("by_organization_workspace_path_archiveOperation", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"path",
			"archiveOperationId",
		])
		.index("by_organization_workspace_treePath", ["organizationId", "workspaceId", "moveCohortId", "treePath"])
		// Archive can find one active Read-only descendant without reading editable or trashed nodes.
		.index("by_org_ws_archive_readOnly_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"archiveOperationId",
			"readOnly",
			"treePath",
		])
		// A recursive read finds the restricted folders directly inside one restricted area.
		.index("by_org_ws_parentScope_archive_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"parentScopeNodeId",
			"archiveOperationId",
			"treePath",
		])
		// Keep the physical path indexed until Move publishes, even while the node has two placements.
		.index("by_org_ws_parentExtendedScope_archive_treePath", [
			"organizationId",
			"workspaceId",
			"parentExtendedScopeNodeId",
			"archiveOperationId",
			"treePath",
		])
		.index("by_organization_workspace_archiveOperation_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"archiveOperationId",
			"treePath",
		])
		// A recursive read pages one restricted area at a time (`server/files-tree-walk.ts`), so it never
		// reads a row under a folder the caller cannot open.
		.index("by_org_ws_scope_archive_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"treePath",
		])
		.index("by_org_ws_scope_archive_kind_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"kind",
			"treePath",
		])
		.index("by_org_ws_scope_archive_kind_ext_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"kind",
			"lowercaseExtension",
			"treePath",
		])
		// The public files list pages one area's files of one type family or one exact type. No `kind`:
		// folders store null types, so every row in these ranges is a file.
		.index("by_org_ws_scope_archive_family_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"contentTypeFamily",
			"treePath",
		])
		.index("by_org_ws_scope_archive_essence_treePath", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"contentTypeEssence",
			"treePath",
		])
		// `find -mmin` / `-mtime` read one area's rows changed in a time window, newest first.
		.index("by_org_ws_scope_archive_updatedAt", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"restrictedScopeNodeId",
			"archiveOperationId",
			"updatedAt",
		])
		// `find --content-type` pages a subtree's files of one type family or one exact type, then checks
		// access per candidate (the approved exception in `AGENTS.md`).
		.index("by_org_ws_archive_contentTypeFamily_tree", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"archiveOperationId",
			"contentTypeFamily",
			"treePath",
		])
		.index("by_org_ws_archive_contentTypeEssence_tree", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"archiveOperationId",
			"contentTypeEssence",
			"treePath",
		])
		.index("by_workspace_space", ["workspaceId", "isRestrictedScopeRoot"])
		.index("by_workspace_space_name", ["workspaceId", "moveCohortId", "archiveOperationId", "nameSpaceId", "name"])
		// MIME reads stop before the next restricted root, including while scope jobs run.
		.index("by_org_ws_archive_restricted_tree", [
			"organizationId",
			"workspaceId",
			"moveCohortId",
			"archiveOperationId",
			"isRestrictedScopeRoot",
			"treePath",
		])
		.index("by_organization_workspace_asset", ["organizationId", "workspaceId", "assetId"])
		.index("by_organization_workspace_publishedFromPrivateNode", [
			"organizationId",
			"workspaceId",
			"publishedFromPrivateNodeId",
		])
		.searchIndex("search_path", {
			searchField: "path",
			filterFields: ["organizationId", "workspaceId", "archiveOperationId", "kind", "parentId"],
		})
		// Name search, scoped to a folder by one `ancestor<depth>` equality. 16 filter fields, the Convex
		// limit. The `ancestor1` comment says why this workaround exists and when to delete it.
		.searchIndex("search_name", {
			searchField: "name",
			filterFields: [
				"moveCohortId",
				"workspaceId",
				"archiveOperationId",
				"kind",
				"ancestor1",
				"ancestor2",
				"ancestor3",
				"ancestor4",
				"ancestor5",
				"ancestor6",
				"ancestor7",
				"ancestor8",
				"ancestor9",
				"ancestor10",
				"ancestor11",
				"nameSpaceId",
			],
		}),

	/**
	 * Per-FILE content stats (`wc`), kept off the file node so updating them does not invalidate the
	 * file-tree / path-resolution queries that read the node. One row per file node; computed at
	 * materialization from the full text (exact). Byte size is NOT duplicated here — it lives on
	 * the content asset (`files_r2_assets.size`, per-version). Folders have no row.
	 */
	file_stats: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.union(v.id("organizations"), v.literal(organizations_GLOBAL_ORGANIZATION_ID)),
		workspaceId: v.union(
			v.id("organizations_workspaces"),
			v.id("plugins_volumes"),
			v.literal(organizations_GLOBAL_GITHUB_WORKSPACE_ID),
			v.literal(organizations_GLOBAL_PLUGINS_WORKSPACE_ID),
		),
		fileNodeId: v.id("files_nodes"),
		/** Newline count (`wc -l`). -1 means the content cannot be processed (stored blob/binary, not editable text). */
		lineCount: v.number(),
		/** Whitespace-delimited word count (`wc -w`). -1 means cannot be processed. */
		wordCount: v.number(),
		/** Unicode code-point count (`wc -m`, not UTF-16 units). -1 means cannot be processed. */
		charCount: v.number(),
	}).index("by_organization_workspace_fileNode", ["organizationId", "workspaceId", "fileNodeId"]),

	/**
	 * The saved sort of one folder's table, shared by every member. One row per folder at most, and no
	 * row means Name, A to Z. It is keyed by folder id, so rename, move, archive, and restore keep it.
	 * A copied folder does not copy it.
	 *
	 * A table and not a node field, because the workspace root has no node, and because a sort change
	 * then does not re-run every tree page that holds the folder row.
	 */
	files_folder_sorts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		/** The folder, or "root" for the workspace root. */
		folderId: v.union(v.id("files_nodes"), v.literal("root")),
		sort: files_sort_validator,
		updatedBy: v.id("users"),
		updatedAt: v.number(),
	}).index("by_organization_workspace_folder", ["organizationId", "workspaceId", "folderId"]),

	/**
	 * Updater sort docs: one per committed file node whose updater is a real user, so the folder table
	 * can sort a folder's children by the updater's name. Each doc copies the node's parent, kind, name,
	 * archive id and restricted-root flag, like `files_metadata_committed_sort_fields`. SYSTEM-authored
	 * nodes have no doc.
	 */
	files_updated_by_docs: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		/** The node's `updatedBy`. */
		userId: v.id("users"),
		/** Copy of the node's field. Unset while the node is active. */
		archiveOperationId: v.optional(v.string()),
		/** The node's parent folder. */
		parentId: v.union(v.id("files_nodes"), v.literal("root")),
		nodeKind: v.union(v.literal("folder"), v.literal("file")),
		/** Copy of the node's flag. See `files_nodes.isRestrictedScopeRoot`. */
		isRestrictedScopeRoot: v.boolean(),
		name: v.string(),
		/** `files_sort_text_key(name)`. */
		sortName: v.string(),
		/**
		 * `files_sort_text_key(files_table_updated_by_text(displayName))`. Always set. A name change
		 * updates it later, in batches.
		 */
		sortUserName: v.string(),
	})
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_fileNode", ["fileNodeId", "moveView.cohortId", "moveView.view"])
		.index("by_user_sort", ["userId", "sortUserName", "fileNodeId"])
		// The children of one folder by updater name. The workspace purge uses its tenant prefix.
		.index("by_org_ws_archive_parent_restricted_kind_sort", [
			"organizationId",
			"workspaceId",
			"moveView.cohortId",
			"moveView.view",
			"archiveOperationId",
			"parentId",
			"isRestrictedScopeRoot",
			"nodeKind",
			"sortUserName",
			"sortName",
			"name",
		]),

	/**
	 * "Anyone with the link can view" for one file. At most one doc per file. Turning the link off
	 * deletes the doc, and turning it on again makes a new token, so an old link never works again.
	 * Lifecycle events that change who can see the file delete the doc too (`files_share_links_db.ts`).
	 */
	files_share_links: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		/**
		 * 32 random bytes as hex. Stored as plain text so a manager can copy the link again. Never log it.
		 */
		token: v.string(),
		/**
		 * The file's stored restricted scope when the link was turned on. The view refuses when it differs.
		 * When this node stops being a live restricted root, or gets a plugin binding, every link that
		 * names it is deleted (`files_share_links_db_delete_for_scope`).
		 */
		restrictedScopeNodeId: v.union(v.id("files_nodes"), v.null()),
		/**
		 * Display and audit data only. The link does not depend on this user's membership.
		 */
		createdBy: v.id("users"),
		createdAt: v.number(),
	})
		.index("by_token", ["token"])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"])
		.index("by_organization_workspace_node", ["organizationId", "workspaceId", "nodeId"])
		.index("by_organization_workspace_scope", ["organizationId", "workspaceId", "restrictedScopeNodeId"]),

	/** One row per tagged source. Move and index cleanup read only their own range. */
	files_view_marks: defineTable({
		...files_index_view_tag_validator.fields,
		rowTable: files_view_mark_table_validator,
		rowId: v.union(v.id("files_metadata_docs"), v.id("files_plain_text_chunks"), v.id("files_text_chunks")),
	})
		.index("by_cohort_table", ["cohortId", "rowTable", "view"])
		.index("by_row", ["rowId"]),

	/** One private body per exact header. Read only by ID. */
	files_text_bodies: defineTable({ text: v.string() }),
	/** Exact text chunks for committed Yjs materializations and per-user pending updates. */
	files_text_chunks: defineTable(
		v.union(
			v.object({ ...files_committed_index_fields, ...files_text_chunk_fields }),
			v.object({ ...files_pending_index_fields, ...files_text_chunk_fields }),
		),
	)
		.index("by_contentHead_yjsSeq_chunk", ["contentHeadId", "yjsSequence", "chunkIndex"])
		.index("by_contentHead_view_chunk", ["contentHeadId", "moveView.cohortId", "moveView.view", "chunkIndex"])
		.index("by_contentHead_lineEnd_chunk", ["contentHeadId", "lineEnd", "chunkIndex"])
		.index("by_contentHead_endIndex_chunk", ["contentHeadId", "endIndex", "chunkIndex"])
		.index("by_organization_workspace_fileNode_chunkIndex", [
			"organizationId",
			"workspaceId",
			"fileNodeId",
			"moveView.cohortId",
			"moveView.view",
			"chunkIndex",
		])
		.index("by_pendingUpdate_chunkIndex", [
			"pendingUpdateId",
			"moveView.cohortId",
			"moveView.view",
			"proposalRevision",
			"chunkIndex",
		])
		.index("by_organization_workspace_target_chunkIndex", [
			"organizationId",
			"workspaceId",
			"target.kind",
			"target.id",
			"moveView.cohortId",
			"moveView.view",
			"chunkIndex",
		])
		.index("by_pendingUpdate_lineEnd_chunkIndex", [
			"pendingUpdateId",
			"moveView.cohortId",
			"moveView.view",
			"proposalRevision",
			"lineEnd",
			"chunkIndex",
		])
		.index("by_pendingUpdate_endIndex_chunkIndex", [
			"pendingUpdateId",
			"moveView.cohortId",
			"moveView.view",
			"proposalRevision",
			"endIndex",
			"chunkIndex",
		]),

	/**
	 * Saved text search in the organization and workspace. A current draft can hide the saved hit.
	 * Search hits keep the source range. Readers fetch its exact text after checking access.
	 */
	files_plain_text_chunks: defineTable(
		v.object({
			...files_committed_index_fields,
			...files_plain_text_chunk_fields,
			// Omitted in General.
			restrictedScopeNodeId: v.optional(v.id("files_nodes")),
			moveView: v.optional(files_index_view_tag_validator),
		}),
	)
		.searchIndex("search_by_plainTextChunk", {
			searchField: "plainTextChunk",
			filterFields: [
				"organizationId",
				"workspaceId",
				"moveView.cohortId",
				"moveView.view",
				"archiveOperationId",
				"restrictedScopeNodeId",
			],
		})
		.index("by_organization_workspace_source_fileNode_yjsSequence_chunkIndex", [
			"organizationId",
			"workspaceId",
			"sourceKind",
			"fileNodeId",
			"moveView.cohortId",
			"moveView.view",
			"yjsSequence",
			"chunkIndex",
		]),

	files_pending_plain_text_chunks: defineTable(
		v.object({
			...files_pending_index_fields,
			...files_plain_text_chunk_fields,
			// Omitted in General.
			restrictedScopeNodeId: v.optional(v.id("files_nodes")),
		}),
	)
		.index("by_pendingUpdate_space", ["pendingUpdateId", "moveView.cohortId", "restrictedScopeNodeId"])
		.searchIndex("search_by_plainTextChunk", {
			searchField: "plainTextChunk",
			filterFields: [
				"organizationId",
				"workspaceId",
				"moveView.cohortId",
				"moveView.view",
				"archiveOperationId",
				"userId",
				"restrictedScopeNodeId",
			],
		})
		.index("by_pendingUpdate_chunkIndex", [
			"pendingUpdateId",
			"moveView.cohortId",
			"moveView.view",
			"proposalRevision",
			"chunkIndex",
		])
		.index("by_organization_workspace_target_chunkIndex", [
			"organizationId",
			"workspaceId",
			"target.kind",
			"target.id",
			"moveView.cohortId",
			"moveView.view",
			"chunkIndex",
		])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"]),

	files_yjs_snapshots: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		sequence: v.number(),
		/** Current R2 asset for the compacted Yjs update. */
		assetId: v.id("files_r2_assets"),
		createdBy: v.id("users"),
		updatedBy: v.string(),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_fileNode_sequence", ["organizationId", "workspaceId", "fileNodeId", "sequence"])
		.index("by_asset", ["assetId"]),

	files_yjs_updates: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		// Assigned by the content write wrapper at insertion.
		contentHeadId: v.optional(v.id("files_saved_content_heads")),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		sequence: v.number(),
		update: v.bytes(),
		origin: v.union(
			v.object({
				type: v.literal("USER_EDIT"),
				/**
				 * Even though sessions are destroyed when users disconnect, this
				 * is usedful to differentiate between local and remote edits.
				 */
				sessionId: v.string(),
			}),
			v.object({
				type: v.literal("USER_SNAPSHOT_RESTORE"),
				snapshotId: v.id("files_snapshots"),
			}),
			v.object({
				type: v.literal("USER_AI_EDIT"),
			}),
		),
		createdBy: v.id("users"),
		createdAt: v.number(),
	})
		.index("by_contentHead_sequence", ["contentHeadId", "sequence"])
		.index("by_contentHead_view_sequence", ["contentHeadId", "moveView.cohortId", "moveView.view", "sequence"])
		.index("by_organization_workspace_fileNode_sequence", [
			"organizationId",
			"workspaceId",
			"fileNodeId",
			"moveView.cohortId",
			"moveView.view",
			"sequence",
		])
		.index("by_move_view", ["moveView.cohortId", "moveView.view"]),

	files_yjs_docs_last_sequences: defineTable({
		moveView: v.optional(files_move_view_tag_validator),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		lastSequence: v.number(),
		/** Count of not-yet-materialized `files_yjs_updates` docs for this file. */
		unmaterializedUpdateCount: v.number(),
		/**
		 * Total `update` bytes of not-yet-materialized `files_yjs_updates` docs for this file.
		 * Same lifecycle as `unmaterializedUpdateCount`.
		 */
		unmaterializedUpdateBytes: v.number(),
		/**
		 * Bumped by the operator Yjs repair when it replaces the document's history. Pending
		 * proposals record the generation they were built against, so a repair makes them visibly
		 * stale instead of merging onto a rebuilt document.
		 */
		lineageGeneration: v.number(),
	}).index("by_organization_workspace_fileNode", ["organizationId", "workspaceId", "fileNodeId"]),

	/**
	 * One server-built Yjs update staged ahead of its commit mutation (pending Accept, public
	 * fill, snapshot restore), so the commit call carries only ids and one bounded text value.
	 * Consumed on commit; abandoned stages expire after 30 minutes (5 for `public_fill`, which holds no storage bytes) and the sweeper deletes them.
	 */
	files_yjs_trusted_update_stages: defineTable({
		cohortContentId: v.optional(v.id("files_move_cohort_content")),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		fileNodeId: v.id("files_nodes"),
		kind: v.union(v.literal("pending_accept"), v.literal("public_fill"), v.literal("snapshot_restore")),
		update: v.bytes(),
		expiresAt: v.optional(v.number()),
	})
		.index("by_organization_workspace_user_fileNode", ["organizationId", "workspaceId", "userId", "fileNodeId"])
		.index("by_user", ["userId"])
		.index("by_expiresAt", ["expiresAt"]),

	files_content_materialization_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		jobId: vWorkId,
		targetSequence: v.number(),
	})
		.index("by_fileNode", ["fileNodeId"])
		.index("by_organization_workspace_fileNode", ["organizationId", "workspaceId", "fileNodeId"]),

	/**
	 * Retired Yjs history and its snapshot asset. Remaining old history blocks a fresh document;
	 * asset cleanup continues separately after that history is gone.
	 */
	files_yjs_cleanup_tasks: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		logOwnerId: v.union(v.id("files_saved_content_heads"), v.null()),
		throughSequence: v.number(),
		supersededYjsAssetId: v.id("files_r2_assets"),
		putMayArriveUntil: v.union(v.number(), v.null()),
		historyPending: v.boolean(),
	}).index("by_organization_workspace_fileNode_historyPending", [
		"organizationId",
		"workspaceId",
		"fileNodeId",
		"historyPending",
	]),

	files_snapshots: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		fileNodeId: v.id("files_nodes"),
		assetId: v.id("files_r2_assets"),
		/**
		 * The content type of this version. A version records what the file was when it was
		 * saved, so restoring it brings the type back together with the bytes.
		 */
		contentType: v.string(),
		/**
		 * The document shape of this version. Null for stored bytes.
		 */
		yjsRootKind: v.union(v.literal("rich_text"), v.literal("plain_text"), v.null()),
		/**
		 * True only for text saved with collaboration on.
		 */
		collaborationEnabled: v.boolean(),
		createdBy: v.id("users"),
		/**
		 * Use -1 for snapshots that were never archived, 0 for snapshots that were
		 * unarchived, and > 0 for the archive timestamp in milliseconds.
		 */
		archivedAt: v.number(),
	})
		.index("by_organization_workspace_fileNode_archivedAt", [
			"organizationId",
			"workspaceId",
			"fileNodeId",
			"archivedAt",
		])
		.index("by_asset", ["assetId"]),

	/**
	 * A live storage hold becomes a receipt after Save or confirmed deletion. Retain it while a
	 * producer or cleanup retry can still refer to the resource. Ownership transfers keep the hold.
	 * `files_private_storage.cleanup_settled_reservations` deletes a receipt 30 days after it settled.
	 */
	files_private_storage_reservations: defineTable({
		cohortContentId: v.optional(v.id("files_move_cohort_content")),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		resource: v.union(
			v.object({ kind: v.literal("asset"), id: v.id("files_r2_assets"), r2Key: v.string() }),
			v.object({ kind: v.literal("state"), id: v.id("files_pending_update_yjs_states") }),
			v.object({ kind: v.literal("text_input"), id: v.id("files_pending_update_text_inputs") }),
			v.object({ kind: v.literal("trusted_stage"), id: v.id("files_yjs_trusted_update_stages") }),
			v.object({ kind: v.literal("node"), id: v.id("files_pending_nodes") }),
		),
		byteCount: v.number(),
		publicationBatchId: v.optional(v.id("files_pending_update_operation_batches")),
		/**
		 * The node quota for a private node. The user's byte quota for every payload.
		 */
		userQuotaId: v.id("quotas"),
		workspaceQuotaId: v.union(v.id("quotas"), v.null()),
		createdAt: v.number(),
		settlement: v.union(
			v.object({ kind: v.literal("held") }),
			v.object({ kind: v.literal("saved"), savedNodeId: v.id("files_nodes"), settledAt: v.number() }),
			v.object({
				kind: v.literal("deleted"),
				settledAt: v.number(),
				proof: v.union(
					v.object({ kind: v.literal("database") }),
					v.object({ kind: v.literal("r2"), jobId: v.id("files_r2_object_deletion_jobs"), generation: v.number() }),
				),
			}),
		),
	})
		.index("by_resource", ["resource.kind", "resource.id"])
		.index("by_r2_key", ["resource.r2Key"])
		.index("by_settledAt", ["settlement.settledAt"])
		.index("by_organization_workspace_settlement_resource", [
			"organizationId",
			"workspaceId",
			"settlement.kind",
			"resource.kind",
		])
		.index("by_user_settlement_resource", ["userId", "settlement.kind", "resource.kind"])
		.index("by_userQuota_settlement", ["userQuotaId", "settlement.kind"])
		.index("by_workspaceQuota_settlement", ["workspaceQuotaId", "settlement.kind"])
		.index("by_workspaceQuota_settlement_publicationBatch", [
			"workspaceQuotaId",
			"settlement.kind",
			"cohortContentId",
			"publicationBatchId",
		]),

	/**
	 * One shared cloud browser per mode and owner/organization/workspace.
	 * `file` shows one HTML file from Files; `web` is an open web browser with no
	 * file. The runner owns control, leases, and deadlines, and this doc mirrors what the UI may
	 * show. `runnerSessionId` stays server-only: links carry this doc id. A `starting` doc that
	 * never commits expires fast. Closed docs are swept 7 days after their browser time is billed.
	 */
	files_browser_sessions: defineTable(
		v.union(
			v.object({
				...files_browser_session_shared_fields,
				mode: v.literal("file"),
				targetKind: v.union(v.literal("saved"), v.literal("private")),
				nodeId: v.string(),
				path: v.string(),
				navigationClientId: v.string(),
				sourceKind: files_browser_session_source_kind_validator,
				sourceVersion: v.string(),
				sourceHash: v.string(),
			}),
			v.object({
				...files_browser_session_shared_fields,
				// Each web tab has its own navigation generation.
				mode: v.literal("web"),
				/**
				 * The "Agent can use this browser" switch. The runner owns it; this mirrors it.
				 */
				agentAccess: v.boolean(),
				tabId: v.union(v.string(), v.null()),
				tabGen: v.number(),
				viewedTabId: v.union(v.string(), v.null()),
				viewGen: v.number(),
				tabCount: v.number(),
				tabs: v.array(v.object({ tabId: v.string(), tabGen: v.number(), navGen: v.number() })),
				policyRevision: v.number(),
			}),
		),
	)
		.index("by_owner_organization_workspace", ["ownerId", "organizationId", "workspaceId"])
		.index("by_owner", ["ownerId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_billing_state_updatedAt", ["billing.state", "updatedAt"])
		.index("by_startingExpiresAt", ["startingExpiresAt"]),

	/**
	 * Saved agent browser policy survives browser and cookie cleanup.
	 */
	files_browser_preferences: defineTable({
		ownerId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		webAgentAccess: v.boolean(),
		policyRevision: v.number(),
		agentBlockedHosts: v.array(v.string()),
		syncPending: v.boolean(),
		updatedAt: v.number(),
	})
		.index("by_owner_organization_workspace", ["ownerId", "organizationId", "workspaceId"])
		.index("by_owner", ["ownerId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_syncPending_updatedAt", ["syncPending", "updatedAt"]),

	/**
	 * One shared browser connection for an owner and workspace.
	 * Only encrypted share credentials and bounded state are saved. Active and state indexes
	 * find live capacity and saved links due for expiry without scanning closed connections.
	 */
	playwriter_connections: defineTable({
		ownerId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		encryptedShareId: v.union(v.bytes(), v.null()),
		shareNonce: v.union(v.bytes(), v.null()),
		linkFingerprint: v.union(v.string(), v.null()),
		state: v.union(
			v.literal("connecting"),
			v.literal("needs_confirmation"),
			v.literal("ready"),
			v.literal("running"),
			v.literal("paused"),
			v.literal("recovering"),
			v.literal("offline"),
			v.literal("closing"),
			v.literal("closed"),
			v.literal("limit_reached"),
			v.literal("needs_human"),
		),
		connectionGeneration: v.number(),
		controlRevision: v.number(),
		targetRevision: v.number(),
		navRevision: v.number(),
		inventoryRevision: v.number(),
		confirmedTargetId: v.union(v.string(), v.null()),
		confirmedTargetHandle: v.union(v.string(), v.null()),
		targets: v.array(v.object({ targetId: v.string(), handle: v.string(), title: v.string(), url: v.string() })),
		pauseReason: v.union(v.string(), v.null()),
		connectAttemptId: v.string(),
		sessionId: v.string(),
		operations: v.number(),
		idleExpiresAt: v.number(),
		totalExpiresAt: v.union(v.number(), v.null()),
		unresolvedCommand: v.union(playwriter_command_identity_validator, v.null()),
		pendingAcknowledgement: v.union(playwriter_command_identity_validator, v.null()),
		createdAt: v.number(),
		updatedAt: v.number(),
		active: v.boolean(),
	})
		.index("by_owner_organization_workspace", ["ownerId", "organizationId", "workspaceId"])
		.index("by_linkFingerprint", ["linkFingerprint"])
		.index("by_active", ["active"])
		.index("by_active_state_idleExpiresAt", ["active", "state", "idleExpiresAt"])
		.index("by_owner_organization_state", ["ownerId", "organizationId", "state"])
		.index("by_owner_organization_workspace_active", ["ownerId", "organizationId", "workspaceId", "active"])
		.index("by_owner", ["ownerId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Retry an exact socket close or credential Forget after its source is removed.
	 * Due-time and connection indexes keep retries bounded and prevent early slot release.
	 */
	playwriter_connection_cleanups: defineTable({
		ownerId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		// The copied ID survives deletion of its connection doc.
		connectionId: v.string(),
		generation: v.number(),
		forgetCredential: v.boolean(),
		attempts: v.number(),
		nextAttemptAt: v.number(),
	})
		.index("by_nextAttemptAt", ["nextAttemptAt"])
		.index("by_connectionId", ["connectionId"]),

	/**
	 * Count one user's connection starts by UTC date. The date index removes old counters.
	 */
	playwriter_user_daily_use: defineTable({
		userId: v.id("users"),
		day: v.string(),
		starts: v.number(),
	})
		.index("by_user_day", ["userId", "day"])
		.index("by_day", ["day"]),

	/**
	 * One explicit editor-draft capture: unsaved Monaco/Diff bytes uploaded for a browser load.
	 * Consumed once by start, then deleted with its blob. Unclaimed captures expire in minutes.
	 */
	files_browser_draft_captures: defineTable({
		ownerId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.string(),
		storageId: v.optional(v.id("_storage")),
		revision: v.number(),
		basisKind: v.string(),
		basisVersion: v.string(),
		navigationGeneration: v.number(),
		byteSize: v.number(),
		hash: v.string(),
		createdAt: v.number(),
		expiresAt: v.number(),
	})
		.index("by_expiresAt", ["expiresAt"])
		.index("by_owner", ["ownerId"]),

	/**
	 * Daily browser-use counters per workspace for file mode. The day key makes the window
	 * self-resetting: a new UTC day starts a new doc, and the expiry sweep deletes docs older than
	 * two days. This brakes start/end and capture loops. Browser time is billed per minute.
	 */
	files_browser_daily_use: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		day: v.string(),
		starts: v.number(),
		captures: v.number(),
		updatedAt: v.number(),
	}).index("by_workspace_day", ["workspaceId", "day"]),

	/**
	 * Daily web browser starts per user, across all workspaces. A loop brake, not a cost brake:
	 * only a start that really opened a browser counts, and reattaching is free. Swept after two
	 * days like the workspace counters.
	 */
	files_browser_user_daily_use: defineTable({
		userId: v.id("users"),
		day: v.string(),
		webStarts: v.number(),
		updatedAt: v.number(),
	})
		.index("by_user_day", ["userId", "day"])
		.index("by_day", ["day"]),

	/**
	 * The saved web browser profile of one user in one workspace: the key half that Convex holds.
	 * The runner stores the saved cookies encrypted, and opening them needs this `profileKey` plus
	 * the runner's own secret. So deleting this doc makes the saved cookies unreadable at once.
	 * Every deletion writes a `files_browser_profile_wipes` doc in the same transaction, so the
	 * runner also deletes the bytes. `profileKey` never leaves internal functions.
	 */
	files_browser_profiles: defineTable({
		userId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		/**
		 * 32 random bytes.
		 */
		profileKey: v.bytes(),
		createdAt: v.number(),
		/**
		 * The last web browser start. The hourly sweep deletes profiles unused for 90 days.
		 */
		lastUsedAt: v.number(),
	})
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_lastUsedAt", ["lastUsedAt"]),

	/**
	 * One runner wipe still to do for a deleted `files_browser_profiles` doc. The wipe job asks the
	 * runner to delete the stored bytes and deletes this doc when the runner confirms. Failures
	 * retry with backoff and never give up; the runner's own 100-day timer is the last backstop.
	 * These docs outlive user and workspace deletion on purpose: they are how the bytes get deleted.
	 */
	files_browser_profile_wipes: defineTable({
		/**
		 * The deleted profile doc's id, as a string.
		 */
		profileId: v.string(),
		ownerId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		createdAt: v.number(),
		attempts: v.number(),
		nextAttemptAt: v.number(),
	}).index("by_nextAttemptAt", ["nextAttemptAt"]),

	/**
	 * One human browser download saved to Files. A second save of the same download returns this
	 * node and does not create another one. The runner keeps at most 20 downloads per session, so a
	 * session has few of these docs. They are deleted with their session doc.
	 */
	files_browser_download_saves: defineTable({
		sessionId: v.id("files_browser_sessions"),
		/**
		 * The runner's random id for the download.
		 */
		downloadId: v.string(),
		nodeId: v.id("files_nodes"),
		createdAt: v.number(),
		/**
		 * When the runner uploaded the bytes to the node's asset. `null` while no push worked yet: a
		 * later save then signs a new upload URL for the same asset and asks the runner to push again.
		 */
		pushedAt: v.union(v.number(), v.null()),
	}).index("by_session_download", ["sessionId", "downloadId"]),

	// Record only a completed removal of the failed upload, never an attempt or a request.
	// Nothing writes this table or the next one yet. See `files_failed_upload_removals_db.ts`.
	files_failed_upload_removals: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		assetId: v.id("files_r2_assets"),
		// Tenant deletion owns the remaining work once this deadline is cleared.
		nextAttemptAt: v.optional(v.number()),
		scheduledFunctionId: v.optional(v.id("_scheduled_functions")),
		attempts: v.optional(v.number()),
	})
		.index("by_organization_workspace_node", ["organizationId", "workspaceId", "nodeId"])
		.index("by_nextAttemptAt", ["nextAttemptAt"]),

	// Discard or expiry can delete a proposal before its last list page is gone.
	files_failed_upload_lists: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		nodeId: v.id("files_nodes"),
		userId: v.id("users"),
		pendingUpdateId: v.id("files_pending_updates"),
	})
		.index("by_organization_workspace_node", ["organizationId", "workspaceId", "nodeId"])
		.index("by_pendingUpdate", ["pendingUpdateId"]),

	files_r2_assets: defineTable({
		organizationId: v.union(v.id("organizations"), v.literal(organizations_GLOBAL_ORGANIZATION_ID)),
		workspaceId: v.union(
			v.id("organizations_workspaces"),
			v.id("plugins_volumes"),
			v.literal(organizations_GLOBAL_GITHUB_WORKSPACE_ID),
			v.literal(organizations_GLOBAL_PLUGINS_WORKSPACE_ID),
		),
		kind: v.union(
			v.literal("upload"),
			v.literal("channel_upload"),
			v.literal("content"),
			v.literal("yjs_snapshot"),
			v.literal("content_snapshot"),
		),
		r2Bucket: v.string(),
		/**
		 * The final R2 key. Usually set after R2 confirms the file exists.
		 * Volume writes set it before PUT; their unfinalized deadline still guards unfinished writes.
		 **/
		r2Key: v.optional(v.string()),
		size: v.number(),
		etag: v.optional(v.string()),
		/**
		 * Only trusted operator imports may skip upload billing and the stored-file counter.
		 */
		uploadBillingExempt: v.optional(v.literal(true)),
		/**
		 * The bytes this asset added to the workspace `stored_file_bytes` counter. A permanent delete
		 * takes the same bytes off. Missing: the asset added nothing, or it settled before this field
		 * existed, and a delete gives nothing back.
		 */
		storedFileBytes: v.optional(v.number()),
		/**
		 * Upload processing state. Undefined means not started. A work id means running.
		 * Null means finished.
		 **/
		processingWorkId: v.optional(v.union(vWorkId, v.null())),
		/**
		 * When to check an unfinished asset again. New assets get a 24-hour deadline. Clear it only
		 * after a node or snapshot uses the R2 file, or cleanup confirms the file is deleted. The
		 * hourly cleanup in r2.ts checks assets after this time.
		 **/
		unfinalizedExpiresAt: v.optional(v.number()),
		/** A private PUT has no node. Only the original key can publish it after fresh checks. */
		privateUpload: v.optional(
			v.object({
				credentialId: v.id("api_credentials"),
				path: v.string(),
				contentType: v.string(),
				parentId: v.union(v.id("files_nodes"), v.null()),
				parentDepth: v.number(),
				revision: v.union(v.string(), v.null()),
				force: v.boolean(),
			}),
		),
		/**
		 * When the signed upload URL stops working. Cleanup uses this time because the URL can
		 * create the R2 object again after a delete until the URL expires.
		 */
		uploadUrlExpiresAt: v.optional(v.number()),
		/** Latest time an in-flight transfer write may arrive, including the cleanup margin. */
		putMayArriveUntil: v.optional(v.number()),
		/**
		 * Cleanup has retired this pending attempt. A late event cannot publish it.
		 */
		uploadRetiredAt: v.optional(v.number()),
		/**
		 * Created by user ID. SYSTEM writes read-only external content.
		 */
		createdBy: v.union(v.id("users"), v.literal(users_SYSTEM_AUTHOR)),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_unfinalizedExpiresAt", ["unfinalizedExpiresAt"]),

	/**
	 * Each doc asks the scheduled worker to delete one exact R2 key. The worker retries until R2
	 * confirms deletion.
	 *
	 * Increase `generation` when new bytes may have reached the key. A delete
	 * started for an older generation cannot remove the newer job.
	 */
	files_r2_object_deletion_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		r2Key: v.string(),
		reason: v.union(
			v.literal("failed_create"),
			v.literal("read_only_create"),
			v.literal("read_only_stage"),
			v.literal("read_only_snapshot_restore"),
			v.literal("read_only_yjs_repair"),
			v.literal("untracked_asset_event"),
			v.literal("discarded_replacement"),
			v.literal("chat_output"),
			v.literal("bash_input"),
			v.literal("permanent_delete"),
		),
		assetId: v.optional(v.id("files_r2_assets")),
		privateStorageReservationId: v.optional(v.id("files_private_storage_reservations")),
		/**
		 * The stored tool output this job deletes. The final delete releases its quota hold.
		 */
		chatOutputObjectId: v.optional(v.id("ai_chat_output_objects")),
		generation: v.number(),
		lastR2EventId: v.optional(v.string()),
		/**
		 * The last time another upload may reach this key. Before this time, keep the job after a
		 * successful delete and delete again later. Leave it empty when no later upload can arrive.
		 */
		putMayArriveUntil: v.optional(v.number()),
		/**
		 * Failed deletes in the current generation.
		 */
		failureCount: v.number(),
		nextAttemptAt: v.number(),
	})
		.index("by_r2_key", ["r2Key"])
		.index("by_next_attempt_at", ["nextAttemptAt"]),

	/**
	 * Operational status for read-only external mounts (v1: GitHub repo mirrors). This table's own
	 * scope is not a file scope, so no reserved-literal union applies. Content lives in immutable
	 * per-commit roots `/<name>/<commitSha>/...` in GLOBAL/GITHUB: sync ingests a fresh root, finalize
	 * flips `lastCommitSha`, and orphan roots are GC'd.
	 */
	github_mounts: defineTable({
		/** Mount name exposed as `/.mounts/<name>`. */
		name: v.string(),
		owner: v.string(),
		repo: v.string(),
		defaultBranch: v.union(v.string(), v.null()),
		/** Branch name to sync (v1: branch only). */
		ref: v.string(),
		/**
		 * Active-root pointer AND mount-visibility gate: the mount serves `/<name>/<lastCommitSha>/...`;
		 * null means not mounted (never synced, or wiped).
		 */
		lastCommitSha: v.union(v.string(), v.null()),
		lastTreeSha: v.union(v.string(), v.null()),
		lastSyncedAt: v.union(v.number(), v.null()),
		status: v.union(v.literal("idle"), v.literal("running"), v.literal("error")),
		startedAt: v.union(v.number(), v.null()),
		producerFinishedAt: v.union(v.number(), v.null()),
		finishedAt: v.union(v.number(), v.null()),
		lastError: v.union(v.string(), v.null()),
		enqueuedCount: v.optional(v.number()),
		completedCount: v.optional(v.number()),
		failedCount: v.optional(v.number()),
		skippedCount: v.optional(v.number()),
		compressedBytesRead: v.optional(v.number()),
		acceptedUncompressedBytes: v.optional(v.number()),
		/**
		 * App-generated id for the active sync run. A stale async write must match this id before it writes.
		 */
		syncRunId: v.optional(v.string()),
		progressId: v.optional(v.id("github_mount_sync_progress")),
		lockedAt: v.optional(v.number()),
		/**
		 * Commit SHA learned at metadata-fetch time for the active sync. Finalize promotes it to
		 * `lastCommitSha` on success or clears it on materialization failure.
		 */
		pendingCommitSha: v.optional(v.string()),
		/**
		 * Tree SHA learned at metadata-fetch time for the active sync. Kept on the mount doc so the
		 * last finishing worker can close the run without carrying per-file job metadata.
		 */
		pendingTreeSha: v.optional(v.string()),
	}).index("by_name", ["name"]),
	github_mount_sync_progress: defineTable({
		counts: v.object({
			producerFinishedAt: v.union(v.number(), v.null()),
			enqueuedCount: v.number(),
			completedCount: v.number(),
			failedCount: v.number(),
			skippedCount: v.number(),
			compressedBytesRead: v.number(),
			acceptedUncompressedBytes: v.number(),
		}),
	}),
	// #endregion files

	// #region files transfer
	/**
	 * Saved Paste and agent proposal work. The idle clipboard stays in its browser tab.
	 */
	files_transfer_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		force: v.boolean(),
		// Activity stays in the workspace that started the transfer. Files keep their own scopes.
		sourceScope: files_transfer_scope_validator,
		destinationScope: files_transfer_scope_validator,
		requestId: v.string(),
		requestHash: v.string(),
		kind: v.union(v.literal("move"), v.literal("copy")),
		bashJob: v.optional(v.object({ invocationId: v.id("ai_chat_bash_invocations"), commandNumber: v.number() })),
		sourceView: v.union(v.literal("saved"), v.literal("draft")),
		publication: v.union(v.literal("saved"), v.literal("proposal")),
		origin: v.union(
			v.object({ kind: v.literal("clipboard") }),
			v.object({ kind: v.literal("agent"), threadId: v.id("ai_chat_threads") }),
			v.object({ kind: v.literal("rename") }),
			/**
			 * Started by a personal API key through `/api/v1/files/move` or `/api/v1/files/copy`.
			 */
			v.object({
				kind: v.literal("api"),
				credentialId: v.id("api_credentials"),
				/**
				 * A hash of the request body. A retry with the same `requestId` must send the same body.
				 */
				inputHash: v.string(),
				/**
				 * True when the caller sent `unsharedOnly`. Every step before the publish checks it again.
				 * Missing for every other job.
				 */
				unsharedOnly: v.optional(v.boolean()),
				/** Older protected Moves only knew paths. Stop them before another item is published. */
				moveIntentVerified: v.optional(v.literal(true)),
				/**
				 * The `from` paths refused before the job started, at most 100. A retry and `jobs/get` show them.
				 */
				refused: v.array(
					v.object({ path: v.string(), message: v.string(), errorCode: files_refused_error_code_validator }),
				),
			}),
		),
		rename: v.optional(
			v.object({
				inputPath: v.string(),
				source: v.object({
					parentId: files_saved_placement_fields.parentId,
					name: v.string(),
					path: v.string(),
				}),
				parentPath: v.string(),
			}),
		),
		targetParent: files_pending_parent_validator,
		targetPath: v.string(),
		targetName: v.union(v.string(), v.null()),
		missingParentNames: v.array(v.string()),
		preparedParent: v.union(files_pending_parent_validator, v.null()),
		// The Activity holds the deadline. This flag stops a synchronous run from extending it.
		fixedDeadline: v.boolean(),
		/**
		 * Set only while this Move holds a ticket in the workspace publication queue and waits for its
		 * turn. It keeps the ticket just before the Move's own ticket (`ticketId`), and from the last
		 * deadline check the queue's first ticket (`headId`) and the job that holds the queue and its
		 * step. The Move clears it when it gets its turn or gives up its ticket.
		 */
		queueWait: v.optional(
			v.object({
				ticketId: v.optional(v.id("files_index_tickets")),
				headId: v.optional(v.id("files_index_tickets")),
				holderId: v.optional(v.union(v.id("files_move_cohorts"), v.id("files_index_runs"))),
				step: v.optional(v.number()),
			}),
		),
		/**
		 * The place this Move took in the workspace publication queue. The first root that takes a ticket
		 * sets it. Every later root takes its ticket at the same place, so the Move waits behind the queue
		 * once, not once per root. Unset until the first root takes a ticket.
		 */
		queueOrder: v.optional(v.number()),
		/**
		 * The scheduled `advance` that polls while this run waits. A wake or a repeated call schedules
		 * no second poll while this one is pending, so a waiting run has one poll chain.
		 */
		waitPollId: v.optional(v.id("_scheduled_functions")),
		outputReviewUntil: v.optional(v.number()),
		conflictPolicy: files_transfer_conflict_policy_validator,
		// A folder moved or disappeared before Copy finished listing it.
		incompleteDiscovery: v.optional(v.literal(true)),
		step: v.union(
			v.literal("uploading"),
			v.literal("select"),
			v.literal("normalize"),
			v.literal("discover"),
			v.literal("plan"),
			v.literal("reserve"),
			v.literal("apply"),
			v.literal("retry"),
		),
		// Input pages keep the total selection outside the run doc.
		selection: v.optional(
			v.object({
				expectedCount: v.number(),
				count: v.number(),
				cursor: v.number(),
				// Missing means no unfinished parent-path check.
				normalizingParentPath: v.optional(v.string()),
			}),
		),
		repairOpId: v.optional(v.id("files_subtree_ops")),
		/**
		 * No longer written: Move no longer checks the restricted folders inside a moved folder.
		 * Old docs may still have it. Remove it in a later cleanup.
		 */
		moveValidation: v.optional(
			v.object({
				itemId: v.id("files_transfer_items"),
				treePath: v.string(),
				cursor: v.union(v.string(), v.null()),
				versions: files_media_validation_versions_validator.fields.versions,
				done: v.boolean(),
			}),
		),
		planCursor: v.union(v.number(), v.null()),
		reserveCursor: v.union(v.number(), v.null()),
		retryOf: v.union(v.id("files_transfer_runs"), v.null()),
		retryCursor: v.union(v.number(), v.null()),
		revision: v.number(),
		inFlight: v.number(),
		applyToRemaining: v.object({
			file: v.union(v.literal("keep_both"), v.literal("replace"), v.literal("skip"), v.null()),
			folder: v.union(v.literal("keep_both"), v.literal("merge"), v.literal("skip"), v.null()),
		}),
	})
		.index("by_user_workspace_request", ["userId", "workspaceId", "requestId"])
		.index("by_user_source_workspace_kind_inFlight", ["userId", "sourceScope.workspaceId", "kind", "inFlight"])
		.index("by_user_destination_workspace_kind_inFlight", [
			"userId",
			"destinationScope.workspaceId",
			"kind",
			"inFlight",
		])
		.index("by_targetParent", ["targetParent.kind", "targetParent.id"])
		.index("by_preparedParent", ["preparedParent.kind", "preparedParent.id"])
		.index("by_retryOf", ["retryOf", "step"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_sourceScope_workspace", ["sourceScope.workspaceId"])
		.index("by_destinationScope_workspace", ["destinationScope.workspaceId"])
		.index("by_user", ["userId"]),

	// Input order stays exact for page replay, including repeated sources.
	files_transfer_selection_items: defineTable({
		runId: v.id("files_transfer_runs"),
		order: v.number(),
		source: files_pending_target_validator,
		path: v.union(v.string(), v.null()),
		kind: v.union(v.literal("file"), v.literal("folder"), v.null()),
	})
		.index("by_run_order", ["runId", "order"])
		.index("by_run_source_order", ["runId", "source.kind", "source.id", "order"])
		.index("by_run_path", ["runId", "path"]),

	/**
	 * One doc per source in a run. Tracks attempts, temporary assets, and the resulting node.
	 */
	files_transfer_items: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		runId: v.id("files_transfer_runs"),
		source: files_pending_target_validator,
		sourceParent: files_pending_parent_validator,
		sourceName: v.string(),
		sourcePath: v.string(),
		targetName: v.string(),
		nameCounter: v.optional(v.number()),
		plannedPath: v.union(v.string(), v.null()),
		kind: v.union(v.literal("folder"), v.literal("file")),
		parentItemId: v.union(v.id("files_transfer_items"), v.null()),
		order: v.number(),
		discoveryDone: v.boolean(),
		discoveryCursor: v.union(v.string(), v.null()),
		state: v.union(
			v.literal("pending"),
			v.literal("waiting_media"),
			v.literal("blocked"),
			v.literal("copying"),
			v.literal("conflict"),
			v.literal("completed"),
			v.literal("skipped"),
			v.literal("failed"),
			v.literal("canceled"),
		),
		conflictKind: v.union(
			v.literal("name_conflict"),
			v.literal("source_changed"),
			v.literal("destination_changed"),
			v.null(),
		),
		choice: v.union(v.literal("keep_both"), v.literal("skip"), v.literal("merge"), v.literal("replace"), v.null()),
		conflictTarget: v.union(files_pending_target_validator, v.null()),
		conflictVersion: v.union(files_transfer_source_version_validator, v.null()),
		preparation: v.union(
			v.object({
				privateNodeId: v.id("files_pending_nodes"),
				pendingUpdateId: v.id("files_pending_updates"),
				creationGeneration: v.number(),
				structuralRevision: v.number(),
				proposalRevision: v.number(),
			}),
			v.null(),
		),
		outcome: v.union(v.literal("copied"), v.literal("moved"), v.literal("merged"), v.literal("unchanged"), v.null()),
		cancelReason: v.union(
			v.literal("stop"),
			v.literal("timeout"),
			v.literal("proposal_discard"),
			v.literal("proposal_expiry"),
			v.null(),
		),
		errorCode: v.union(v.string(), v.null()),
		attempt: v.number(),
		workId: v.union(vWorkId, v.null()),
		attemptExpiresAt: v.union(v.number(), v.null()),
		/**
		 * Unpublished assets for the current attempt, handed to the deletion ledger on discard.
		 */
		stagedAssetIds: v.array(v.id("files_r2_assets")),
		/**
		 * The first source read and its independent content. Retries keep the same capture.
		 * An artifact owns finalized assets until publication or durable cleanup takes them.
		 */
		capture: v.union(
			v.null(),
			v.object({
				sourceVersion: files_transfer_source_version_validator,
				sourceAssetId: v.union(v.id("files_r2_assets"), v.null()),
				mediaDependencySetId: v.optional(v.id("files_media_dependency_sets")),
				sourceStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
				sourceYjsSnapshot: v.union(
					v.null(),
					v.object({
						snapshotId: v.id("files_yjs_snapshots"),
						assetId: v.id("files_r2_assets"),
						sequence: v.number(),
					}),
				),
				artifact: v.union(
					v.null(),
					v.object({
						contentAssetId: v.id("files_r2_assets"),
						yjsSnapshotAssetId: v.union(v.id("files_r2_assets"), v.null()),
						textStateId: v.union(v.id("files_pending_update_yjs_states"), v.null()),
					}),
				),
			}),
		),
		/**
		 * Payer pinned at the first successful billing check; retries keep it.
		 */
		billedUserId: v.union(v.id("users"), v.null()),
		outputTarget: v.union(files_pending_target_validator, v.null()),
		/**
		 * Copied image/video asset identity, kept on completed retries. This does not own the asset.
		 */
		outputMediaAssetId: v.optional(v.id("files_r2_assets")),
		outputProposal: v.optional(
			v.object({
				pendingUpdateId: v.id("files_pending_updates"),
				privateGeneration: v.union(v.number(), v.null()),
				replacementAssetId: v.union(v.id("files_r2_assets"), v.null()),
			}),
		),
		outputName: v.union(v.string(), v.null()),
		outputPath: v.union(v.string(), v.null()),
		/**
		 * The decision ID of a new Read-only folder. Only its original copied children may use it.
		 * Merged or private targets store nothing.
		 */
		outputReadOnlyDecisionId: v.optional(v.string()),
		errorMessage: v.union(v.string(), v.null()),
		/**
		 * Why a skipped item was skipped. `permission_denied`: a Copy met a child its user cannot open.
		 * Missing: skipped by a person or by the conflict policy.
		 */
		skipReason: v.optional(v.literal("permission_denied")),
	})
		.index("by_run_source", ["runId", "source.kind", "source.id"])
		.index("by_source", ["source.kind", "source.id"])
		.index("by_run_skipReason_order", ["runId", "skipReason", "order"])
		.index("by_sourceParent", ["sourceParent.kind", "sourceParent.id"])
		.index("by_preparation_privateNode", ["preparation.privateNodeId"])
		.index("by_outputTarget", ["outputTarget.kind", "outputTarget.id"])
		.index("by_outputProposal_pendingUpdate", ["outputProposal.pendingUpdateId"])
		.index("by_run_order", ["runId", "order"])
		.index("by_run_state_order", ["runId", "state", "order"])
		.index("by_run_work", ["runId", "workId"])
		.index("by_attemptExpiresAt", ["attemptExpiresAt"])
		.index("by_run_parentItem", ["runId", "parentItemId"])
		.index("by_run_parentItem_plannedPath", ["runId", "parentItemId", "plannedPath", "order"])
		.index("by_run_parentItem_kind_targetName_nameCounter", [
			"runId",
			"parentItemId",
			"kind",
			"targetName",
			"nameCounter",
		])
		.index("by_run_discoveryDone_order", ["runId", "discoveryDone", "order"])
		.index("by_parentItem", ["parentItemId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// #endregion files transfer

	// #region files write policy runs
	/**
	 * One "Apply to contents" job. It sets a protection rule on every item inside a folder, a few
	 * items per step. The Activity keeps the membership, the status, and the progress.
	 */
	files_write_policy_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		folderId: v.id("files_nodes"),
		/**
		 * The folder's `treePath` when the job started. A step stops the job if the folder moved.
		 */
		folderTreePath: v.string(),
		/**
		 * The value the person confirmed. Later edits to the folder do not change a running job.
		 */
		targetReadOnly: v.boolean(),
		/**
		 * Where the next step starts. null means just after the folder itself. `inclusive` is true only
		 * after a skipped locked folder, when the bound is the first path after its contents.
		 */
		cursor: v.union(v.object({ treePath: v.string(), inclusive: v.boolean() }), v.null()),
		/**
		 * Counts from steps that ended at the check limit, not shown in the Activity yet. They are shown
		 * with the next full 50 or at the end. Otherwise a step that counted fewer than 50 would show
		 * exactly how many locked items it passed. Absent until the first such step.
		 */
		unpublishedProgress: v.optional(v.object({ completed: v.number(), skipped: v.number(), blocked: v.number() })),
	})
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),
	// #endregion files write policy runs

	// #region files trash requests
	/**
	 * An agent's request to restore or permanently delete saved Trash. These docs own no file drafts.
	 * A claimed doc stays until its batch ends, so repeated approval pages can check the same ids.
	 */
	files_trash_requests: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		threadId: v.id("ai_chat_threads"),
		kind: v.union(v.literal("restore"), v.literal("purge"), v.literal("empty")),
		source: v.union(
			v.object({ kind: v.literal("node"), nodeId: v.id("files_nodes"), archiveOperationId: v.string() }),
			v.object({ kind: v.literal("folder"), folderId: v.union(v.id("files_nodes"), v.null()) }),
		),
		originalPath: v.string(),
		status: v.union(v.literal("waiting"), v.literal("queued"), v.literal("running"), v.literal("finished")),
		batchId: v.union(v.id("files_trash_request_batches"), v.null()),
		batchOrder: v.union(v.number(), v.null()),
		archiveRunId: v.union(v.id("files_archive_runs"), v.null()),
		activityId: v.union(v.id("activities"), v.null()),
		outcome: v.union(
			v.null(),
			v.object({
				status: v.union(
					v.literal("succeeded"),
					v.literal("noop"),
					v.literal("blocked"),
					v.literal("partial"),
					v.literal("failed"),
					v.literal("canceled"),
					v.literal("timed_out"),
				),
				message: v.string(),
			}),
		),
		updatedAt: v.number(),
		expiresAt: v.number(),
	})
		.index("by_org_ws_user", ["organizationId", "workspaceId", "userId"])
		.index("by_org_ws_user_thread", ["organizationId", "workspaceId", "userId", "threadId"])
		.index("by_batch_order", ["batchId", "batchOrder"])
		.index("by_batch_status_kind", ["batchId", "status", "kind"])
		.index("by_status_expiresAt", ["status", "expiresAt"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * A finite approval of shown Trash requests. Intake pages claim requests before Seal starts work.
	 * A batch runs its ordinary file review first, then Restore, Delete permanently, and Empty Trash.
	 */
	files_trash_request_batches: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		requestId: v.string(),
		requestHash: v.string(),
		kind: v.union(v.literal("accept"), v.literal("discard")),
		step: v.union(v.literal("uploading"), v.literal("running"), v.literal("finished")),
		active: v.boolean(),
		expectedItemCount: v.number(),
		itemCount: v.number(),
		afterReviewRunId: v.union(v.id("files_pending_update_runs"), v.null()),
		/**
		 * Set at Seal. Missing means this intake has not been approved for execution yet.
		 */
		approvedAt: v.optional(v.number()),
		hasEmpty: v.boolean(),
		phase: v.union(v.literal("restore"), v.literal("purge"), v.literal("empty")),
		currentRequestId: v.union(v.id("files_trash_requests"), v.null()),
		destructiveBlockedReason: v.union(v.string(), v.null()),
		stopping: v.boolean(),
		errorMessage: v.union(v.string(), v.null()),
		updatedAt: v.number(),
	})
		.index("by_user_requestId", ["userId", "requestId"])
		.index("by_org_ws_user_active", ["organizationId", "workspaceId", "userId", "active"])
		.index("by_step_updatedAt", ["step", "updatedAt"])
		.index("by_afterReviewRun", ["afterReviewRunId"])
		.index("by_org_ws_active_hasEmpty_approvedAt", [
			"organizationId",
			"workspaceId",
			"active",
			"hasEmpty",
			"approvedAt",
		])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Exact counts for the owner's Pending badge and one source choice per chat with Trash requests.
	 * Each request contributes only to its owner's "all" summary and its chat's summary.
	 */
	files_trash_request_summaries: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		listKey: v.string(),
		isSource: v.boolean(),
		count: v.number(),
		lastUpdatedAt: v.number(),
	})
		.index("by_org_ws_user_listKey", ["organizationId", "workspaceId", "userId", "listKey"])
		.index("by_org_ws_user_isSource_lastUpdatedAt", [
			"organizationId",
			"workspaceId",
			"userId",
			"isSource",
			"lastUpdatedAt",
		])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// #endregion files trash requests

	// #region files archive runs
	/**
	 * One archive or restore that is too big for one mutation. Each step changes a batch of nodes and
	 * their side docs together. The Activity keeps the membership, the status, and the progress.
	 */
	files_archive_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/**
		 * The accepted agent request that owns this job. Missing for ordinary app, API, or plugin jobs.
		 */
		trashRequestId: v.optional(v.id("files_trash_requests")),
		/**
		 * Set when an API key started this job. Missing for jobs started in the app. The job stops its
		 * checks once the key is revoked or loses `files:write`, like it does when the person leaves.
		 */
		credentialId: v.optional(v.id("api_credentials")),
		/**
		 * A protected delete checks again before each named item goes to Trash. A forced delete
		 * checks each item. A folder already in Trash finishes marking its children.
		 */
		unsharedOnly: v.optional(v.boolean()),
		/** A file revision or folder path digest for each named root. Old jobs have none. */
		deleteTargets: v.optional(v.record(v.id("files_nodes"), v.string())),
		/**
		 * Set when a plugin run started this restore. Missing means the app or an API key started the job.
		 * A plugin job has no `credentialId`. The job keeps the installation, version, account, and member
		 * file pair it started with. It never moves to a new pair or version.
		 */
		plugin: v.optional(
			v.object({
				installationId: v.id("plugins_workspace_installations"),
				filePairId: v.id("plugins_file_pairs"),
				pluginVersionId: v.id("plugins_versions"),
				serviceAccountId: v.id("access_control_service_accounts"),
				/**
				 * The installation's `capabilitiesAcceptedAt` when the job started. Every install or upgrade
				 * raises it, so an upgrade A -> B -> A still stops the job.
				 */
				capabilitiesAcceptedAt: v.number(),
			}),
		),
		/**
		 * Purge: Delete permanently. It deletes archived items and everything inside them for good.
		 */
		kind: v.union(v.literal("archive"), v.literal("restore"), v.literal("purge")),
		force: v.boolean(),
		/**
		 * Archive: the operation id this job writes. Restore: only selected items with this id come back.
		 */
		archiveOperationId: v.string(),
		/**
		 * Archive stamps these named items first.
		 */
		rootNodeIds: v.array(v.id("files_nodes")),
		/**
		 * Restore selects by the Trash tree path and reserves the live destination separately.
		 */
		restoreRoots: v.array(v.object({ nodeId: v.id("files_nodes"), treePath: v.string() })),
		/**
		 * Restore finds each selected root before checking overlaps. `check` walks everything before
		 * `apply` changes the nodes. A fast archive starts in `apply`, because its request proved with
		 * index reads that the check would pass. `fast_check` retries that proof after op paths catch up.
		 */
		phase: v.union(v.literal("discover"), v.literal("fast_check"), v.literal("check"), v.literal("apply")),
		/**
		 * True while an archive waits for complete op path records. Missing or false means no wait.
		 */
		pathIndexWaiting: v.optional(v.boolean()),
		/**
		 * Restore: `rootIndex` picks the selected root. During check, `treePath` holds its native
		 * descendant page cursor, or "" before its root and first page are checked.
		 */
		checkCursor: v.object({ rootIndex: v.number(), treePath: v.string() }),
		/**
		 * Restore discovery: at most 64 paths that hold the selected roots. The op gets them for
		 * its overlap checks when discovery ends.
		 */
		discoverTreePaths: v.array(v.string()),
		/**
		 * Archive: how many named items the apply phase has handled. The walk inside them starts only
		 * after all of them left the tree. Restore: the selected root whose items the apply is handling.
		 */
		applyRootIndex: v.number(),
		/**
		 * False once the Activity finished. The busy checks read only active runs.
		 */
		active: v.boolean(),
		/**
		 * Restore keeps the last Skip id. Each skipped branch gets its own id.
		 */
		skipOperationId: v.union(v.string(), v.null()),
		/**
		 * Restore: the name clash the job waits on. `revision` changes with every new clash.
		 */
		conflict: v.union(v.object({ nodeId: v.id("files_nodes"), occupantId: v.id("files_nodes") }), v.null()),
		choice: v.union(
			v.object({
				nodeId: v.id("files_nodes"),
				occupantId: v.id("files_nodes"),
				choice: v.union(v.literal("keep_both"), v.literal("skip"), v.literal("replace")),
			}),
			v.null(),
		),
		applyToRemaining: v.object({
			file: v.union(v.null(), v.literal("keep_both"), v.literal("skip"), v.literal("replace")),
			folder: v.union(v.null(), v.literal("keep_both"), v.literal("skip")),
		}),
		revision: v.number(),
		/**
		 * Restore: the id of the first job of the same Unarchive request, so Cancel can end them all.
		 * Each job waits for the job before it. Null on the first job and on archive jobs.
		 */
		requestFirstRunId: v.union(v.id("files_archive_runs"), v.null()),
		/**
		 * Archive: the named item the check is on. A refusal found inside it sets `discovered` back to
		 * `discoveredBefore` plus one, so the refused item counts once with nothing inside it.
		 */
		checkNamedItem: v.union(
			v.object({ nodeId: v.id("files_nodes"), discoveredBefore: v.number(), isRefused: v.boolean() }),
			v.null(),
		),
		/**
		 * The named items the job leaves out, with everything inside them, and why. Like `rm`,
		 * the job archives the other named items. At most one per named item, so at most 500.
		 */
		refusedItems: v.array(
			v.object({
				nodeId: v.id("files_nodes"),
				parentId: v.optional(v.id("files_nodes")),
				refusal: v.object({ name: v.union(v.string(), v.null()), message: v.string() }),
			}),
		),
		/**
		 * Restore: the longest path an item of the job gets when it lands. Keep both of a folder uses it,
		 * so no path inside the folder goes over the limit.
		 */
		maxPathLength: v.optional(v.number()),
		/**
		 * Restore: the longest path inside each top item, for at most 500 top items. Keep both of one of
		 * these folders uses it instead of `maxPathLength`.
		 */
		topMaxPathLengths: v.optional(v.array(v.object({ nodeId: v.id("files_nodes"), length: v.number() }))),
		/**
		 * Restore: how many items would get a path over the limit, with the longest one. The check refuses
		 * the restore when it finds any. An item found later stays archived, and the job says so at the end.
		 */
		longPaths: v.optional(v.object({ count: v.number(), name: v.string(), length: v.number() })),
		/**
		 * Restore: items found later with a path over the limit stay archived under this operation id. It
		 * is not `skipOperationId`, so restoring them again does not ask about the items the person skipped.
		 */
		longPathOperationId: v.optional(v.string()),
		/**
		 * Empty Trash covers the entries of one folder before the click or agent approval.
		 * Only operation ids below `cutoff` count. An entry created later stays in Trash.
		 * `cursor` is a native entry-index cursor: empty before the first page, `done` after the last.
		 * The counts are of entries: found so far, deleted, and kept.
		 */
		emptyArchive: v.optional(
			v.object({
				parentId: v.union(v.id("files_nodes"), v.literal("root")),
				cutoff: v.string(),
				cursor: v.string(),
				foundCount: v.number(),
				deletedCount: v.number(),
				keptCount: v.number(),
			}),
		),
		/**
		 * Set while a restore or forced archive that ended early gives Trash entries to the items it left
		 * in Trash, so none of them is missing from the Trash list. It keeps the status and error the job
		 * reports when that is done. A restore reads each selected root's items of its operation
		 * with a native cursor while its running operation blocks Moves. A forced archive gives
		 * entries inside each folder still in its queue.
		 */
		ending: v.optional(
			v.object({
				status: v.union(v.literal("failed"), v.literal("canceled"), v.literal("timed_out")),
				errorMessage: v.union(v.string(), v.null()),
				errorCode: v.string(),
				rootIndex: v.number(),
				cursor: v.union(v.string(), v.null()),
			}),
		),
		/**
		 * Only the last job of a public API restore holds the request. Cleanup can remove it while an
		 * earlier job still has details. Only a matching saved request returns the original job IDs.
		 * `requestId` includes the API key ID or the plugin's installation and personal pair IDs.
		 *
		 * Also set on the one job of a delete that the public API `files/delete` started, for the same
		 * retry. There `refused` is the whole first answer: only paths, never node ids.
		 */
		apiRequest: v.optional(
			v.object({
				requestId: v.string(),
				/**
				 * A hash of the request body. A retry with the same `requestId` must send the same body.
				 */
				inputHash: v.string(),
				/**
				 * Restore: paths or node ids refused before any job started. Delete: the first answer's
				 * refused paths, including work inside the request. A node keeps its current path, or null
				 * when the key cannot open it or it is missing.
				 */
				refused: v.array(
					v.union(
						v.object({
							path: v.string(),
							message: v.string(),
							errorCode: files_refused_error_code_validator,
							parentId: v.optional(v.id("files_nodes")),
						}),
						v.object({
							parentId: v.optional(v.id("files_nodes")),
							nodeId: v.string(),
							path: v.union(v.string(), v.null()),
							message: v.string(),
							errorCode: files_refused_error_code_validator,
						}),
					),
				),
				/**
				 * Every job of the request, this one last. One job per archive operation.
				 */
				activityIds: v.array(v.id("activities")),
			}),
		),
	})
		.index("by_organization_workspace_active_kind", ["organizationId", "workspaceId", "active", "kind"])
		.index("by_org_ws_active_emptyArchive_cutoff", ["organizationId", "workspaceId", "active", "emptyArchive.cutoff"])
		.index("by_org_ws_archiveOperation_kind", ["organizationId", "workspaceId", "archiveOperationId", "kind"])
		.index("by_organization_workspace_active_pathIndexWaiting", [
			"organizationId",
			"workspaceId",
			"active",
			"pathIndexWaiting",
		])
		.index("by_user_workspace_apiRequest", ["userId", "workspaceId", "apiRequest.requestId"])
		.index("by_requestFirstRun_active", ["requestFirstRunId", "active"])
		.index("by_organization_workspace_archiveOperation_active", [
			"organizationId",
			"workspaceId",
			"archiveOperationId",
			"active",
		])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * One item that a restore started by an API key or a plugin renamed with Keep both, or skipped because
	 * an item with its name was there. Nobody saw the clash, so `files/jobs/get` lists these a page at a
	 * time. A restore started in the app writes none, because it asks the person at each clash.
	 * `restore_left` rows say the same for each branch a stopped restore left in Trash.
	 */
	files_archive_run_items: defineTable(
		v.union(
			v.object({
				runId: v.id("files_archive_runs"),
				order: v.number(),
				kind: v.literal("restore"),
				path: v.string(),
				newPath: v.union(v.string(), v.null()),
			}),
			/**
			 * The same outcome for a plugin's restore. `nodeId` lets the job reader check the plugin's
			 * current access to the item before it shows the paths. `newPath` is null for a skip.
			 */
			v.object({
				runId: v.id("files_archive_runs"),
				order: v.number(),
				kind: v.literal("plugin_restore"),
				nodeId: v.id("files_nodes"),
				path: v.string(),
				newPath: v.union(v.string(), v.null()),
			}),
			v.object({
				runId: v.id("files_archive_runs"),
				order: v.number(),
				kind: v.literal("force_archive"),
				nodeId: v.id("files_nodes"),
				reason: v.union(v.literal("permission"), v.literal("changed"), v.literal("not_empty"), v.literal("shared")),
			}),
			/**
			 * One branch that a stopped restore by an API key or a plugin left in Trash on its own, with its
			 * own new delete id (`db_end_restore`). `path` is its Trash path. The row stays after the
			 * branch comes back, like a skipped item.
			 */
			v.object({
				runId: v.id("files_archive_runs"),
				order: v.number(),
				kind: v.literal("restore_left"),
				nodeId: v.id("files_nodes"),
				path: v.string(),
			}),
			/**
			 * One item that Delete permanently kept, and why.
			 */
			v.object({
				runId: v.id("files_archive_runs"),
				order: v.number(),
				kind: v.literal("purge"),
				nodeId: v.id("files_nodes"),
				reason: v.union(
					v.literal("permission"),
					v.literal("read_only"),
					v.literal("busy"),
					v.literal("changed"),
					v.literal("not_empty"),
				),
			}),
		),
	).index("by_run_order", ["runId", "order"]),
	// #endregion files archive runs

	// #region files subtree ops
	/**
	 * One change to a folder and everything inside it that goes on after the request: archive, restore,
	 * Delete permanently, a scope change (restrict, unrestrict, added people), or copy. The request writes
	 * what people must see now, like the folder itself. Steps then fix the stored copies inside, like each
	 * child's scope.
	 *
	 * Queue blocker checks read the ops of their workspace. Trash's fast check uses the path tree below.
	 * Walk steps leave this doc alone, except when Restore or Empty Trash replaces its covered paths.
	 * Step state lives on `files_subtree_op_walks`, `files_subtree_op_nodes`, and the kind's run doc.
	 * The last step deletes the op.
	 */
	files_subtree_ops: defineTable(
		v.union(
			v.object({
				...files_subtree_op_shared_fields,
				kind: v.union(v.literal("archive"), v.literal("restore"), v.literal("purge")),
				archiveRunId: v.id("files_archive_runs"),
			}),
			v.object({ ...files_subtree_op_shared_fields, kind: v.literal("scope") }),
			v.object({
				...files_subtree_op_shared_fields,
				kind: v.literal("copy"),
				transferRunId: v.id("files_transfer_runs"),
				/**
				 * The copy reads these folders, so a change inside them waits too.
				 */
				sourceTreePaths: v.array(v.string()),
			}),
		),
	)
		.index("by_organization_workspace_kind", ["organizationId", "workspaceId", "kind"])
		.index("by_organization_workspace_kind_status", ["organizationId", "workspaceId", "kind", "status"])
		.index("by_blockedByOp", ["blockedByOpId"])
		.index("by_archiveRun", ["archiveRunId"])
		.index("by_transferRun", ["transferRunId"]),

	/**
	 * One covered path per op, including queued work. A balanced tree finds overlaps without reading
	 * unrelated ops or every parent folder. The two end refs belong to different ops, so a waiting
	 * archive can exclude itself. Storage grows with covered paths, not files or users.
	 */
	files_subtree_op_paths: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		opId: v.id("files_subtree_ops"),
		treePath: v.string(),
		parentId: v.union(v.id("files_subtree_op_paths"), v.null()),
		leftId: v.union(v.id("files_subtree_op_paths"), v.null()),
		rightId: v.union(v.id("files_subtree_op_paths"), v.null()),
		height: v.number(),
		// Null only while insertion assigns this doc's own id in the same transaction.
		maxEndId: v.union(v.id("files_subtree_op_paths"), v.null()),
		otherMaxEndId: v.union(v.id("files_subtree_op_paths"), v.null()),
	})
		.index("by_organization_workspace_parent", ["organizationId", "workspaceId", "parentId"])
		.index("by_op_treePath", ["opId", "treePath"]),

	/**
	 * One doc per item that is in Trash on its own. Items inside a deleted folder with the same delete
	 * id have none. The steps that write it are listed in the Trash entries principle of the
	 * files-explorer-tree skill. One folder uses one range of `by_org_ws_parent_order_path`.
	 *
	 * The step that decides it inserts the doc (`files_trash_entries_db_insert` in
	 * `server/files-trash-entries.ts`). The overlay flush and Move cleanup delete it when its node
	 * leaves Trash or is deleted, and keep its delete id and space in step with the node.
	 */
	files_trash_entries: defineTable({
		organizationId: files_committed_index_fields.organizationId,
		workspaceId: files_committed_index_fields.workspaceId,
		nodeId: v.id("files_nodes"),
		spaceId: v.union(v.id("files_nodes"), v.null()),
		archiveOperationId: v.string(),
		/**
		 * The item's parent folder ("root" at the workspace root). It never changes while the item is in
		 * Trash: a Move walks live children only. A folder's Trash lists by it.
		 */
		parentId: v.union(v.id("files_nodes"), v.literal("root")),
		/**
		 * The delete id with each char mapped to `127 - code`, so ascending order is newest delete first.
		 */
		order: v.string(),
		/**
		 * The item's path when it first moved to Trash. It never changes, and Restore lands the item there.
		 */
		archivedPath: v.string(),
	})
		.index("by_node", ["nodeId"])
		.index("by_org_ws_parent_order_path", ["organizationId", "workspaceId", "parentId", "order", "archivedPath"])
		.index("by_org_ws_space_order_path", ["organizationId", "workspaceId", "spaceId", "order", "archivedPath"])
		.index("by_org_ws_order_path", ["organizationId", "workspaceId", "order", "archivedPath"]),

	/**
	 * A marker stays until all path records match the op. Trash waits while any marker exists.
	 * Cleanup owns its own job because the original op and Activity may already be gone.
	 */
	files_subtree_op_path_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		opId: v.id("files_subtree_ops"),
		generation: v.number(),
		step: v.number(),
		phase: v.union(v.literal("clear"), v.literal("build")),
		updatedAt: v.number(),
	})
		.index("by_op", ["opId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_updatedAt", ["updatedAt"]),

	/**
	 * Small snapshots of the op's paths. A worker reads one chunk instead of the whole Copy op.
	 * A replacement leaves old generations for the same worker to remove in small steps.
	 */
	files_subtree_op_path_inputs: defineTable({
		jobId: v.id("files_subtree_op_path_jobs"),
		generation: v.number(),
		order: v.number(),
		treePaths: v.array(v.string()),
		nextPath: v.number(),
	}).index("by_job_generation_order", ["jobId", "generation", "order"]),

	/**
	 * The step state of one op. Only steps write it, so a step does not conflict with a new op.
	 */
	files_subtree_op_walks: defineTable({
		opId: v.id("files_subtree_ops"),
		/**
		 * Each scheduled step carries this number, and a step runs only when the numbers match. So a
		 * step that recover scheduled again does nothing when the old one ran after all.
		 */
		step: v.number(),
		/**
		 * A walk is done only after one full pass writes nothing. A child that got a name before the
		 * cursor during a pass is then still found.
		 */
		passWrote: v.boolean(),
		/**
		 * The next free `sequence` for the op's queue rows.
		 */
		sequence: v.number(),
		/**
		 * The step the last deadline check found, and how many checks in a row found it. A step that
		 * throws saves nothing, so only these checks can see that it keeps failing.
		 */
		recoverStep: v.optional(v.number()),
		recoverCount: v.optional(v.number()),
		updatedAt: v.number(),
	}).index("by_op", ["opId"]),

	/**
	 * The nodes an op still has to walk. The step takes the row with the highest `sequence` first. The
	 * folders found on one page get the next numbers, the first folder the highest. So the walk goes
	 * into the first folder of a page before its siblings, and the queue holds about one page per level.
	 *
	 * While `nodeDone` is false, the step first handles the node itself: the archive check checks a named
	 * item, and the restore lands a top item. Then it walks the node's children in the order of the
	 * `by_organization_workspace_parent_name` index.
	 */
	files_subtree_op_nodes: defineTable({
		opId: v.id("files_subtree_ops"),
		// A purge can finish its private index reads while Discard still holds other data.
		// A missing walk has yet to start. An empty list means it finished.
		privateIndexWalk: v.optional(
			v.array(
				v.object({
					target: files_pending_target_validator,
					children: v.union(v.literal("discarded"), v.literal("all"), v.null()),
					cursor: v.union(v.string(), v.null()),
				}),
			),
		),
		sequence: v.number(),
		nodeId: v.id("files_nodes"),
		nodeDone: v.boolean(),
		/**
		 * Purge: the named item this row is inside, as the job saw it when it queued the row. When the
		 * named item was restored, archived again or moved since, the job keeps this row's node. Missing
		 * on rows of other kinds.
		 */
		purge: v.optional(
			v.object({
				rootNodeId: v.id("files_nodes"),
				rootTreePath: v.string(),
				rootOperationId: v.string(),
				parentId: v.union(v.id("files_nodes"), v.literal("root")),
			}),
		),
		forceArchive: v.optional(
			v.object({
				rootNodeId: v.id("files_nodes"),
				rootTreePath: v.string(),
				parentId: v.union(v.id("files_nodes"), v.literal("root")),
				afterName: v.union(v.string(), v.null()),
				/**
				 * Set once the job keeps this folder out of Trash. The items it moved to Trash inside the
				 * folder are then in Trash on their own, and get Trash entries page by page. Null before the
				 * first page, else a native page cursor.
				 */
				promoteCursor: v.optional(v.union(v.string(), v.null())),
			}),
		),
		restoredParent: v.optional(
			v.object({
				nodeId: v.id("files_nodes"),
				decisionId: v.union(v.string(), v.null()),
				parentId: v.union(v.id("files_nodes"), v.literal("root")),
				path: v.string(),
			}),
		),
		/**
		 * Where the next page of children starts. Null starts from the first child. `after` starts
		 * after the child with this name and creation time. `tie` pages through the children that share
		 * one name and one creation time, because only `pageCursor` can tell them apart.
		 */
		cursor: v.union(
			v.null(),
			v.object({ mode: v.literal("after"), name: v.string(), creationTime: v.number() }),
			v.object({
				mode: v.literal("tie"),
				name: v.string(),
				creationTime: v.number(),
				pageCursor: v.union(v.string(), v.null()),
			}),
		),
		/**
		 * Children of the page already read that a step did not reach, at most one page. The next step
		 * takes them first, before it reads the next page.
		 */
		pending: v.array(v.id("files_nodes")),
	})
		.index("by_op_sequence", ["opId", "sequence"])
		// A Restore asks with it whether a purge queued an item. A node sits in the queue of a few ops at most.
		.index("by_node", ["nodeId"]),
	// #endregion files subtree ops

	// #region plugins core
	plugins_publisher_repositories: defineTable({
		ownerUserId: v.id("users"),
		repositoryUrl: v.string(),
		owner: v.string(),
		repo: v.string(),
		/**
		 * Last publish_version outcome after authorization. It outlives the toast, so first-publish
		 * rejections stay visible.
		 */
		lastPublishAttempt: v.optional(
			v.object({
				at: v.number(),
				/**
				 * Plugin read from the validated manifest. Null when publishing failed before that point.
				 */
				pluginName: v.union(v.string(), v.null()),
				status: v.union(v.literal("succeeded"), v.literal("rejected"), v.literal("flagged"), v.literal("failed")),
				message: v.string(),
				commitSha: v.union(v.string(), v.null()),
				/**
				 * The build this attempt was about. Null before the manifest could be read and hashed.
				 */
				artifactHash: v.union(v.string(), v.null()),
				/**
				 * The review that decided this attempt. Set only when a review reached a verdict, so an
				 * operational failure — provider, budget, or source-fetch — leaves it null and cannot be
				 * mistaken for a verdict nobody produced.
				 */
				reviewId: v.union(v.id("plugins_version_reviews"), v.null()),
			}),
		),
	})
		.index("by_ownerUser_repositoryUrl", ["ownerUserId", "repositoryUrl"])
		.index("by_repositoryUrl", ["repositoryUrl"])
		.index("by_lastPublishAttempt_pluginName", ["lastPublishAttempt.pluginName"])
		.index("by_lastPublishAttempt_reviewId", ["lastPublishAttempt.reviewId"]),

	/**
	 * Publisher secrets scoped to one claimed repository. Runtime resolution also matches the
	 * claim owner to the immutable version creator, so a later claimant cannot supply secrets.
	 */
	plugins_publisher_repository_secrets: defineTable({
		ownerUserId: v.id("users"),
		repositoryId: v.id("plugins_publisher_repositories"),
		name: v.string(),
		ciphertext: v.bytes(),
		nonce: v.bytes(),
		valuePreview: v.string(),
		updatedAt: v.number(),
		lastUsedAt: v.optional(v.number()),
	})
		.index("by_repository_name", ["repositoryId", "name"])
		.index("by_ownerUser", ["ownerUserId"]),

	plugins_versions: defineTable({
		name: v.string(),
		displayName: v.string(),
		version: v.string(),
		description: v.string(),
		reviewStatus: v.union(v.literal("pending"), v.literal("passed"), v.literal("rejected"), v.literal("flagged")),
		/**
		 * The review that decided this version. Null only for a version that has not reached review.
		 */
		reviewId: v.union(v.id("plugins_version_reviews"), v.null()),
		/**
		 * True only on the version that most recently became ready for this name.
		 * Ready order stands in for version order.
		 **/
		isLatest: v.boolean(),
		artifactHash: v.string(),
		sourceRepositoryUrl: v.string(),
		sourceOwner: v.string(),
		sourceRepo: v.string(),
		sourceCommitSha: v.string(),
		manifestR2Key: v.string(),
		/**
		 * Pointer to the executable dist among `files`,
		 * plus Worker isolate config;
		 * null = no server-side code.
		 **/
		backendEntrypointFile: v.union(
			v.object({
				entry: v.string(),
				moduleName: v.string(),
				r2Key: v.string(),
				sha256: v.string(),
				compatibilityDate: v.string(),
				compatibilityFlags: v.array(v.string()),
			}),
			v.null(),
		),
		/**
		 * The plugin-owned YAML editor shown for each installation. Null means the plugin has no settings.
		 */
		configuration: v.union(
			v.object({
				description: v.string(),
				defaultYaml: v.string(),
			}),
			v.null(),
		),
		/**
		 * Mount folders declared by this version.
		 */
		mounts: v.array(
			v.object({
				id: v.string(),
				description: v.string(),
				configurationPath: v.array(v.string()),
			}),
		),
		/**
		 * Secret names the manifest declares, so the details page can report which required
		 * secrets are still missing.
		 */
		secrets: v.array(
			v.object({
				name: v.string(),
				description: v.string(),
				optional: v.boolean(),
			}),
		),
		events: v.array(
			v.object({
				type: v.union(
					v.literal("files.upload.completed"),
					v.literal("users.account.deleted"),
					v.literal("schedule.interval.elapsed"),
					v.literal("workspace.access.changed"),
				),
				// Empty for an event that carries no file. The manifest validator decides which events
				// may leave it empty.
				contentTypes: v.array(v.string()),
				filters: v.array(
					v.object({
						field: v.literal("source.path"),
						operator: v.literal("pathIsUnderAny"),
						configurationPath: v.array(v.string()),
					}),
				),
				schedule: v.optional(v.object({ configurationPath: v.array(v.string()) })),
			}),
		),
		/**
		 * UI pages declared in the manifest. An empty array means this version has no frontend page.
		 */
		pages: v.array(
			v.object({
				id: v.string(),
				title: v.string(),
				entry: v.string(),
				navItem: v.union(v.object({ label: v.string(), icon: v.union(v.string(), v.null()) }), v.null()),
				/**
				 * Absent means the page has no agent panel and no agent tools.
				 */
				agent: v.optional(
					v.object({
						tools: v.array(
							v.object({
								name: v.string(),
								description: v.string(),
								/**
								 * The tool's JSON Schema as JSON text, so the schema does not need `v.any()`.
								 */
								inputSchemaJson: v.string(),
							}),
						),
					}),
				),
			}),
		),
		/**
		 * File views declared in the manifest. An empty array means this version opens no file content types.
		 */
		fileViews: v.array(
			v.object({
				id: v.string(),
				title: v.string(),
				entry: v.string(),
				contentTypes: v.array(v.string()),
			}),
		),
		/**
		 * Backend endpoints the invoke door may run, normalized to `[]` when the manifest declares
		 * none. `serialization` is normalized to `"installation"` when the manifest omits it.
		 */
		endpoints: v.array(
			v.object({
				id: v.string(),
				path: v.string(),
				serialization: v.union(v.literal("installation"), v.literal("caller-key")),
			}),
		),
		/**
		 * The collections a member-identity writer may write. Null means the manifest declared no
		 * list, so every collection stays user-writable; `[]` means nothing is.
		 */
		userWritableCollections: v.union(v.array(v.string()), v.null()),
		capabilities: v.array(plugins_capability_validator),
		/**
		 * Https origins the plugin's code declares it calls; consented at install. An entry is an exact
		 * origin or a wildcard like `https://*.example.com` that covers every subdomain.
		 **/
		outboundOrigins: v.array(v.string()),
		/**
		 * Https and wss origins the plugin's pages and file views may call from the browser; consented at
		 * install. An entry is an exact origin or a wildcard like `https://*.example.com` that covers every
		 * subdomain.
		 *
		 * The asset response builds its `connect-src` from this list, and an asset request carries only
		 * a plugin version and a path. So this has to live on the immutable version: the response cannot
		 * know which installation is looking at it.
		 */
		uiOutboundOrigins: v.array(v.string()),
		/**
		 * The URL of the plugin's own server that gets `workspace.access.changed` notices; consented at
		 * install. Missing means the version declares no such event.
		 */
		serviceEventsUrl: v.optional(v.string()),
		/**
		 * Remote MCP servers from the manifest, stored as declared. Each header value is the value of the
		 * named secret. An empty array means the chat agent gets no tools from this plugin.
		 */
		mcpServers: v.array(
			v.object({
				id: v.string(),
				title: v.string(),
				transport: v.literal("http"),
				url: v.string(),
				headers: v.array(v.object({ name: v.string(), secret: v.string() })),
				auth: v.union(
					v.object({ kind: v.literal("none") }),
					v.object({ kind: v.literal("secret_headers") }),
					v.object({
						kind: v.literal("oauth"),
						issuer: v.string(),
						resource: v.union(v.string(), v.null()),
						scopes: v.array(v.string()),
					}),
				),
				/**
				 * The tools the agent may call. Null means every tool the server lists.
				 */
				tools: v.union(v.array(v.string()), v.null()),
			}),
		),
		/**
		 * SHA-256 of `mcpServers`, computed once at publish. Install compares it with the value the
		 * member accepted, so any server change needs a new accept.
		 */
		mcpServersFingerprint: v.string(),
		/**
		 * Skills listed in the chat skill catalog. `description` comes from the skill's frontmatter,
		 * which the publish checked.
		 */
		skills: v.array(v.object({ name: v.string(), path: v.string(), description: v.string() })),
		files: v.array(
			v.object({
				path: v.string(),
				sha256: v.string(),
				bytes: v.number(),
				contentType: v.string(),
				r2Key: v.string(),
			}),
		),
		/** Publication visibility for the `/<pluginVersionId>/...` source tree in GLOBAL/PLUGINS. */
		sourceStatus: v.union(v.literal("preparing"), v.literal("failed"), v.literal("ready")),
		sourceLastError: v.union(v.string(), v.null()),
		/**
		 * When the delete of a replaced version's source tree was requested. A version without it still has its
		 * tree. Never clear it: `install_version` refuses a marked version, because the chat could not read its
		 * source.
		 */
		sourceTreeDeletedAt: v.optional(v.number()),
		createdBy: v.id("users"),
		updatedAt: v.number(),
	})
		.index("by_isLatest_name", ["isLatest", "name"])
		.index("by_name", ["name"])
		.index("by_name_reviewStatus_sourceStatus", ["name", "reviewStatus", "sourceStatus"])
		.index("by_name_sourceStatus", ["name", "sourceStatus"])
		.index("by_name_sourceStatus_updatedAt", ["name", "sourceStatus", "updatedAt"])
		.index("by_name_version", ["name", "version"])
		.index("by_name_version_artifactHash", ["name", "version", "artifactHash"])
		.index("by_reviewId", ["reviewId"])
		.index("by_reviewId_sourceStatus", ["reviewId", "sourceStatus"])
		.index("by_sourceRepositoryUrl", ["sourceRepositoryUrl"])
		.index("by_sourceRepositoryUrl_createdBy_sourceStatus", ["sourceRepositoryUrl", "createdBy", "sourceStatus"])
		.index("by_sourceRepositoryUrl_createdBy_sourceStatus_updatedAt", [
			"sourceRepositoryUrl",
			"createdBy",
			"sourceStatus",
			"updatedAt",
		]),

	plugins_version_reviews: defineTable({
		/**
		 * Null after the creator is deleted while a registered version still points at this review.
		 */
		createdBy: v.union(v.id("users"), v.null()),
		/**
		 * The exact build this verdict was first produced for. Kept for release traceability only. It is
		 * no longer what the cache is keyed on, because it changes with the version number, and a
		 * release that only bumps the version reviews identical content.
		 */
		artifactHash: v.string(),
		/**
		 * What was actually reviewed: every security-relevant manifest field and file hash, with the
		 * version number removed. Two releases of the same content share this value.
		 */
		reviewSubjectHash: v.string(),
		/**
		 * Which review policy produced this verdict. Reuse compares this value with `reviewSubjectHash`.
		 * The model name is not part of that check. Updating the model does not change
		 * `plugins_REVIEW_POLICY_VERSION`, so a saved pass for the same content is still reused.
		 * Bump that version when the prompts, the mechanical severities, the tool behavior, the provider
		 * options, the file classifier, or the required coverage change. Old verdicts then stop being
		 * reused instead of authorizing a publish under a policy that no longer exists.
		 */
		reviewPolicyVersion: v.string(),
		pluginName: v.string(),
		version: v.string(),
		status: v.union(v.literal("passed"), v.literal("rejected"), v.literal("flagged")),
		/**
		 * Mechanical findings that rejected this version. A non-empty array means `status: "rejected"`.
		 */
		mechanicalFindings: v.array(v.string()),
		/**
		 * Mechanical findings the publisher should see that block nothing. A normal vendored or
		 * bundled dependency trips these, so rejecting on them would fail plugins nobody can fix.
		 */
		mechanicalAdvisoryFindings: v.array(v.string()),
		aiFindings: v.array(v.string()),
		/**
		 * Which file the reviewer held responsible for each subject the manifest declares. Empty when no
		 * model ran, such as a mechanical rejection or an artifact with no reviewable text.
		 *
		 * A review only passes when every typed capability or origin subject has an entry naming a file
		 * and exact byte range the reviewer really read. Entries for secret reads and dynamic loads are
		 * kept too; the host cannot require them because it learns about them only from plugin code.
		 */
		capabilityMap: v.array(
			v.object({
				subject: v.string(),
				path: v.string(),
				evidence: v.string(),
				startByte: v.number(),
				endByte: v.number(),
			}),
		),
		/**
		 * Which model ran this review. This is a record only. Reuse does not read it.
		 */
		model: v.string(),
		/**
		 * Artifact hash of the previous passed
		 * version when the AI review was diff-based.
		 **/
		diffBaseArtifactHash: v.optional(v.string()),
		/**
		 * Time the first terminal verdict for this exact artifact was stored.
		 **/
		updatedAt: v.number(),
	})
		.index("by_reviewSubjectHash_reviewPolicyVersion", ["reviewSubjectHash", "reviewPolicyVersion"])
		.index("by_createdBy_pluginName", ["createdBy", "pluginName"])
		.index("by_pluginName", ["pluginName"]),

	/**
	 * Durable stop sign for one plugin name while its registry docs drain in bounded passes.
	 * A failed or lost delete pass leaves the fence in place so publishing and installs stay closed.
	 */
	plugins_registry_deletion_fences: defineTable({
		pluginName: v.string(),
		createdAt: v.number(),
	}).index("by_pluginName", ["pluginName"]),

	/**
	 * A trusted plugin source keeps its account across uninstall and reinstall.
	 */
	plugins_service_account_bindings: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		pluginName: v.string(),
		publisherUserId: v.id("users"),
		sourceRepositoryUrl: v.string(),
		serviceAccountId: v.id("access_control_service_accounts"),
	})
		.index("by_organization_workspace_pluginName_publisher_source", [
			"organizationId",
			"workspaceId",
			"pluginName",
			"publisherUserId",
			"sourceRepositoryUrl",
		])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	plugins_workspace_installations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		serviceAccountId: v.id("access_control_service_accounts"),
		pluginVersionId: v.id("plugins_versions"),
		pluginName: v.string(),
		status: v.union(v.literal("enabled"), v.literal("disabled")),
		managementAccess: plugins_management_access_validator,
		// Only scheduled installations have an assigned user and their direct consent.
		scheduledRunUserId: v.optional(v.id("users")),
		scheduledRunGrantId: v.optional(v.id("access_control_permission_grants")),
		/**
		 * User-edited installation settings shown in the plugin configuration editor.
		 * Null means the installed version does not declare configuration.
		 */
		configurationYaml: v.union(v.string(), v.null()),
		acceptedCapabilities: v.array(plugins_capability_validator),
		capabilitiesAcceptedAt: v.number(),
		acceptedOutboundOrigins: v.array(v.string()),
		outboundOriginsAcceptedAt: v.number(),
		/**
		 * The page origins this workspace agreed to. Nothing reads this to decide a request: the page's
		 * `connect-src` comes from the version. It is the record of what the install dialog showed, so
		 * an audit after an upgrade can still say what the workspace agreed to before it.
		 */
		acceptedUiOutboundOrigins: v.array(v.string()),
		/**
		 * The version's `mcpServersFingerprint` the install dialog showed. Install refuses any other
		 * value, so a changed server list always needs a new accept.
		 */
		acceptedMcpServersFingerprint: v.string(),
		/**
		 * The skill names the install dialog showed.
		 */
		acceptedSkillNames: v.array(v.string()),
		installedBy: v.id("users"),
		updatedBy: v.id("users"),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_status_updatedAt", ["organizationId", "workspaceId", "status", "updatedAt"])
		.index("by_organization_workspace_status_pluginName", ["organizationId", "workspaceId", "status", "pluginName"])
		.index("by_organization_workspace_pluginName", ["organizationId", "workspaceId", "pluginName"])
		.index("by_organization_workspace_pluginVersion", ["organizationId", "workspaceId", "pluginVersionId"])
		.index("by_pluginVersion", ["pluginVersionId"])
		.index("by_serviceAccount", ["serviceAccountId"])
		.index("by_pluginName_status", ["pluginName", "status"])
		.index("by_pluginName", ["pluginName"]),

	plugins_file_pairs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		userId: v.id("users"),
		membershipId: v.id("organizations_workspaces_users"),
		membershipLifetime: v.number(),
		createdAt: v.number(),
	})
		.index("by_installation_user_lifetime", ["installationId", "userId", "membershipLifetime"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user", ["userId"]),

	plugins_file_consents: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		pairId: v.id("plugins_file_pairs"),
		// Null selects the open workspace, including future saved files.
		rootNodeId: v.union(v.id("files_nodes"), v.null()),
		requestedLevel: v.union(v.literal("read"), v.literal("write")),
		// The most the plugin may do. Readers use this level while a new choice is pending, and they also
		// check the person's own access on each use. Null grants no access.
		appliedLevel: v.union(v.literal("read"), v.literal("write"), v.null()),
		// Closed consent stays as history and never reopens. State also shows pending work.
		open: v.boolean(),
		revision: v.number(),
		state: v.union(v.literal("pending"), v.literal("applied"), v.literal("ended")),
		endedReason: v.union(v.string(), v.null()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_pair_rootNode_open", ["pairId", "rootNodeId", "open"])
		// Open consents of one pair. `plugins_file_grants_MAX_OPEN_CONSENTS` bounds this range.
		.index("by_pair_open", ["pairId", "open"])
		.index("by_pair", ["pairId"])
		.index("by_rootNode_open", ["rootNodeId", "open"])
		.index("by_organization_workspace_open", ["organizationId", "workspaceId", "open"])
		.index("by_organization_open_workspace", ["organizationId", "open", "workspaceId"]),

	plugins_file_authority_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		revision: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	plugins_file_grant_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		requestedRevision: v.number(),
		passRevision: v.number(),
		phase: v.union(v.literal("next"), v.literal("read"), v.literal("write"), v.literal("apply")),
		cursor: v.union(v.string(), v.null()),
		passDone: v.boolean(),
		consentId: v.union(v.id("plugins_file_consents"), v.null()),
		consentRevision: v.union(v.number(), v.null()),
		readAllowed: v.union(v.boolean(), v.null()),
		writeAllowed: v.union(v.boolean(), v.null()),
		organizationAuthorityPin: v.union(
			v.object({ id: v.id("plugins_file_authority_versions"), revision: v.number() }),
			v.null(),
		),
		workspaceAuthorityPin: v.union(
			v.object({ id: v.id("plugins_file_authority_versions"), revision: v.number() }),
			v.null(),
		),
		step: v.number(),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_dueAt", ["dueAt"]),

	plugins_mounts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		mountId: v.string(),
		name: v.string(),
	})
		.index("by_organization_workspace_name", ["organizationId", "workspaceId", "name"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"])
		.index("by_installation_mountId", ["installationId", "mountId"]),

	// File storage uses the volume id as its scope. Its owner is always a real workspace.
	plugins_volumes: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		mountId: v.string(),
		volumeKey: v.string(),
		publishedGenerationId: v.union(v.id("plugins_volume_generations"), v.null()),
		createdAt: v.number(),
		deleteRequestedAt: v.union(v.number(), v.null()),
		drainScheduledUntil: v.union(v.number(), v.null()),
	})
		.index("by_installation_mountId_volumeKey", ["installationId", "mountId", "volumeKey"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"])
		.index("by_drainScheduledUntil", ["drainScheduledUntil"]),

	plugins_volume_generations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		volumeId: v.id("plugins_volumes"),
		status: v.union(v.literal("staging"), v.literal("published"), v.literal("retired")),
		revision: v.string(),
		fileCount: v.number(),
		bytes: v.number(),
		createdAt: v.number(),
		lastWriteAt: v.number(),
		publishedAt: v.union(v.number(), v.null()),
		expiresAt: v.union(v.number(), v.null()),
		drainScheduledUntil: v.union(v.number(), v.null()),
	})
		.index("by_volume_status", ["volumeId", "status"])
		.index("by_status_expiresAt", ["status", "expiresAt"])
		.index("by_status_drainScheduledUntil", ["status", "drainScheduledUntil"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	plugins_volume_usage: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		fileCount: v.number(),
		bytes: v.number(),
	}).index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	plugins_workspace_installation_secrets: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		name: v.string(),
		ciphertext: v.bytes(),
		nonce: v.bytes(),
		valuePreview: v.string(),
		createdBy: v.id("users"),
		updatedBy: v.id("users"),
		updatedAt: v.number(),
	})
		.index("by_installation_name", ["installationId", "name"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * One doc per publish, created before the publish uploads anything: it lists the keys the
	 * publish is about to write, and a cleanup run is scheduled together with it. A successful
	 * publish removes it after registering the version. A doc still here past `cleanupAt` means
	 * the publish was interrupted: cleanup deletes its keys in bounded batches, keeping any key a
	 * registered `(name, version, artifactHash)` version owns.
	 */
	plugins_publish_artifact_cleanup_attempts: defineTable({
		repositoryId: v.id("plugins_publisher_repositories"),
		pluginName: v.string(),
		version: v.string(),
		artifactHash: v.string(),
		/** Fresh id embedded in every key, making one attempt's uploads impossible to share or delete from another. */
		uploadId: v.string(),
		/** At most 65 object keys: 64 manifest-capped files plus dist/bonobo.plugin.json. */
		r2Keys: v.array(v.string()),
		/** Cleanup never runs before this deadline, giving the owning publish action time to finish. */
		cleanupAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_cleanupAt", ["cleanupAt"])
		.index("by_repository_cleanupAt", ["repositoryId", "cleanupAt"])
		.index("by_pluginName_cleanupAt", ["pluginName", "cleanupAt"])
		.index("by_pluginName", ["pluginName"]),
	// #endregion plugins core

	// #region plugins runtime
	plugins_workspace_event_handlers: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		pluginName: v.string(),
		event: v.union(
			v.literal("files.upload.completed"),
			v.literal("users.account.deleted"),
			v.literal("schedule.interval.elapsed"),
		),
		/**
		 * Absent for an event that carries no file. It stays an equality component of the dispatch
		 * index: Convex indexes a missing field as `undefined`, so such an event is dispatched with
		 * `.eq("contentType", undefined)` and still reads one range instead of scanning.
		 */
		contentType: v.optional(v.string()),
		/** The owning installation's `_creationTime`, denormalized for dispatch order in the scope index. */
		installationCreatedAt: v.number(),
		updatedAt: v.number(),
		// Only the schedule handler has a due time.
		nextRunAt: v.optional(v.number()),
	})
		.index("by_scope_event_contentType_createdAt_name", [
			"organizationId",
			"workspaceId",
			"event",
			"contentType",
			"installationCreatedAt",
			"pluginName",
		])
		.index("by_event_nextRunAt", ["event", "nextRunAt"])
		.index("by_installation", ["installationId"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	plugins_event_runs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		serviceAccountId: v.id("access_control_service_accounts"),
		// Null means no Files authority, for finished history or account-deleted events.
		filePairId: v.union(v.id("plugins_file_pairs"), v.null()),
		// The uploaded file the event fired for; plugin-written outputs are ordinary Markdown siblings.
		// Both are absent for an event that fires on something other than a file.
		assetId: v.optional(v.id("files_r2_assets")),
		fileNodeId: v.optional(v.id("files_nodes")),
		/**
		 * The uploader, invoke caller, assigned scheduled user, or deleted user.
		 */
		actorUserId: v.id("users"),
		// Scheduled runs keep the original consent and membership lifetime.
		runAsGrantId: v.optional(v.id("access_control_permission_grants")),
		runAsMembershipId: v.optional(v.id("organizations_workspaces_users")),
		runAsMembershipLifetime: v.optional(v.number()),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		event: v.union(
			v.literal("files.upload.completed"),
			v.literal("files.run.requested"),
			v.literal("users.account.deleted"),
			v.literal("ui.invoke.requested"),
			v.literal("schedule.interval.elapsed"),
		),
		eventId: v.string(),
		/**
		 * The manifest backend endpoint an invoke run targets. Only invoke runs set it.
		 */
		endpointId: v.optional(v.string()),
		/**
		 * The execution key is also stored on the Activity for its indexed busy check.
		 */
		serializationKey: v.optional(v.string()),
		scheduleIntervalMinutes: v.optional(v.number()),
		scheduleDueAt: v.optional(v.number()),
		chainRootRunId: v.optional(v.id("plugins_event_runs")),
		chainIndex: v.optional(v.number()),
		chainStartedAt: v.optional(v.number()),
		// Incoming state never requests another run. Only followUpState does that.
		chainInputState: v.optional(v.union(v.string(), v.null())),
		followUpState: v.optional(v.union(v.string(), v.null())),
		workId: v.optional(vWorkId),
		apiTokenHash: v.optional(v.string()),
		apiTokenExpiresAt: v.optional(v.number()),
		acceptedCapabilities: v.array(plugins_capability_validator),
		apiCallCount: v.number(),
		outputWriteCount: v.number(),
		runnerHttpStatus: v.optional(v.number()),
		runnerElapsedMs: v.optional(v.number()),
		pluginStatus: v.optional(v.number()),
		runnerOutputBytes: v.optional(v.number()),
		runnerOutputTruncated: v.optional(v.boolean()),
	})
		.index("by_asset_event_installation", ["assetId", "event", "installationId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_work", ["workId"])
		.index("by_apiTokenHash", ["apiTokenHash"])
		.index("by_pluginVersion", ["pluginVersionId"]),

	/**
	 * Per-run call ledger: one doc per consumed quota slot, whether a host API request or an
	 * outbound fetch. Stores only curated telemetry (route, status, byte counts, timing). Never
	 * store request or response bodies, bearer tokens, signed URLs, secret values, or raw
	 * provider/library errors.
	 */
	plugins_event_run_calls: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		runId: v.id("plugins_event_runs"),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		sequence: v.number(),
		kind: v.union(v.literal("api_request"), v.literal("outbound_fetch")),
		/**
		 * Public API route for `api_request`. The literal "outbound" for `outbound_fetch`.
		 */
		route: v.string(),
		status: v.union(v.literal("started"), v.literal("succeeded"), v.literal("failed")),
		responseStatus: v.optional(v.number()),
		requestBytes: v.optional(v.number()),
		responseBytes: v.optional(v.number()),
		errorCode: v.optional(v.string()),
		errorMessage: v.union(v.string(), v.null()),
		startedAt: v.number(),
		finishedAt: v.optional(v.number()),
		elapsedMs: v.optional(v.number()),
		updatedAt: v.number(),
	})
		.index("by_run_sequence", ["runId", "sequence"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_installation", ["installationId"])
		.index("by_pluginVersion", ["pluginVersionId"]),

	/**
	 * Short-lived plugin-UI bearer sessions (`plu_` tokens, stored hashed). Every call rechecks
	 * that the installation is still enabled on the same version and that the minting user is
	 * still a member, so disabling, uninstalling, or upgrading revokes outstanding tokens on its
	 * own.
	 */
	plugins_ui_sessions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		serviceAccountId: v.id("access_control_service_accounts"),
		// Refresh keeps the original pair and its membership lifetime.
		filePairId: v.id("plugins_file_pairs"),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		userId: v.id("users"),
		/**
		 * Set only for file-view sessions. It holds the file node the view was opened for. Page
		 * sessions leave it unset.
		 */
		fileNodeId: v.optional(v.id("files_nodes")),
		/**
		 * Set only for file-view sessions: the view the session was minted for. A refresh checks
		 * the view against the node's current content type, so a file whose type changed stops
		 * refreshing a view that no longer matches it.
		 */
		fileViewId: v.optional(v.string()),
		tokenHash: v.string(),
		createdAt: v.number(),
		expiresAt: v.number(),
		/**
		 * The scheduled job that deletes this doc at `expiresAt`. The deletion is what ends live
		 * plugin subscriptions, because Convex reruns queries on writes, not on wall clock. Refresh
		 * cancels this job and schedules a new one for the new expiry.
		 */
		expiryJobId: v.optional(v.id("_scheduled_functions")),
	})
		.index("by_tokenHash", ["tokenHash"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_installation", ["installationId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"]),
	// #endregion plugins runtime

	// #region plugins data
	/**
	 * Plugin-owned document store. A plugin keeps its structured data here instead of adding tables
	 * to the core app schema, the same way installation configuration keeps plugin settings out of
	 * it. One doc is one document: an installation, a collection inside that installation, and a key
	 * inside that collection.
	 */
	plugins_data: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		/**
		 * Denormalized from the installation so a doc states its own scope without a second read.
		 */
		pluginName: v.string(),
		collection: v.string(),
		key: v.string(),
		/**
		 * The plugin's own JSON object. The app never reads inside it, so it stays a record of
		 * unknown values like the other externally-owned payloads in this schema.
		 */
		value: v.record(v.string(), v.any()),
		/**
		 * UTF-8 byte size of the canonical JSON encoding of `value`, charged to the installation total.
		 */
		byteSize: v.number(),
		/**
		 * Grows by one on every accepted write. A `versioned` document accepts revision n only when
		 * the stored revision is n - 1, so one external producer can replay a lost response safely.
		 */
		revision: v.number(),
		/**
		 * `versioned` binds the key to `producerPrincipalKey` for good. The normal interactive routes
		 * then refuse that key, so a plugin page cannot race the producer's ordered outbox.
		 */
		writeMode: v.union(v.literal("normal"), v.literal("versioned")),
		/**
		 * Set only for `versioned`: the one service principal allowed to write this key.
		 */
		producerPrincipalKey: v.optional(v.string()),
		/**
		 * `owned` binds the doc to its `createdBy`: only that member may change or delete it through
		 * any interactive writer. `shared` docs follow the normal content.write rule.
		 */
		ownership: v.union(v.literal("shared"), v.literal("owned")),
		/**
		 * Set only by the user-write door's append: the caller's idempotency key, scoped per creator.
		 */
		userWriteRequestId: v.optional(v.string()),
		/**
		 * Digest of the append request that created this doc. A replayed append with the same digest
		 * answers with the stored key; a different digest under the same request id is refused.
		 */
		userWriteRequestFingerprint: v.optional(v.string()),
		/**
		 * Original append byte size, kept so a delete can preserve the exact lost-response answer.
		 */
		userWriteResultByteSize: v.optional(v.number()),
		createdBy: v.id("users"),
		updatedBy: v.id("users"),
		updatedAt: v.number(),
		/**
		 * The member whose per-member share holds this document's bytes and slot. Absent means the
		 * document is charged to the installation only. A frame door or an API key charges its writer; a
		 * plugin backend charges nobody. The field moves with the document: a frame patch by another
		 * member credits the old member and charges the new one. The generation id below decides which
		 * exact counter row receives that credit after a member leaves and later rejoins.
		 */
		chargedTo: v.optional(v.id("users")),
		/**
		 * Exact member counter generation that owns this document's share. Set exactly when `chargedTo` is set.
		 */
		chargedToMemberUsageId: v.optional(v.id("plugins_data_member_usage")),
		/**
		 * How many of this document's current bytes a plugin backend wrote. A backend write or patch
		 * sets it to the document's new `byteSize`; a write by a member — through a frame door or an
		 * API key — sets it to 0, because the member composed the value that is now stored. The
		 * per-member ceiling then compares `usedBytes - machineBytes`, so a backend cannot fill a
		 * member's share and lock them out, and a member cannot launder their own bytes by asking the
		 * backend to touch their keys.
		 */
		machineBytes: v.number(),
		/**
		 * The private scope this document belongs to, or absent when it is visible to the whole
		 * workspace.
		 *
		 * The writer never supplies it. The write door resolves it from the key, through the longest
		 * `plugins_data_scopes` prefix that matches, so a caller cannot put a public document inside a
		 * private range or the other way round.
		 *
		 * Optional because the field arrived on a populated table, and Convex validates every existing
		 * row against the schema at push time. Absent reads back as `undefined`, which an index matches
		 * with an ordinary equality, so an unscoped read is still an index scan and not a filter.
		 */
		scopeId: v.optional(v.string()),
	})
		.index("by_installation_collection_key", ["installationId", "collection", "key"])
		/**
		 * Reads one scope's key range, and — with `scopeId` equal to `undefined` — the unscoped part of
		 * a collection. Every read door uses it so a member sees only what they may see, with
		 * `truncated` and `incomplete` computed from that same scan. Filtering a raw read afterwards
		 * would return fewer rows than the limit while the seam markers still described the raw read.
		 */
		.index("by_installation_collection_scope_key", ["installationId", "collection", "scopeId", "key"])
		/**
		 * Reads one collection in creation order. Convex appends `_creationTime` as the final sort
		 * key, so this index needs no stored timestamp field and no backfill.
		 *
		 * It must not carry `updatedAt`: an edit and a soft delete both patch the document, so an
		 * `updatedAt` order would push a three-month-old message a member just fixed a typo in to the
		 * top of everyone's catch-up read, and would make a "Message deleted" tombstone the newest
		 * item there.
		 */
		.index("by_installation_collection", ["installationId", "collection"])
		/**
		 * The same creation-order read, one scope at a time. `scopeId` sits before the implicit
		 * `_creationTime` sort key, so an equality on it keeps creation order inside the scope — and
		 * with `undefined` it reads the unscoped half of the collection.
		 */
		.index("by_installation_collection_scope", ["installationId", "collection", "scopeId"])
		/**
		 * Invalidation feed: documents in one collection (and one scope, or the unscoped half)
		 * ordered by `updatedAt`. `watch_recent` must not use this — an edit would jump to the top
		 * of a new-messages catch-up read. `watch_changes` exists for that "what changed since X"
		 * question. Soft-delete `put`s stay in the table and move here; a physical delete does not.
		 */
		.index("by_installation_collection_scope_updatedAt", ["installationId", "collection", "scopeId", "updatedAt"])
		.index("by_installation_collection_createdBy_requestId", [
			"installationId",
			"collection",
			"createdBy",
			"userWriteRequestId",
		])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Keeps an append's exact answer after its document is deleted. Without this receipt, retrying a
	 * request whose first response was lost would recreate content that another page already deleted.
	 */
	plugins_data_append_replay_receipts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		collection: v.string(),
		createdBy: v.id("users"),
		requestId: v.string(),
		requestFingerprint: v.string(),
		result: v.object({ key: v.string(), revision: v.number(), byteSize: v.number() }),
		/**
		 * The exact member counter row whose held slot this receipt owns.
		 */
		memberUsageId: v.optional(v.id("plugins_data_member_usage")),
		expiresAt: v.number(),
	})
		.index("by_installation_collection_createdBy_requestId", ["installationId", "collection", "createdBy", "requestId"])
		.index("by_createdBy", ["createdBy"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * One accounting doc per installation. The store has a byte ceiling and a slot ceiling, and
	 * neither can be answered by counting docs at write time, so the owning mutation keeps these
	 * counters in the same transaction as the document it changes. That makes this a hot doc:
	 * concurrent writes to one installation can lose an optimistic-concurrency race and retry.
	 */
	plugins_data_usage: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		/**
		 * Sum of `plugins_data.byteSize` for this installation.
		 */
		usedBytes: v.number(),
		/**
		 * Bytes promised to live reservations that no stored value has claimed yet.
		 */
		reservedBytes: v.number(),
		/**
		 * Live documents. A deleted append moves its slot to `tombstoneDocuments`.
		 */
		usedDocuments: v.number(),
		reservedDocuments: v.number(),
		/**
		 * Released reservations, revision tombstones, and deleted-append receipts inside their retry horizon.
		 */
		tombstoneDocuments: v.number(),
		/**
		 * Every collection that currently holds a document or a live reservation. It is bounded by the
		 * collection limit, so the 16-collection rule can be enforced without scanning the store.
		 */
		collectionNames: v.array(v.string()),
		updatedAt: v.number(),
	})
		.index("by_installation", ["installationId"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * One accounting doc per member per installation. The installation-wide ceilings above cannot
	 * stop one member from filling the whole store, so an interactive write is also charged to a
	 * share of the installation's capacity. A row exists only while that member holds something: the
	 * credit path deletes it once every counter reaches zero, so a departed member leaves nothing.
	 *
	 * This is a second document in every accepted interactive write's transaction, which costs
	 * contention on top of the installation accounting doc. The alternative — a per-member map on
	 * that doc — wedges the installation once the map grows past what one document may hold, and
	 * cannot be ranged for a membership prune. The contention is the price of both.
	 */
	plugins_data_member_usage: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		userId: v.id("users"),
		/**
		 * Sum of `plugins_data.byteSize` for the documents charged to this member.
		 */
		usedBytes: v.number(),
		/**
		 * Live documents plus deleted-append receipts charged to this member.
		 */
		usedDocuments: v.number(),
		/**
		 * Sum of `plugins_data.machineBytes` over the same documents. The member ceiling compares
		 * `usedBytes - machineBytes`, so bytes a plugin backend wrote never count against the member.
		 */
		machineBytes: v.number(),
		/**
		 * Every collection this member created that still exists. It is bounded by the installation's
		 * own collection limit, so the per-member collection share can be enforced without a scan.
		 * When the installation drops an empty collection, the name is removed from every member row.
		 */
		collectionNames: v.array(v.string()),
	})
		// The write path. `check_capacity` runs inside every accepted write, so this must resolve
		// exactly one document rather than range over the installation's members.
		.index("by_installation_user", ["installationId", "userId"])
		// Account deletion. `db_finalize_deleted_user` knows only the user id.
		.index("by_user", ["userId"])
		// The uninstall drain.
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"])
		// The membership prune. Removing a member from an organization removes them from every
		// workspace in it, so the prune runs once per membership and never per installation.
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"]),

	/**
	 * Capacity held for one exact document before an external side effect happens. A service that is
	 * about to create something it cannot take back reserves first, so a full store cannot refuse the
	 * write afterwards. The reservation also survives a lost HTTP response: an exact replay of the
	 * same idempotency key is answered from this row instead of reserving twice.
	 */
	plugins_data_reservations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		collection: v.string(),
		key: v.string(),
		/**
		 * The service principal that owns this reservation. It survives token rotation.
		 */
		ownerPrincipalKey: v.string(),
		maximumBytes: v.number(),
		/**
		 * Bytes still held. Storing or growing the value moves the delta from here into `usedBytes`.
		 */
		remainingBytes: v.number(),
		/**
		 * `released` keeps the doc as a retry record until `retryHorizonExpiresAt`.
		 */
		state: v.union(v.literal("live"), v.literal("released")),
		/**
		 * Unique per installation and principal. It is what makes a replay recognizable.
		 */
		idempotencyKey: v.string(),
		/**
		 * The canonical encoding of the reserve request, compared as a whole string. A replay with
		 * different fields is refused, not reserved. It is not a hash and nothing secret is in it.
		 */
		requestFingerprint: v.string(),
		/**
		 * Set when the reservation is released, and frozen so a replayed release answers the same
		 * thing twice. A reserve has no such field on purpose: a replayed reserve is answered from the
		 * live row, because an ordered write spends part of the reservation and a frozen number would
		 * promise bytes that are already gone.
		 */
		releaseResult: v.optional(
			v.object({
				releasedBytes: v.number(),
			}),
		),
		/**
		 * True only while this released retry doc owns one `tombstoneDocuments` slot.
		 */
		holdsUsageTombstoneSlot: v.boolean(),
		releasedAt: v.optional(v.number()),
		/**
		 * A live reservation past this time is released by the expiry cron.
		 */
		expiresAt: v.number(),
		/**
		 * After this time the released retry record is deleted and its slot returns.
		 */
		retryHorizonExpiresAt: v.number(),
		updatedAt: v.number(),
	})
		// `state` sits before the collection so a lookup asks the index for the one live reservation.
		// One key collects a released retry record per reserve, and they stay for a day after the
		// reservation expires, so a query that read the key's docs and filtered afterwards would have to
		// read past all of them. Past enough of them it would stop before the live one and miss it.
		.index("by_installation_state_collection_key", ["installationId", "state", "collection", "key"])
		.index("by_installation_state_collection_key_owner_holds_slot", [
			"installationId",
			"state",
			"collection",
			"key",
			"ownerPrincipalKey",
			"holdsUsageTombstoneSlot",
		])
		.index("by_installation_principal_idempotencyKey", ["installationId", "ownerPrincipalKey", "idempotencyKey"])
		// `state` comes first so the expiry cron reads only live docs. Without it, a workspace holding
		// many released retry records would fill every batch with docs that need nothing, and the live
		// ones behind them would never be reached.
		.index("by_state_expiresAt", ["state", "expiresAt"])
		.index("by_retryHorizonExpiresAt", ["retryHorizonExpiresAt"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Marks a key its producer deleted for good. The value doc is physically gone and its bytes are
	 * already back, so reads and lists treat the key as absent. The tombstone exists only to refuse
	 * writes the producer sent before the delete and that arrive after it, until its retry horizon.
	 */
	plugins_data_revision_tombstones: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		pluginName: v.string(),
		collection: v.string(),
		key: v.string(),
		/**
		 * The delete's revision. Every lower revision and every later write is refused.
		 */
		revision: v.number(),
		producerPrincipalKey: v.string(),
		deletedAt: v.number(),
		expiresAt: v.number(),
	})
		.index("by_installation_collection_key", ["installationId", "collection", "key"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * A private range inside one installation's data store: a private channel, or a direct message.
	 *
	 * The scope binds one key prefix across one or more collections, one row per collection. Every
	 * document written under that prefix carries the scope id, and only a member the scope names may
	 * read or write there. The binding lives on the server because the write door has to resolve a
	 * scope from the key alone — a caller that could name its own scope could put a private document
	 * in a public range, or the reverse.
	 *
	 * One scope spans collections because a private area is never one collection. A private channel
	 * keeps its name, its messages, its thread replies and its reactions in four of them, all under
	 * the channel's key. One scope per collection would work, but it would cost the member four
	 * scopes against their cap for one channel, and a scope they held on three of the four would
	 * leak the fourth.
	 *
	 * Who may read it is not stored here. It is stored as ordinary permission grants on
	 * `access_control_permission_grants`, with `resourceKind: "plugin_scope"` and
	 * `resourceId: "<installationId>:<scopeId>"`. Removing a member revokes those grants in the same
	 * transaction, then schedules bounded cleanup for any scope whose last grant disappeared.
	 */
	plugins_data_scopes: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		/**
		 * Minted by the plugin, unique inside one installation.
		 */
		scopeId: v.string(),
		collection: v.string(),
		keyPrefix: v.string(),
		/**
		 * The member who created the scope. They receive the first `manage` grant on it.
		 */
		createdByUserId: v.id("users"),
		createdAt: v.number(),
		/**
		 * Durable last accepted append in this collection. Null until the first append.
		 */
		lastAppend: v.union(v.null(), v.object({ at: v.number(), key: v.string(), createdByUserId: v.id("users") })),
		/**
		 * Count accepted appends in this collection.
		 */
		appendSequence: v.number(),
		/**
		 * Shared by every row of one scope. Increase it for each accepted membership change.
		 */
		updatedAt: v.number(),
	})
		.index("by_installation_scope", ["installationId", "scopeId"])
		// Resolves a write's key to its scope. Read `keyPrefix` downwards from the key and stop at the
		// first row the key starts with: that row is the longest matching prefix.
		.index("by_installation_collection_prefix", ["installationId", "collection", "keyPrefix"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Durable private-scope lifecycle records. One row whose `collectionName` and `keyPrefix` are both
	 * empty reserves each scope id for this installation's lifetime. Creation stops at 1,000 identity
	 * rows, so these durable records stay bounded. Real collection names and key prefixes cannot be
	 * empty, so that identity row can never fence a write.
	 *
	 * Other rows keep every released key range closed, including an empty scope: an old frame may
	 * still send private data after deletion, and that write must not become public. Scope creation
	 * refuses parent or child overlap with those real range rows, so the greatest-prefix lookup stays
	 * exact.
	 */
	plugins_data_released_scope_ranges: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		scopeId: v.string(),
		collectionName: v.string(),
		keyPrefix: v.string(),
	})
		.index("by_installation_scope", ["installationId", "scopeId"])
		.index("by_installation_collection_prefix", ["installationId", "collectionName", "keyPrefix"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	// #endregion plugins data

	// #region plugins services
	plugins_service_connections: defineTable({
		registrationId: v.id("plugins_service_registrations"),
		// A terminal connection may outlive the installation that held these pins.
		pluginVersionId: v.union(v.id("plugins_versions"), v.null()),
		serviceAccountId: v.union(v.id("access_control_service_accounts"), v.null()),
		installationId: v.id("plugins_workspace_installations"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		createdAt: v.number(),
	}).index("by_installation", ["installationId"]),

	/**
	 * One output folder for an external plugin resource. Pinned nodes prevent old work from
	 * adopting a moved or replaced folder. A higher generation closes every older writer.
	 */
	plugins_external_file_writers: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		resourceKey: v.string(),
		rootNodeId: v.id("files_nodes"),
		folderNodeId: v.id("files_nodes"),
		rootPath: v.string(),
		path: v.string(),
		generation: v.number(),
		updatedAt: v.number(),
	})
		.index("by_installation_resourceKey", ["installationId", "resourceKey"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Compact results commit with the file change. They hold no file text.
	 */
	plugins_external_file_receipts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		writerId: v.id("plugins_external_file_writers"),
		operationId: v.string(),
		operation: v.union(v.literal("write"), v.literal("read_only"), v.literal("fence"), v.literal("archive")),
		fingerprint: v.string(),
		path: v.string(),
		sequence: v.number(),
		writerGeneration: v.number(),
		nodeId: v.id("files_nodes"),
		contentRevision: v.union(v.string(), v.null()),
		createdAt: v.number(),
	})
		.index("by_writer_operationId", ["writerId", "operationId"])
		.index("by_writer_path_writerGeneration_sequence", ["writerId", "path", "writerGeneration", "sequence"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Exact outcomes of bounded recursive deletes. Keep them for the installation's lifetime,
	 * so an old request never becomes a fresh delete after receipt expiry.
	 */
	plugins_file_archive_receipts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		principalKey: v.string(),
		actorUserId: v.id("users"),
		membershipLifetime: v.union(v.number(), v.null()),
		requestId: v.string(),
		inputHash: v.string(),
		previousRequestId: v.union(v.string(), v.null()),
		operation: v.union(v.literal("plugin_archive"), v.literal("service_archive")),
		destinationNodeId: v.union(v.id("files_nodes"), v.null()),
		destinationEpoch: v.union(v.number(), v.null()),
		path: v.string(),
		force: v.boolean(),
		archivedNodes: v.number(),
		complete: v.boolean(),
		refused: v.array(
			v.object({
				nodeId: v.id("files_nodes"),
				reason: v.union(
					v.literal("permission"),
					v.literal("changed"),
					v.literal("read_only"),
					v.literal("not_empty"),
					v.literal("move_busy"),
				),
			}),
		),
		createdAt: v.number(),
	})
		.index("by_principal_request", ["principalKey", "requestId"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * Lost lifecycle responses can recover one exact credential for at most 24 hours.
	 * The old bearer only locates this receipt; it never authorizes ordinary service work.
	 */
	plugin_service_grant_requests: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		credentialHash: v.string(),
		operation: v.union(v.literal("exchange"), v.literal("renew"), v.literal("seal")),
		requestId: v.string(),
		fingerprint: v.string(),
		grantId: v.id("plugin_service_grants"),
		responseTokenHash: v.string(),
		responseAvailable: v.boolean(),
		ciphertext: v.union(v.bytes(), v.null()),
		nonce: v.union(v.bytes(), v.null()),
		expiresAt: v.number(),
		createdAt: v.number(),
	})
		.index("by_credentialHash_operation_requestId", ["credentialHash", "operation", "requestId"])
		.index("by_responseAvailable_expiresAt", ["responseAvailable", "expiresAt"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"]),

	/**
	 * One doc per plugin name that registered an outside service for the service-grant exchange.
	 * The host generates the `pse_` secret and stores only its hash; rotating writes a new hash and
	 * the old secret stops working immediately. The exchange requires the accepted capability for
	 * each registered scope, plus `plugin.service.connect`.
	 */
	plugins_service_registrations: defineTable({
		pluginName: v.string(),
		exchangeSecretHash: v.string(),
		scopes: v.array(v.union(v.literal("plugin_data:read"), v.literal("plugin_data:write"), v.literal("files:write"))),
		/**
		 * The Standard Webhooks key that signs access notices, encrypted with `PLUGIN_SECRETS_ENCRYPTION_KEY`.
		 * Missing means no notice was signed and the service never fetched the key. The key route or the
		 * first notice creates it. Rotating the service secret removes it, so the next use creates a new one.
		 */
		eventsSigningKey: v.optional(v.object({ ciphertext: v.bytes(), nonce: v.bytes(), createdAt: v.number() })),
		createdBy: v.id("users"),
		updatedAt: v.number(),
	}).index("by_pluginName", ["pluginName"]),

	/**
	 * One doc per installation whose version declares `workspace.access.changed`. It sends a signed
	 * notice to the version's `serviceEventsUrl` when the installation's access feed moves.
	 *
	 * It is an outbox. It outlives the installation until the plugin got the notice of the `revoked` feed
	 * doc, or until it failed for 3 days. So workspace and organization purges do not delete it. A disable
	 * keeps it: while disabled, it gets only the installation's own feed docs and the `revoked` doc.
	 */
	plugins_service_event_receivers: defineTable({
		installationId: v.id("plugins_workspace_installations"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		pluginName: v.string(),
		/**
		 * The installation's current account, so feed docs of that account find this receiver.
		 */
		serviceAccountId: v.id("access_control_service_accounts"),
		/**
		 * The `serviceEventsUrl` of the installed version.
		 */
		url: v.string(),
		/**
		 * The newest feed revision of this installation the plugin was not told about yet.
		 */
		pendingRevision: v.number(),
		deliveredRevision: v.number(),
		/**
		 * The revision of the last notice, the `revoked` feed doc. Null until the installation is removed. No
		 * later revision is sent.
		 */
		finalRevision: v.union(v.number(), v.null()),
		/**
		 * Failed tries in a row. It picks the retry delay.
		 */
		attempt: v.number(),
		/**
		 * The token of the delivery in flight. Null when no delivery runs.
		 */
		claim: v.union(v.string(), v.null()),
		/**
		 * The next `start_delivery` job: a retry, or the watchdog of the delivery in flight.
		 */
		wakeJobId: v.union(v.id("_scheduled_functions"), v.null()),
		/**
		 * HTTP status of the last answer. 0 means no answer (network error, timeout, no key).
		 */
		lastStatus: v.union(v.number(), v.null()),
		failingSince: v.union(v.number(), v.null()),
		/**
		 * Set after 3 days of failure. A paused receiver has no job until a lease or pull of its installation
		 * wakes it. It is deleted when its `revoked` feed doc arrives, because a removed installation wakes
		 * nothing.
		 */
		pausedAt: v.union(v.number(), v.null()),
	})
		.index("by_installation", ["installationId"])
		.index("by_organization", ["organizationId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_pluginName", ["pluginName"])
		.index("by_serviceAccount", ["serviceAccountId"]),

	/**
	 * One doc (key `"main"`) for the job that maps feed docs to receivers. It is not the hot feed head.
	 *
	 * Still, every feed writer reads this doc and its job, and every dispatch run writes it and reads the
	 * head. So a writer and a dispatch run that overlap conflict, and one of them retries. That is the
	 * cost of never losing a wake-up. Writing the doc only when a chain starts or ends would not remove
	 * it: the writer also reads the job, and the job changes on every run.
	 */
	plugins_service_event_dispatcher: defineTable({
		key: v.literal("main"),
		/**
		 * The running dispatch job. Null when the job caught up with the feed head.
		 */
		jobId: v.union(v.id("_scheduled_functions"), v.null()),
		/**
		 * Every feed doc up to this revision reached its receivers. Retention deletes only those.
		 */
		dispatchedRevision: v.number(),
	}).index("by_key", ["key"]),

	/**
	 * Bearer grant for a service that acts for one installation (`psg_` tokens, stored hashed). It is
	 * bound to the installation, not to a user session, so an external worker can finish work the
	 * member started. Every call still rechecks that the installation is enabled and still accepts
	 * the matching capabilities, so uninstalling or removing a capability revokes it.
	 */
	plugin_service_grants: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		serviceAccountId: v.id("access_control_service_accounts"),
		// Null keeps a revoked credential as history with no live authority.
		filePairId: v.union(v.id("plugins_file_pairs"), v.null()),
		installationId: v.id("plugins_workspace_installations"),
		pluginVersionId: v.id("plugins_versions"),
		pluginName: v.string(),
		/**
		 * The member whose plugin-page token was exchanged for this grant. Kept for audit.
		 */
		actorUserId: v.id("users"),
		tokenHash: v.string(),
		scopes: v.array(v.union(v.literal("plugin_data:read"), v.literal("plugin_data:write"), v.literal("files:write"))),
		/**
		 * Stable across token rotation, so reservations and versioned documents stay owned by the
		 * same producer after the raw token changes.
		 */
		principalKey: v.string(),
		/**
		 * `interactive` is what the grant exchange mints. `processing` comes only from the
		 * `seal-processing` route, which pins `destinationPathPrefix` below and gives the grant its
		 * recovery window. Only a `processing` grant may upload files. Both phases still resolve with
		 * the actor's live membership and permission checks: the seal bounds where a grant writes, not
		 * whether its member may still write.
		 */
		phase: v.union(v.literal("interactive"), v.literal("processing")),
		/**
		 * Absolute path prefix this grant may write under. Null means it may not write files.
		 */
		destinationPathPrefix: v.union(v.string(), v.null()),
		expiresAt: v.number(),
		revokedAt: v.optional(v.number()),
		revokedReason: v.optional(v.string()),
		updatedAt: v.number(),
	})
		.index("by_tokenHash", ["tokenHash"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_actorUser", ["actorUserId"])
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"])
		// Removing a member deletes their grants by this index, the same way it deletes their public API
		// grants and plugin UI sessions.
		.index("by_organization_workspace_actorUser", ["organizationId", "workspaceId", "actorUserId"]),

	/**
	 * One file a service upload stores in a workspace. The doc is the durable answer to a replayed
	 * create/remint/finalize call and the R2 event. It captures ownership and the actual stored size,
	 * so a later deletion of the exact canonical R2 object can find what this file charged — even
	 * after the installation is gone.
	 */
	plugin_service_storage_targets: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		// Null records no accepted personal pair; it grants no access.
		filePairId: v.union(v.id("plugins_file_pairs"), v.null()),
		// Null records no accepted account. Never fill it from today's installation.
		serviceAccountId: v.union(v.id("access_control_service_accounts"), v.null()),
		/**
		 * The upload run this file belongs to, chosen by the service. One processing run reuses one
		 * key for all its files, so the same `targetKey` in a later run is a different file.
		 */
		idempotencyKey: v.string(),
		/**
		 * Stable key for this one file inside its upload run.
		 */
		targetKey: v.string(),
		/**
		 * A different request under the same run and target key is refused, not stored twice.
		 */
		requestFingerprint: v.string(),
		readOnly: v.boolean(),
		force: v.boolean(),
		nonCollaborative: v.boolean(),
		/**
		 * The authoritative sealed replay fence and its stable destination node id at create time.
		 */
		destinationPath: v.string(),
		destinationNodeId: v.id("files_nodes"),
		/**
		 * Logical service lifecycle under this destination. The first create after an archive opens
		 * the next epoch.
		 */
		destinationEpoch: v.number(),
		path: v.string(),
		contentType: v.string(),
		/**
		 * The size the service guessed at create time. Nothing is charged for it.
		 */
		declaredBytes: v.number(),
		/**
		 * The exact size of the winning upload. `null` until it is published.
		 */
		actualBytes: v.union(v.number(), v.null()),
		/**
		 * Confirmed bytes counted for the committed attempt. Old settled targets may include
		 * superseded attempts; that history is never used for billing.
		 */
		chargedBytes: v.number(),
		nodeId: v.id("files_nodes"),
		assetId: v.id("files_r2_assets"),
		/**
		 * `pending` until the canonical object is confirmed and settled, then `committed`. `released`
		 * means the target holds no live file any more: the upload expired, the service cancelled it
		 * before it finished, or the per-target delete archived the committed file. The bytes it already
		 * charged stay charged either way.
		 */
		state: v.union(v.literal("pending"), v.literal("committed"), v.literal("released")),
		releaseReason: v.optional(v.literal("oversized")),
		/**
		 * Set after the file leaves this service door through a member move or service destination archive.
		 */
		movedOutAt: v.optional(v.number()),
		/**
		 * Set when the service's delete route archived a committed file. It marks that actualBytes is
		 * the immutable canonical size and keeps the released target as the replay answer.
		 */
		deleteRequestedAt: v.optional(v.number()),
		/**
		 * The member whose sealed grant created this target. Kept for audit and file authorship.
		 */
		createdBy: v.id("users"),
		updatedAt: v.number(),
	})
		// Create, remint and finalize find one file by the run it belongs to and its key inside that
		// run. Two runs may reuse a target key for different files, so the run key comes first.
		.index("by_organization_workspace_installation_idempotencyKey_targetKey", [
			"organizationId",
			"workspaceId",
			"installationId",
			"idempotencyKey",
			"targetKey",
		])
		// Physical deletion settlement finds the charged target by the deleted canonical asset.
		.index("by_asset", ["assetId"])
		// A service destination archive detaches only the targets for the file nodes it archives.
		.index("by_node", ["nodeId"])
		// A restored older destination generation proves its service ownership by stable folder id.
		.index("by_org_workspace_installation_destinationPath_destinationNode", [
			"organizationId",
			"workspaceId",
			"installationId",
			"destinationPath",
			"destinationNodeId",
		])
		.index("by_organization_workspace_installation_destinationPath", [
			"organizationId",
			"workspaceId",
			"installationId",
			"destinationPath",
		])
		// Bound live cross-run cleanup to one sealed destination and target key. Released history is
		// deliberately outside the live state prefixes used by create and delete.
		.index("by_delete_group_state", [
			"organizationId",
			"workspaceId",
			"installationId",
			"destinationPath",
			"targetKey",
			"state",
			"movedOutAt",
			"deleteRequestedAt",
		])
		// The archive route finds one target under the sealed destination without scanning an
		// installation's full upload history. The stable node id then survives a folder rename.
		.index("by_organization_workspace_installation_path", ["organizationId", "workspaceId", "installationId", "path"])
		// The delete route finds targets by key inside the installation; the uninstall/workspace drain
		// uses the same index as a tenant-scope prefix.
		.index("by_organization_workspace_installation_targetKey", [
			"organizationId",
			"workspaceId",
			"installationId",
			"targetKey",
		]),

	/**
	 * Attribute late R2 events even after a superseded upload asset has been deleted.
	 */
	plugin_service_storage_attempts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		targetId: v.id("plugin_service_storage_targets"),
		assetId: v.id("files_r2_assets"),
	})
		.index("by_asset", ["assetId"])
		.index("by_target", ["targetId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Close every older target generation when the service archives one sealed destination.
	 */
	plugin_service_storage_destinations: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		destinationPath: v.string(),
		currentEpoch: v.number(),
		closedEpoch: v.number(),
		closedAt: v.optional(v.number()),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_installation_destinationPath", [
			"organizationId",
			"workspaceId",
			"installationId",
			"destinationPath",
		])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	// #endregion plugins services

	// #region plugins mcp
	/**
	 * One doc per MCP server of an installed plugin version. Install and upgrade update the docs in
	 * place by server id, so the tool prefix and the health count survive an upgrade.
	 */
	plugins_mcp_servers: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		installationId: v.id("plugins_workspace_installations"),
		serverId: v.string(),
		/**
		 * Model tool names start with `mcp__<toolPrefix>__`. Unique among the workspace's plugin servers.
		 */
		toolPrefix: v.string(),
		/**
		 * SHA-256 of where the server sends data: its URL, its whole `auth` object, and its header names.
		 * The organization allowlist matches on it, so a changed destination needs the owner again.
		 */
		destinationFingerprint: v.string(),
		/**
		 * Failed tool lists in turns in a row. Only turn setup writes it.
		 */
		failures: v.number(),
		unhealthyUntil: v.union(v.number(), v.null()),
	})
		.index("by_organization_workspace_installation", ["organizationId", "workspaceId", "installationId"])
		.index("by_organization_workspace_toolPrefix", ["organizationId", "workspaceId", "toolPrefix"]),

	/**
	 * An MCP server one member added for themselves in one workspace. It holds no secret value: header
	 * parts name docs in `mcp_custom_server_secrets`.
	 */
	mcp_custom_servers: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		name: v.string(),
		/**
		 * `my-<slug>`. Plugin server ids can never be `my` or start with `my-`, so the two never clash.
		 */
		toolPrefix: v.string(),
		url: v.string(),
		headers: v.array(
			v.object({
				name: v.string(),
				parts: v.array(
					v.union(
						v.object({ kind: v.literal("text"), text: v.string() }),
						v.object({ kind: v.literal("secret"), secretName: v.string() }),
					),
				),
			}),
		),
		auth: v.union(
			v.object({ kind: v.literal("none") }),
			v.object({ kind: v.literal("headers") }),
			v.object({
				kind: v.literal("oauth"),
				issuer: v.string(),
				resource: v.string(),
				authorizationHost: v.string(),
			}),
		),
		/**
		 * SHA-256 of the URL, the auth kind, and the OAuth issuer. The organization allowlist matches on it.
		 */
		destinationFingerprint: v.string(),
		enabled: v.boolean(),
		lastTest: v.union(
			v.object({ at: v.number(), outcome: v.string(), toolCount: v.union(v.number(), v.null()) }),
			v.null(),
		),
		failures: v.number(),
		unhealthyUntil: v.union(v.number(), v.null()),
		updatedAt: v.number(),
	})
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"])
		.index("by_organization_destinationFingerprint", ["organizationId", "destinationFingerprint"]),

	/**
	 * One header secret of a member's MCP server. Additional data:
	 * `custom_secret:<customServerId>:<userId>:<name>`.
	 */
	mcp_custom_server_secrets: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		customServerId: v.id("mcp_custom_servers"),
		name: v.string(),
		value: plugins_mcp_encrypted_value_validator,
		updatedAt: v.number(),
	})
		.index("by_customServer_name", ["customServerId", "name"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"]),

	/**
	 * A started OAuth sign-in, used once by its callback. It lives 10 minutes.
	 */
	plugins_mcp_oauth_pending: defineTable({
		stateHash: v.string(),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: plugins_mcp_target_validator,
		destinationFingerprint: v.string(),
		serverUrl: v.string(),
		resource: v.string(),
		issuer: v.string(),
		authorizationEndpoint: v.string(),
		tokenEndpoint: v.string(),
		revocationEndpoint: v.union(v.string(), v.null()),
		issParameterSupported: v.boolean(),
		clientId: v.string(),
		clientKind: plugins_mcp_oauth_client_kind_validator,
		tokenEndpointAuthMethod: plugins_mcp_oauth_token_endpoint_auth_method_validator,
		scopes: v.array(v.string()),
		/**
		 * The PKCE verifier. Additional data: `pending:<original stateHash>`. Claim returns that
		 * original hash for decryption, and replaces the stored hash to block callback replay.
		 */
		codeVerifier: plugins_mcp_encrypted_value_validator,
		returnPath: v.string(),
		expiresAt: v.number(),
	})
		.index("by_stateHash", ["stateHash"])
		.index("by_expiresAt", ["expiresAt"])
		.index("by_targetInstallation", ["target.installationId"])
		.index("by_targetCustomServer", ["target.customServerId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"]),

	/**
	 * One member's OAuth tokens for one MCP server. Additional data:
	 * `grant:plugin:<installationId>:<serverId>:<userId>:<issuer>:<resource>` or
	 * `grant:custom:<customServerId>:<userId>:<issuer>:<resource>`.
	 */
	plugins_mcp_oauth_grants: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		target: plugins_mcp_target_validator,
		issuer: v.string(),
		resource: v.string(),
		tokenEndpoint: v.string(),
		revocationEndpoint: v.union(v.string(), v.null()),
		clientId: v.string(),
		clientKind: plugins_mcp_oauth_client_kind_validator,
		tokenEndpointAuthMethod: plugins_mcp_oauth_token_endpoint_auth_method_validator,
		accessToken: v.union(plugins_mcp_encrypted_value_validator, v.null()),
		refreshToken: v.union(plugins_mcp_encrypted_value_validator, v.null()),
		expiresAt: v.union(v.number(), v.null()),
		scope: v.string(),
		requestedScopes: v.array(v.string()),
		stepUpScope: v.union(v.string(), v.null()),
		connectedAt: v.number(),
		status: v.union(v.literal("connected"), v.literal("needs_reconnect")),
		/**
		 * Bumped on every token change. A refresh lease is taken only for the version it read.
		 */
		version: v.number(),
		leaseId: v.union(v.string(), v.null()),
		leaseUntil: v.union(v.number(), v.null()),
	})
		.index("by_targetInstallation_targetServerId_user", ["target.installationId", "target.serverId", "userId"])
		.index("by_targetCustomServer_user", ["target.customServerId", "userId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"]),

	/**
	 * A client that one sign-in server registered for Bonobo Senate with DCR. Every workspace shares it, so it
	 * is deployment data, not tenant data. Additional data of the secret: `client:<issuer>:<clientId>`.
	 */
	plugins_mcp_oauth_clients: defineTable({
		issuer: v.string(),
		clientId: v.string(),
		clientSecret: v.union(plugins_mcp_encrypted_value_validator, v.null()),
		/**
		 * When the secret stops working, in ms. `null` means it never expires.
		 */
		clientSecretExpiresAt: v.union(v.number(), v.null()),
		tokenEndpointAuthMethod: plugins_mcp_oauth_token_endpoint_auth_method_validator,
	}).index("by_issuer", ["issuer"]),

	/**
	 * A token to revoke at its sign-in server. Deletion paths are mutations and cannot fetch, so they
	 * copy the encrypted token here. The doc is deployment cleanup, not tenant data: it has no tenant id
	 * fields, so no tenant deletion finds it. But `additionalData` holds the target and user ids as text.
	 * A daily cron deletes docs older than 1 day, so a doc stays at most about 2 days.
	 */
	plugins_mcp_oauth_revocations: defineTable({
		token: plugins_mcp_encrypted_value_validator,
		/**
		 * The grant's additional data, copied as it is.
		 */
		additionalData: v.string(),
		tokenTypeHint: v.union(v.literal("access_token"), v.literal("refresh_token")),
		revocationEndpoint: v.string(),
		/**
		 * Finds the DCR client secret in `plugins_mcp_oauth_clients`.
		 */
		issuer: v.string(),
		clientId: v.string(),
		clientKind: plugins_mcp_oauth_client_kind_validator,
		tokenEndpointAuthMethod: plugins_mcp_oauth_token_endpoint_auth_method_validator,
	}),

	/**
	 * One MCP tool call. No arguments and no output. Kept 30 days.
	 */
	plugins_mcp_calls: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		threadId: v.id("ai_chat_threads"),
		target: plugins_mcp_target_validator,
		toolName: v.string(),
		startedAt: v.number(),
		durationMs: v.number(),
		bytesIn: v.number(),
		bytesOut: v.number(),
		/**
		 * `ok`, `tool_error`, `auth_needed`, or an MCP client error code.
		 */
		outcome: v.string(),
	})
		.index("by_targetInstallation", ["target.installationId"])
		.index("by_targetCustomServer", ["target.customServerId"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_user", ["userId"])
		.index("by_startedAt", ["startedAt"])
		.index("by_thread", ["threadId"]),
	// #endregion plugins mcp

	// #region activities
	/**
	 * One lifecycle per background job. Producers update it in the same transaction as their
	 * work. Hidden plugin jobs become visible only when the plugin opts into the feed.
	 */
	activities: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		// The person who started the job. Automatic jobs and runs without a known caller omit it.
		startedByUserId: v.optional(v.id("users")),
		membershipId: v.optional(v.id("organizations_workspaces_users")),
		membershipLifetime: v.optional(v.number()),
		visibility: v.union(v.literal("requester"), v.literal("shared")),
		// Shared jobs use the source's space when published. Null means General. Private and hidden jobs omit it.
		spaceId: v.optional(v.union(v.id("files_nodes"), v.null())),
		feedVisible: v.boolean(),
		status: v.union(
			v.literal("queued"),
			v.literal("running"),
			v.literal("awaiting_input"),
			v.literal("stopping"),
			v.literal("succeeded"),
			v.literal("partial"),
			v.literal("failed"),
			v.literal("timed_out"),
			v.literal("canceled"),
		),
		/**
		 * What produced this activity. The producer owns progress and completion in the same
		 * transaction as its work.
		 */
		source: v.union(
			v.object({
				kind: v.literal("plugin_run"),
				id: v.id("plugins_event_runs"),
				installationId: v.id("plugins_workspace_installations"),
				pluginName: v.string(),
				event: v.union(
					v.literal("files.upload.completed"),
					v.literal("files.run.requested"),
					v.literal("users.account.deleted"),
					v.literal("ui.invoke.requested"),
					v.literal("schedule.interval.elapsed"),
				),
				serializationKey: v.optional(v.string()),
			}),
			v.object({
				kind: v.literal("files_transfer_run"),
				id: v.id("files_transfer_runs"),
				transferKind: v.union(v.literal("move"), v.literal("copy")),
				isRename: v.boolean(),
			}),
			v.object({
				kind: v.literal("files_pending_update_run"),
				id: v.id("files_pending_update_runs"),
				operationKind: v.union(v.literal("accept"), v.literal("discard")),
			}),
			v.object({ kind: v.literal("files_write_policy_run"), id: v.id("files_write_policy_runs") }),
			v.object({
				kind: v.literal("files_archive_run"),
				id: v.id("files_archive_runs"),
				archiveKind: v.union(v.literal("archive"), v.literal("restore"), v.literal("purge")),
				force: v.optional(v.boolean()),
			}),
			/**
			 * A scope change whose op has no run doc of its own. This Activity is not in the feed.
			 */
			v.object({
				kind: v.literal("files_subtree_op"),
				id: v.id("files_subtree_ops"),
			}),
			/**
			 * A background bash job (`cmd &`). The extra fields let `jobs` read this small
			 * doc instead of the invocation doc, which can hold 700 KiB.
			 */
			v.object({
				kind: v.literal("ai_chat_bash_job"),
				id: v.id("ai_chat_bash_invocations"),
				threadId: v.id("ai_chat_threads"),
				jobNumber: v.number(),
				shellName: v.string(),
				/**
				 * null when a chat call launched the job, the parent job number when a job did.
				 */
				parentJobNumber: v.union(v.number(), v.null()),
				/**
				 * The first 80 characters of the script, on one line.
				 */
				scriptPreview: v.string(),
			}),
		),
		progress: v.optional(
			v.object({
				unit: v.union(v.literal("files"), v.literal("items")),
				discovered: v.number(),
				total: v.union(v.number(), v.null()),
				completed: v.number(),
				skipped: v.number(),
				failed: v.number(),
				blocked: v.number(),
				canceled: v.number(),
			}),
		),
		resultKind: v.union(
			v.literal("saved"),
			v.literal("ready_for_review"),
			v.literal("discarded"),
			v.literal("plugin_result"),
			v.literal("bash_result"),
		),
		/**
		 * Status-neutral display text, e.g. "Video plugin · speakers.mp4".
		 */
		title: v.string(),
		errorMessage: v.union(v.string(), v.null()),
		errorCode: v.optional(v.string()),
		/**
		 * Entities the work touches, appended as the producer creates them; UIs use these to link
		 * and to decorate rows. Bounded by the producer (plugin runs: the 20-call quota).
		 */
		targets: v.array(
			v.object({
				kind: v.literal("file_node"),
				id: v.id("files_nodes"),
				path: v.string(),
				/**
				 * Per-target display text (e.g. "Writing the transcript"); "" = none, UIs fall back to the activity title.
				 */
				message: v.string(),
			}),
		),
		/**
		 * Only the producer's stop path can settle this deadline. An estimate never stops work.
		 */
		deadlineAt: v.number(),
		expectedFinishAt: v.optional(v.number()),
		startedAt: v.optional(v.number()),
		stopRequestedAt: v.optional(v.number()),
		finishedAt: v.optional(v.number()),
		expiresAt: v.optional(v.number()),
		updatedAt: v.number(),
	})
		.index("by_workspace_visible_starter_finished_updated", [
			"workspaceId",
			"feedVisible",
			"startedByUserId",
			"finishedAt",
			"updatedAt",
		])
		.index("by_workspace_visible_space_finished_updated", [
			"workspaceId",
			"feedVisible",
			"visibility",
			"spaceId",
			"finishedAt",
			"updatedAt",
		])
		.index("by_source_id", ["source.id"])
		.index("by_user_workspace_source_kind_status", ["userId", "workspaceId", "source.kind", "status"])
		.index("by_user_workspace_source_kind_isRename_status", [
			"userId",
			"workspaceId",
			"source.kind",
			"source.isRename",
			"status",
		])
		.index("by_status_deadlineAt", ["status", "deadlineAt"])
		.index("by_status_expiresAt", ["status", "expiresAt"])
		.index("by_organization_workspace_source_event_status_updatedAt", [
			"organizationId",
			"workspaceId",
			"source.event",
			"status",
			"updatedAt",
		])
		.index("by_source_installation_updatedAt", ["source.installationId", "updatedAt"])
		.index("by_source_installation_status", ["source.installationId", "status"])
		.index("by_source_installation_event_updatedAt", ["source.installationId", "source.event", "updatedAt"])
		.index("by_source_installation_serializationKey_status", [
			"source.installationId",
			"source.serializationKey",
			"status",
		])
		.index("by_source_kind_event_status_deadline_organization", [
			"source.kind",
			"source.event",
			"status",
			"deadlineAt",
			"organizationId",
		])
		// Bash job doors resolve a job number through this index, so the user and thread are
		// fenced by the index itself. Rows of other source kinds have no `source.jobNumber`.
		.index("by_user_source_kind_thread_jobNumber", ["userId", "source.kind", "source.threadId", "source.jobNumber"])
		// Unread leftover of the old stderr notes. They asked which jobs ended since the cursor, so they
		// needed the finish time, not the job number: a job may live 24 hours, so job 1 can end after
		// job 20. A job that is still running has no `finishedAt`, which
		// sorts before every number, so the range leaves it out on its own.
		.index("by_user_source_kind_thread_finishedAt", ["userId", "source.kind", "source.threadId", "finishedAt"]),

	activities_user_states: defineTable({
		userId: v.id("users"),
		activityId: v.id("activities"),
		dismissedAt: v.number(),
	})
		.index("by_user_activity", ["userId", "activityId"])
		.index("by_activity", ["activityId"]),

	// #endregion activities

	// #region channels
	channels: defineTable(
		v.union(
			v.object({
				kind: v.union(v.literal("public"), v.literal("private")),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				name: v.string(),
				topic: v.string(),
				layout: v.union(v.literal("messages"), v.literal("posts")),
				resolvableThreads: v.boolean(),
				createdBy: v.id("users"),
				createdAt: v.number(),
				archivedAt: v.union(v.number(), v.null()),
				archived: v.boolean(),
			}),
			v.object({
				kind: v.literal("direct"),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				/** Use membership doc ids so a re-invite cannot reopen old history. */
				directKey: v.string(),
				/** Keep the fixed list so departed people can still be shown as left. */
				participantUserIds: v.array(v.id("users")),
				createdBy: v.id("users"),
				createdAt: v.number(),
			}),
			v.object({
				kind: v.literal("file"),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
				fileNodeId: v.id("files_nodes"),
				createdBy: v.id("users"),
				createdAt: v.number(),
			}),
		),
	)
		.index("by_organization_workspace_kind_name", ["organizationId", "workspaceId", "kind", "name"])
		.index("by_organization_workspace_directKey", ["organizationId", "workspaceId", "directKey"])
		.index("by_organization_workspace_fileNode", ["organizationId", "workspaceId", "fileNodeId"])
		.index("by_organization_workspace_kind_archived_name", [
			"organizationId",
			"workspaceId",
			"kind",
			"archived",
			"name",
		]),

	channels_activity: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		lastMainSequence: v.number(),
		lastMainMessageAt: v.number(),
		lastChannelSequence: v.number(),
		lastMessageAt: v.number(),
		memberCount: v.number(),
	})
		.index("by_channel", ["channelId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_members: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/** Pin access to this membership. Account restore keeps it; re-invite does not. */
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		/** Copy of the channel's kind, which never changes. It lets a user's channels be listed by kind. */
		channelKind: v.union(v.literal("public"), v.literal("private"), v.literal("direct"), v.literal("file")),
		level: v.union(v.literal("member"), v.literal("manager")),
		addedBy: v.union(v.id("users"), v.null()),
		notify: v.union(v.literal("all"), v.literal("mentions")),
		muted: v.boolean(),
		deliveryAfterChannelSequence: v.number(),
		starred: v.boolean(),
		section: v.union(v.literal("channels"), v.literal("direct"), v.literal("files")),
		hidden: v.boolean(),
		sidebarArchived: v.boolean(),
		sidebarName: v.union(v.string(), v.null()),
		sidebarActivityAt: v.number(),
		starredAt: v.union(v.number(), v.null()),
		visibilityRevision: v.number(),
		countSummaryId: v.union(v.id("channels_summaries"), v.null()),
		countGeneration: v.number(),
		countedMention: v.boolean(),
		hiddenAtMainSequence: v.union(v.number(), v.null()),
		joinedAt: v.number(),
	})
		.index("by_channel_user", ["channelId", "userId"])
		.index("by_channel_level", ["channelId", "level"])
		.index("by_organization_workspace_user_channel", ["organizationId", "workspaceId", "userId", "channelId"])
		.index("by_workspaceMembership_channelKind_channel", ["workspaceMembershipId", "channelKind", "channelId"])
		.index("by_workspaceMembership_channel", ["workspaceMembershipId", "channelId"])
		.index("by_channel_notify_muted_after", ["channelId", "notify", "muted", "deliveryAfterChannelSequence"])
		.index("by_m_muted_hidden_archived_activity", [
			"workspaceMembershipId",
			"muted",
			"hidden",
			"sidebarArchived",
			"sidebarActivityAt",
		])
		.index("by_m_star_hidden_archived_muted_starredAt", [
			"workspaceMembershipId",
			"starred",
			"hidden",
			"sidebarArchived",
			"muted",
			"starredAt",
		])
		.index("by_m_star_hidden_archived_muted_section_name", [
			"workspaceMembershipId",
			"starred",
			"hidden",
			"sidebarArchived",
			"muted",
			"section",
			"sidebarName",
		])
		.index("by_m_star_hidden_archived_muted_section_activity", [
			"workspaceMembershipId",
			"starred",
			"hidden",
			"sidebarArchived",
			"muted",
			"section",
			"sidebarActivityAt",
		])
		.index("by_m_kind_archived_name", ["workspaceMembershipId", "channelKind", "sidebarArchived", "sidebarName"])
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_user", ["userId"]),

	channels_read_states: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/** Read mainSequence in messages layout and channelSequence in posts layout. */
		readSequence: v.number(),
		updatedAt: v.number(),
	})
		.index("by_workspaceMembership_channel", ["workspaceMembershipId", "channelId"])
		.index("by_channel", ["channelId"])
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_user", ["userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_messages: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		authorUserId: v.id("users"),
		authorWorkspaceMembershipId: v.id("organizations_workspaces_users"),
		channelSequence: v.number(),
		mainSequence: v.union(v.number(), v.null()),
		threadRootId: v.union(v.id("channels_messages"), v.null()),
		threadSequence: v.union(v.number(), v.null()),
		replyTo: v.union(
			v.object({ messageId: v.id("channels_messages"), quote: v.union(v.string(), v.null()) }),
			v.null(),
		),
		body: v.string(),
		mentionUserIds: v.array(v.id("users")),
		mentionWorkspaceMembershipIds: v.array(v.id("organizations_workspaces_users")),
		fileMentionIds: v.array(v.id("files_nodes")),
		fileQuotes: v.array(file_quote_validator),
		attachments: v.array(
			v.union(
				v.object({ kind: v.literal("file"), fileNodeId: v.id("files_nodes") }),
				v.object({ kind: v.literal("upload"), uploadId: v.id("channels_uploads") }),
			),
		),
		hasAttachments: v.boolean(),
		clientMessageId: v.string(),
		revision: v.number(),
		editedAt: v.union(v.number(), v.null()),
		deletedAt: v.union(v.number(), v.null()),
		/**
		 * False when readers never see the message: deleted, and not a root that still has replies.
		 * Message pages read only listed docs, so deleted messages cost nothing however many there are.
		 */
		listed: v.boolean(),
	})
		.index("by_channel_listed_mainSequence", ["channelId", "listed", "mainSequence"])
		.index("by_channel_listed_deleted_root_sequence", [
			"channelId",
			"listed",
			"deletedAt",
			"threadRootId",
			"channelSequence",
		])
		.index("by_channel_listed_deleted_main", ["channelId", "listed", "deletedAt", "mainSequence"])
		.index("by_threadRoot_listed_threadSequence", ["threadRootId", "listed", "threadSequence"])
		// The agent reads one thread's replies in a time window. Convex adds `_creationTime` at the end.
		.index("by_threadRoot_listed", ["threadRootId", "listed"])
		// A purge reads every doc of a channel with only `channelId`.
		.index("by_channel_listed", ["channelId", "listed"])
		.index("by_authorMembership_clientMessageId", ["authorWorkspaceMembershipId", "clientMessageId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.searchIndex("search_body", {
			searchField: "body",
			filterFields: ["organizationId", "workspaceId", "channelId", "authorUserId", "hasAttachments"],
		}),

	channels_threads: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		rootMessageId: v.id("channels_messages"),
		title: v.union(v.string(), v.null()),
		/** Hide an anchored comment from others until its document mark is saved. */
		anchor: v.union(
			v.object({ kind: v.literal("text_mark"), excerpt: v.string(), confirmedAt: v.union(v.number(), v.null()) }),
			v.null(),
		),
		lastReplySequence: v.number(),
		lastActivitySequence: v.number(),
		replyCount: v.number(),
		recentReplierUserIds: v.array(v.id("users")),
		lastActivityAt: v.number(),
		isResolved: v.boolean(),
		resolvedAt: v.union(v.number(), v.null()),
		resolvedBy: v.union(v.id("users"), v.null()),
	})
		.index("by_rootMessage", ["rootMessageId"])
		.index("by_anchor_confirmedAt", ["anchor.confirmedAt"])
		.index("by_channel_isResolved_lastActivityAt", ["channelId", "isResolved", "lastActivityAt"])
		.index("by_channel_lastActivityAt", ["channelId", "lastActivityAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_thread_followers: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		feedVisible: v.boolean(),
		countSummaryId: v.union(v.id("channels_summaries"), v.null()),
		countGeneration: v.number(),
		countedUnread: v.boolean(),
		threadId: v.id("channels_threads"),
		rootMessageId: v.id("channels_messages"),
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		readReplySequence: v.number(),
		following: v.boolean(),
		optedOut: v.boolean(),
		deliveryAfterReplySequence: v.number(),
		/** Clear this only when the post is opened or its root mention is removed. */
		pendingRootMention: v.boolean(),
		threadLastActivityAt: v.number(),
		followedAt: v.number(),
	})
		.index("by_workspaceMembership_thread", ["workspaceMembershipId", "threadId"])
		.index("by_thread", ["threadId"])
		.index("by_thread_enabled_after", ["threadId", "following", "deliveryAfterReplySequence"])
		.index("by_channel", ["channelId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_m_channel_pendingRootMention", ["workspaceMembershipId", "channelId", "pendingRootMention"])
		.index("by_m_enabled_visible_unread_activity", [
			"workspaceMembershipId",
			"following",
			"feedVisible",
			"countedUnread",
			"threadLastActivityAt",
		])
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_user", ["userId"]),

	channels_reactions: defineTable({
		messageId: v.id("channels_messages"),
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		emoji: v.string(),
	})
		.index("by_message_emoji_user", ["messageId", "emoji", "userId"])
		.index("by_message", ["messageId"])
		// Delete permanently drains one file channel's reactions through this range.
		.index("by_channel", ["channelId"])
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_reaction_counts: defineTable({
		messageId: v.id("channels_messages"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		emoji: v.string(),
		count: v.number(),
	})
		.index("by_message_emoji", ["messageId", "emoji"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_inbox: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		retired: v.boolean(),
		countSummaryId: v.union(v.id("channels_summaries"), v.null()),
		countGeneration: v.number(),
		countedUnread: v.boolean(),
		recipientUserId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		channelId: v.id("channels"),
		messageId: v.id("channels_messages"),
		kind: channels_inbox_kind_validator,
		reasons: v.array(channels_inbox_kind_validator),
		postSequence: v.union(v.number(), v.null()),
		mainSequence: v.union(v.number(), v.null()),
		threadRootId: v.union(v.id("channels_messages"), v.null()),
		threadSequence: v.union(v.number(), v.null()),
		createdAt: v.number(),
	})
		.index("by_workspaceMembership_createdAt", ["workspaceMembershipId", "createdAt"])
		.index("by_m_channel_kind_retired_root_main", [
			"workspaceMembershipId",
			"channelId",
			"kind",
			"retired",
			"threadRootId",
			"mainSequence",
		])
		.index("by_m_channel_mainSequence", ["workspaceMembershipId", "channelId", "mainSequence"])
		.index("by_m_channel_postSequence", ["workspaceMembershipId", "channelId", "postSequence"])
		.index("by_message_membership", ["messageId", "workspaceMembershipId"])
		.index("by_m_root_threadSequence", ["workspaceMembershipId", "threadRootId", "threadSequence"])
		.index("by_channel", ["channelId"])
		.index("by_message", ["messageId"])
		.index("by_recipient", ["recipientUserId"])
		.index("by_organization_recipient", ["organizationId", "recipientUserId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_summaries: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		userId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		generation: v.number(),
		authorityRevision: v.number(),
		repairedAuthorityRevision: v.number(),
		organizationAuthorityPin: v.union(
			v.object({ id: v.id("channels_authority_versions"), revision: v.number() }),
			v.null(),
		),
		workspaceAuthorityPin: v.union(
			v.object({ id: v.id("channels_authority_versions"), revision: v.number() }),
			v.null(),
		),
		ready: v.boolean(),
		mentionChannels: v.number(),
		unreadInbox: v.number(),
		unreadThreads: v.number(),
	})
		.index("by_workspaceMembership", ["workspaceMembershipId"])
		.index("by_organization_workspace_membership", ["organizationId", "workspaceId", "workspaceMembershipId"])
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_user", ["userId"]),

	channels_authority_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		revision: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_delivery_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		channelId: v.id("channels"),
		messageId: v.id("channels_messages"),
		publishedAt: v.number(),
		phase: v.union(v.literal("members"), v.literal("thread"), v.literal("retire")),
		cursor: v.union(v.string(), v.null()),
		revision: v.number(),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_message", ["messageId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_channel", ["channelId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_sidebar_jobs: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		requestedRevision: v.number(),
		passRevision: v.number(),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_channel", ["channelId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * An access change of one file rechecks the members, inbox items and followers of its comment
	 * channel. It is not part of the sidebar job, because that job runs on every file comment and must
	 * stay cheap.
	 */
	channels_access_jobs: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		requestedRevision: v.number(),
		passRevision: v.number(),
		phase: v.union(v.literal("members"), v.literal("inbox"), v.literal("followers")),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_channel", ["channelId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_thread_jobs: defineTable({
		threadId: v.id("channels_threads"),
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		requestedRevision: v.number(),
		passRevision: v.number(),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_thread", ["threadId"])
		.index("by_channel", ["channelId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_inbox_jobs: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		kind: v.union(v.literal("main"), v.literal("post"), v.literal("thread")),
		rootMessageId: v.union(v.id("channels_messages"), v.null()),
		lowerExclusive: v.number(),
		upperInclusive: v.number(),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_workspaceMembership", ["workspaceMembershipId"])
		.index("by_channel", ["channelId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_summary_jobs: defineTable({
		workspaceMembershipId: v.id("organizations_workspaces_users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		summaryId: v.id("channels_summaries"),
		generation: v.number(),
		phase: v.union(v.literal("members"), v.literal("inbox"), v.literal("followers")),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_workspaceMembership", ["workspaceMembershipId"])
		.index("by_dueAt", ["dueAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),

	channels_authority_jobs: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		requestedRevision: v.number(),
		passRevision: v.number(),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_dueAt", ["dueAt"]),

	/**
	 * A change to one user's organization role repairs every summary of that user in the organization.
	 * The role is stored on the default workspace and applies in each workspace of the user.
	 */
	channels_member_authority_jobs: defineTable({
		organizationId: v.id("organizations"),
		userId: v.id("users"),
		requestedRevision: v.number(),
		passRevision: v.number(),
		cursor: v.union(v.string(), v.null()),
		dueAt: v.number(),
		scheduledId: v.union(v.id("_scheduled_functions"), v.null()),
	})
		.index("by_organization_user", ["organizationId", "userId"])
		.index("by_user", ["userId"])
		.index("by_dueAt", ["dueAt"]),

	channels_uploads: defineTable({
		channelId: v.id("channels"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		assetId: v.id("files_r2_assets"),
		uploaderUserId: v.id("users"),
		name: v.string(),
		contentType: v.string(),
		/** Attaching clears the asset's 24-hour cleanup deadline. */
		messageId: v.union(v.id("channels_messages"), v.null()),
		createdAt: v.number(),
	})
		.index("by_asset", ["assetId"])
		.index("by_channel", ["channelId"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"]),
	// #endregion channels

	// #region data deletion
	data_deletion_requests: defineTable({
		userId: v.id("users"),
		organizationId: v.optional(v.id("organizations")),
		workspaceId: v.optional(v.id("organizations_workspaces")),
		scope: v.union(v.literal("workspace"), v.literal("organization"), v.literal("user")),
		eligibleAt: v.number(),
	})
		.index("by_scope_eligibleAt", ["scope", "eligibleAt"])
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_user_scope", ["userId", "scope"])
		.index("by_organization_scope", ["organizationId", "scope"])
		.index("by_organization_workspace_scope", ["organizationId", "workspaceId", "scope"])
		.index("by_user_eligibleAt", ["userId", "eligibleAt"])
		.index("by_user", ["userId"]),
	// #endregion data deletion

	// #region access control

	/**
	 * One doc (key `"main"`) that versions the change feed below. Created with the first remote
	 * lease; writers bump `revision` in the same transaction that appends `access_control_changes`.
	 **/
	access_control_change_state: defineTable({
		key: v.literal("main"),
		revision: v.number(),
	}).index("by_key", ["key"]),

	/**
	 * One doc (key `"main"`) that says which part of the change feed still exists. After it is created,
	 * only the retention job writes it, so feed writers never conflict with it.
	 *
	 * `oldestRevision` is the oldest revision that may still exist. Scope heads cover every change after
	 * `scopeHeadsFromRevision`, so a pull older than that cannot trust a missing head. The first lease
	 * creates the doc with 0. A doc created later, when the head already moved, starts at the head:
	 * older feed docs and scope heads may be gone.
	 **/
	access_control_change_retention: defineTable({
		key: v.literal("main"),
		oldestRevision: v.number(),
		scopeHeadsFromRevision: v.number(),
	}).index("by_key", ["key"]),

	/**
	 * The newest feed revision of one scope key. A pull older than retention reads these to know if its
	 * installation lost a change. Deleted with the scope's entity.
	 **/
	access_control_change_scope_heads: defineTable({
		scopeKey: v.string(),
		revision: v.number(),
	}).index("by_scopeKey", ["scopeKey"]),

	/**
	 * Permission pins for saved Files resolver work. Null workspace covers organization roles.
	 */
	files_access_versions: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.union(v.id("organizations_workspaces"), v.null()),
		// Number of private roots, including Trash. Missing means zero. Only workspace rows count roots.
		spaceCount: v.optional(v.number()),
		revision: v.number(),
	}).index("by_organization_workspace", ["organizationId", "workspaceId"]),

	/**
	 * Ordered feed of access-control events. Remote plugin hosts replay it by `revision` to refresh
	 * their cached permission, installation, and member state after a lease gap.
	 *
	 * Revisions are global. One installation reads only its own scope keys, so its feed has gaps.
	 * `scopeKey` is `<scope kind>:<id or plugin name>`, written by `access_control_changes_db_record`.
	 **/
	access_control_changes: defineTable({
		revision: v.number(),
		createdAt: v.number(),
		scopeKey: v.string(),
		scope: v.union(
			v.object({ kind: v.literal("plugin"), pluginName: v.string() }),
			v.object({ kind: v.literal("organization"), organizationId: v.id("organizations") }),
			v.object({
				kind: v.literal("workspace"),
				organizationId: v.id("organizations"),
				workspaceId: v.id("organizations_workspaces"),
			}),
			v.object({ kind: v.literal("installation"), installationId: v.id("plugins_workspace_installations") }),
			v.object({ kind: v.literal("service_account"), serviceAccountId: v.id("access_control_service_accounts") }),
		),
		event: v.union(
			v.object({
				kind: v.literal("refresh"),
				reason: v.union(v.literal("permissions"), v.literal("installation"), v.literal("account")),
			}),
			v.object({
				kind: v.literal("member"),
				member: v.object({
					hostUserId: v.string(),
					hostMembershipId: v.union(v.string(), v.null()),
					membershipLifetime: v.number(),
					displayName: v.union(v.string(), v.null()),
					active: v.boolean(),
					canRead: v.boolean(),
					canWrite: v.boolean(),
					isOwner: v.boolean(),
				}),
			}),
			v.object({ kind: v.literal("session_revoked"), hostSessionId: v.string() }),
			v.object({
				kind: v.literal("revoked"),
				reason: v.union(v.literal("uninstalled"), v.literal("workspace_deleted"), v.literal("organization_deleted")),
			}),
		),
	})
		.index("by_revision", ["revision"])
		.index("by_scopeKey_revision", ["scopeKey", "revision"]),

	/**
	 * Service identities scoped to an organization + workspace. Plugin installations act through
	 * these accounts so their file and data access is checked like a member's.
	 **/
	access_control_service_accounts: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		name: v.string(),
		createdBy: v.id("users"),
		createdAt: v.number(),
		updatedAt: v.number(),
		revokedAt: v.union(v.number(), v.null()),
	})
		.index("by_organization_workspace", ["organizationId", "workspaceId"])
		.index("by_organization_workspace_revokedAt", ["organizationId", "workspaceId", "revokedAt"])
		.searchIndex("search_name", {
			searchField: "name",
			filterFields: ["organizationId", "workspaceId", "revokedAt"],
		}),

	/**
	 * Custom roles, which always apply to the whole organization. System roles live in code, so they
	 * have no docs here.
	 **/
	access_control_roles: defineTable({
		organizationId: v.id("organizations"),
		name: v.string(),
		/**
		 * `name` in lowercase, without spaces around it. Unique per organization, never a system role name.
		 */
		normalizedName: v.string(),
		description: v.string(),
		permissions: v.array(access_control_permission_validator),
		/** Kept even after that user is deleted: the role belongs to the organization, not to them. */
		createdBy: v.id("users"),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index("by_organization_normalizedName", ["organizationId", "normalizedName"]),

	access_control_role_assignments: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		role: access_control_role_ref_validator,
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		// `role` is left out of this key on purpose. There is one assignment per (organization,
		// workspace, user), so changing a role updates the existing doc instead of adding a second one.
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"])
		.index("by_organization_user_workspace", ["organizationId", "userId", "workspaceId"])
		.index("by_user_organization_workspace", ["userId", "organizationId", "workspaceId"])
		.index("by_organization_role_workspace_user", ["organizationId", "role", "workspaceId", "userId"]),

	access_control_permission_grants: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		/**
		 * What the grant is about.
		 *
		 * `"plugin_scope"` is a private range of one plugin's data store — a private channel or a
		 * direct message. Its grants close a door instead of opening one: inside a scope a role gives
		 * nothing and only a grant that names the user gets in. See the `plugin_scope` branch in
		 * `access_control_db_has_permission`.
		 */
		resourceKind: v.union(
			v.literal("organization"),
			v.literal("workspace"),
			v.literal("file"),
			v.literal("plugin_scope"),
			v.literal("plugin_installation"),
		),
		/**
		 * The id of the thing this grant is about, written as a string.
		 *
		 * A file grant sits on a scope root: a restricted folder, or an item with added people (an
		 * extended root). A grant on an extended root also covers the items inside it, up to the next
		 * restricted folder.
		 */
		resourceId: v.string(),
		/**
		 * `"workspace"` is "Everyone in this workspace can view" on a restricted folder. It has
		 * no id field and only the `content.read` permission. It lets in each member whose own
		 * workspace access can read an open item (see `has_restricted_file_permission`).
		 */
		principalKind: v.union(
			v.literal("role"),
			v.literal("user"),
			v.literal("public"),
			v.literal("service_account"),
			v.literal("workspace"),
		),
		userId: v.optional(v.id("users")),
		role: v.optional(access_control_role_ref_validator),
		serviceAccountId: v.optional(v.id("access_control_service_accounts")),
		permission: access_control_grant_permission_validator,
		// Set together on new file Read grants for people and roles. Older grants have none until a reissue.
		invitedAt: v.optional(v.number()),
		invitationLabel: v.optional(v.string()),
		invitationKey: v.optional(v.string()),
		/**
		 * A user's own consent to scheduled runs. Other grants never carry this field.
		 */
		runAs: v.optional(
			v.object({
				membershipId: v.id("organizations_workspaces_users"),
				membershipLifetime: v.number(),
				scopes: v.array(
					v.union(
						v.literal("files:list"),
						v.literal("files:read"),
						v.literal("plugin_data:read"),
						v.literal("plugin_data:write"),
						v.literal("volumes:write"),
						v.literal("secrets:read"),
						v.literal("outbound:fetch"),
					),
				),
			}),
		),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_invitation_date", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"permission",
			"principalKind",
			"userId",
			"role",
			"invitedAt",
		])
		.index("by_invitation_label", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"permission",
			"principalKind",
			"userId",
			"role",
			"invitationKey",
		])
		// Temporary: only the invitation audit reads it. Delete it with `files_invitation_reissue.ts`.
		.index("by_invitation_audit", ["resourceKind", "permission", "principalKind", "invitedAt"])
		.index("by_organization_user_workspace_resource_permission", [
			"organizationId",
			"userId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"permission",
		])
		.index("by_user_organization_workspace_resource_permission", [
			"userId",
			"organizationId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"permission",
		])
		.index("by_resource_permission", ["organizationId", "workspaceId", "resourceKind", "resourceId", "permission"])
		// Count one `content.read` row per private scope without reading every permission row.
		.index("by_user_org_workspace_kind_principal_permission_resource", [
			"userId",
			"organizationId",
			"workspaceId",
			"resourceKind",
			"principalKind",
			"permission",
			"resourceId",
		])
		.index("by_organization_workspace_resource_user_permission", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"userId",
			"permission",
		])
		.index("by_organization_workspace_resource_role_permission", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"role",
			"permission",
		])
		// Serves the `workspace` principal too: neither kind has an id field.
		.index("by_organization_workspace_resource_public_permission", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"permission",
		])
		.index("by_organization_workspace_serviceAccount", ["organizationId", "workspaceId", "serviceAccountId"])
		.index("by_organization_workspace_resource_serviceAccount_permission", [
			"organizationId",
			"workspaceId",
			"resourceKind",
			"resourceId",
			"principalKind",
			"serviceAccountId",
			"permission",
		])
		// Finds every grant that still points at one role, so deleting a custom role can refuse.
		// `principalKind` comes first, like in the three lookups above, instead of trusting that
		// `role` is only ever set on a doc whose principal is a role.
		.index("by_organization_role_workspace_resource", [
			"organizationId",
			"principalKind",
			"role",
			"workspaceId",
			"resourceKind",
			"resourceId",
		]),
	// #endregion access control

	// #region organizations
	organizations: defineTable({
		name: v.string(),
		description: v.string(),
		default: v.boolean(),
		billingMode: v.union(v.literal("user"), v.literal("organization_owner")),
		ownerUserId: v.id("users"),
		defaultWorkspaceId: v.optional(v.id("organizations_workspaces")),
		updatedAt: v.number(),
	})
		.index("by_name", ["name"])
		.index("by_ownerUser", ["ownerUserId"]),

	organizations_workspaces: defineTable({
		organizationId: v.id("organizations"),
		name: v.string(),
		description: v.string(),
		default: v.boolean(),
		pluginInstallAccess: plugins_management_access_validator,
		/**
		 * Keep every plugin authority door closed across delayed or bounded workspace purge.
		 */
		pluginDataPurgeStartedAt: v.optional(v.number()),
		updatedAt: v.number(),
	}).index("by_organization_default", ["organizationId", "default"]),

	organizations_workspaces_users: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		updatedAt: v.number(),
		/**
		 * `false` during account-deletion retention so memberships stay recoverable but non-effective.
		 * `true` for normal active membership.
		 */
		active: v.boolean(),
		/**
		 * `true` while organization removal drains this member's direct grants. Account recovery must
		 * not reactivate this membership.
		 */
		pendingOrganizationRemoval: v.boolean(),
		/**
		 * Copy of the user's `users_anagraphics.displayName`, so the Share dialog can search members by
		 * name with an index. A name change updates it later, in batches
		 * (`organizations_member_names.drain_user_name`).
		 */
		displayName: v.string(),
		/** `files_sort_text_key(displayName)`. */
		sortDisplayName: v.string(),
	})
		.index("by_workspace_user_active", ["workspaceId", "userId", "active"])
		.index("by_user_organization_workspace_active", ["userId", "organizationId", "workspaceId", "active"])
		.index("by_active_organization_workspace_user", ["active", "organizationId", "workspaceId", "userId"])
		.index("by_active_user_organization_workspace", ["active", "userId", "organizationId", "workspaceId"])
		.index("by_active_organization_workspace_sortDisplayName", [
			"active",
			"organizationId",
			"workspaceId",
			"sortDisplayName",
		])
		.searchIndex("search_displayName", {
			searchField: "displayName",
			filterFields: ["active", "organizationId", "workspaceId"],
		}),

	/**
	 * One doc per (workspace, user). `lifetime` bumps every time the member leaves and rejoins, so
	 * remote hosts can tell a fresh membership apart from the previous one with the same user.
	 **/
	organizations_membership_lifetimes: defineTable({
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		// Private spaces granted in this lifetime, including Trash. Missing means zero.
		spaceCount: v.optional(v.number()),
		membershipId: v.union(v.id("organizations_workspaces_users"), v.null()),
		lifetime: v.number(),
		active: v.boolean(),
	})
		.index("by_workspace_user", ["workspaceId", "userId"])
		.index("by_user", ["userId"]),

	quotas: defineTable({
		quotaName: v.union(
			v.literal("extra_organizations"),
			v.literal("extra_workspaces"),
			v.literal("active_api_credentials"),
			v.literal("stored_file_bytes"),
			v.literal("files_private_user_bytes"),
			v.literal("files_private_workspace_bytes"),
			v.literal("files_private_nodes"),
			v.literal("ai_chat_output_workspace_bytes"),
			v.literal("ai_chat_output_user_bytes"),
			v.literal("ai_chat_output_workspace_objects"),
		),
		userId: v.optional(v.id("users")),
		organizationId: v.optional(v.id("organizations")),
		workspaceId: v.optional(v.id("organizations_workspaces")),
		usedCount: v.number(),
		maxCount: v.number(),
		createdAt: v.number(),
		updatedAt: v.number(),
		/** Cleanup keeps a private quota until its last storage hold settles. */
		retiredAt: v.optional(v.number()),
	})
		.index("by_user_quotaName", ["userId", "quotaName"])
		.index("by_organization_quotaName", ["organizationId", "quotaName"])
		.index("by_workspace_quotaName", ["workspaceId", "quotaName"])
		.index("by_user_organization_workspace_quotaName", ["userId", "organizationId", "workspaceId", "quotaName"])
		.index("by_user_retiredAt", ["userId", "retiredAt"])
		.index("by_organization_retiredAt", ["organizationId", "retiredAt"])
		.index("by_workspace_retiredAt_quotaName", ["workspaceId", "retiredAt", "quotaName"]),

	/**
	 * Which plugins and which member-added MCP servers a custom organization allows. One doc per custom
	 * organization; no doc means nothing is allowed. The personal organization allows everything and
	 * never has a doc.
	 */
	organizations_integration_policies: defineTable({
		organizationId: v.id("organizations"),
		plugins: v.object({
			mode: organizations_integration_policy_mode_validator,
			allowlist: v.array(
				v.object({
					// The same key service accounts trust: a plugin name is bound to its first publisher.
					pluginName: v.string(),
					publisherUserId: v.id("users"),
					sourceRepositoryUrl: v.string(),
					// The ceiling the owner approved. An upgrade inside it installs without the owner.
					capabilities: v.array(plugins_capability_validator),
					// An approved wildcard origin approves only that exact entry. A later exact origin under
					// it needs a new approval.
					outboundOrigins: v.array(v.string()),
					uiOutboundOrigins: v.array(v.string()),
					// The origins of `serviceEventsUrl` that may get access notices.
					serviceEventsOrigins: v.array(v.string()),
					// The plugin's MCP servers are allowed with the plugin, pinned by where their data goes.
					mcpServers: v.array(v.object({ serverId: v.string(), destinationFingerprint: v.string(), url: v.string() })),
					addedBy: v.id("users"),
					addedAt: v.number(),
					updatedAt: v.number(),
				}),
			),
		}),
		/**
		 * Servers members add themselves. Plugin servers never appear here.
		 */
		mcpServers: v.object({
			mode: organizations_integration_policy_mode_validator,
			allowlist: v.array(
				v.object({
					destinationFingerprint: v.string(),
					url: v.string(),
					authKind: v.union(v.literal("none"), v.literal("headers"), v.literal("oauth")),
					oauthIssuer: v.union(v.string(), v.null()),
					addedBy: v.id("users"),
					addedAt: v.number(),
				}),
			),
		}),
		updatedBy: v.id("users"),
		updatedAt: v.number(),
	}).index("by_organization", ["organizationId"]),
	// #endregion organizations

	// #region billing
	/**
	 * Cached Polar meter / spend snapshot per app user.
	 * Refreshed after usage ingest, periodically when stale, and on relevant Polar webhooks.
	 */
	billing_usage_snapshots: defineTable({
		userId: v.id("users"),
		polarCustomerId: v.union(v.string(), v.null()),
		subscription: v.union(
			v.object({
				id: v.union(v.string(), v.null()),
				productId: v.string(),
				currency: v.string(),
				currentPeriodStart: v.string(),
				currentPeriodEnd: v.string(),
			}),
			v.null(),
		),
		meter: v.union(
			v.object({
				id: v.union(v.string(), v.null()),
				consumedUnits: v.number(),
				creditedUnits: v.number(),
				balance: v.number(),
				amountDueCents: v.number(),
			}),
			v.null(),
		),
		lastSyncedAt: v.number(),
	})
		.index("by_user", ["userId"])
		.index("by_polarCustomer_currentPeriodEnd", ["polarCustomerId", "subscription.currentPeriodEnd"])
		.index("by_lastSyncedAt", ["lastSyncedAt"]),

	/**
	 * Keep one billing-owned scheduler row per user so you can cancel or replace
	 * the current Workpool job without mixing Workpool ids into unrelated tables.
	 */
	billing_cancel_polar_subscription_jobs: defineTable({
		userId: v.id("users"),
		jobId: vWorkId,
		updatedAt: v.number(),
	}).index("by_user", ["userId"]),

	/**
	 * Signed-in usage events that wait for Polar. Saves only insert here, so parallel saves never write
	 * the same doc. The drainer sends them in batches (`billing_db_drain_usage_event_outbox`).
	 */
	billing_usage_event_outbox: defineTable({
		event: billing_event_validator,
	}),

	/**
	 * At most one doc, while the drainer chain runs. Each run gets its id, so deleting it stops the
	 * chain. Savers insert it when it is missing and never patch it.
	 */
	billing_usage_event_outbox_drainers: defineTable({
		/**
		 * The last time a run stamped it, at most once a minute. A stale stamp tells the recovery cron
		 * that the chain stopped.
		 */
		lastRunAt: v.number(),
		/**
		 * Set after a Polar 429. The chain sends nothing until then.
		 */
		pausedUntil: v.optional(v.number()),
	}),

	/**
	 * Usage events Polar refused (422) one by one. Kept so no charge is lost: after a fix,
	 * `billing.resend_rejected_usage_events` moves them back to the outbox.
	 */
	billing_usage_event_rejected: defineTable({
		event: billing_event_validator,
		/** Polar's error text, trimmed. */
		error: v.string(),
		rejectedAt: v.number(),
	}),

	/**
	 * One receipt per billed provider request: chat steps, titles and inline AI. A receipt is saved
	 * before the request is sent, so no request runs without one. Usage only moves forward. Each
	 * charge has its own Polar event id, and its state stops a second charge.
	 *
	 * Thread, workspace and account deletion keep receipts: they hold ids and token counts only.
	 * The daily cleanup deletes final receipts after 396 days.
	 */
	ai_model_call_receipts: defineTable({
		modelCallId: v.string(),
		purpose: ai_model_call_purpose_validator,
		modelId: ai_chat_model_id_validator,
		/**
		 * The model name the provider reported. For audits only; the price uses `modelId`.
		 */
		providerModelId: v.union(v.string(), v.null()),
		/**
		 * The provider's id for the request. The recovery cron uses it to look up missing usage.
		 */
		responseId: v.union(v.string(), v.null()),
		threadId: v.union(v.id("ai_chat_threads"), v.null()),
		/**
		 * The run that made the request. Null for inline AI and the title route.
		 */
		runId: v.union(v.id("ai_chat_runs"), v.null()),
		billedUserId: v.id("users"),
		actorUserId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		admittedAt: v.number(),
		usage: v.union(
			v.object({ state: v.literal("pending") }),
			v.object({
				state: v.literal("reported"),
				inputTokens: v.number(),
				outputTokens: v.number(),
				cachedInputTokens: v.union(v.number(), v.null()),
				reasoningTokens: v.union(v.number(), v.null()),
				reportedCostUsd: v.union(v.number(), v.null()),
			}),
			v.object({
				/**
				 * `missing` still waits for recovery lookups. `missing_final` ends them. A later
				 * reported save is still billed.
				 */
				state: v.union(v.literal("missing"), v.literal("missing_final")),
				reason: v.union(v.literal("no_usage"), v.literal("provider_error"), v.literal("no_finish")),
			}),
		),
		recoveryAttempts: v.number(),
		/**
		 * When the recovery cron looks at this receipt next. Null once usage is reported or final.
		 */
		nextRecoveryAt: v.union(v.number(), v.null()),
		tokens: v.union(ai_model_call_charge_validator, v.null()),
		images: v.array(v.object({ imageCallId: v.string(), charge: ai_model_call_charge_validator })),
	})
		.index("by_modelCallId", ["modelCallId"])
		.index("by_nextRecoveryAt", ["nextRecoveryAt"])
		.index("by_admittedAt", ["admittedAt"]),
	// #endregion billing

	// #region users
	users_anon_tokens: defineTable({
		userId: v.id("users"),
		/** The current refresh JWT. The refresh route only accepts a byte-equal presented token. */
		token: v.string(),
		/**
		 * The refresh JWT this row held before the last rotation. A tab that raced the rotation can
		 * still present it once and receive the current token back, so the shared localStorage copy
		 * converges instead of falling into 401 → storage clear → new anonymous user. This is the
		 * standard grace window for refresh-token rotation; Auth0's rotation docs call it the
		 * "reuse interval" (see also RFC 9700 §4.14 on rotation).
		 */
		previousToken: v.optional(v.string()),
		updatedAt: v.number(),
	}).index("by_user", ["userId"]),

	users: defineTable({
		/** Clerk user ID, null for anonymous users */
		clerkUserId: v.union(v.string(), v.null()),
		anonymousAuthToken: v.optional(v.id("users_anon_tokens")),
		defaultOrganizationId: v.optional(v.id("organizations")),
		defaultWorkspaceId: v.optional(v.id("organizations_workspaces")),
		anagraphic: v.optional(v.id("users_anagraphics")),
		deletedAt: v.optional(v.number()),
		/**
		 * Block account recovery while destructive deletion spans more than one transaction.
		 */
		deletionFinalizationStartedAt: v.optional(v.number()),
	}).index("by_clerkUser", ["clerkUserId"]),

	/**
	 * The last presence heartbeat from any app tab. A hidden tab sends one when it loads, then none until
	 * it is shown. This table is kept out of `users` because it changes often, and many queries read
	 * `users`. Pending drafts do not expire while it is recent.
	 * The GitHub mounts cron reads the newest docs: when no user was active, it copies nothing.
	 */
	users_last_active: defineTable({
		userId: v.id("users"),
		lastActiveAt: v.number(),
	})
		.index("by_user", ["userId"])
		.index("by_lastActiveAt", ["lastActiveAt"]),

	users_anagraphics: defineTable({
		userId: v.id("users"),
		/** Display name, e.g. "Anonymous user <id>" for anonymous users */
		displayName: v.string(),
		avatarUrl: v.optional(v.string()),
		/** Normalized signed-in email kept for deleted-account recovery after Clerk deletion. */
		email: v.string(),
		updatedAt: v.number(),
	})
		.index("by_user", ["userId"])
		.index("by_email", ["email"]),

	clerk_webhook_receipts: defineTable({
		eventId: v.string(),
		eventType: v.string(),
		clerkUserId: v.optional(v.string()),
		receivedAt: v.number(),
	}).index("by_event", ["eventId"]),

	notifications: defineTable({
		userId: v.id("users"),
		kind: v.literal("organization_workspace_invite"),
		/**
		 * 0 means not archived. It holds the dismiss time once the user archives it. It is mandatory
		 * so indexes can filter on it.
		 */
		archivedAt: v.number(),
		actorUserId: v.id("users"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		updatedAt: v.number(),
	})
		.index("by_user", ["userId"])
		.index("by_user_archivedAt", ["userId", "archivedAt"])
		.index("by_organization_user_archivedAt", ["organizationId", "userId", "archivedAt"])
		.index("by_organization_workspace_user", ["organizationId", "workspaceId", "userId"]),

	// #endregion users
});

// Shared handler contracts live with the schema to avoid Files import cycles.
export const file_content_materialization_state_validator = v.object({
	fileNode: doc(app_convex_schema, "files_nodes"),
	yjsSnapshotDoc: doc(app_convex_schema, "files_yjs_snapshots"),
	yjsLastSequenceDoc: doc(app_convex_schema, "files_yjs_docs_last_sequences"),
	yjsUpdatesDocs: v.array(doc(app_convex_schema, "files_yjs_updates")),
	asset: doc(app_convex_schema, "files_r2_assets"),
	yjsSnapshotAsset: doc(app_convex_schema, "files_r2_assets"),
});

export const file_content_materialization_header_validator = v.object({
	fileNode: doc(app_convex_schema, "files_nodes"),
	yjsSnapshotDoc: doc(app_convex_schema, "files_yjs_snapshots"),
	yjsLastSequenceDoc: doc(app_convex_schema, "files_yjs_docs_last_sequences"),
	asset: doc(app_convex_schema, "files_r2_assets"),
	yjsSnapshotAsset: doc(app_convex_schema, "files_r2_assets"),
	/**
	 * Later update reads stop here. A concurrent push belongs to the next materialization.
	 */
	throughSequence: v.number(),
});

export default app_convex_schema;

export { app_convex_schema };

// @ts-expect-error unused type
type _ = ai_chat_UiMessage;
