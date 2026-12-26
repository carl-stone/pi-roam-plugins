// Server facet for `rcarmo.proxmox`:
// - Contributes non-secret personal preferences (`ProxmoxPanePreference`, `ProxmoxDefaultTimeframePreference`).
// - Serves `ProxmoxDraft` (signed-in people only) for staging one-time API token handles and pre-make Test Connection.
// - Serves `ClusterKind` (`rcarmo.proxmox.cluster`) storing encrypted API tokens in `pi.secrets` (`Secrets.put` /
//   `withSecret` / `Secrets.keepOnly`) so tokens appear in Vault settings, migrate automatically across vaults,
//   are purged on cluster deletion, and never enter worker memory or browser responses.

import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	bool,
	type Context,
	constant,
	contribute,
	defineFacet,
	deny,
	invalid,
	nul,
	obj,
	PluginError,
	type Reference,
	type Static,
	str,
	type ThingId,
	union,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	type Sealed,
	Sealed as SealedSchema,
	Secrets,
	valueUnavailable,
	withSecret,
} from "@earendil-works/pi-roam/v1/server/secrets";
import {
	assertPublicProxmoxHost,
	executeProxmoxRequestCall,
	fetchProxmoxClusterOverview,
	type ProxmoxAuthConfig,
	probeProxmoxConnection,
	runProxmoxWorkflow,
} from "./client.ts";
import {
	type ClusterId,
	ClusterKind,
	EMPTY_PROXMOX_HEALTH_STATUS,
	extractProxmoxHostLabel,
	extractProxmoxOrigin,
	messages,
	normalizeProxmoxBaseUrl,
	type ProxmoxClusterConfig,
	type ProxmoxClusterOverview,
	type ProxmoxClusterSummary,
	ProxmoxDefaultTimeframePreference,
	ProxmoxDraft,
	ProxmoxHealthStatusSchema,
	ProxmoxPanePreference,
	validateProxmoxTokenId,
} from "./contract.ts";
import { proxmoxPlugin } from "./plugin.ts";
import { ProxmoxSecretStaging } from "./staging.ts";

const StoredClusterRecordSchema = obj({
	baseUrl: str(),
	origin: str(),
	tokenId: str(),
	secretToken: union([str(), nul()]),
	pendingSealed: union([SealedSchema, nul()]),
	tokenHint: union([str(), nul()]),
	allowInsecureTls: bool(),
	readOnly: bool(),
	allowDestructive: bool(),
	status: ProxmoxHealthStatusSchema,
});
type StoredClusterRecord = Static<typeof StoredClusterRecordSchema>;

const EMPTY_STORED_CLUSTER: StoredClusterRecord = {
	baseUrl: "",
	origin: "",
	tokenId: "",
	secretToken: null,
	pendingSealed: null,
	tokenHint: null,
	allowInsecureTls: false,
	readOnly: true,
	allowDestructive: false,
	status: EMPTY_PROXMOX_HEALTH_STATUS,
};

const ClusterRecord = proxmoxPlugin.thingValue(ClusterKind, "record", {
	version: 1,
	schema: StoredClusterRecordSchema,
	empty: EMPTY_STORED_CLUSTER,
});

const OVERVIEW_CACHE_TTL_MS = 5_000;

function sameConnection(left: StoredClusterRecord, right: StoredClusterRecord): boolean {
	return (
		left.baseUrl === right.baseUrl &&
		left.tokenId === right.tokenId &&
		left.secretToken === right.secretToken &&
		(left.pendingSealed === null) === (right.pendingSealed === null) &&
		left.tokenHint === right.tokenHint &&
		left.allowInsecureTls === right.allowInsecureTls &&
		left.readOnly === right.readOnly &&
		left.allowDestructive === right.allowDestructive
	);
}

/**
 * Same connection, allowing the one benign transition: made() promoting a
 * pending sealed credential into a Thing-bound secret mid-operation. That is
 * not a revocation and must not abort or discard the operation.
 */
function connectionUnchanged(stored: StoredClusterRecord, current: StoredClusterRecord): boolean {
	if (sameConnection(stored, current)) return true;
	return (
		stored.pendingSealed !== null &&
		current.pendingSealed === null &&
		current.secretToken !== null &&
		sameConnection({ ...stored, secretToken: current.secretToken, pendingSealed: null }, current)
	);
}

function hasStoredCredential(stored: StoredClusterRecord): boolean {
	return stored.secretToken !== null || stored.pendingSealed !== null;
}

