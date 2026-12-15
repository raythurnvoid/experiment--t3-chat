/**
 * Stands in for the range `getFullModelRange` returns. The app only ever edits a stub model with
 * that whole-file range, so the stub recognises it by identity instead of doing range math.
 */
const FULL_MODEL_RANGE = Object.freeze({ fullModelRange: true });

/**
 * The diff editor's hunk widget builds one decoration range per change. The stub keeps the four
 * numbers and nothing else.
 */
export class Range {
	constructor(
		public startLineNumber: number,
		public startColumn: number,
		public endLineNumber: number,
		public endColumn: number,
	) {}

	static fromPositions(start: { lineNumber: number; column: number }, end: { lineNumber: number; column: number }) {
		return new Range(start.lineNumber, start.column, end.lineNumber, end.column);
	}
}

export const MarkerSeverity = {
	Warning: 4,
	Error: 8,
};

export const editor = {
	EndOfLineSequence: {
		LF: 0,
	},
	TrackedRangeStickiness: {
		NeverGrowsWhenTypingAtEdges: 1,
	},
	createModel(value?: string) {
		// Hold the text so component tests can read and change the model like Monaco would.
		let currentValue = value ?? "";
		return {
			getValue() {
				return currentValue;
			},
			setValue(next: string) {
				currentValue = next;
			},
			getFullModelRange() {
				return FULL_MODEL_RANGE;
			},
			// Turn a text offset into a 1-based line and column, like Monaco does.
			getPositionAt(offset: number) {
				const lines = currentValue.slice(0, offset).split("\n");
				return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 };
			},
			pushStackElement() {},
			applyEdits(edits: Array<{ range: unknown; text: string }>) {
				// Turn a 1-based line and column back into a text offset.
				const offsetAt = (lineNumber: number, column: number) => {
					const lines = currentValue.split("\n");
					let offset = column - 1;
					for (let index = 0; index < lineNumber - 1; index++) offset += lines[index].length + 1;
					return offset;
				};

				for (const edit of edits) {
					if (edit.range === FULL_MODEL_RANGE) {
						currentValue = edit.text;
					} else if (edit.range instanceof Range) {
						const start = offsetAt(edit.range.startLineNumber, edit.range.startColumn);
						const end = offsetAt(edit.range.endLineNumber, edit.range.endColumn);
						currentValue = currentValue.slice(0, start) + edit.text + currentValue.slice(end);
					} else {
						throw new Error("The Monaco stub only applies edits with a stub Range or the whole model range");
					}
				}

				return [];
			},
			setEOL() {},
			dispose() {},
		};
	},
	defineTheme() {},
	setTheme() {},
	setModelMarkers() {},
};

export const languages = {
	CompletionItemKind: {
		Property: 9,
		Value: 13,
	},
	CompletionItemInsertTextRule: {
		InsertAsSnippet: 4,
	},
	registerCompletionItemProvider() {
		return { dispose() {} };
	},
	registerHoverProvider() {
		return { dispose() {} };
	},
	registerCodeActionProvider() {
		return { dispose() {} };
	},
	registerInlayHintsProvider() {
		return { dispose() {} };
	},
};

// The app config turns the worker-backed language features off at import time (tokenizer-only
// rule), so the stub has to carry the same namespaces.
export const json = {
	jsonDefaults: {
		setModeConfiguration() {},
	},
};

export const css = {
	cssDefaults: {
		setModeConfiguration() {},
	},
};

export const html = {
	htmlDefaults: {
		setModeConfiguration() {},
	},
};

export const typescript = {
	typescriptDefaults: {
		setModeConfiguration() {},
	},
	javascriptDefaults: {
		setModeConfiguration() {},
	},
};
