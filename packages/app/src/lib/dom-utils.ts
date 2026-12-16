export type AppElementId =
	| "root"
	| "app_hoisting_container"
	| "app_main_header_content"
	| "app_file_node_view_toolbar_editor_actions"
	| "app_file_node_view_panel_group"
	| "app_tiptap_hoisting_container"
	| "app_monaco_hoisting_container"
	| "app_file_editor_sidebar_tabs_comments"
	| "app_file_editor_sidebar_tabs_agent"
	| "app_file_editor_sidebar_tabs_pending"
	| "app_file_editor_sidebar_tabs_details"
	| "app_channels_panel_tabs_thread"
	| "app_channels_panel_tabs_agent"
	| "app_files_sidebar_search"
	| "app_plugin_activity_section"
	| "app_scrollbar_width_probe"
	| "app_workspace_content";

/**
 * Global class names defined in app.css that can be used across components.
 * Use with `satisfies AppClassName` for type-safe class name usage.
 */
export type AppClassName = "app-doc" | "app-font-monospace" | "app-marble" | "app-scrollable" | "app-scrollable-fits";

export type AppDataTestId = "";

/**
 * Attributes the agent's screen snapshot (`view_snapshot`, `src/lib/view-snapshot.ts`) reads.
 *
 * - `data-agent-ignore`: leave this element and its subtree out, like the chat panels.
 * - `data-agent-secret`: print `[secret hidden]` instead of the text, like a key shown once.
 * - `data-agent-region`: the Files tree, which the snapshot shortens to the open file.
 */
export type AppAgentSnapshot_CustomAttributes = {
	"data-agent-ignore": "";
	"data-agent-secret": "";
	"data-agent-region": "files_tree";
};

export class dom_TypedAttributeAccessor<CustomAttributes extends Record<string, string>> {
	get<AttributeName extends keyof CustomAttributes & string>(
		attributeName: AttributeName,
		element: Element,
	): CustomAttributes[AttributeName] | null {
		return element.getAttribute(attributeName) as CustomAttributes[AttributeName] | null;
	}
}

// Clear both DOM and input selections because input text selection can remain visible after focus leaves.
export function dom_clear_text_selection(element = document.activeElement) {
	if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
		const selectionEnd = element.selectionEnd ?? 0;
		element.setSelectionRange(selectionEnd, selectionEnd);
	}

	document.getSelection()?.removeAllRanges();
}

export function dom_get_native_validation_message(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
	const customErrorMessage = element.validity.customError ? element.validationMessage : undefined;
	if (customErrorMessage) {
		// Clear app-owned custom validity briefly so native constraints can expose their browser message.
		element.setCustomValidity("");
	}

	const message = element.validity.valid ? undefined : element.validationMessage || undefined;
	if (customErrorMessage) {
		element.setCustomValidity(customErrorMessage);
	}

	return message;
}

export function dom_find_first_element_overflowing_element(args: {
	scrollEl: Element;
	elements: readonly Element[];
	direction: "up" | "down";
}): Element | null {
	const { scrollEl, elements, direction } = args;

	const scrollRect = scrollEl.getBoundingClientRect();

	if (direction === "down") {
		for (const element of elements) {
			if (element.getBoundingClientRect().bottom > scrollRect.bottom) {
				return element;
			}
		}

		return null;
	}

	for (let index = elements.length - 1; index >= 0; index -= 1) {
		const element = elements[index];
		if (element && element.getBoundingClientRect().top < scrollRect.top) {
			return element;
		}
	}

	return null;
}
