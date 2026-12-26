import { strFromU8, strToU8 } from "fflate";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { type OfficePackageEntries, packVerifiedEntries, readPackage } from "./archive.ts";
import { OFFICE_MAX_READ_BYTES } from "./contract.ts";
import {
	checkedRange,
	GRID_MAX_CELLS,
	GRID_MAX_ROWS,
	gridLimit,
	LAST_SHEET_COLUMN,
	LAST_SHEET_ROW,
	rangeArea,
	WORKBOOK_MAX_SHEETS,
} from "./grid-limits.ts";

const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";
const SPREADSHEET_NS = new Set([
	"http://schemas.openxmlformats.org/spreadsheetml/2006/main",
	"http://purl.oclc.org/ooxml/spreadsheetml/main",
]);
const OFFICE_REL_TYPES = [
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships",
];
const WORKBOOK_PART = "xl/workbook.xml";
const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const XLSX_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const ODS_MIME = "application/vnd.oasis.opendocument.spreadsheet";
const OD = "urn:oasis:names:tc:opendocument:xmlns:";
const MANIFEST = `${OD}manifest:1.0`;
const OFFICE = `${OD}office:1.0`;
const TABLE = `${OD}table:1.0`;
const TEXT = `${OD}text:1.0`;
const MAX_XML_TAGS = 1_000_000;

function invalid(detail: string): never {
	throw new Error(`Invalid Office workbook: ${detail}.`);
}

function isTag(tag: SaxesTagNS | undefined, uri: string, local: string): boolean {
	return tag?.uri === uri && tag.local === local;
}

function required(entries: OfficePackageEntries, part: string): Uint8Array {
	const data = entries[part];
	if (!data?.byteLength) invalid(`missing ${part}`);
	return data;
}

function escapeXml(text: string): string {
	return text.replace(/[<>&"]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;"));
}

interface XmlBudget {
	tags: number;
	bytes: number;
}
type Inspect = (tag: SaxesTagNS, parents: readonly SaxesTagNS[]) => void;

/**
 * SheetJS uses permissive tag scanners. Hand them well-formed UTF-8 markup
 * with one quoting convention and escaped text, not comments, PIs or CDATA
 * that could be mistaken for workbook markup. The inspector sees that tree.
 */
function cleanXml(part: string, data: Uint8Array, budget: XmlBudget, inspect: Inspect): Uint8Array {
	const parser = new SaxesParser({ xmlns: true });
	const stack: SaxesTagNS[] = [];
	const chunks: string[] = [];
	let chars = 0;
	const append = (value: string) => {
		chars += value.length;
		if (chars > OFFICE_MAX_READ_BYTES) gridLimit("normalized workbook XML exceeds 32 MiB per part");
		chunks.push(value);
	};
	parser.on("error", () => invalid(`malformed XML in ${part}`));
	parser.on("doctype", () => invalid(`document type declarations are not supported in ${part}`));
	parser.on("opentag", (tag) => {
		if (++budget.tags > MAX_XML_TAGS || stack.length >= 128) gridLimit("workbook XML is too complex");
		inspect(tag, stack);
		let open = `<${tag.name}`;
		for (const attr of Object.values(tag.attributes)) open += ` ${attr.name}="${escapeXml(attr.value)}"`;
		append(open + (tag.isSelfClosing ? "/>" : ">"));
		stack.push(tag);
	});
	parser.on("closetag", (tag) => {
		stack.pop();
		if (!tag.isSelfClosing) append(`</${tag.name}>`);
	});
	parser.on("text", (text) => append(escapeXml(text)));
	parser.on("cdata", (text) => append(escapeXml(text)));
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		invalid(`expected UTF-8 in ${part}`);
	}
	parser.write(text).close();
	const xml = strToU8(chunks.join(""));
	budget.bytes += xml.byteLength;
	if (xml.byteLength > OFFICE_MAX_READ_BYTES || budget.bytes > 128 * 1024 * 1024)
		gridLimit("normalized workbook XML exceeds the package size limit");
	return xml;
}

