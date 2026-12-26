// Server-side Proxmox VE HTTP client, sequential batch runner, overview builder, and 59-workflow executor.
// Executes exclusively on the Pi Roam server via `node:http` / `node:https` so API tokens never enter
// worker memory, browser bundles, transcripts, or process command-line arguments.

import { setTimeout as delay } from "node:timers/promises";
import { invalid, type JsonValue } from "@earendil-works/pi-roam/v1";
import { runOutboundBatch } from "../../shared/outbound-http/batch.server.ts";
import {
	assertPublicDraftHost,
	type DraftAddressPin,
	type DraftDnsLookup,
	DraftProbePolicyError,
	prepareDraftPin,
} from "../../shared/outbound-http/draft.server.ts";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import { type OutboundHttpRequest, sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import {
	extractProxmoxHostLabel,
	isProxmoxWorkflowName,
	messages,
	normalizeProxmoxApiPath,
	normalizeProxmoxBaseUrl,
	PROXMOX_WORKFLOW_CAPABILITIES,
	type ProxmoxApiMethod,
	type ProxmoxBodyMode,
	type ProxmoxClusterOverview,
	type ProxmoxClusterSummary,
	type ProxmoxConnectionTestResult,
	type ProxmoxGuestSummary,
	type ProxmoxHealthStatus,
	type ProxmoxNodeSummary,
	type ProxmoxRequestCall,
	type ProxmoxRequestOutcome,
	type ProxmoxShellFamily,
	type ProxmoxSingleResponse,
	type ProxmoxStorageSummary,
	type ProxmoxWorkflowCall,
	type ProxmoxWorkflowName,
	type ProxmoxWorkflowResult,
	type ProxmoxWorkflowTarget,
} from "./contract.ts";

export const DEFAULT_PROXMOX_POLL_MS = 1_500;
export const DEFAULT_PROXMOX_TIMEOUT_MS = 120_000;
export const DEFAULT_PROXMOX_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_PROXMOX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Aggregate cap on serialized response bodies retained by one raw-request batch. */
export const MAX_PROXMOX_BATCH_AGGREGATE_BYTES = 32 * 1024 * 1024;
/** Overall wall-clock deadline for one raw-request batch, including pauses and retries. */
export const MAX_PROXMOX_BATCH_DEADLINE_MS = 300_000;
/** Cap on any single retry wait, however large retry_delay_ms/backoff would make it. */
export const MAX_PROXMOX_RETRY_WAIT_MS = 30_000;
export const MAX_PROXMOX_QUERY_BYTES = 16 * 1024;
export const MAX_PROXMOX_BODY_BYTES = 1024 * 1024;

const RETRIABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

class ProxmoxRequestError extends Error {
	readonly retriable: boolean;
	readonly status: number | undefined;

	constructor(message: string, retriable: boolean, status?: number) {
		super(message);
		this.retriable = retriable;
		this.status = status;
	}
}

export interface ProxmoxAuthConfig {
	readonly baseUrl: string;
	readonly tokenId: string;
	readonly secret: string;
	readonly allowInsecureTls: boolean;
	readonly readOnly?: boolean;
	readonly allowDestructive?: boolean;
	/** Server authority check, invoked immediately before each outbound request. */
	readonly beforeRequest?: () => Promise<void>;
}

export interface ProxmoxLowLevelRequest extends OutboundHttpRequest {
	readonly method: ProxmoxApiMethod;
}

export interface ProxmoxLowLevelResponse {
	readonly status: number;
	readonly bodyText: string;
}

export type ProxmoxHttpTransport = (req: ProxmoxLowLevelRequest) => Promise<ProxmoxLowLevelResponse>;

export {
	DraftProbePolicyError,
	isPublicDraftAddress as isPublicProxmoxAddress,
} from "../../shared/outbound-http/draft.server.ts";

const DRAFT_POLICY_MESSAGE =
	"proxmox: testDraft only probes public hosts; save the cluster first and use Test connection for private, local, or single-label hosts";

/** Refuse a draft-probe target outside the public host policy. */
export function assertPublicProxmoxHost(baseUrl: string): void {
	assertPublicDraftHost(new URL(normalizeProxmoxBaseUrl(baseUrl)), DRAFT_POLICY_MESSAGE);
}

interface RequestOptions {
	readonly signal?: AbortSignal;
	readonly transport?: ProxmoxHttpTransport;
	readonly requirePublicAddress?: boolean;
	readonly draftPin?: DraftAddressPin;
	readonly resolveDraftDns?: DraftDnsLookup;
	readonly check?: () => void;
	readonly onDispatch?: () => void;
}

/** Bound a caller-supplied query/body object by serialized size (and reject unserializable nesting). */
export function assertProxmoxJsonBounds(value: unknown, label: string, maxBytes: number): void {
	if (value === undefined) return;
	let serialized: string | undefined;
	try {
		serialized = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		throw invalid("args", `proxmox: ${label} is not serializable JSON within bounded nesting`);
	}
	if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > maxBytes) {
		throw invalid("args", `proxmox: ${label} exceeds ${maxBytes} bytes serialized`);
	}
}

async function nodeHttpTransport(req: ProxmoxLowLevelRequest): Promise<ProxmoxLowLevelResponse> {
	const { status, bytes } = await sendNodeHttp(req, {
		accepts: (status) => status >= 200 && status < 300,
		maxBytes: MAX_PROXMOX_RESPONSE_BYTES,
		tooLarge: () => new ProxmoxRequestError(`Proxmox response exceeded ${MAX_PROXMOX_RESPONSE_BYTES} bytes.`, false),
		timedOut: () => new ProxmoxRequestError(`Proxmox request timed out after ${req.timeoutMs}ms.`, true),
	});
	return { status, bodyText: bytes.toString("utf8") };
}

let customTransport: ProxmoxHttpTransport | null = null;

export function setProxmoxTransportForTests(transport: ProxmoxHttpTransport | null): void {
	customTransport = transport;
}

function isScalar(value: unknown): value is string | number | boolean {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function appendSearchParam(search: URLSearchParams, key: string, value: unknown): void {
	if (value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const item of value) appendSearchParam(search, key, item);
		return;
	}
	if (isScalar(value)) {
		search.append(key, String(value));
		return;
	}
	search.append(key, JSON.stringify(value));
}

function toSearchParams(record: unknown): URLSearchParams {
	const search = new URLSearchParams();
	if (!record || typeof record !== "object" || Array.isArray(record)) return search;
	for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
		appendSearchParam(search, key, value);
	}
	return search;
}

function parseBodyText(text: string): JsonValue {
	const trimmed = text.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed) as JsonValue;
	} catch {
		return trimmed;
	}
}

function makeSecretRedactor(config: ProxmoxAuthConfig): (text: string) => string {
	const secret = config.secret.trim();
	if (!secret) return (text) => text;
	const variants = new Set<string>();
	for (const value of [`PVEAPIToken=${config.tokenId.trim()}=${secret}`, secret]) {
		variants.add(value);
		variants.add(encodeURIComponent(value));
		variants.add(new URLSearchParams([["", value]]).toString().slice(1));
		variants.add(JSON.stringify(value).slice(1, -1));
	}
	const ordered = [...variants].sort((a, b) => b.length - a.length);
	return (text) => ordered.reduce((out, variant) => out.replaceAll(variant, "[REDACTED]"), text);
}

