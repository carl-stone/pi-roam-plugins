// Editable Obsidian-style frontmatter properties for `rcarmo.editor` View mode.
//
// Read-only rendering stays in `frontmatter-dom.tsx`; this component adds inline typed
// editing on top of the pure line-span model in `frontmatter-edit.ts`. Every commit goes
// through `onChange` with the full next document, so the existing draft/dirty/Save and
// conflict flow in `editor-view.tsx` owns persistence. Elanor has no date/datetime picker
// and its `Input` is text-only, so date, datetime and number use an Elanor-styled native
// control (`Field.Control`, the telemetry number pattern) with semantic tokens.

import { Button, Field, IconButton, Input } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import {
	type FocusEvent as ReactFocusEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import styles from "./editor.module.css";
import { type FrontmatterEntry, type FrontmatterFieldKind, parseMarkdownFrontmatter } from "./frontmatter.ts";
import { FrontmatterFieldIcon, FrontmatterProperties, renderFrontmatterEntryValue } from "./frontmatter-dom.tsx";
import {
	applyFrontmatterEdit,
	type EditableFrontmatterEntry,
	type FrontmatterEdit,
	type FrontmatterEditFailure,
	frontmatterDateInputValue,
	frontmatterDatetimeInputValue,
	isValidFrontmatterKey,
	mergeFrontmatterDatetimeInput,
	parseEditableFrontmatter,
} from "./frontmatter-edit.ts";
import { messages } from "./messages.ts";

type AddableKind = "text" | "number" | "checkbox" | "date" | "datetime" | "tags" | "list";
const ADDABLE_KINDS: readonly AddableKind[] = ["text", "number", "checkbox", "date", "datetime", "tags", "list"];

/**
 * Elanor-styled native date/datetime/number picker. Elanor ships no date picker and its
 * `Input` accepts text-like types only, so this wraps a native input (browser validation
 * and picker UI) with the shared semantic-token styling in `editor.module.css`.
 */
export function NativePickerInput({
	type,
	value,
	ariaLabel,
	autoFocus,
	onValueChange,
	onKeyDown,
	onBlur,
}: {
	readonly type: "date" | "datetime-local" | "number";
	readonly value: string;
	readonly ariaLabel: string;
	readonly autoFocus?: boolean;
	readonly onValueChange: (next: string) => void;
	readonly onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
	readonly onBlur?: (event: ReactFocusEvent<HTMLInputElement>) => void;
}) {
	return (
		<Field.Root className={styles.frontmatterField}>
			<input
				aria-label={ariaLabel}
				autoFocus={autoFocus}
				className={styles.frontmatterNative}
				data-editor-frontmatter-native={type}
				onBlur={onBlur}
				onChange={(event) => onValueChange(event.target.value)}
				onKeyDown={onKeyDown}
				step={type === "number" ? "any" : undefined}
				type={type}
				value={value}
			/>
		</Field.Root>
	);
}

function TypedValueControl({
	kind,
	value,
	ariaLabel,
	autoFocus,
	onValueChange,
	onKeyDown,
	onBlur,
}: {
	readonly kind: FrontmatterFieldKind;
	readonly value: string;
	readonly ariaLabel: string;
	readonly autoFocus?: boolean;
	readonly onValueChange: (next: string) => void;
	readonly onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
	readonly onBlur: (event: ReactFocusEvent<HTMLInputElement>) => void;
}) {
	if (kind === "number" || kind === "date" || kind === "datetime") {
		return (
			<NativePickerInput
				ariaLabel={ariaLabel}
				autoFocus={autoFocus}
				onBlur={onBlur}
				onKeyDown={onKeyDown}
				onValueChange={onValueChange}
				type={kind === "datetime" ? "datetime-local" : kind}
				value={value}
			/>
		);
	}
	return (
		<Input
			aria-label={ariaLabel}
			autoComplete="off"
			autoFocus={autoFocus}
			className={styles.frontmatterInput}
			data-editor-frontmatter-input={kind}
			onBlur={onBlur}
			onKeyDown={onKeyDown}
			onValueChange={onValueChange}
			type={kind === "link" ? "url" : "text"}
			value={value}
		/>
	);
}

function initialInputValue(entry: EditableFrontmatterEntry): string {
	const scalar = typeof entry.value === "string" ? entry.value : "";
	if (entry.kind === "date") return frontmatterDateInputValue(scalar);
	if (entry.kind === "datetime") return frontmatterDatetimeInputValue(scalar);
	return scalar;
}

function ScalarValueEditor({
	entry,
	onCommit,
	onCancel,
}: {
	readonly entry: EditableFrontmatterEntry;
	/** Returns false when the value was refused and editing should continue. */
	readonly onCommit: (value: string, refocus: boolean) => boolean;
	readonly onCancel: (refocus: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const initial = initialInputValue(entry);
	const [value, setValue] = useState(initial);
	const done = useRef(false);

	const commit = (refocus: boolean) => {
		if (done.current) return;
		if (value === initial) {
			done.current = true;
			onCancel(refocus);
			return;
		}
		const next =
			entry.kind === "datetime" && typeof entry.value === "string"
				? mergeFrontmatterDatetimeInput(entry.value, value)
				: value;
		if (onCommit(next, refocus)) done.current = true;
	};

	return (
		<TypedValueControl
			ariaLabel={t("frontmatterEditValue", entry.key)}
			autoFocus
			kind={entry.kind}
			onBlur={() => commit(false)}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					commit(true);
				} else if (event.key === "Escape") {
					event.preventDefault();
					done.current = true;
					onCancel(true);
				}
			}}
			onValueChange={setValue}
			value={value}
		/>
	);
}