/** Pinned SheetJS ignores attribute prefixes and adds lower-case keys. */
function parserAttr(tag: SaxesTagNS, local: string, uri = ""): string | undefined {
	let found: string | undefined;
	for (const attr of Object.values(tag.attributes)) {
		const key = (attr.prefix ? attr.local : attr.local.split("_")[0]!).toLowerCase();
		if (key !== local.toLowerCase()) continue;
		if (attr.local !== local || attr.uri !== uri || found !== undefined)
			invalid(`ambiguous ${local} attribute on ${tag.local}`);
		found = attr.value;
	}
	return found;
}

function checkZipNames(entries: OfficePackageEntries): void {
	const legacyKeys = new Set<string>();
	for (const name of Object.keys(entries)) {
		// SheetJS 0.20.3 reads filename bytes as single-byte characters, then
		// performs case-insensitive lookup. CFB's lookup also folds to upper case.
		const raw = strFromU8(strToU8(name), true).replace(/\/$/, "");
		const legacy = raw.toLowerCase();
		for (const key of [`l:${legacy}`, `u:${raw.toUpperCase()}`]) {
			if (legacyKeys.has(key)) invalid("ZIP part names are ambiguous for the workbook parser");
			legacyKeys.add(key);
		}
		if (legacy === "root entry" || legacy.startsWith("root entry/"))
			invalid("ZIP part names are ambiguous for the workbook parser");
		if (
			/^(?:objectdata\.xml|index\.xml(?:\.gz)?|index\/document\.iwa)$/.test(legacy) ||
			legacy.split("/").at(-1) === "index.zip"
		)
			invalid("unexpected alternate workbook format part");
	}
}