function assertTokenEndpointUnchanged(stored: StoredClusterRecord, expectedBaseUrl: string | undefined): void {
	if (expectedBaseUrl !== undefined && stored.baseUrl !== expectedBaseUrl) {
		throw invalid("args", "proxmox: destination changed during token replacement", {
			message: messages.message("tokenEndpointChanged"),
		});
	}
}

function toClusterSummary(stored: StoredClusterRecord): ProxmoxClusterSummary {
	const tokenConfigured = hasStoredCredential(stored);
	return {
		baseUrlHost: stored.baseUrl ? extractProxmoxHostLabel(stored.baseUrl) : "",
		tokenId: stored.tokenId,
		tokenConfigured,
		tokenHint: tokenConfigured ? stored.tokenHint : null,
		allowInsecureTls: stored.allowInsecureTls,
		readOnly: stored.readOnly,
		allowDestructive: stored.allowDestructive,
		status: tokenConfigured ? stored.status : EMPTY_PROXMOX_HEALTH_STATUS,
	};
}

function toClusterConfig(stored: StoredClusterRecord): ProxmoxClusterConfig {
	const tokenConfigured = hasStoredCredential(stored);
	return {
		baseUrl: stored.baseUrl,
		origin: stored.origin,
		tokenId: stored.tokenId,
		tokenConfigured,
		tokenHint: tokenConfigured ? stored.tokenHint : null,
		allowInsecureTls: stored.allowInsecureTls,
		readOnly: stored.readOnly,
		allowDestructive: stored.allowDestructive,
	};
}

async function readOnce<T>(watchable: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await watchable.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

async function sealSecretWithRetry(
	secrets: Reference<typeof Secrets>,
	value: Uint8Array,
	ctx: Context,
): Promise<Sealed> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await secrets.seal({ value }, ctx);
		} catch (err) {
			if (
				err instanceof PluginError &&
				(err.code === "pi.secrets.key-missing" || err.code === "pi.secrets.vault-failed") &&
				attempt < 40
			) {
				await delay(50);
				continue;
			}
			throw err;
		}
	}
}

async function putSecretWithRetry(
	secrets: Reference<typeof Secrets>,
	thing: ThingId,
	value: Uint8Array,
	ctx: Context,
): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await secrets.put({ thing, value }, ctx);
		} catch (err) {
			// On a cold Pi boot (`testServer`), `pi.secrets.file` provisions asynchronously during seed setup.
			if (
				err instanceof PluginError &&
				(err.code === "pi.secrets.key-missing" || err.code === "pi.secrets.vault-failed") &&
				attempt < 40
			) {
				await delay(50);
				continue;
			}
			throw err;
		}
	}
}