function ListValueEditor({
	entry,
	onCommit,
	onCancel,
}: {
	readonly entry: EditableFrontmatterEntry;
	readonly onCommit: (value: readonly string[], refocus: boolean) => boolean;
	readonly onCancel: (refocus: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const initial = Array.isArray(entry.value) ? [...entry.value] : [];
	const [items, setItems] = useState<string[]>(initial);
	const [pending, setPending] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	const done = useRef(false);

	const splitPending = (raw: string): string[] =>
		raw
			.split(entry.kind === "tags" ? /[,\s]+/ : /,/)
			.map((part) => part.trim().replace(/^#/, ""))
			.filter((part) => part.length > 0);

	const withPending = (base: readonly string[]): string[] => {
		const merged = [...base, ...splitPending(pending)];
		return entry.kind === "tags" ? [...new Set(merged)] : merged;
	};

	const commit = (refocus: boolean) => {
		if (done.current) return;
		const next = withPending(items);
		if (next.length === initial.length && next.every((item, index) => item === initial[index])) {
			done.current = true;
			onCancel(refocus);
			return;
		}
		if (onCommit(next, refocus)) done.current = true;
	};

	const addPending = () => {
		const parts = splitPending(pending);
		if (parts.length === 0) return false;
		setItems((current) => {
			const merged = [...current, ...parts];
			return entry.kind === "tags" ? [...new Set(merged)] : merged;
		});
		setPending("");
		return true;
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: blur tracking for the pill editor group.
		<div
			data-editor-frontmatter-list-editor=""
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) commit(false);
			}}
		>
			<span data-editor-frontmatter-pills="">
				{items.map((item, index) => (
					<span data-editor-frontmatter-pill="" key={`${index}-${item}`}>
						{item}
						<IconButton
							aria-label={t("frontmatterRemoveItem", item)}
							data-editor-frontmatter-remove-item={item}
							density="compact"
							hierarchy="tertiary"
							onClick={() => {
								setItems((current) => current.filter((_, i) => i !== index));
								inputRef.current?.focus();
							}}
							title={t("frontmatterRemoveItem", item)}
							type="button"
						>
							<span aria-hidden="true">×</span>
						</IconButton>
					</span>
				))}
			</span>
			<Input
				aria-label={t("frontmatterAddItem", entry.key)}
				autoComplete="off"
				autoFocus
				className={styles.frontmatterInput}
				data-editor-frontmatter-list-input=""
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						if (!addPending()) commit(true);
					} else if (event.key === ",") {
						event.preventDefault();
						addPending();
					} else if (event.key === "Backspace" && pending === "" && items.length > 0) {
						event.preventDefault();
						setItems((current) => current.slice(0, -1));
					} else if (event.key === "Escape") {
						event.preventDefault();
						done.current = true;
						onCancel(true);
					}
				}}
				onValueChange={setPending}
				placeholder={t("frontmatterAddItemPlaceholder")}
				ref={inputRef}
				type="text"
				value={pending}
			/>
		</div>
	);
}