function checkedXlsx(entries: OfficePackageEntries, budget: XmlBudget): OfficePackageEntries {
	const output: Record<string, Uint8Array> = Object.create(null);
	if (Object.keys(entries).some((name) => /^(?:meta-inf\/manifest\.xml|xl\/workbook\.bin)$/i.test(name)))
		invalid("unexpected alternate workbook format part");
	let main = false;
	const ct: string[] = [`<Types xmlns="${CONTENT_TYPES}">`];
	const seen = new Set<string>();
	cleanXml("[Content_Types].xml", required(entries, "[Content_Types].xml"), budget, (tag, parents) => {
		if (parents.length === 0 && isTag(tag, CONTENT_TYPES, "Types")) return;
		if (parents.length !== 1 || tag.uri !== CONTENT_TYPES || (tag.local !== "Default" && tag.local !== "Override"))
			invalid("expected XLSX content types");
		const attr = tag.local === "Default" ? "Extension" : "PartName";
		const key = parserAttr(tag, attr);
		const type = parserAttr(tag, "ContentType");
		if (!key || !type || !/^[\w.+/-]+$/.test(type)) invalid("invalid XLSX content type mapping");
		const normalized = `${tag.local}:${key.toLowerCase()}`;
		if (seen.has(normalized)) invalid("duplicate XLSX content type mapping");
		seen.add(normalized);
		if (tag.local === "Override") {
			if (!key.startsWith("/")) invalid("expected absolute XLSX part name");
			if (
				key.toLowerCase() === "/xl/workbook.xml" ||
				/(?:\.|\/)(?:sheet|template|addin)\.(?:binary\.)?(?:macroEnabled\.)?main(?:\+xml)?$/i.test(type)
			) {
				if (key !== "/xl/workbook.xml" || type !== XLSX_MAIN || main)
					invalid("expected a standard XLSX workbook part");
				main = true;
			}
		}
		ct.push(`<${tag.local} ${attr}="${escapeXml(key)}" ContentType="${type}"/>`);
	});
	if (!main) invalid("missing the standard XLSX workbook content type");
	output["[Content_Types].xml"] = strToU8(`${ct.join("")}</Types>`);
	required(entries, "xl/workbook.xml");
	required(entries, "_rels/.rels");
	let workbookLinks = 0;
	const sheets = new Set<string>();
	const relationships = new Map<string, { type: string; target: string; mode: string | undefined }>();
	const partRoots = new Map<string, SaxesTagNS>();
	required(entries, WORKBOOK_RELS);
	let cells = 0;
	let hyperlinkCells = 0;
	for (const [part, data] of Object.entries(entries)) {
		// No binary or nested document parts are needed by the spreadsheet reader.
		if (part === "[Content_Types].xml" || !/\.(?:xml|rels)$/i.test(part)) continue;
		output[part] = cleanXml(part, data, budget, (tag, parents) => {
			if (parents.length === 0) {
				partRoots.set(part, tag);
				if (part === WORKBOOK_PART && (tag.local !== "workbook" || !SPREADSHEET_NS.has(tag.uri)))
					invalid("expected XLSX workbook XML");
			}
			if (part === WORKBOOK_RELS) {
				if (parents.length === 0 && isTag(tag, RELATIONSHIPS, "Relationships")) return;
				if (parents.length !== 1 || !isTag(tag, RELATIONSHIPS, "Relationship"))
					invalid("expected XLSX workbook relationships");
				const id = parserAttr(tag, "Id");
				const type = parserAttr(tag, "Type");
				const target = parserAttr(tag, "Target");
				const mode = parserAttr(tag, "TargetMode");
				if (!id || !type || !target || id in Object.prototype || relationships.has(id))
					invalid("ambiguous XLSX workbook relationships");
				relationships.set(id, { type, target, mode });
				return;
			}
			if (part === "_rels/.rels") {
				if (parents.length === 0 && !isTag(tag, RELATIONSHIPS, "Relationships"))
					invalid("expected XLSX package relationships");
				if (
					parents.length === 1 &&
					isTag(tag, RELATIONSHIPS, "Relationship") &&
					/^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)\/officeDocument$/.test(
						tag.attributes.Type?.value ?? "",
					)
				) {
					if (
						!/^\/?xl\/workbook\.xml$/.test(tag.attributes.Target?.value ?? "") ||
						tag.attributes.TargetMode?.value === "External"
					)
						invalid("expected a relationship to the XLSX workbook part");
					workbookLinks += 1;
				}
			}
			if (part === WORKBOOK_PART && tag.local === "sheet") {
				const idAttr = Object.values(tag.attributes).find(
					(attr) => attr.local === "id" && OFFICE_REL_TYPES.includes(attr.uri),
				);
				const id = idAttr && parserAttr(tag, "id", idAttr.uri);
				if (
					!id ||
					parents.length !== 2 ||
					parents.at(-1)?.local !== "sheets" ||
					!SPREADSHEET_NS.has(tag.uri) ||
					sheets.has(id)
				)
					invalid("missing or ambiguous XLSX sheet relationship");
				sheets.add(id);
				if (sheets.size > WORKBOOK_MAX_SHEETS) gridLimit("workbook exceeds 128 sheets");
			}
			if (tag.local === "c" && parents.at(-1)?.local === "row" && ++cells > GRID_MAX_CELLS)
				gridLimit("XLSX exceeds 250,000 worksheet cell records");
			if (tag.local === "pt" && parents.at(-1)?.local === "numCache") {
				const index = parserAttr(tag, "idx");
				if (index !== undefined && (!/^[0-9]+$/.test(index) || Number(index) >= GRID_MAX_ROWS))
					gridLimit("XLSX chart data index exceeds 100,000 rows");
			}

			if (tag.local === "hyperlink" || tag.local === "dimension" || tag.local === "mergeCell") {
				const ref = parserAttr(tag, "ref");
				if (!ref) return;
				const area = rangeArea(checkedRange(ref));
				if (tag.local === "hyperlink") {
					hyperlinkCells += area;
					if (hyperlinkCells > GRID_MAX_CELLS) gridLimit("XLSX hyperlink ranges exceed 250,000 cells in total");
				}
			}
		});
	}
	if (workbookLinks !== 1) invalid("missing or ambiguous relationship to the XLSX workbook part");
	const usedParts = new Set<string>();
	for (const id of sheets) {
		const rel = relationships.get(id);
		if (!rel || rel.mode === "External") invalid("expected an internal XLSX sheet part");
		const part = rel.target.replace(/^\/?(?:xl\/)?/, "xl/");
		const sheetKind = OFFICE_REL_TYPES.some((base) => rel.type === `${base}/worksheet`)
			? "worksheet"
			: OFFICE_REL_TYPES.some((base) => rel.type === `${base}/chartsheet`)
				? "chartsheet"
				: undefined;
		const tag = partRoots.get(part);
		if (
			!sheetKind ||
			!part.startsWith(`xl/${sheetKind}s/`) ||
			!/^xl\/[^/]+\/[A-Za-z0-9._%-]+\.xml$/.test(part) ||
			!tag ||
			!SPREADSHEET_NS.has(tag.uri) ||
			tag.local !== sheetKind ||
			usedParts.has(part)
		)
			invalid("expected a distinct XLSX worksheet or chart sheet part");
		usedParts.add(part);
		rel.target = `/${part}`;
	}
	// Use the same worksheet targets in the preflight and the downstream parser.
	const rels = [...relationships].map(
		([id, rel]) =>
			`<Relationship Id="${escapeXml(id)}" Type="${escapeXml(rel.type)}" Target="${escapeXml(rel.target)}"${rel.mode ? ` TargetMode="${escapeXml(rel.mode)}"` : ""}/>`,
	);
	output[WORKBOOK_RELS] = strToU8(`<Relationships xmlns="${RELATIONSHIPS}">${rels.join("")}</Relationships>`);
	return output;
}