function redactJson(value: JsonValue, redact: (text: string) => string): JsonValue {
	if (typeof value === "string") return redact(value);
	if (value === null || typeof value !== "object") return value;
	// The parsed response is private to the client. Scrub strings and keys before returning it.
	const stack: object[] = [value];
	while (stack.length > 0) {
		const record = stack.pop()! as Record<string, JsonValue>;
		for (const [key, child] of Object.entries(record)) {
			const nextKey = Array.isArray(record) ? key : redact(key);
			if (child !== null && typeof child === "object") stack.push(child);
			const nextChild = typeof child === "string" ? redact(child) : child;
			if (nextKey === key && nextChild === child) continue;
			if (nextKey !== key) delete record[key];
			Object.defineProperty(record, nextKey, {
				value: nextChild,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
	}
	return value;
}

function assertRawRequestAllowed(config: ProxmoxAuthConfig, method: ProxmoxApiMethod): void {
	if (method === "GET") return;
	if (config.readOnly !== false) {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}
	if (config.allowDestructive !== true) {
		throw invalid("args", "proxmox: raw non-GET requests require allowDestructive", {
			message: messages.message("rawMutationBlocked"),
		});
	}
}

export interface ProxmoxApiRequestInput {
	readonly method: ProxmoxApiMethod;
	readonly path: string;
	readonly query?: unknown;
	readonly body?: unknown;
	readonly bodyMode?: ProxmoxBodyMode;
	readonly timeoutMs?: number;
}

interface PreparedRequest {
	readonly path: string;
	readonly request: ProxmoxLowLevelRequest;
}

function prepareRequest(config: ProxmoxAuthConfig, request: ProxmoxApiRequestInput): PreparedRequest {
	assertProxmoxJsonBounds(request.query, "query", MAX_PROXMOX_QUERY_BYTES);
	assertProxmoxJsonBounds(request.body, "body", MAX_PROXMOX_BODY_BYTES);
	if (config.readOnly !== false && request.method !== "GET") {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}

	const baseUrl = new URL(normalizeProxmoxBaseUrl(config.baseUrl));
	const path = normalizeProxmoxApiPath(request.path);
	const url = new URL(`${baseUrl.href}${path}`);
	if (url.origin !== baseUrl.origin || !url.pathname.startsWith(`${baseUrl.pathname}/`)) {
		throw invalid("args", "Proxmox API path must stay under the configured /api2/json endpoint.");
	}
	const encodedQuery = toSearchParams(request.query).toString();
	if (Buffer.byteLength(encodedQuery) > MAX_PROXMOX_QUERY_BYTES) {
		throw invalid("args", `proxmox: encoded query exceeds ${MAX_PROXMOX_QUERY_BYTES} bytes`);
	}
	url.search = encodedQuery;
	const timeoutMs = Math.min(
		120_000,
		Math.max(250, Math.trunc(request.timeoutMs ?? DEFAULT_PROXMOX_REQUEST_TIMEOUT_MS)),
	);

	const headers: Record<string, string> = {
		Authorization: `PVEAPIToken=${config.tokenId.trim()}=${config.secret.trim()}`,
		Accept: "application/json",
	};

	let encodedBody: string | undefined;
	if (request.body !== undefined) {
		if (request.bodyMode === "json") {
			headers["Content-Type"] = "application/json";
			encodedBody = JSON.stringify(request.body);
		} else {
			headers["Content-Type"] = "application/x-www-form-urlencoded";
			encodedBody = toSearchParams(request.body).toString();
		}
	}

	if (encodedBody !== undefined && Buffer.byteLength(encodedBody) > MAX_PROXMOX_BODY_BYTES) {
		throw invalid("args", `proxmox: encoded body exceeds ${MAX_PROXMOX_BODY_BYTES} bytes`);
	}
	return {
		path: path,
		request: {
			method: request.method,
			url: url.href,
			headers,
			...(encodedBody !== undefined ? { body: encodedBody } : {}),
			allowInsecureTls: config.allowInsecureTls,
			timeoutMs,
		},
	};
}

async function dispatchRequest(
	config: ProxmoxAuthConfig,
	prepared: PreparedRequest,
	options?: RequestOptions,
): Promise<ProxmoxSingleResponse> {
	options?.check?.();
	options?.signal?.throwIfAborted();
	const { request } = prepared;
	const transport = options?.transport ?? customTransport ?? nodeHttpTransport;
	// Probes supply one pin shared by all reads. A standalone guarded call owns its own pin.
	const scope =
		options?.requirePublicAddress && !options.draftPin
			? outboundLifetime(options.signal, { ms: request.timeoutMs, message: "Draft probe deadline exceeded." })
			: undefined;
	const signal = scope?.signal ?? options?.signal;
	try {
		const draftPin =
			options?.draftPin ??
			(scope
				? await prepareDraftPin(new URL(request.url), DRAFT_POLICY_MESSAGE, signal, options?.resolveDraftDns)
				: undefined);
		scope?.check();
		if (config.beforeRequest) await untilAborted(signal, config.beforeRequest);
		options?.check?.();
		scope?.check();
		signal?.throwIfAborted();
		options?.onDispatch?.();
		const response = await sendPreparedRequest(config, prepared, transport, signal, draftPin);
		scope?.check();
		options?.check?.();
		signal?.throwIfAborted();
		return response;
	} finally {
		scope?.close();
	}
}

async function sendPreparedRequest(
	config: ProxmoxAuthConfig,
	{ request, path }: PreparedRequest,
	transport: ProxmoxHttpTransport,
	signal: AbortSignal | undefined,
	draftPin: DraftAddressPin | undefined,
): Promise<ProxmoxSingleResponse> {
	let rawRes: ProxmoxLowLevelResponse;
	try {
		rawRes = await untilAborted(signal, () => transport({ ...request, signal, draftPin }));
	} catch (err) {
		signal?.throwIfAborted();
		if (err instanceof ProxmoxRequestError) throw err;
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (
			typeof code === "string" &&
			/^(?:CERT_|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_VERIFY_LEAF_SIGNATURE$|UNABLE_TO_GET_ISSUER_CERT_LOCALLY$)/.test(
				code,
			)
		) {
			throw new ProxmoxRequestError("Proxmox TLS certificate verification failed.", false);
		}
		// Do not expose transport messages: proxies and HTTP parsers can include URL or header contents.
		throw new ProxmoxRequestError("Proxmox HTTP request failed before a response was received.", true);
	}

	signal?.throwIfAborted();
	// Never forward redirects or error bodies, which may echo the request or an upstream credential.
	if (rawRes.status < 200 || rawRes.status >= 300) {
		throw new ProxmoxRequestError(
			`Proxmox API ${request.method} failed with HTTP ${rawRes.status}.`,
			RETRIABLE_HTTP_STATUSES.has(rawRes.status),
			rawRes.status,
		);
	}

	const redact = makeSecretRedactor(config);
	return {
		status: rawRes.status,
		method: request.method,
		path: redact(path),
		body: redactJson(parseBodyText(rawRes.bodyText), redact),
	};
}

export async function requestProxmoxApi(
	config: ProxmoxAuthConfig,
	request: ProxmoxApiRequestInput,
	options?: RequestOptions,
): Promise<ProxmoxSingleResponse> {
	options?.signal?.throwIfAborted();
	return dispatchRequest(config, prepareRequest(config, request), options);
}

export async function executeProxmoxRequestCall(
	config: ProxmoxAuthConfig,
	call: ProxmoxRequestCall,
	options?: RequestOptions,
): Promise<ProxmoxRequestOutcome> {
	options?.signal?.throwIfAborted();
	const batchItems = call.requests ?? [];
	if (batchItems.length > 0) {
		if (batchItems.length > 50) throw invalid("args", "Proxmox batches are limited to 50 requests.");
		const redact = makeSecretRedactor(config);
		// Prepare and check the whole batch before the first dispatch, regardless of fail_fast.
		const items = batchItems.map((item) => {
			const method = item.method ?? "GET";
			assertRawRequestAllowed(config, method);
			const prepared = prepareRequest(config, {
				method,
				path: item.path,
				query: item.query,
				body: item.body,
				bodyMode: item.body_mode,
				timeoutMs: call.timeout_ms,
			});
			return {
				prepared,
				method,
				path: redact(prepared.path),
				label: item.label?.trim() ? redact(item.label.trim()) : null,
			};
		});
		return runOutboundBatch(items, {
			service: "Proxmox",
			signal: options?.signal,
			limits: {
				deadlineMs: MAX_PROXMOX_BATCH_DEADLINE_MS,
				aggregateBytes: MAX_PROXMOX_BATCH_AGGREGATE_BYTES,
				maxWaitMs: MAX_PROXMOX_RETRY_WAIT_MS,
			},
			pauseMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.pause_ms ?? 0))),
			throttleMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.throttle_ms ?? 250))),
			retries: Math.max(0, Math.min(5, Math.trunc(call.retries ?? 2))),
			retryDelayMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.retry_delay_ms ?? 1_000))),
			backoffFactor: Math.min(10, Math.max(1, call.retry_backoff_factor ?? 2)),
			failFast: call.fail_fast !== false,
			dispatch: (item, attempt) => dispatchRequest(config, item.prepared, { ...options, ...attempt }),
			describeError: (error) => (error instanceof ProxmoxRequestError ? error : undefined),
		});
	}

	if (!call.path?.trim()) {
		throw invalid("args", "Provide `path` for a single Proxmox API request or `requests` for a batch.");
	}
	const method = call.method ?? "GET";
	assertRawRequestAllowed(config, method);
	const response = await requestProxmoxApi(
		config,
		{
			method,
			path: call.path,
			query: call.query,
			body: call.body,
			bodyMode: call.body_mode,
			timeoutMs: call.timeout_ms,
		},
		options,
	);
	return { mode: "single", ok: true, response };
}

