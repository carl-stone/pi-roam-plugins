import * as XLSX from "@e965/xlsx";
import { type OfficePackageEntries, readCanonicalPackage } from "./archive.ts";
import { OFFICE_MAX_READ_BYTES, type OFFICE_SHEET_EXTENSIONS } from "./contract.ts";

type SpreadsheetFormat = (typeof OFFICE_SHEET_EXTENSIONS)[number];
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function isLegacyOle2Container(bytes: Uint8Array): boolean {
	return OLE2_SIGNATURE.every((byte, i) => byte === bytes[i]);
}

export function readOfficeWorkbook(
	bytes: Uint8Array,
	format: SpreadsheetFormat,
): { readonly workbook: XLSX.WorkBook; readonly entries?: OfficePackageEntries } {
	const options = { type: "array", cellDates: true, cellNF: true, cellFormula: true } as const;
	if (format === "xls") {
		if (bytes.byteLength > OFFICE_MAX_READ_BYTES) throw new Error("Office document exceeds the 32 MiB limit.");
		// The complete signature selects SheetJS's compound-file path. Do not
		// give the autodetector non-OLE2 data from a file named .xls.
		if (!isLegacyOle2Container(bytes)) throw new Error("Expected a legacy OLE2 .xls workbook.");
		return { workbook: XLSX.read(bytes, options) };
	}
	const pkg = readCanonicalPackage(bytes);
	return { workbook: XLSX.read(pkg.bytes, options), entries: pkg.entries };
}