function odsCount(raw: string | undefined, max: number, label: string, minimum = 1): number {
	if (raw === undefined) return 1;
	// ODF counts are integers; align with the raw decimal consumed by SheetJS.
	const value = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
	if (!Number.isSafeInteger(value) || value < minimum || value > max) gridLimit(`ODS ${label} is out of bounds`);
	return value;
}

function inspectOdsStyles(tag: SaxesTagNS): void {
	// SheetJS builds format strings by padding these lengths, even before cells are read.
	for (const name of ["min-integer-digits", "min-decimal-places", "decimal-places"]) {
		for (const attr of Object.values(tag.attributes)) {
			if ((attr.prefix ? attr.local : attr.local.split("_")[0]!).toLowerCase() === name)
				odsCount(attr.value, 1_024, "number format length", 0);
		}
	}
}

function checkedOds(entries: OfficePackageEntries, budget: XmlBudget): OfficePackageEntries {
	if (Object.keys(entries).some((name) => /^\[content_types\]\.xml$/i.test(name)))
		invalid("unexpected alternate workbook format part");
	const mime = required(entries, "mimetype");
	if (strFromU8(mime) !== ODS_MIME) invalid("expected the OpenDocument spreadsheet MIME type");
	let root = 0;
	let content = 0;
	const manifest = cleanXml(
		"META-INF/manifest.xml",
		required(entries, "META-INF/manifest.xml"),
		budget,
		(tag, parents) => {
			if (parents.length === 0 && !isTag(tag, MANIFEST, "manifest")) invalid("expected the ODS manifest");
			if (["encryption-data", "algorithm", "start-key-generation", "key-derivation"].includes(tag.local))
				invalid("encrypted ODS is not supported");
			if (parents.length === 1 && isTag(tag, MANIFEST, "file-entry")) {
				const path = parserAttr(tag, "full-path", MANIFEST);
				const media = parserAttr(tag, "media-type", MANIFEST);
				if (path === "/") {
					if (media !== ODS_MIME) invalid("expected the ODS spreadsheet manifest type");
					root += 1;
				}
				if (path === "content.xml") {
					if (media !== "text/xml" && media !== "application/xml")
						invalid("expected XML content in the ODS manifest");
					content += 1;
				}
			}
		},
	);
	if (root !== 1 || content !== 1) invalid("missing or ambiguous ODS manifest entries");

	let spreadsheets = 0;
	let sheets = 0;
	let rows = 0;
	let rowRepeat = 1;
	let columns = 0;
	let cells = 0;
	let cellTags = 0;
	let matrixRanges = 0;
	let spaces = 0;
	const normalized = cleanXml("content.xml", required(entries, "content.xml"), budget, (tag, parents) => {
		inspectOdsStyles(tag);
		const parent = parents.at(-1);
		const local = tag.local.split("_")[0]!; // SheetJS normalizes this suffix.
		if (parents.length === 0 && !isTag(tag, OFFICE, "document-content")) invalid("expected ODS content XML");
		if (isTag(tag, OFFICE, "spreadsheet") && parents.length === 2 && isTag(parent, OFFICE, "body")) spreadsheets += 1;
		if (local === "s" && tag.prefix === "text") {
			spaces += odsCount(parserAttr(tag, "c", TEXT), GRID_MAX_CELLS, "space count");
			if (spaces > GRID_MAX_CELLS) gridLimit("ODS whitespace expansion exceeds 250,000 characters");
		}
		if (["工作表", "行", "数据"].includes(local)) invalid("unexpected non-ODS table markup");
		if (local === "table") {
			if (!isTag(tag, TABLE, local) || !isTag(parent, OFFICE, "spreadsheet") || parents.length !== 3)
				invalid("expected a top-level ODS sheet");
			if (++sheets > WORKBOOK_MAX_SHEETS) gridLimit("workbook exceeds 128 sheets");
			rows = 0;
		}
		if (local === "table-row") {
			if (
				!isTag(tag, TABLE, local) ||
				!parents.some((ancestor) => isTag(ancestor, TABLE, "table")) ||
				parents.some((ancestor) => isTag(ancestor, TABLE, "table-row"))
			)
				invalid("unexpected ODS row");
			rowRepeat = odsCount(parserAttr(tag, "number-rows-repeated", TABLE), LAST_SHEET_ROW + 1, "row repeat");
			// The UOF row-index attribute would override the ODS row counter in SheetJS.
			if (Object.values(tag.attributes).some((attr) => attr.local.split("_")[0] === "行号"))
				invalid("unexpected non-ODS row index");
			rows += rowRepeat;
			if (rows > LAST_SHEET_ROW + 1) gridLimit("ODS row positions exceed the spreadsheet format limit");
			columns = 0;
		}
		if (local === "table-cell" || local === "covered-table-cell") {
			if (!isTag(tag, TABLE, local) || !isTag(parent, TABLE, "table-row")) invalid("unexpected ODS cell");
			const repeat = odsCount(
				parserAttr(tag, "number-columns-repeated", TABLE),
				LAST_SHEET_COLUMN + 1,
				"column repeat",
			);
			columns += repeat;
			if (columns > LAST_SHEET_COLUMN + 1) gridLimit("ODS column positions exceed the spreadsheet format limit");
			// Empty self-closing cells only advance the column; SheetJS can write a
			// single value for a self-closing string, or rowRepeat * repeat values for an open cell.
			if (local === "table-cell") cells += tag.isSelfClosing ? 1 : rowRepeat * repeat;
			if (cells > GRID_MAX_CELLS) gridLimit("ODS expands beyond 250,000 cell records");
			odsCount(parserAttr(tag, "number-rows-spanned", TABLE), LAST_SHEET_ROW + 1, "row span");
			odsCount(parserAttr(tag, "number-columns-spanned", TABLE), LAST_SHEET_COLUMN + 1, "column span");
			const matrixRows = parserAttr(tag, "number-matrix-rows-spanned", TABLE);
			const matrixCols = parserAttr(tag, "number-matrix-columns-spanned", TABLE);
			if (matrixRows !== undefined || matrixCols !== undefined) {
				odsCount(matrixRows, LAST_SHEET_ROW + 1, "matrix row span");
				odsCount(matrixCols, LAST_SHEET_COLUMN + 1, "matrix column span");
				matrixRanges += 1;
			}
			if (++cellTags * matrixRanges > 4_000_000) gridLimit("ODS matrix formula ranges are too complex");
		}
	});
	if (spreadsheets !== 1 || sheets === 0) invalid("missing the ODS spreadsheet body");
	const output: Record<string, Uint8Array> = {
		mimetype: mime,
		"META-INF/manifest.xml": manifest,
		"content.xml": normalized,
	};
	for (const part of ["styles.xml", "meta.xml"]) {
		const data = entries[part];
		if (data) {
			const rootTag = part === "styles.xml" ? "document-styles" : "document-meta";
			output[part] = cleanXml(part, data, budget, (tag, parents) => {
				if (parents.length === 0 && !isTag(tag, OFFICE, rootTag)) invalid(`expected ODS ${part}`);
				inspectOdsStyles(tag);
			});
		}
	}
	// Styles are optional in ODF but SheetJS asks for the part unconditionally.
	output["styles.xml"] ??= strToU8(`<office:document-styles xmlns:office="${OFFICE}"/>`);
	return output;
}

export function readSheetPackage(input: Uint8Array, format: "xlsx" | "ods") {
	const entries = readPackage(input);
	checkZipNames(entries);
	const budget = { tags: 0, bytes: 0 };
	const parts = format === "xlsx" ? checkedXlsx(entries, budget) : checkedOds(entries, budget);
	return { entries, bytes: packVerifiedEntries(parts) };
}