// ── Payload helpers ──────────────────────────────────────────────────────────

function asObjectRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Proxmox API returned an invalid JSON payload for ${label}.`);
	}
	return value as Record<string, unknown>;
}

function unwrapProxmoxData(payload: unknown, label: string): unknown {
	const rec = asObjectRecord(payload, label);
	if (rec.errors || rec.error) {
		throw new Error(`Proxmox API returned an error payload for ${label}.`);
	}
	return rec.data ?? null;
}

function asFiniteNumber(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asNonNegativeInt(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

function cleanFormRecord(record: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
}

function decodeBase64IfValid(value: unknown): string {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text) return "";
	const compact = text.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/=]+$/.test(compact) || compact.length % 4 !== 0) {
		return text;
	}
	try {
		const decoded = Buffer.from(compact, "base64").toString("utf8");
		const reencoded = Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/g, "");
		return reencoded === compact.replace(/=+$/g, "") ? decoded : text;
	} catch {
		return text;
	}
}

function buildGuestShellCommand(shellFamily: ProxmoxShellFamily, command: string, args: readonly string[]): string[] {
	if (shellFamily === "direct") {
		return [command, ...args];
	}
	if (shellFamily === "powershell") {
		const psQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
		return ["powershell", "-NoProfile", "-Command", `& ${[command, ...args].map(psQuote).join(" ")}`];
	}
	const shQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
	return ["sh", "-lc", `exec ${[command, ...args].map(shQuote).join(" ")}`];
}

function validateDiskOrSlot(raw: string | undefined, field: string, workflow: ProxmoxWorkflowName): string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed) {
		throw invalid("args", `Workflow ${workflow} requires ${field}.`);
	}
	if (
		!/^(ide[0-3]|sata[0-5]|scsi([0-9]|[12][0-9]|30)|virtio([0-9]|1[0-5])|efidisk0|tpmstate0|rootfs|mp[0-9]+)$/i.test(
			trimmed,
		)
	) {
		throw invalid("args", `Workflow ${workflow} received an unsupported ${field} identifier.`);
	}
	return trimmed;
}

// ── Live cluster overview & connection probing ───────────────────────────────

function summarizeClusterPayload(args: {
	checkedAt: number;
	versionData: Record<string, unknown>;
	statusRows: Record<string, unknown>[];
	resourceRows: Record<string, unknown>[];
}): {
	health: ProxmoxHealthStatus;
	nodes: ProxmoxNodeSummary[];
	guests: ProxmoxGuestSummary[];
	storages: ProxmoxStorageSummary[];
} {
	const pveVersion = typeof args.versionData.version === "string" ? args.versionData.version : null;
	const release = typeof args.versionData.release === "string" ? args.versionData.release : null;

	const clusterEntry = args.statusRows.find((r) => r.type === "cluster");
	const clusterName = clusterEntry && typeof clusterEntry.name === "string" ? clusterEntry.name : null;
	const quorum =
		clusterEntry &&
		(clusterEntry.quorate === 1 || clusterEntry.quorate === 0 || typeof clusterEntry.quorate === "boolean")
			? Boolean(clusterEntry.quorate)
			: null;

	const nodes: ProxmoxNodeSummary[] = [];
	const guests: ProxmoxGuestSummary[] = [];
	const storages: ProxmoxStorageSummary[] = [];

	for (const row of args.resourceRows) {
		const rowType = typeof row.type === "string" ? row.type : "";
		if (rowType === "node") {
			const nodeName = typeof row.node === "string" ? row.node : "";
			if (!nodeName) continue;
			nodes.push({
				node: nodeName,
				status: typeof row.status === "string" ? row.status : "unknown",
				cpuRatio: asFiniteNumber(row.cpu),
				maxCpu: asNonNegativeInt(row.maxcpu),
				memBytes: asFiniteNumber(row.mem),
				maxMemBytes: asFiniteNumber(row.maxmem),
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
				uptimeSeconds: asNonNegativeInt(row.uptime),
			});
		} else if (rowType === "qemu" || rowType === "lxc") {
			const vmid = asNonNegativeInt(row.vmid);
			const nodeName = typeof row.node === "string" ? row.node : "";
			if (!vmid || vmid < 1 || !nodeName) continue;
			guests.push({
				vmid,
				type: rowType,
				name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : `${rowType}-${vmid}`,
				node: nodeName,
				status: typeof row.status === "string" ? row.status : "unknown",
				template: row.template === 1 || row.template === true,
				tags: typeof row.tags === "string" && row.tags.trim() ? row.tags.trim() : null,
				cpuRatio: asFiniteNumber(row.cpu),
				maxCpu: asNonNegativeInt(row.maxcpu),
				memBytes: asFiniteNumber(row.mem),
				maxMemBytes: asFiniteNumber(row.maxmem),
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
				uptimeSeconds: asNonNegativeInt(row.uptime),
			});
		} else if (rowType === "storage") {
			const storageName = typeof row.storage === "string" ? row.storage : "";
			if (!storageName) continue;
			const nodeName = typeof row.node === "string" && row.node.trim() ? row.node.trim() : null;
			storages.push({
				id: typeof row.id === "string" ? row.id : `${nodeName ?? "cluster"}/${storageName}`,
				storage: storageName,
				node: nodeName,
				plugintype: typeof row.plugintype === "string" ? row.plugintype : null,
				status: typeof row.status === "string" ? row.status : "unknown",
				shared: row.shared === 1 || row.shared === true,
				content: typeof row.content === "string" ? row.content : null,
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
			});
		}
	}

	// Fallback if `/cluster/resources` was restricted by token ACLs while `/cluster/status` listed nodes.
	if (nodes.length === 0) {
		for (const row of args.statusRows) {
			if (row.type === "node" && typeof row.name === "string") {
				nodes.push({
					node: row.name,
					status: row.online === 1 || row.online === true ? "online" : "offline",
					cpuRatio: null,
					maxCpu: null,
					memBytes: null,
					maxMemBytes: null,
					diskBytes: null,
					maxDiskBytes: null,
					uptimeSeconds: null,
				});
			}
		}
	}

	nodes.sort((a, b) => a.node.localeCompare(b.node));
	guests.sort((a, b) => a.vmid - b.vmid);
	storages.sort((a, b) => a.storage.localeCompare(b.storage) || (a.node ?? "").localeCompare(b.node ?? ""));

	const vms = guests.filter((g) => g.type === "qemu");
	const lxcs = guests.filter((g) => g.type === "lxc");

	const health: ProxmoxHealthStatus = {
		state: "connected",
		checkedAt: args.checkedAt,
		pveVersion,
		release,
		clusterName,
		quorum,
		nodeCount: nodes.length,
		onlineNodeCount: nodes.filter((n) => n.status === "online").length,
		vmCount: vms.length,
		runningVmCount: vms.filter((g) => g.status === "running").length,
		lxcCount: lxcs.length,
		runningLxcCount: lxcs.filter((g) => g.status === "running").length,
		storageCount: storages.length,
		lastError: null,
	};

	return { health, nodes, guests, storages };
}

export async function probeProxmoxConnection(
	config: ProxmoxAuthConfig,
	options?: RequestOptions,
): Promise<{ readonly result: ProxmoxConnectionTestResult; readonly health: ProxmoxHealthStatus }> {
	const startedAt = Date.now();
	const scope = outboundLifetime(
		options?.signal,
		options?.requirePublicAddress ? { ms: 30_000, message: "Draft probe deadline exceeded." } : undefined,
	);
	try {
		const draftPin = options?.requirePublicAddress
			? await prepareDraftPin(
					new URL(normalizeProxmoxBaseUrl(config.baseUrl)),
					DRAFT_POLICY_MESSAGE,
					scope.signal,
					options.resolveDraftDns,
				)
			: undefined;
		const requestOptions = { ...options, signal: scope.signal, draftPin, check: scope.check };
		const optionalRead = () => {
			scope.check();
			return null;
		};
		const readAuth: ProxmoxAuthConfig = { ...config, readOnly: true };
		const versionRes = await requestProxmoxApi(readAuth, { method: "GET", path: "/version" }, requestOptions);
		const versionData = asObjectRecord(unwrapProxmoxData(versionRes.body, "/version") ?? {}, "/version");

		const [statusRes, resourcesRes] = await Promise.all([
			requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/status" }, requestOptions).catch(optionalRead),
			requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/resources" }, requestOptions).catch(optionalRead),
		]);

		scope.check();
		const statusData = statusRes ? unwrapProxmoxData(statusRes.body, "/cluster/status") : [];
		const resourcesData = resourcesRes ? unwrapProxmoxData(resourcesRes.body, "/cluster/resources") : [];

		const checkedAt = Date.now();
		const { health, guests } = summarizeClusterPayload({
			checkedAt,
			versionData,
			statusRows: Array.isArray(statusData) ? (statusData as Record<string, unknown>[]) : [],
			resourceRows: Array.isArray(resourcesData) ? (resourcesData as Record<string, unknown>[]) : [],
		});

		scope.check();
		return {
			health,
			result: {
				ok: true,
				checkedAt,
				latencyMs: Math.max(0, checkedAt - startedAt),
				pveVersion: health.pveVersion,
				release: health.release,
				clusterName: health.clusterName,
				quorum: health.quorum,
				nodeCount: health.nodeCount,
				guestCount: guests.length,
				error: null,
			},
		};
	} catch (err) {
		options?.signal?.throwIfAborted();
		if (err instanceof DraftProbePolicyError) throw err;
		const checkedAt = Date.now();
		const errorText = makeSecretRedactor(config)(err instanceof Error ? err.message : String(err));
		return {
			health: {
				state: "error",
				checkedAt,
				pveVersion: null,
				release: null,
				clusterName: null,
				quorum: null,
				nodeCount: 0,
				onlineNodeCount: 0,
				vmCount: 0,
				runningVmCount: 0,
				lxcCount: 0,
				runningLxcCount: 0,
				storageCount: 0,
				lastError: errorText,
			},
			result: {
				ok: false,
				checkedAt,
				latencyMs: Math.max(0, checkedAt - startedAt),
				pveVersion: null,
				release: null,
				clusterName: null,
				quorum: null,
				nodeCount: 0,
				guestCount: 0,
				error: errorText,
			},
		};
	} finally {
		scope.close();
	}
}

export async function fetchProxmoxClusterOverview(
	config: ProxmoxAuthConfig,
	baseSummary: Omit<ProxmoxClusterSummary, "status">,
	options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	},
): Promise<{ readonly overview: ProxmoxClusterOverview; readonly health: ProxmoxHealthStatus }> {
	const readAuth: ProxmoxAuthConfig = { ...config, readOnly: true };
	const [versionRes, statusRes, resourcesRes] = await Promise.all([
		requestProxmoxApi(readAuth, { method: "GET", path: "/version" }, options),
		requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/status" }, options).catch(() => null),
		requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/resources" }, options),
	]);

	const versionData = asObjectRecord(unwrapProxmoxData(versionRes.body, "/version") ?? {}, "/version");
	const statusData = statusRes ? unwrapProxmoxData(statusRes.body, "/cluster/status") : [];
	const resourcesData = unwrapProxmoxData(resourcesRes.body, "/cluster/resources");
	const checkedAt = Date.now();
	const { health, nodes, guests, storages } = summarizeClusterPayload({
		checkedAt,
		versionData,
		statusRows: Array.isArray(statusData) ? (statusData as Record<string, unknown>[]) : [],
		resourceRows: Array.isArray(resourcesData) ? (resourcesData as Record<string, unknown>[]) : [],
	});

	return {
		health,
		overview: {
			summary: {
				...baseSummary,
				baseUrlHost: extractProxmoxHostLabel(config.baseUrl),
				status: health,
			},
			nodes,
			guests,
			storages,
		},
	};
}

// ── Curated Proxmox client & 59-workflow executor ────────────────────────────

export class ProxmoxClient {
	readonly #config: ProxmoxAuthConfig;
	readonly #options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	};

	constructor(
		config: ProxmoxAuthConfig,
		options?: {
			readonly signal?: AbortSignal;
			readonly transport?: ProxmoxHttpTransport;
			readonly requirePublicAddress?: boolean;
		},
	) {
		this.#config = config;
		this.#options = options;
	}

	async request(input: ProxmoxApiRequestInput): Promise<ProxmoxSingleResponse> {
		return requestProxmoxApi(this.#config, input, this.#options);
	}

	async getArray(path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
		const res = await this.request({ method: "GET", path, ...(query ? { query } : {}) });
		const data = unwrapProxmoxData(res.body, res.path);
		return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
	}

	async getObject(path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>> {
		const res = await this.request({ method: "GET", path, ...(query ? { query } : {}) });
		const data = unwrapProxmoxData(res.body, res.path);
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
	}

	async submitTask(
		method: ProxmoxApiMethod,
		path: string,
		options?: { query?: Record<string, unknown>; body?: Record<string, unknown>; bodyMode?: ProxmoxBodyMode },
	): Promise<string | null> {
		const res = await this.request({
			method,
			path,
			...(options?.query ? { query: options.query } : {}),
			...(options?.body ? { body: options.body } : {}),
			...(options?.bodyMode ? { bodyMode: options.bodyMode } : {}),
		});
		const data = unwrapProxmoxData(res.body, res.path);
		return typeof data === "string" && data.trim() ? data.trim() : null;
	}

	async waitForTask(
		node: string,
		upid: string,
		timeoutMs: number,
		pollMs: number,
		options?: { readonly expectSuccess?: boolean },
	): Promise<{ status: string | null; exitstatus: string | null }> {
		const started = Date.now();
		while (Date.now() - started < timeoutMs) {
			this.#options?.signal?.throwIfAborted();
			const data = await this.getObject(
				`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`,
			);
			const status = typeof data.status === "string" ? data.status : null;
			const exitstatus = typeof data.exitstatus === "string" ? data.exitstatus : null;
			if (status === "stopped") {
				// A stopped task is not a successful one: every mutating caller
				// must fail on a non-OK exit status instead of reporting
				// "completed". WARNINGS (e.g. vzdump) is success with warnings.
				// Only task.wait, a read-only inspection, opts out.
				if (options?.expectSuccess !== false && exitstatus !== "OK" && !/^WARNINGS\b/.test(exitstatus ?? "")) {
					throw new Error(`Proxmox task failed (${exitstatus ?? "no exit status reported"}).`);
				}
				return { status, exitstatus };
			}
			await delay(pollMs, undefined, { signal: this.#options?.signal });
		}
		throw new Error(`Timed out waiting for the Proxmox task after ${timeoutMs}ms.`);
	}

	async resolveGuestNode(kind: "qemu" | "lxc", vmid: number, explicitNode?: string): Promise<string> {
		if (explicitNode?.trim()) return explicitNode.trim();
		const resources = await this.getArray("/cluster/resources", { type: "vm" });
		const match = resources.find((r) => Number(r.vmid) === vmid && r.type === kind);
		if (!match || typeof match.node !== "string" || !match.node.trim()) {
			throw new Error(`Could not resolve Proxmox node for ${kind.toUpperCase()} ${vmid}.`);
		}
		return match.node.trim();
	}

	async getGuestStatus(kind: "qemu" | "lxc", node: string, vmid: number) {
		const data = await this.getObject(`/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/current`);
		const machine =
			typeof data["running-machine"] === "string"
				? data["running-machine"]
				: typeof data.machine === "string"
					? data.machine
					: null;
		return {
			name: typeof data.name === "string" ? data.name : null,
			vmid,
			node,
			status: typeof data.status === "string" ? data.status : null,
			qmpstatus: kind === "qemu" && typeof data.qmpstatus === "string" ? data.qmpstatus : null,
			uptime: asNonNegativeInt(data.uptime),
			agent: kind === "qemu" ? asNonNegativeInt(data.agent) : null,
			machine: kind === "qemu" ? machine : null,
			tags: typeof data.tags === "string" && data.tags.trim() ? data.tags.trim() : null,
			template: data.template === 1 || data.template === true,
		};
	}

	async waitForGuestState(
		kind: "qemu" | "lxc",
		node: string,
		vmid: number,
		target: ProxmoxWorkflowTarget,
		timeoutMs: number,
		pollMs: number,
	) {
		const started = Date.now();
		while (Date.now() - started < timeoutMs) {
			this.#options?.signal?.throwIfAborted();
			const status = await this.getGuestStatus(kind, node, vmid);
			const statusOk = !target.status || status.status === target.status;
			const qmpOk = kind !== "qemu" || !target.qmpstatus || status.qmpstatus === target.qmpstatus;
			if (statusOk && qmpOk) return status;
			await delay(pollMs, undefined, { signal: this.#options?.signal });
		}
		throw new Error(`Timed out waiting for ${kind.toUpperCase()} ${vmid} to reach the requested state.`);
	}

	async startGuest(kind: "qemu" | "lxc", node: string, vmid: number, timeoutMs: number, pollMs: number) {
		const current = await this.getGuestStatus(kind, node, vmid);
		if (current.status === "running" && (kind !== "qemu" || current.qmpstatus === "running")) {
			return current;
		}
		const upid = await this.submitTask("POST", `/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/start`);
		if (upid) await this.waitForTask(node, upid, timeoutMs, pollMs);
		return this.waitForGuestState(
			kind,
			node,
			vmid,
			kind === "qemu" ? { status: "running", qmpstatus: "running" } : { status: "running" },
			timeoutMs,
			pollMs,
		);
	}

	async stopGuest(
		kind: "qemu" | "lxc",
		node: string,
		vmid: number,
		options: { force?: boolean; timeoutMs: number; pollMs: number },
	) {
		const current = await this.getGuestStatus(kind, node, vmid);
		if (current.status === "stopped") return current;

		if (!options.force) {
			const shutdownUpid = await this.submitTask(
				"POST",
				`/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/shutdown`,
				kind === "qemu" ? { query: { timeout: 60 } } : undefined,
			);
			try {
				if (shutdownUpid) await this.waitForTask(node, shutdownUpid, options.timeoutMs, options.pollMs);
				return await this.waitForGuestState(
					kind,
					node,
					vmid,
					{ status: "stopped" },
					options.timeoutMs,
					options.pollMs,
				);
			} catch (err) {
				this.#options?.signal?.throwIfAborted();
				// A curated restart can run without destructive opt-in, but its hard-stop fallback cannot.
				if (kind === "lxc" || this.#config.allowDestructive !== true) {
					throw new Error(
						`Graceful shutdown task failed for ${kind.toUpperCase()} ${vmid}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}

		const stopUpid = await this.submitTask("POST", `/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/stop`);
		if (stopUpid) await this.waitForTask(node, stopUpid, options.timeoutMs, options.pollMs);
		return this.waitForGuestState(kind, node, vmid, { status: "stopped" }, options.timeoutMs, options.pollMs);
	}

	async readRrdMetrics(
		scope: "node" | "vm" | "storage",
		path: string,
		queryInput: { timeframe?: string; cf?: string; metric?: string; metrics?: readonly string[] },
	) {
		const timeframe = queryInput.timeframe?.trim() || "hour";
		const cf = (queryInput.cf?.trim() || "AVERAGE").toUpperCase();
		const selected = new Set<string>();
		if (queryInput.metric?.trim()) selected.add(queryInput.metric.trim());
		for (const m of queryInput.metrics ?? []) {
			if (m.trim()) selected.add(m.trim());
		}

		const rows = await this.getArray(path, { timeframe, cf });
		const discovered = new Set<string>(selected);
		const points = rows.map((row) => {
			const point: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(row)) {
				if (key === "time") {
					point[key] = value;
					continue;
				}
				if (selected.size === 0 || selected.has(key)) {
					point[key] = value;
					discovered.add(key);
				}
			}
			return point;
		});

		return {
			source: "rrddata" as const,
			scope,
			timeframe,
			cf,
			metrics: [...discovered],
			points,
		};
	}
}