function RenameEditor({
	entry,
	onCommit,
	onCancel,
}: {
	readonly entry: EditableFrontmatterEntry;
	readonly onCommit: (newKey: string, refocus: boolean) => boolean;
	readonly onCancel: (refocus: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const [value, setValue] = useState(entry.key);
	const done = useRef(false);
	const commit = (refocus: boolean) => {
		if (done.current) return;
		if (value.trim() === entry.key) {
			done.current = true;
			onCancel(refocus);
			return;
		}
		if (onCommit(value.trim(), refocus)) done.current = true;
	};
	return (
		<Input
			aria-label={t("frontmatterRenameProperty", entry.key)}
			autoComplete="off"
			autoFocus
			className={styles.frontmatterInput}
			data-editor-frontmatter-rename-input=""
			onBlur={() => commit(false)}
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					commit(true);
				} else if (event.key === "Escape") {
					event.preventDefault();
					done.current = true;
					onCancel(true);
				}
			}}
			onValueChange={setValue}
			type="text"
			value={value}
		/>
	);
}

export function EditableFrontmatterProperties({
	markdown,
	writable,
	onChange,
}: {
	readonly markdown: string;
	readonly writable: boolean;
	readonly onChange: (nextMarkdown: string) => void;
}) {
	const { t } = useMessages(messages);
	const model = useMemo(() => parseEditableFrontmatter(markdown), [markdown]);
	const parsed = useMemo(() => parseMarkdownFrontmatter(markdown), [markdown]);
	const [editing, setEditing] = useState<{ key: string; mode: "value" | "rename" } | null>(null);
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pendingFocus, setPendingFocus] = useState<{ attr: string; value: string; nonce: number } | null>(null);
	const rootRef = useRef<HTMLElement | null>(null);

	// Add-property form state.
	const [newName, setNewName] = useState("");
	const [newKind, setNewKind] = useState<AddableKind>("text");
	const [newValue, setNewValue] = useState("");
	const [newChecked, setNewChecked] = useState(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: markdown/editing/adding re-run focus after re-render
	useEffect(() => {
		if (!pendingFocus || !rootRef.current) return;
		const target = [...rootRef.current.querySelectorAll<HTMLElement>(`[${pendingFocus.attr}]`)].find(
			(el) => el.getAttribute(pendingFocus.attr) === pendingFocus.value,
		);
		if (target) {
			setPendingFocus(null);
			target.focus();
		}
	}, [pendingFocus, markdown, editing, adding]);

	if (!writable) {
		return parsed && parsed.entries.length > 0 ? <FrontmatterProperties frontmatter={parsed} /> : null;
	}

	const focusAfter = (attr: string, value: string) =>
		setPendingFocus((current) => ({ attr, value, nonce: (current?.nonce ?? 0) + 1 }));

	const failureMessage = (reason: FrontmatterEditFailure, key: string): string => {
		switch (reason) {
			case "duplicate-key":
				return t("frontmatterDuplicateKey", key);
			case "invalid-key":
				return t("frontmatterInvalidKey");
			case "toml":
				return t("frontmatterTomlNotice");
			case "complex":
			case "unclosed":
				return t("frontmatterComplexNotice");
			default:
				return t("frontmatterInvalidValue");
		}
	};

	const apply = (edit: FrontmatterEdit, keyForError: string): boolean => {
		const result = applyFrontmatterEdit(markdown, edit);
		if (!result.ok) {
			setError(failureMessage(result.reason, keyForError));
			return false;
		}
		setError(null);
		if (result.markdown !== markdown) onChange(result.markdown);
		return true;
	};

	const typeLabel = (kind: AddableKind): string => {
		switch (kind) {
			case "number":
				return t("frontmatterTypeNumber");
			case "checkbox":
				return t("frontmatterTypeCheckbox");
			case "date":
				return t("frontmatterTypeDate");
			case "datetime":
				return t("frontmatterTypeDatetime");
			case "tags":
				return t("frontmatterTypeTags");
			case "list":
				return t("frontmatterTypeList");
			default:
				return t("frontmatterTypeText");
		}
	};

	const submitAdd = () => {
		const key = newName.trim();
		if (!isValidFrontmatterKey(key)) {
			setError(t("frontmatterInvalidKey"));
			return;
		}
		const value: string | readonly string[] =
			newKind === "checkbox"
				? String(newChecked)
				: newKind === "tags"
					? newValue.split(/[,\s]+/).filter(Boolean)
					: newKind === "list"
						? newValue
								.split(",")
								.map((part) => part.trim())
								.filter(Boolean)
						: newValue;
		if (!apply({ type: "add", key, value, kind: newKind }, key)) return;
		setAdding(false);
		setNewName("");
		setNewValue("");
		setNewChecked(false);
		setNewKind("text");
		focusAfter("data-editor-frontmatter-edit", key);
	};

	const renderReadOnlyRows = (entries: readonly FrontmatterEntry[]) => (
		<dl data-editor-frontmatter-fields="">
			{entries.map((entry) => (
				<div data-editor-frontmatter-row="" key={entry.key}>
					<dt data-editor-frontmatter-key="">
						<span data-editor-frontmatter-icon="">
							<FrontmatterFieldIcon kind={entry.kind} />
						</span>
						<span data-editor-frontmatter-label="">{entry.key}</span>
					</dt>
					<dd data-editor-frontmatter-value="">{renderFrontmatterEntryValue(entry)}</dd>
				</div>
			))}
		</dl>
	);

	if (model.complex) {
		const entries = parsed?.entries ?? model.entries;
		return (
			<div
				data-editor-frontmatter={model.format}
				ref={(el) => {
					rootRef.current = el;
				}}
			>
				{entries.length > 0 ? renderReadOnlyRows(entries) : null}
				<p data-editor-frontmatter-notice="" role="note">
					{model.reason === "toml" ? t("frontmatterTomlNotice") : t("frontmatterComplexNotice")}
				</p>
			</div>
		);
	}

	const addForm = adding ? (
		// biome-ignore lint/a11y/noStaticElementInteractions: Escape cancels the add-property form.
		<div
			data-editor-frontmatter-add-form=""
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					setAdding(false);
					setError(null);
					focusAfter("data-editor-frontmatter-add", "");
				}
			}}
		>
			<Input
				aria-label={t("frontmatterPropertyName")}
				autoComplete="off"
				autoFocus
				className={styles.frontmatterInput}
				data-editor-frontmatter-add-name=""
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						submitAdd();
					}
				}}
				onValueChange={setNewName}
				placeholder={t("frontmatterPropertyName")}
				type="text"
				value={newName}
			/>
			<select
				aria-label={t("frontmatterPropertyType")}
				className={`${styles.frontmatterNative} ${styles.frontmatterSelect}`}
				data-editor-frontmatter-add-type=""
				onChange={(event) => setNewKind(event.target.value as AddableKind)}
				value={newKind}
			>
				{ADDABLE_KINDS.map((kind) => (
					<option key={kind} value={kind}>
						{typeLabel(kind)}
					</option>
				))}
			</select>
			{newKind === "checkbox" ? (
				<input
					aria-label={t("frontmatterPropertyValue")}
					checked={newChecked}
					className={styles.frontmatterCheckbox}
					data-editor-frontmatter-add-value=""
					onChange={(event) => setNewChecked(event.target.checked)}
					type="checkbox"
				/>
			) : (
				<TypedValueControl
					ariaLabel={t("frontmatterPropertyValue")}
					kind={newKind === "tags" || newKind === "list" ? "text" : newKind}
					onBlur={() => {}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							submitAdd();
						}
					}}
					onValueChange={setNewValue}
					value={newValue}
				/>
			)}
			<Button density="compact" hierarchy="secondary" onClick={submitAdd} type="button">
				{t("frontmatterConfirmAdd")}
			</Button>
			<Button
				density="compact"
				hierarchy="tertiary"
				onClick={() => {
					setAdding(false);
					setError(null);
					focusAfter("data-editor-frontmatter-add", "");
				}}
				type="button"
			>
				{t("frontmatterCancel")}
			</Button>
		</div>
	) : (
		<div data-editor-frontmatter-add-row="">
			<Button
				data-editor-frontmatter-add=""
				density="compact"
				hierarchy="tertiary"
				onClick={() => {
					setEditing(null);
					setError(null);
					setAdding(true);
				}}
				type="button"
			>
				{t("frontmatterAddProperty")}
			</Button>
		</div>
	);

	return (
		<section
			aria-label={t("frontmatterLabel")}
			data-editor-frontmatter={model.format}
			ref={(el) => {
				rootRef.current = el;
			}}
		>
			{model.entries.length > 0 ? (
				<dl data-editor-frontmatter-fields="">
					{model.entries.map((entry) => {
						const isEditingValue = editing?.key === entry.key && editing.mode === "value";
						const isRenaming = editing?.key === entry.key && editing.mode === "rename";
						const scalar = typeof entry.value === "string" ? entry.value : "";
						const summary = Array.isArray(entry.value) ? entry.value.join(", ") : scalar;
						const editLabel = summary
							? `${t("frontmatterEditValue", entry.key)}: ${summary}`
							: t("frontmatterEditValue", entry.key);
						return (
							<div data-editor-frontmatter-row="" key={entry.key}>
								<dt data-editor-frontmatter-key="">
									<span data-editor-frontmatter-icon="">
										<FrontmatterFieldIcon kind={entry.kind} />
									</span>
									{isRenaming ? (
										<RenameEditor
											entry={entry}
											onCancel={(refocus) => {
												setEditing(null);
												setError(null);
												if (refocus) focusAfter("data-editor-frontmatter-rename", entry.key);
											}}
											onCommit={(newKey, refocus) => {
												if (!apply({ type: "rename", key: entry.key, newKey }, newKey)) return false;
												setEditing(null);
												if (refocus) focusAfter("data-editor-frontmatter-rename", newKey);
												return true;
											}}
										/>
									) : (
										<button
											aria-label={t("frontmatterRenameProperty", entry.key)}
											data-editor-frontmatter-label=""
											data-editor-frontmatter-rename={entry.key}
											onClick={() => {
												setAdding(false);
												setError(null);
												setEditing({ key: entry.key, mode: "rename" });
											}}
											title={t("frontmatterRenameProperty", entry.key)}
											type="button"
										>
											{entry.key}
										</button>
									)}
								</dt>
								<dd data-editor-frontmatter-value="">
									{isEditingValue ? (
										entry.kind === "tags" || entry.kind === "list" ? (
											<ListValueEditor
												entry={entry}
												onCancel={(refocus) => {
													setEditing(null);
													setError(null);
													if (refocus) focusAfter("data-editor-frontmatter-edit", entry.key);
												}}
												onCommit={(value, refocus) => {
													const edit = { type: "set", key: entry.key, value, kind: entry.kind } as const;
													if (!apply(edit, entry.key)) {
														return false;
													}
													setEditing(null);
													if (refocus) focusAfter("data-editor-frontmatter-edit", entry.key);
													return true;
												}}
											/>
										) : (
											<ScalarValueEditor
												entry={entry}
												onCancel={(refocus) => {
													setEditing(null);
													setError(null);
													if (refocus) focusAfter("data-editor-frontmatter-edit", entry.key);
												}}
												onCommit={(value, refocus) => {
													const edit = { type: "set", key: entry.key, value, kind: entry.kind } as const;
													if (!apply(edit, entry.key)) {
														return false;
													}
													setEditing(null);
													if (refocus) focusAfter("data-editor-frontmatter-edit", entry.key);
													return true;
												}}
											/>
										)
									) : entry.kind === "checkbox" ? (
										<input
											aria-label={entry.key}
											checked={scalar.toLowerCase() === "true"}
											className={styles.frontmatterCheckbox}
											data-editor-frontmatter-bool=""
											data-editor-frontmatter-edit={entry.key}
											onChange={(event) =>
												apply(
													{
														type: "set",
														key: entry.key,
														value: String(event.target.checked),
														kind: "checkbox",
													},
													entry.key,
												)
											}
											type="checkbox"
										/>
									) : (
										<button
											aria-label={editLabel}
											data-editor-frontmatter-edit={entry.key}
											data-editor-frontmatter-value-button=""
											onClick={() => {
												setAdding(false);
												setError(null);
												setEditing({ key: entry.key, mode: "value" });
											}}
											title={editLabel}
											type="button"
										>
											{entry.kind === "link" ? scalar : renderFrontmatterEntryValue(entry)}
										</button>
									)}
									<IconButton
										aria-label={t("frontmatterRemoveProperty", entry.key)}
										data-editor-frontmatter-remove={entry.key}
										density="compact"
										hierarchy="tertiary"
										onClick={() => {
											if (apply({ type: "remove", key: entry.key }, entry.key)) {
												setEditing(null);
												focusAfter("data-editor-frontmatter-add", "");
											}
										}}
										title={t("frontmatterRemoveProperty", entry.key)}
										type="button"
									>
										<span aria-hidden="true">×</span>
									</IconButton>
								</dd>
							</div>
						);
					})}
				</dl>
			) : null}
			{error ? (
				<p data-editor-frontmatter-error="" role="alert">
					{error}
				</p>
			) : null}
			{addForm}
		</section>
	);
}