function normalizeUserError(err: unknown): never {
	if (err instanceof PluginError) throw err;
	throw invalid("args", err instanceof Error ? err.message : String(err));
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [ProxmoxPanePreference, ProxmoxDefaultTimeframePreference]);

	const staging = new ProxmoxSecretStaging();
	const overviewCache = new Map<
		ClusterId,
		{ readonly expiresAt: number; readonly overview: ProxmoxClusterOverview }
	>();

	// Keep the vault write, record swap and vault pruning in the same per-Thing
	// queue (as Portainer does): concurrent setToken/clearToken keepOnly calls
	// must not delete the winner or dangle a handle.
	const edits = new Map<ThingId, Promise<void>>();
	const edit = async <T>(thing: ThingId, ctx: Context, execute: () => Promise<T>): Promise<T> => {
		const previous = edits.get(thing) ?? Promise.resolve();
		const current = previous.then(() => {
			ctx.abortSignal?.throwIfAborted();
			return execute();
		});
		const settled = current.then(
			() => undefined,
			() => undefined,
		);
		edits.set(thing, settled);
		try {
			return await current;
		} finally {
			if (edits.get(thing) === settled) edits.delete(thing);
		}
	};

	// In-flight operations snapshot record+secret; revoking the token or
	// tightening safety must stop them, not just future calls. Credential and
	// safety edits abort everything registered for the Thing once committed,
	// and withClusterAuth rechecks the record before and after running.
	const activeOps = new Map<ThingId, Set<AbortController>>();
	const abortActiveOps = (thing: ThingId) => {
		for (const controller of activeOps.get(thing) ?? []) {
			controller.abort(new Error("Proxmox cluster credentials or safety settings changed; operation aborted."));
		}
	};

	contribute(host, proxmoxPlugin.id("lifecycle"), (lifeSelf) => {
		lifeSelf.open(
			async () => null,
			async () => {
				staging.close();
				overviewCache.clear();
			},
		);
	});

	// 1. Signed-in person secret-staging & pre-make Test Connection contract.
	host.serve(
		ProxmoxDraft,
		(_params, principal) => {
			if (principal?.kind !== "person") {
				throw new Error("ProxmoxDraft requires a person principal.");
			}
			const person = principal.person;
			return {
				stageToken: async ({ tokenId, secret }) => {
					try {
						return staging.stage(person, { ...(tokenId !== undefined ? { tokenId } : {}), secret });
					} catch (err) {
						normalizeUserError(err);
					}
				},
				dropToken: async ({ tokenHandle }) => ({
					dropped: staging.drop(person, tokenHandle),
				}),
				testDraft: async ({ baseUrl, tokenId, allowInsecureTls, tokenHandle }, ctx) => {
					let normalizedUrl: string;
					let effectiveTokenId: string;
					let secret: string;
					try {
						normalizedUrl = normalizeProxmoxBaseUrl(baseUrl);
						// Any signed-in person can call testDraft with an arbitrary
						// host, so it must not be an SSRF oracle for private,
						// loopback, metadata, or single-label addresses. Saved
						// clusters (Edit tick) may still use private hosts.
						assertPublicProxmoxHost(normalizedUrl);
						const staged = staging.peek(person, tokenHandle);
						effectiveTokenId = validateProxmoxTokenId(tokenId?.trim() || staged.tokenId);
						secret = staged.secret;
					} catch (err) {
						normalizeUserError(err);
					}
					const { result } = await probeProxmoxConnection(
						{
							baseUrl: normalizedUrl,
							tokenId: effectiveTokenId,
							secret,
							allowInsecureTls,
							readOnly: true,
						},
						{ signal: ctx.abortSignal, requirePublicAddress: true },
					);
					return result;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal?.kind === "person" ? allow({}) : deny("Proxmox secret staging requires a signed-in person."),
				),
		},
	);

	// 2. Workspace-inheritable `rcarmo.proxmox.cluster` Thing server.
	thingServer(host, ClusterKind, {
		policy: { restrict: {} },
		values: [ClusterRecord],
		making: async ({ thing, input, by }, ctx) => {
			let baseUrl: string;
			let origin: string;
			let tokenId: string;
			try {
				baseUrl = normalizeProxmoxBaseUrl(input.baseUrl);
				origin = extractProxmoxOrigin(baseUrl);
				tokenId = validateProxmoxTokenId(input.tokenId);
			} catch (err) {
				normalizeUserError(err);
			}

			let pendingSealed: Sealed | null = null;
			let tokenHint: string | null = null;

			if (input.tokenHandle !== undefined) {
				if (by.kind !== "person") throw invalid("args", "Only a person may submit a staged Proxmox token.");
				const taken = staging.take(by.person, input.tokenHandle);
				try {
					const secrets = await ctx.get(Secrets, {});
					pendingSealed = await sealSecretWithRetry(secrets, taken.secretBytes, ctx);
					tokenHint = taken.tokenHint;
				} finally {
					taken.secretBytes.fill(0);
				}
			}

			const initial: StoredClusterRecord = {
				baseUrl,
				origin,
				tokenId,
				secretToken: null,
				pendingSealed,
				tokenHint,
				allowInsecureTls: input.allowInsecureTls ?? EMPTY_STORED_CLUSTER.allowInsecureTls,
				readOnly: input.readOnly ?? EMPTY_STORED_CLUSTER.readOnly,
				allowDestructive: input.allowDestructive ?? EMPTY_STORED_CLUSTER.allowDestructive,
				status: pendingSealed ? { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "unknown" } : EMPTY_PROXMOX_HEALTH_STATUS,
			};
			await ClusterRecord.start(thing, initial, ctx);
		},
		made: async ({ thing }, ctx) =>
			edit(thing, ctx, async () => {
				// Once the Thing row is committed in `ThingRecords`, promote `pendingSealed` into a Thing-bound `Secrets.put` item.
				const secrets = await ctx.get(Secrets, {});
				const storeRef = await ctx.get(ClusterRecord["~owner"].Store, {});
				try {
					const doc = await storeRef.values.get(thing, ctx);
					if (!doc) return;
					const current = doc.value as StoredClusterRecord;
					if (!current.pendingSealed || current.secretToken !== null) return;
					const rawBytes = await secrets.unseal({ sealed: current.pendingSealed }, ctx);
					try {
						const boundToken = await putSecretWithRetry(secrets, thing, rawBytes, ctx);
						// Recheck against the latest record: a clear/replace that
						// landed meanwhile must not be resurrected by this snapshot.
						const latestDoc = await storeRef.values.get(thing, ctx);
						const latest = latestDoc?.value as StoredClusterRecord | undefined;
						if (!latest || !latest.pendingSealed || latest.secretToken !== null) {
							await secrets.keepOnly({ thing, tokens: latest?.secretToken ? [latest.secretToken] : [] }, ctx);
							return;
						}
						await ClusterRecord.start(thing, { ...latest, secretToken: boundToken, pendingSealed: null }, ctx);
					} finally {
						rawBytes.fill(0);
					}
				} finally {
					storeRef.release();
				}
			}),
		deleted: async (thing, ctx) =>
			edit(thing, ctx, async () => {
				abortActiveOps(thing);
				overviewCache.delete(thing);
				const secrets = await ctx.get(Secrets, {});
				await secrets.keepOnly({ thing }, ctx);
			}),
		implement: ({ thing, caller, self: objSelf }) => {
			const record = ClusterRecord.at(objSelf, thing);
			const secrets = objSelf.get(Secrets, {});
			const person = caller.kind === "person" ? caller.person : undefined;

			const withClusterAuth = async <T>(
				ctx: Context,
				run: (auth: ProxmoxAuthConfig, stored: StoredClusterRecord, signal: AbortSignal) => Promise<T>,
			): Promise<T> => {
				const stored = await readOnce(record.value, ctx);
				if (!stored.baseUrl || !stored.tokenId || !hasStoredCredential(stored)) {
					throw invalid(
						"args",
						"Proxmox cluster has no API token sealed in pi.secrets. Open cluster Settings to seal a token.",
					);
				}
				// Registered so credential/safety edits abort this operation
				// mid-flight instead of letting the snapshot run to completion.
				const controller = new AbortController();
				const onParentAbort = () => controller.abort(ctx.abortSignal?.reason);
				if (ctx.abortSignal?.aborted) onParentAbort();
				else ctx.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
				const registered = activeOps.get(thing) ?? new Set<AbortController>();
				registered.add(controller);
				activeOps.set(thing, registered);
				const execute = async (secret: string): Promise<T> => {
					// Recheck before dispatch and before returning: the record
					// may have been revoked/replaced since the snapshot (or in
					// another process, where the abort registry cannot reach).
					const before = await readOnce(record.value, ctx);
					if (!connectionUnchanged(stored, before)) {
						throw invalid("args", "Proxmox cluster credentials or safety settings changed; retry the operation.");
					}
					const result = await run(
						{
							baseUrl: stored.baseUrl,
							tokenId: stored.tokenId,
							secret,
							allowInsecureTls: stored.allowInsecureTls,
							readOnly: stored.readOnly,
							allowDestructive: stored.allowDestructive,
						},
						stored,
						controller.signal,
					);
					if (controller.signal.aborted && !ctx.abortSignal?.aborted) {
						throw controller.signal.reason instanceof Error
							? controller.signal.reason
							: new Error("Proxmox operation aborted after a credential or safety change.");
					}
					const after = await readOnce(record.value, ctx);
					if (!connectionUnchanged(stored, after)) {
						throw invalid("args", "Proxmox cluster credentials or safety settings changed; result discarded.");
					}
					return result;
				};
				try {
					if (stored.secretToken !== null) {
						return await withSecret(
							secrets,
							{ thing, token: stored.secretToken },
							async (secretBytes) => execute(new TextDecoder().decode(secretBytes)),
							ctx,
						);
					}
					const rawBytes = await secrets.unseal({ sealed: stored.pendingSealed! }, ctx);
					try {
						return await execute(new TextDecoder().decode(rawBytes));
					} finally {
						rawBytes.fill(0);
					}
				} catch (err) {
					if (valueUnavailable(err)) {
						throw invalid(
							"args",
							"The saved Proxmox API token can no longer be unlocked by Pi's vault. Replace the token in cluster Settings.",
						);
					}
					throw err;
				} finally {
					registered.delete(controller);
					if (registered.size === 0) activeOps.delete(thing);
					ctx.abortSignal?.removeEventListener("abort", onParentAbort);
				}
			};

			return {
				summary: () => objSelf.derive([record.value], ([stored]) => toClusterSummary(stored)),
				config: () => objSelf.derive([record.value], ([stored]) => toClusterConfig(stored)),

				overview: async ({ refresh }, ctx) => {
					const now = Date.now();
					if (!refresh) {
						const cached = overviewCache.get(thing);
						if (cached && cached.expiresAt > now) {
							return cached.overview;
						}
					}

					return withClusterAuth(ctx, async (auth, stored, signal) => {
						const summaryBase = toClusterSummary(stored);
						const { overview, health } = await fetchProxmoxClusterOverview(
							auth,
							{
								baseUrlHost: summaryBase.baseUrlHost,
								tokenId: summaryBase.tokenId,
								tokenConfigured: summaryBase.tokenConfigured,
								tokenHint: summaryBase.tokenHint,
								allowInsecureTls: summaryBase.allowInsecureTls,
								readOnly: summaryBase.readOnly,
								allowDestructive: summaryBase.allowDestructive,
							},
							{ signal },
						);
						await record.update(
							(cur) => (connectionUnchanged(stored, cur) ? { ...cur, status: health } : cur),
							ctx,
						);
						const current = await readOnce(record.value, ctx);
						if (!connectionUnchanged(stored, current)) {
							throw invalid("args", "Proxmox connection changed; refresh the inventory.");
						}
						overviewCache.set(thing, { expiresAt: Date.now() + OVERVIEW_CACHE_TTL_MS, overview });
						return overview;
					});
				},

				workflow: async (call, ctx) => {
					const out = await withClusterAuth(ctx, (auth, _stored, signal) =>
						runProxmoxWorkflow(auth, call, { signal }),
					);
					const spec = out.workflow;
					if (
						spec.includes(".start") ||
						spec.includes(".stop") ||
						spec.includes(".create") ||
						spec.includes(".delete")
					) {
						overviewCache.delete(thing);
					}
					return out;
				},

				request: async (call, ctx) =>
					withClusterAuth(ctx, (auth, _stored, signal) => executeProxmoxRequestCall(auth, call, { signal })),

				setConnection: async (input, ctx) =>
					edit(thing, ctx, async () => {
						let baseUrl: string | undefined;
						let origin: string | undefined;
						let tokenId: string | undefined;
						try {
							if (input.baseUrl !== undefined) {
								baseUrl = normalizeProxmoxBaseUrl(input.baseUrl);
								origin = extractProxmoxOrigin(baseUrl);
							}
							if (input.tokenId !== undefined) {
								tokenId = validateProxmoxTokenId(input.tokenId);
							}
						} catch (err) {
							normalizeUserError(err);
						}

						let replacementToken: string | undefined;
						let replacementHint: string | undefined;
						let expectedBaseUrl: string | undefined;
						if (input.tokenHandle !== undefined) {
							if (person === undefined)
								throw invalid("args", "Only a person may submit a staged Proxmox token.");
							if (baseUrl === undefined) expectedBaseUrl = (await readOnce(record.value, ctx)).baseUrl;
							const taken = staging.take(person, input.tokenHandle);
							try {
								replacementToken = await putSecretWithRetry(secrets, thing, taken.secretBytes, ctx);
								replacementHint = taken.tokenHint;
								tokenId ??= taken.tokenId;
							} finally {
								taken.secretBytes.fill(0);
							}
						}

						let committed: StoredClusterRecord = EMPTY_STORED_CLUSTER;
						await record
							.update((cur) => {
								assertTokenEndpointUnchanged(cur, expectedBaseUrl);
								const nextBaseUrl = baseUrl ?? cur.baseUrl;
								const nextTokenId = tokenId ?? cur.tokenId;
								// Check the state being updated, not an earlier snapshot that may have another token.
								// A different reverse-proxy path is also a different destination for the credential.
								if (nextBaseUrl !== cur.baseUrl && hasStoredCredential(cur) && replacementToken === undefined) {
									throw invalid("args", "proxmox: new destination requires token re-entry", {
										message: messages.message("tokenRequiredForNewOrigin"),
									});
								}
								const nextSecret = replacementToken ?? cur.secretToken;
								const nextPending = replacementToken !== undefined ? null : cur.pendingSealed;
								const nextHint = replacementHint ?? cur.tokenHint;
								const changedEndpoint = nextBaseUrl !== cur.baseUrl || nextTokenId !== cur.tokenId;
								committed = {
									...cur,
									baseUrl: nextBaseUrl,
									origin: origin ?? cur.origin,
									tokenId: nextTokenId,
									secretToken: nextSecret,
									pendingSealed: nextPending,
									tokenHint: nextHint,
									allowInsecureTls: input.allowInsecureTls ?? cur.allowInsecureTls,
									status:
										nextSecret === null && nextPending === null
											? EMPTY_PROXMOX_HEALTH_STATUS
											: changedEndpoint || replacementToken !== undefined
												? { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "unknown" }
												: cur.status,
								};
								return committed;
							}, ctx)
							.catch(async (err: unknown) => {
								// The replacement was already put in the vault; prune it
								// (keeping the still-current token) instead of dangling it.
								if (replacementToken !== undefined) {
									const cur = await readOnce(record.value, ctx).catch(() => null);
									await secrets
										.keepOnly({ thing, tokens: cur?.secretToken ? [cur.secretToken] : [] }, ctx)
										.catch(() => undefined);
								}
								throw err;
							});

						overviewCache.delete(thing);
						abortActiveOps(thing);
						if (replacementToken !== undefined) {
							await secrets.keepOnly({ thing, tokens: [replacementToken] }, ctx);
						}
						return toClusterConfig(committed);
					}),

				setToken: async ({ tokenId, tokenHandle }, ctx) =>
					edit(thing, ctx, async () => {
						if (person === undefined) throw invalid("args", "Only a person may submit a staged Proxmox token.");
						const expectedBaseUrl = (await readOnce(record.value, ctx)).baseUrl;
						const taken = staging.take(person, tokenHandle);
						let newSecretToken: string;
						let resolvedTokenId: string;
						try {
							resolvedTokenId = tokenId !== undefined ? validateProxmoxTokenId(tokenId) : taken.tokenId;
							newSecretToken = await putSecretWithRetry(secrets, thing, taken.secretBytes, ctx);
						} catch (err) {
							taken.secretBytes.fill(0);
							normalizeUserError(err);
						} finally {
							taken.secretBytes.fill(0);
						}

						let committed: StoredClusterRecord = EMPTY_STORED_CLUSTER;
						await record
							.update((cur) => {
								assertTokenEndpointUnchanged(cur, expectedBaseUrl);
								committed = {
									...cur,
									tokenId: resolvedTokenId,
									secretToken: newSecretToken,
									pendingSealed: null,
									tokenHint: taken.tokenHint,
									status: { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "unknown" },
								};
								return committed;
							}, ctx)
							.catch(async (err: unknown) => {
								const cur = await readOnce(record.value, ctx).catch(() => null);
								await secrets
									.keepOnly({ thing, tokens: cur?.secretToken ? [cur.secretToken] : [] }, ctx)
									.catch(() => undefined);
								throw err;
							});

						overviewCache.delete(thing);
						abortActiveOps(thing);
						await secrets.keepOnly({ thing, tokens: [newSecretToken] }, ctx);
						return toClusterConfig(committed);
					}),

				clearToken: async (_args, ctx) =>
					edit(thing, ctx, async () => {
						let committed: StoredClusterRecord = EMPTY_STORED_CLUSTER;
						await record.update((cur) => {
							committed = {
								...cur,
								secretToken: null,
								pendingSealed: null,
								tokenHint: null,
								status: EMPTY_PROXMOX_HEALTH_STATUS,
							};
							return committed;
						}, ctx);

						overviewCache.delete(thing);
						abortActiveOps(thing);
						await secrets.keepOnly({ thing }, ctx);
						return toClusterConfig(committed);
					}),

				setSafety: async ({ readOnly, allowDestructive }, ctx) =>
					edit(thing, ctx, async () => {
						let committed: StoredClusterRecord = EMPTY_STORED_CLUSTER;
						await record.update((cur) => {
							committed = {
								...cur,
								...(readOnly !== undefined ? { readOnly } : {}),
								...(allowDestructive !== undefined ? { allowDestructive } : {}),
							};
							return committed;
						}, ctx);
						overviewCache.delete(thing);
						abortActiveOps(thing);
						return toClusterConfig(committed);
					}),

				testConnection: async (_args, ctx) =>
					withClusterAuth(ctx, async (auth, stored, signal) => {
						const { result, health } = await probeProxmoxConnection(auth, { signal });
						await record.update(
							(cur) => (connectionUnchanged(stored, cur) ? { ...cur, status: health } : cur),
							ctx,
						);
						overviewCache.delete(thing);
						return result;
					}),
			};
		},
	});
});