function requireVmid(vmid: number | undefined, workflow: ProxmoxWorkflowName): number {
	if (typeof vmid !== "number" || !Number.isFinite(vmid) || vmid < 1) {
		throw invalid("args", `Workflow ${workflow} requires a positive integer \`vmid\`.`);
	}
	return Math.trunc(vmid);
}

// ── Create-workflow config allowlists ────────────────────────────────────────
// `config` is caller-supplied form parameters. Without an allowlist it could
// override identity fields (vmid/name), smuggle restore-overwrite keys
// (archive+force) past the destructive backup.restore gate, or attach host
// resources (bind mounts, device passthrough, hookscripts, raw qemu args)
// under a merely-mutating workflow. Keys are therefore allowlisted per
// workflow, identity fields are applied after config so they win, and
// host-passthrough / backend-location keys require allowDestructive.

const STORAGE_CONFIG_ALLOWED = new Set([
	"bwlimit",
	"content",
	"disable",
	"format",
	"maxfiles",
	"nodes",
	"prune-backups",
	"shared",
]);
const STORAGE_CONFIG_DESTRUCTIVE = new Set([
	"authsupported",
	"base",
	"blocksize",
	"comstar_hg",
	"comstar_tg",
	"create-base-path",
	"create-subdirs",
	"datastore",
	"domain",
	"encryption-key",
	"export",
	"fingerprint",
	"is_mountpoint",
	"istgt",
	"keyring",
	"krbd",
	"lio_tgt",
	"master-pw",
	"mkdir",
	"monhost",
	"namespace",
	"options",
	"password",
	"path",
	"pool",
	"port",
	"preallocation",
	"saferemove",
	"server",
	"smbversion",
	"sparse",
	"subdir",
	"thinpool",
	"token",
	"username",
	"vgname",
	"zfs-base-path",
]);
const VM_CONFIG_ALLOWED = new Set([
	"acpi",
	"agent",
	"arch",
	"balloon",
	"bios",
	"boot",
	"bootdisk",
	"ciupgrade",
	"ciuser",
	"cores",
	"cpu",
	"cpulimit",
	"cpuunits",
	"description",
	"efidisk0",
	"freeze",
	"hotplug",
	"keyboard",
	"kvm",
	"localtime",
	"machine",
	"memory",
	"migrate_downtime",
	"migrate_speed",
	"name",
	"nameserver",
	"numa",
	"onboot",
	"ostype",
	"pool",
	"protection",
	"reboot",
	"rng0",
	"scsihw",
	"searchdomain",
	"shares",
	"smbios1",
	"sockets",
	"spice_enhancements",
	"sshkeys",
	"startdate",
	"startup",
	"tablet",
	"tags",
	"tdf",
	"tpmstate0",
	"vcpus",
	"vga",
	"vmgenid",
	"watchdog",
]);
const VM_CONFIG_DESTRUCTIVE = new Set([
	"args",
	"audio0",
	"cicustom",
	"cipassword",
	"hookscript",
	"hugepages",
	"ivshmem",
	"template",
]);
const LXC_CONFIG_ALLOWED = new Set([
	"arch",
	"cmode",
	"console",
	"cores",
	"cpulimit",
	"cpuunits",
	"description",
	"env",
	"hostname",
	"memory",
	"nameserver",
	"onboot",
	"ostype",
	"pool",
	"protection",
	"rootfs",
	"searchdomain",
	"startup",
	"swap",
	"tags",
	"timezone",
	"tty",
	"unprivileged",
]);
const LXC_CONFIG_DESTRUCTIVE = new Set(["entrypoint", "features", "hookscript"]);
const CONFIG_FORBIDDEN: Readonly<Record<string, ReadonlySet<string>>> = {
	"storage.create": new Set(["storage", "type"]),
	"vm.create": new Set([
		"archive",
		"delete",
		"force",
		"live-restore",
		"lock",
		"node",
		"revert",
		"skiplock",
		"storage",
		"unique",
		"vmid",
	]),
	"lxc.create": new Set([
		"archive",
		"delete",
		"force",
		"node",
		"password",
		"restore",
		"skiplock",
		"ssh-public-keys",
		"storage",
		"unique",
		"vmid",
	]),
};

function configKeyTier(
	workflow: "storage.create" | "vm.create" | "lxc.create",
	key: string,
	value: string | number,
): "allowed" | "destructive" | "forbidden" | "unknown" {
	if (CONFIG_FORBIDDEN[workflow]!.has(key)) return "forbidden";
	const text = typeof value === "string" ? value : "";
	if (workflow === "storage.create") {
		if (STORAGE_CONFIG_ALLOWED.has(key)) return "allowed";
		if (STORAGE_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
		return "unknown";
	}
	if (workflow === "vm.create") {
		if (/^(?:hostpci|usb|serial|parallel)\d+$/.test(key)) return "destructive";
		if (/^(?:ide|sata|scsi|virtio)\d+$/.test(key) || key === "efidisk0" || key === "tpmstate0") {
			// Absolute host paths are device/file passthrough, not storage volumes.
			return /(^|=)\//.test(text) ? "destructive" : "allowed";
		}
		if (/^net\d+$/.test(key) || /^ipconfig\d+$/.test(key) || /^numa\d+$/.test(key)) return "allowed";
		if (key === "cpu" && /(^|,)cputype=host\b/.test(text)) return "destructive";
		if (VM_CONFIG_ALLOWED.has(key)) return "allowed";
		if (VM_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
		return "unknown";
	}
	if (/^mp\d+$/.test(key) || /^dev\d+$/.test(key) || key.startsWith("lxc.")) return "destructive";
	if (/^net\d+$/.test(key)) return "allowed";
	if (key === "unprivileged" && (value === 0 || text === "0")) return "destructive";
	if (key === "rootfs" && (text.startsWith("/") || text.includes(",mp=") || text.includes("bind"))) {
		return "destructive";
	}
	if (LXC_CONFIG_ALLOWED.has(key)) return "allowed";
	if (LXC_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
	return "unknown";
}

export function sanitizeProxmoxCreateConfig(
	workflow: "storage.create" | "vm.create" | "lxc.create",
	config: Readonly<Record<string, unknown>> | undefined,
	allowDestructive: boolean,
): Record<string, string | number> {
	if (!config) return {};
	const entries = Object.entries(config);
	if (entries.length > 64) {
		throw invalid("args", `Workflow ${workflow} config is limited to 64 keys.`);
	}
	const out: Record<string, string | number> = {};
	for (const [rawKey, rawValue] of entries) {
		const key = rawKey.trim().toLowerCase();
		if (!/^[a-z][a-z0-9_.-]*$/.test(key) || key !== rawKey) {
			throw invalid("args", `Workflow ${workflow} config key '${rawKey}' is not a plain Proxmox parameter name.`);
		}
		let value: string | number;
		if (typeof rawValue === "boolean") value = rawValue ? 1 : 0;
		else if (typeof rawValue === "number" && Number.isFinite(rawValue)) value = rawValue;
		else if (typeof rawValue === "string" && rawValue.length <= 8192) value = rawValue;
		else {
			throw invalid(
				"args",
				`Workflow ${workflow} config '${key}' must be a scalar string (<=8192 chars), number, or boolean.`,
			);
		}
		const tier = configKeyTier(workflow, key, value);
		if (tier === "forbidden") {
			throw invalid(
				"args",
				`Workflow ${workflow} config must not set '${key}'; identity fields win and restores go through backup.restore.`,
			);
		}
		if (tier === "unknown") {
			throw invalid("args", `Workflow ${workflow} config key '${key}' is not allowlisted.`);
		}
		if (tier === "destructive" && !allowDestructive) {
			throw invalid("args", `proxmox: config key '${key}' requires allowDestructive`, {
				message: messages.message("destructiveBlocked"),
			});
		}
		out[key] = value;
	}
	return out;
}

function assertDestructiveTier(workflow: string, what: string, allowDestructive: boolean): void {
	if (!allowDestructive) {
		throw invalid("args", `proxmox: ${what} in ${workflow} requires allowDestructive`, {
			message: messages.message("destructiveBlocked"),
		});
	}
}

function requireField(value: string | undefined, field: string, workflow: ProxmoxWorkflowName): string {
	const trimmed = value?.trim() ?? "";
	if (!trimmed) {
		throw invalid("args", `Workflow ${workflow} requires \`${field}\`.`);
	}
	return trimmed;
}

function formatWorkflowSummary(workflow: ProxmoxWorkflowName, vmid?: number, node?: string): string {
	return `Proxmox workflow ${workflow}${vmid ? ` (guest ${vmid})` : ""}${node ? ` on ${node}` : ""} completed.`;
}

export async function runProxmoxWorkflow(
	config: ProxmoxAuthConfig,
	call: ProxmoxWorkflowCall,
	options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	},
): Promise<ProxmoxWorkflowResult> {
	if (!isProxmoxWorkflowName(call.workflow)) {
		throw invalid("args", `Unknown Proxmox workflow: ${String(call.workflow)}`);
	}
	const workflow = call.workflow;
	const spec = PROXMOX_WORKFLOW_CAPABILITIES[workflow];

	if (config.readOnly !== false && spec.mutating) {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}
	if (config.allowDestructive !== true && spec.destructive) {
		throw invalid("args", "proxmox: destructive workflows disabled", {
			message: messages.message("destructiveBlocked"),
		});
	}

	const client = new ProxmoxClient(config, options);
	const timeoutMs = call.timeout_ms ?? DEFAULT_PROXMOX_TIMEOUT_MS;
	const pollMs = call.poll_ms ?? DEFAULT_PROXMOX_POLL_MS;

	const redact = makeSecretRedactor(config);
	const finish = (result: unknown, meta?: { vmid?: number; node?: string }): ProxmoxWorkflowResult => {
		const node = meta?.node ? redact(meta.node) : undefined;
		return {
			workflow,
			...(meta?.vmid !== undefined ? { vmid: meta.vmid } : {}),
			...(node ? { node } : {}),
			summary: formatWorkflowSummary(workflow, meta?.vmid, node),
			// Some workflows decode response data (such as guest-agent base64 output).
			result: redactJson((result ?? null) as JsonValue, redact),
		};
	};

	switch (workflow) {
		case "cluster.status":
			return finish(await client.getArray("/cluster/status"));

		case "node.list":
			return finish(await client.getArray("/cluster/resources", { type: "node" }));

		case "node.inspect": {
			const node = requireField(call.node, "node", workflow);
			return finish(await client.getObject(`/nodes/${encodeURIComponent(node)}/status`), { node });
		}

		case "node.log": {
			const node = requireField(call.node, "node", workflow);
			const limit = call.lines ?? call.limit ?? 100;
			return finish(await client.getArray(`/nodes/${encodeURIComponent(node)}/syslog`, { limit }), { node });
		}

		case "node.reboot":
		case "node.shutdown": {
			const node = requireField(call.node, "node", workflow);
			const command = workflow === "node.reboot" ? "reboot" : "shutdown";
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/status`, {
				body: { command },
				bodyMode: "form",
			});
			return finish({ command, upid, wait_supported: false }, { node });
		}

		case "storage.list": {
			const node = call.node?.trim();
			const rows = node
				? await client.getArray(`/nodes/${encodeURIComponent(node)}/storage`)
				: await client.getArray("/cluster/resources", { type: "storage" });
			return finish(rows, node ? { node } : undefined);
		}

		case "storage.inspect": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const status = await client.getObject(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/status`,
			);
			return finish({ storage, ...status }, { node });
		}

		case "storage.content.list": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const content = await client.getArray(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`,
				call.content?.trim() ? { content: call.content.trim() } : undefined,
			);
			return finish({ storage, content }, { node });
		}

		case "storage.create": {
			const storage = requireField(call.storage, "storage", workflow);
			const storageType = requireField(call.storage_type, "storage_type", workflow);
			await client.request({
				method: "POST",
				path: "/storage",
				body: cleanFormRecord({
					...sanitizeProxmoxCreateConfig("storage.create", call.config, config.allowDestructive === true),
					storage,
					type: storageType,
				}),
				bodyMode: "form",
			});
			return finish({ storage, type: storageType, created: true });
		}

		case "storage.download_url": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const downloadUrl = requireField(call.download_url, "download_url", workflow);
			const filename = requireField(call.filename, "filename", workflow);
			const contentType =
				call.content?.trim() === "vztmpl" || call.content?.trim() === "import" ? call.content.trim() : "iso";
			const upid = await client.submitTask(
				"POST",
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/download-url`,
				{
					body: cleanFormRecord({
						url: downloadUrl,
						filename,
						content: contentType,
						...(call.checksum?.trim() ? { checksum: call.checksum.trim() } : {}),
						...(call.checksum_algorithm?.trim() ? { "checksum-algorithm": call.checksum_algorithm.trim() } : {}),
						...(call.compression?.trim() ? { compression: call.compression.trim() } : {}),
						...(typeof call.verify_certificates === "boolean"
							? { "verify-certificates": call.verify_certificates ? 1 : 0 }
							: {}),
					}),
					bodyMode: "form",
				},
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ upid, task, storage, content_type: contentType, filename }, { node });
		}

		case "backup.list": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const backups = await client.getArray(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`,
				{ content: "backup" },
			);
			return finish({ storage, backups }, { node });
		}

		case "backup.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/vzdump`, {
				body: cleanFormRecord({
					vmid,
					storage,
					...(call.mode?.trim() ? { mode: call.mode.trim() } : {}),
					...(call.compress?.trim() ? { compress: call.compress.trim() } : {}),
				}),
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ vmid, storage, upid, task }, { vmid, node });
		}

		case "backup.restore": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const archive = requireField(call.backup_volid, "backup_volid", workflow);
			// Restore is guest creation from an archive, not volume allocation:
			// QEMU takes archive+force on POST /nodes/{node}/qemu, LXC takes
			// ostemplate+restore=1 on POST /nodes/{node}/lxc.
			const guestType =
				call.guest_type ??
				(/vzdump-qemu-|backup\/vm\//.test(archive)
					? "qemu"
					: /vzdump-lxc-|backup\/ct\//.test(archive)
						? "lxc"
						: undefined);
			if (!guestType) {
				throw invalid(
					"args",
					"Workflow backup.restore requires `guest_type` ('qemu' or 'lxc') when it cannot be inferred from backup_volid.",
				);
			}
			const force = call.force === true;
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/${guestType}`, {
				body: cleanFormRecord({
					vmid,
					...(guestType === "qemu" ? { archive } : { ostemplate: archive, restore: 1 }),
					...(force ? { force: 1 } : {}),
					...(call.target_storage?.trim() ? { storage: call.target_storage.trim() } : {}),
				}),
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish(
				{
					vmid,
					guest_type: guestType,
					force,
					source_storage: storage,
					archive,
					target_storage: call.target_storage ?? null,
					upid,
					task,
				},
				{ vmid, node },
			);
		}

		case "vm.resolve_node": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid);
			return finish({ vmid, node, type: "qemu" }, { vmid, node });
		}

		case "vm.status": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.getGuestStatus("qemu", node, vmid), { vmid, node });
		}

		case "vm.inspect": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const [status, vmConfig] = await Promise.all([
				client.getGuestStatus("qemu", node, vmid),
				client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`),
			]);
			const machine = status.machine ?? (typeof vmConfig.machine === "string" ? vmConfig.machine : null);
			return finish(
				{ status: { ...status, machine }, config: vmConfig, is_microvm: machine === "microvm" },
				{ vmid, node },
			);
		}

		case "vm.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const isoSlot = call.slot?.trim() ? validateDiskOrSlot(call.slot, "slot", workflow) : undefined;
			if (call.iso_volume?.trim().startsWith("/")) {
				assertDestructiveTier(workflow, "an absolute-path iso_volume", config.allowDestructive === true);
			}
			// Allowlisted config first; identity/dedicated fields last so they win.
			const body = cleanFormRecord({
				...sanitizeProxmoxCreateConfig("vm.create", call.config, config.allowDestructive === true),
				...(call.name?.trim() ? { name: call.name.trim() } : {}),
				...(call.memory ? { memory: call.memory } : {}),
				...(call.cores ? { cores: call.cores } : {}),
				...(call.sockets ? { sockets: call.sockets } : {}),
				...(call.ostype?.trim() ? { ostype: call.ostype.trim() } : {}),
				...(call.net0?.trim() ? { net0: call.net0.trim() } : {}),
				...(isoSlot && call.iso_volume?.trim() ? { [isoSlot]: `${call.iso_volume.trim()},media=cdrom` } : {}),
				vmid,
			});
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/qemu`, {
				body,
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const status = await client.getGuestStatus("qemu", node, vmid).catch(() => ({ vmid, node }));
			return finish({ upid, task, vm: status }, { vmid, node });
		}

		case "vm.start": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), { vmid, node });
		}

		case "vm.stop": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.stopGuest("qemu", node, vmid, { force: call.force, timeoutMs, pollMs }), {
				vmid,
				node,
			});
		}

		case "vm.resume": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const current = await client.getGuestStatus("qemu", node, vmid);
			if (current.status !== "running") {
				return finish(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), { vmid, node });
			}
			if (current.qmpstatus === "running") {
				return finish(current, { vmid, node });
			}
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/resume`);
			if (upid) await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish(
				await client.waitForGuestState(
					"qemu",
					node,
					vmid,
					{ status: "running", qmpstatus: "running" },
					timeoutMs,
					pollMs,
				),
				{ vmid, node },
			);
		}

		case "vm.restart": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			await client.stopGuest("qemu", node, vmid, { force: false, timeoutMs, pollMs });
			return finish(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), { vmid, node });
		}

		case "vm.ip": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const data = await client.getObject(
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/network-get-interfaces`,
			);
			const ifaces = Array.isArray(data.result) ? (data.result as Record<string, unknown>[]) : [];
			const addresses = new Set<string>();
			for (const iface of ifaces) {
				const ips = Array.isArray(iface["ip-addresses"])
					? (iface["ip-addresses"] as Record<string, unknown>[])
					: [];
				for (const entry of ips) {
					const ipType = typeof entry["ip-address-type"] === "string" ? entry["ip-address-type"] : "";
					const ip = typeof entry["ip-address"] === "string" ? entry["ip-address"].trim() : "";
					if (!ip || ip === "127.0.0.1" || ip === "::1") continue;
					if (ipType === "ipv4" || ipType === "ipv6") addresses.add(ip);
				}
			}
			return finish({ source: "qemu-guest-agent", addresses: [...addresses] }, { vmid, node });
		}

		case "vm.migrate": {
			const vmid = requireVmid(call.vmid, workflow);
			const targetNode = requireField(call.target_node, "target_node", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/migrate`, {
				body: cleanFormRecord({
					target: targetNode,
					...(call.target_storage?.trim() ? { targetstorage: call.target_storage.trim() } : {}),
					...(typeof call.online === "boolean" ? { online: call.online ? 1 : 0 } : {}),
					...(typeof call.with_local_disks === "boolean"
						? { "with-local-disks": call.with_local_disks ? 1 : 0 }
						: {}),
				}),
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ upid, task, target_node: targetNode }, { vmid, node: targetNode });
		}

		case "vm.iso.attach": {
			const vmid = requireVmid(call.vmid, workflow);
			const isoVolume = requireField(call.iso_volume, "iso_volume", workflow);
			const slot = validateDiskOrSlot(call.slot ?? "ide2", "slot", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("PUT", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`, {
				body: { [slot]: `${isoVolume},media=cdrom` },
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.iso.detach": {
			const vmid = requireVmid(call.vmid, workflow);
			const slot = validateDiskOrSlot(call.slot ?? "ide2", "slot", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("PUT", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`, {
				body: { delete: slot },
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.disk.resize": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = validateDiskOrSlot(call.disk, "disk", workflow);
			const size = requireField(call.size, "size", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const res = await client.request({
				method: "PUT",
				path: `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/resize`,
				body: { disk, size },
				bodyMode: "form",
			});
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ result: unwrapProxmoxData(res.body, res.path), config: updated }, { vmid, node });
		}

		case "vm.disk.detach": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = validateDiskOrSlot(call.disk, "disk", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("PUT", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`, {
				body: { delete: disk },
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.disk.remove": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = validateDiskOrSlot(call.disk, "disk", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("PUT", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/unlink`, {
				body: cleanFormRecord({ idlist: disk, ...(call.force ? { force: 1 } : {}) }),
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.wait_state": {
			const vmid = requireVmid(call.vmid, workflow);
			const target = call.target ?? {};
			if (!target.status && !target.qmpstatus) {
				throw invalid("args", "Workflow vm.wait_state requires `target.status` or `target.qmpstatus`.");
			}
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.waitForGuestState("qemu", node, vmid, target, timeoutMs, pollMs), { vmid, node });
		}

		case "vm.snapshot.list":
		case "lxc.snapshot.list": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const snapshots = await client.getArray(`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot`);
			return finish(snapshots, { vmid, node });
		}

		case "vm.snapshot.create":
		case "lxc.snapshot.create": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitTask(
				"POST",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot`,
				{
					body: cleanFormRecord({
						snapname,
						...(call.description?.trim() ? { description: call.description.trim() } : {}),
					}),
					bodyMode: "form",
				},
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.snapshot.rollback":
		case "lxc.snapshot.rollback": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitTask(
				"POST",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot/${encodeURIComponent(snapname)}/rollback`,
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.snapshot.delete":
		case "lxc.snapshot.delete": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitTask(
				"DELETE",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot/${encodeURIComponent(snapname)}`,
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.clone": {
			const vmid = requireVmid(call.vmid, workflow);
			const newid = requireVmid(call.newid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/clone`, {
				body: cleanFormRecord({
					newid,
					...(call.new_name?.trim() ? { name: call.new_name.trim() } : {}),
					...(call.target_node?.trim() ? { target: call.target_node.trim() } : {}),
					...(call.target_storage?.trim() ? { storage: call.target_storage.trim() } : {}),
					...(typeof call.full === "boolean" ? { full: call.full ? 1 : 0 } : {}),
					...(call.description?.trim() ? { description: call.description.trim() } : {}),
				}),
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ upid, task, newid }, { vmid, node });
		}

		case "vm.template.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/template`);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ upid, task }, { vmid, node });
		}

		case "vm.agent.exec": {
			const vmid = requireVmid(call.vmid, workflow);
			const command = requireField(call.command, "command", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const argv = buildGuestShellCommand(call.shell_family ?? "posix", command, call.command_args ?? []);
			const execRes = await client.request({
				method: "POST",
				path: `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec`,
				body: cleanFormRecord({
					command: argv,
					...(call.input_data ? { "input-data": call.input_data } : {}),
				}),
				bodyMode: "form",
			});
			const execPayload = unwrapProxmoxData(execRes.body, execRes.path);
			const pid =
				typeof execPayload === "number"
					? execPayload
					: typeof execPayload === "string"
						? Number(execPayload)
						: Number((execPayload as Record<string, unknown> | null)?.pid ?? Number.NaN);
			if (!Number.isFinite(pid) || pid <= 0) {
				throw new Error(`QEMU guest agent did not return a valid exec PID for VM ${vmid}.`);
			}

			const started = Date.now();
			while (Date.now() - started < timeoutMs) {
				options?.signal?.throwIfAborted();
				const statusData = await client.getObject(
					`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec-status`,
					{ pid },
				);
				if (statusData.exited === true || statusData.exited === 1 || statusData.exited === "1") {
					return finish(
						{
							pid,
							exitcode: typeof statusData.exitcode === "number" ? statusData.exitcode : null,
							out_data: decodeBase64IfValid(statusData["out-data"]),
							err_data: decodeBase64IfValid(statusData["err-data"]),
						},
						{ vmid, node },
					);
				}
				await delay(pollMs, undefined, { signal: options?.signal });
			}
			throw new Error(`Timed out waiting for QEMU guest-agent exec PID ${pid} on VM ${vmid}.`);
		}

		case "vm.agent.osinfo":
		case "vm.agent.fsinfo":
		case "vm.agent.users": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const endpoint =
				workflow === "vm.agent.osinfo" ? "get-osinfo" : workflow === "vm.agent.fsinfo" ? "get-fsinfo" : "get-users";
			const res = await client.request({
				method: "GET",
				path: `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/${endpoint}`,
			});
			return finish(unwrapProxmoxData(res.body, res.path), { vmid, node });
		}

		case "lxc.resolve_node": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid);
			return finish({ vmid, node, type: "lxc" }, { vmid, node });
		}

		case "lxc.status": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finish(await client.getGuestStatus("lxc", node, vmid), { vmid, node });
		}

		case "lxc.inspect": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			const [status, lxcConfig] = await Promise.all([
				client.getGuestStatus("lxc", node, vmid),
				client.getObject(`/nodes/${encodeURIComponent(node)}/lxc/${vmid}/config`),
			]);
			return finish({ status, config: lxcConfig }, { vmid, node });
		}

		case "lxc.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			// Dedicated fields get the same tiering as their config equivalents.
			if (call.unprivileged === false) {
				assertDestructiveTier(
					workflow,
					"a privileged container (unprivileged=false)",
					config.allowDestructive === true,
				);
			}
			const rootfs = call.rootfs?.trim() ?? "";
			if (rootfs.startsWith("/") || rootfs.includes(",mp=") || rootfs.includes("bind")) {
				assertDestructiveTier(workflow, "a bind-mount rootfs", config.allowDestructive === true);
			}
			if (/vzdump|backup\/(?:ct|vm)\//.test(call.ostemplate ?? "")) {
				assertDestructiveTier(workflow, "creating from a backup archive", config.allowDestructive === true);
			}
			const body = cleanFormRecord({
				...sanitizeProxmoxCreateConfig("lxc.create", call.config, config.allowDestructive === true),
				...(call.hostname?.trim() ? { hostname: call.hostname.trim() } : {}),
				...(call.memory ? { memory: call.memory } : {}),
				...(call.cores ? { cores: call.cores } : {}),
				...(call.net0?.trim() ? { net0: call.net0.trim() } : {}),
				...(call.ostemplate?.trim() ? { ostemplate: call.ostemplate.trim() } : {}),
				...(rootfs ? { rootfs } : {}),
				...(call.password?.trim() ? { password: call.password.trim() } : {}),
				...(call.ssh_public_keys?.trim() ? { "ssh-public-keys": call.ssh_public_keys.trim() } : {}),
				...(typeof call.unprivileged === "boolean" ? { unprivileged: call.unprivileged ? 1 : 0 } : {}),
				vmid,
			});
			const upid = await client.submitTask("POST", `/nodes/${encodeURIComponent(node)}/lxc`, {
				body,
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const status = await client.getGuestStatus("lxc", node, vmid).catch(() => ({ vmid, node }));
			return finish({ upid, task, lxc: status }, { vmid, node });
		}

		case "lxc.start": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finish(await client.startGuest("lxc", node, vmid, timeoutMs, pollMs), { vmid, node });
		}

		case "lxc.stop": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finish(await client.stopGuest("lxc", node, vmid, { force: call.force, timeoutMs, pollMs }), {
				vmid,
				node,
			});
		}

		case "lxc.restart": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			await client.stopGuest("lxc", node, vmid, { force: false, timeoutMs, pollMs });
			return finish(await client.startGuest("lxc", node, vmid, timeoutMs, pollMs), { vmid, node });
		}

		case "lxc.ip": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			const rows = await client.getArray(`/nodes/${encodeURIComponent(node)}/lxc/${vmid}/interfaces`);
			const addresses = new Set<string>();
			for (const iface of rows) {
				for (const raw of [iface.inet, iface.inet6]) {
					if (typeof raw !== "string") continue;
					const ip = raw.split("/")[0]?.trim() ?? "";
					if (ip && ip !== "127.0.0.1" && ip !== "::1") addresses.add(ip);
				}
			}
			return finish({ source: "lxc-interfaces", addresses: [...addresses] }, { vmid, node });
		}

		case "task.list": {
			const node = requireField(call.node, "node", workflow);
			const rows = await client.getArray(`/nodes/${encodeURIComponent(node)}/tasks`, {
				limit: call.limit ?? 25,
				...(call.vmid ? { vmid: call.vmid } : {}),
			});
			return finish(rows, { node });
		}

		case "task.status": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(
				await client.getObject(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`),
				{ node },
			);
		}

		case "task.log": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(
				await client.getArray(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/log`),
				{ node },
			);
		}

		case "task.wait": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(await client.waitForTask(node, upid, timeoutMs, pollMs, { expectSuccess: false }), { node });
		}

		case "metrics.node": {
			const node = requireField(call.node, "node", workflow);
			return finish(await client.readRrdMetrics("node", `/nodes/${encodeURIComponent(node)}/rrddata`, call), {
				node,
			});
		}

		case "metrics.vm": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(
				await client.readRrdMetrics("vm", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/rrddata`, call),
				{ vmid, node },
			);
		}

		case "metrics.storage": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const rrd = await client.readRrdMetrics(
				"storage",
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/rrddata`,
				call,
			);
			return finish({ storage, ...rrd }, { node });
		}
	}
}
