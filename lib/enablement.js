/**
 * Per-session enablement, the "new session default enabled" toggle, and hard
 * isolation for the `minimal` agent preset.
 *
 * Rules (in priority order):
 * 1. `minimal` preset is ALWAYS inactive — higher priority than both the
 *    "new session default enabled" switch and any explicit session entry.
 * 2. Explicit session entry in `enablement.sessions[sessionId]` (boolean) wins
 *    for non-minimal sessions.
 * 3. Sessions with no stored entry default to ENABLED (legacy unarchived
 *    sessions keep their pre-upgrade behavior).
 * 4. When a brand-new session (no prior assistant/turn-end history) takes its
 *    first `agent/pre-step`, the current `newSessionEnabled` value is frozen
 *    into `enablement.sessions[sessionId]` so later changes to the default
 *    switch never retroactively flip existing sessions.
 *
 * @module dsh-cursor-modes/enablement
 */

import { GATE_SETTINGS_NS, isLoopbackRequest } from './gate-settings.js';
import { isRootSessionHeader } from './memory-routes.js';

/** Default deployment state for enablement. */
export const ENABLEMENT_DEFAULTS = {
	newSessionEnabled: true,
	sessions: {}
};

/** Loopback bridge prefix for the settings page and client mode switch. */
export const ENABLEMENT_BRIDGE_PREFIX = '/api/dsh-cursor-modes/enablement';
export const ENABLEMENT_STATUS_PATH = `${ENABLEMENT_BRIDGE_PREFIX}/status`;
export const ENABLEMENT_DEFAULT_PATH = `${ENABLEMENT_BRIDGE_PREFIX}/set-default`;
export const ENABLEMENT_SESSION_PATH = `${ENABLEMENT_BRIDGE_PREFIX}/set-session`;

const MAX_JSON_BODY_BYTES = 64 * 1024;

/** True when a preset id names the built-in minimal preset. */
export function isMinimalPreset(presetId) {
	return typeof presetId === 'string' && presetId.trim().toLowerCase() === 'minimal';
}

/**
 * Normalize a raw `enablement` config block into `{ newSessionEnabled, sessions }`.
 * Unknown keys are rejected by `validateEnablementPatch` when strict.
 *
 * @param {unknown} raw
 * @returns {{ newSessionEnabled: boolean, sessions: Record<string, boolean> }}
 */
export function normalizeEnablement(raw) {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return { newSessionEnabled: true, sessions: {} };
	}
	const newSessionEnabled = typeof raw.newSessionEnabled === 'boolean' ? raw.newSessionEnabled : true;
	const sessions = {};
	if (typeof raw.sessions === 'object' && raw.sessions !== null && !Array.isArray(raw.sessions)) {
		for (const [id, val] of Object.entries(raw.sessions)) {
			if (typeof id === 'string' && id !== '' && typeof val === 'boolean') {
				sessions[id] = val;
			}
		}
	}
	return { newSessionEnabled, sessions };
}

/**
 * Validate a raw `enablement` config block (used by `resolveConfig`).
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: { newSessionEnabled: boolean, sessions: Record<string, boolean> } } | { ok: false, message: string }}
 */
export function validateEnablement(raw) {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return { ok: false, message: 'must be an object' };
	}
	const unknown = Object.keys(raw).filter((k) => k !== 'newSessionEnabled' && k !== 'sessions');
	if (unknown.length > 0) return { ok: false, message: `has unknown key(s) ${unknown.join(', ')}` };
	if (Object.hasOwn(raw, 'newSessionEnabled') && typeof raw.newSessionEnabled !== 'boolean') {
		return { ok: false, message: '`newSessionEnabled` must be a boolean' };
	}
	if (Object.hasOwn(raw, 'sessions')) {
		if (typeof raw.sessions !== 'object' || raw.sessions === null || Array.isArray(raw.sessions)) {
			return { ok: false, message: '`sessions` must be a record of booleans' };
		}
		for (const [id, val] of Object.entries(raw.sessions)) {
			if (typeof id !== 'string' || id === '' || typeof val !== 'boolean') {
				return { ok: false, message: '`sessions` values must be booleans keyed by non-empty session ids' };
			}
		}
	}
	return { ok: true, value: normalizeEnablement(raw) };
}

/**
 * Resolve the agent preset id for an agent/session from whichever host API is
 * available. Returns `undefined` when unknown (e.g. minimal unit-test fakes).
 *
 * @param {object | undefined} ctxOrHost
 * @param {object | undefined} agent
 * @returns {string | undefined}
 */
export function presetIdOfAgent(ctxOrHost, agent) {
	if (agent === undefined || agent === null) return undefined;
	const session = agent.session;
	// 1. Live composed preset from host `agentPresets` service (DSH 0.3.0 canonical path).
	const presetService = ctxOrHost?.get?.('agentPresets') ?? ctxOrHost?.agentPresets;
	if (presetService !== undefined && typeof presetService.composedPreset === 'function' && agent.ctx !== undefined) {
		try {
			const composed = presetService.composedPreset(agent.ctx);
			if (typeof composed === 'string' && composed !== '') return composed;
		} catch {
			// scope chain unreadable; fall through
		}
	}
	// 2. Direct preset metadata on session header or agent (also used by tests).
	const header = session?.header ?? (typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined);
	if (typeof header?.agentPreset === 'string' && header.agentPreset !== '') return header.agentPreset;
	if (typeof header?.preset === 'string' && header.preset !== '') return header.preset;
	if (typeof agent.agentPreset === 'string' && agent.agentPreset !== '') return agent.agentPreset;
	// 3. Projection value if present.
	const proj = session?.projectionValues?.agentPreset;
	if (typeof proj === 'string' && proj !== '') return proj;
	// 4. Persisted session events (`agent-preset/selected` or similar) as final fallback.
	if (typeof session?.snapshotEvents === 'function') {
		try {
			const events = session.snapshotEvents();
			for (let i = events.length - 1; i >= 0; i -= 1) {
				const ev = events[i];
				if (ev?.type === 'agent-preset/selected' || ev?.type === 'agentPreset/selected') {
					const id = ev?.data?.agentPreset ?? ev?.data?.presetId ?? ev?.data?.preset ?? ev?.data?.id;
					if (typeof id === 'string' && id !== '') return id;
				}
			}
		} catch {
			// ignore unreadable snapshot
		}
	}
	return undefined;
}

/**
 * True when the agent or session belongs to the `minimal` preset.
 *
 * @param {object | undefined} ctxOrHost
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isMinimalAgent(ctxOrHost, agent) {
	return isMinimalPreset(presetIdOfAgent(ctxOrHost, agent));
}

/**
 * Resolve the root session id for enablement checks so subagents follow their
 * parent/root session's enabled state.
 *
 * @param {object | undefined} ctxOrHost
 * @param {object | undefined} session
 * @returns {string | undefined}
 */
export function rootSessionIdOf(ctxOrHost, session) {
	if (session === undefined || session === null) return undefined;
	let currentId = typeof session.id === 'string' && session.id !== '' ? session.id : undefined;
	let header = session.header ?? (typeof session.requestHeader === 'function' ? session.requestHeader() : undefined);
	const sessions = ctxOrHost?.get?.('sessions') ?? ctxOrHost?.sessions;
	for (let depth = 0; depth < 16; depth += 1) {
		const parent = header?.parentSession;
		if (typeof parent !== 'string' || parent === '') return currentId;
		currentId = parent;
		const parentSession = sessions?.get?.(parent);
		if (parentSession === undefined) return currentId;
		header = parentSession.header ?? (typeof parentSession.requestHeader === 'function' ? parentSession.requestHeader() : undefined);
	}
	return currentId;
}

/**
 * Pure check: is a session enabled under the given enablement state?
 * Sessions with NO stored entry default to `true` (legacy sessions stay enabled).
 *
 * @param {{ newSessionEnabled?: boolean, sessions?: Record<string, boolean> }} state
 * @param {string | undefined} sessionId
 * @returns {boolean}
 */
export function isSessionEnabled(state, sessionId) {
	if (typeof sessionId !== 'string' || sessionId === '') return state?.newSessionEnabled !== false;
	const map = state?.sessions;
	if (map !== undefined && map !== null && Object.hasOwn(map, sessionId)) {
		return map[sessionId] === true;
	}
	return true;
}

/**
 * Whether a session is still brand-new (no prior completed turn / assistant
 * output), meaning its first `agent/pre-step` should freeze `newSessionEnabled`.
 *
 * @param {object | undefined} session
 * @returns {boolean}
 */
export function isFreshSession(session) {
	if (session === undefined || session === null) return false;
	if (typeof session.snapshotEvents !== 'function') return false;
	let events;
	try {
		events = session.snapshotEvents();
	} catch {
		return false;
	}
	if (!Array.isArray(events)) return false;
	for (const ev of events) {
		if (ev?.type === 'assistant/message' || ev?.type === 'turn/end') return false;
	}
	return true;
}

/**
 * Full active check used across every hook and prompt section.
 * Priority: `minimal` hard-isolation ALWAYS wins over any enablement state.
 *
 * @param {object | undefined} ctxOrHost
 * @param {{ newSessionEnabled?: boolean, sessions?: Record<string, boolean> }} state
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isPluginActiveForAgent(ctxOrHost, state, agent) {
	if (agent === undefined || agent === null) return false;
	if (isMinimalAgent(ctxOrHost, agent)) return false;
	const rootId = rootSessionIdOf(ctxOrHost, agent.session);
	return isSessionEnabled(state, rootId);
}

/**
 * Helper to create a live enablement controller backed by the plugin's
 * volatile `enablement` Config ref and optional `settings` service.
 *
 * @param {{ initial?: object, readLive?: () => object, writeSettings?: (next: object) => Promise<void>, onChange?: (next: object) => void }} options
 */
export function createEnablementController(options = {}) {
	let fallback = normalizeEnablement(options.initial);
	let writeFn = typeof options.writeSettings === 'function' ? options.writeSettings : null;
	const onChange = typeof options.onChange === 'function' ? options.onChange : null;
	let writeSeq = 0;

	const get = () => {
		if (writeSeq === 0 && typeof options.readLive === 'function') {
			try {
				const live = options.readLive();
				if (live !== undefined && live !== null) {
					return normalizeEnablement(live);
				}
			} catch {
				// fall back to in-memory copy
			}
		}
		return { newSessionEnabled: fallback.newSessionEnabled, sessions: { ...fallback.sessions } };
	};

	const persist = async (next) => {
		const normalized = normalizeEnablement(next);
		fallback = normalized;
		writeSeq += 1;
		if (writeFn !== null) {
			try {
				await writeFn(normalized);
			} catch {
				// Keep the in-memory update active even if settings persistence is unavailable.
			}
		}
		if (onChange !== null) onChange(normalized);
		return normalized;
	};

	return {
		get,
		setWriter(fn) {
			writeFn = typeof fn === 'function' ? fn : null;
		},
		async setDefault(enabled) {
			if (typeof enabled !== 'boolean') throw new Error('`enabled` must be a boolean');
			const cur = get();
			return persist({ ...cur, newSessionEnabled: enabled });
		},
		async setSession(sessionId, enabled) {
			if (typeof sessionId !== 'string' || sessionId.trim() === '') {
				throw new Error('`sessionId` must be a non-empty string');
			}
			if (typeof enabled !== 'boolean') throw new Error('`enabled` must be a boolean');
			const cur = get();
			return persist({
				...cur,
				sessions: { ...cur.sessions, [sessionId]: enabled }
			});
		},
		/**
		 * Freeze `newSessionEnabled` for a brand-new root non-minimal session on its
		 * first step. Returns the effective boolean state for this session.
		 */
		freezeIfFresh(ctxOrHost, agent) {
			if (agent === undefined || agent === null) return false;
			if (isMinimalAgent(ctxOrHost, agent)) return false;
			const session = agent.session;
			if (session === undefined || typeof session.id !== 'string' || session.id === '') return false;
			// Only freeze root sessions (subagents inherit parent state).
			const header = session.header ?? (typeof session.requestHeader === 'function' ? session.requestHeader() : undefined);
			if (header !== undefined && !isRootSessionHeader(header)) {
				return isPluginActiveForAgent(ctxOrHost, get(), agent);
			}
			const cur = get();
			if (Object.hasOwn(cur.sessions, session.id)) {
				return cur.sessions[session.id] === true;
			}
			if (!isFreshSession(session)) {
				return true;
			}
			const frozen = cur.newSessionEnabled !== false;
			const next = { ...cur, sessions: { ...cur.sessions, [session.id]: frozen } };
			fallback = next;
			if (writeFn !== null) {
				void Promise.resolve(writeFn(next)).catch(() => {});
			}
			if (onChange !== null) onChange(next);
			return frozen;
		},
		isActive(ctxOrHost, agent) {
			return isPluginActiveForAgent(ctxOrHost, get(), agent);
		}
	};
}

/** One JSON response. */
function writeJson(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' });
	res.end(JSON.stringify(body));
}

/** Parse bounded JSON body. */
async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_JSON_BODY_BYTES) return undefined;
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		return undefined;
	}
}

/**
 * Build the three loopback routes for the enablement panel and mode chip:
 *   GET  /api/dsh-cursor-modes/enablement/status
 *   POST /api/dsh-cursor-modes/enablement/set-default
 *   POST /api/dsh-cursor-modes/enablement/set-session
 *
 * Enumerates unarchived root sessions using `workspaceRegistry`, mirroring
 * `dsh-unrestricted/src/node.js` and `lib/memory-routes.js`.
 *
 * @param {ReturnType<typeof createEnablementController>} controller
 * @param {() => object | undefined} registryOf
 * @param {() => object | undefined} hostOf
 * @param {(sessionId: string) => Promise<string | undefined>} titleOf
 */
async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const i = next;
			next += 1;
			if (i >= items.length) return;
			results[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return results;
}

export function makeEnablementRoutes(controller, registryOf, hostOf, titleOf, prefetchTitles) {
	const listSessions = async (state) => {
		const registry = typeof registryOf === 'function' ? registryOf() : undefined;
		if (registry === undefined || registry === null || typeof registry.list !== 'function') {
			return [];
		}
		const host = typeof hostOf === 'function' ? hostOf() : undefined;
		const sessionsSvc = host?.get?.('sessions') ?? host?.sessions;
		const presetSvc = host?.get?.('agentPresets') ?? host?.agentPresets;
		const agentBySessionId = new Map();
		try {
			for (const agentObj of host?.get?.('agents')?.list?.() ?? []) {
				const sid = agentObj?.session?.id;
				if (typeof sid === 'string' && sid !== '') agentBySessionId.set(sid, agentObj);
			}
		} catch {}
		const archived = new Set(registry.archivedSessionIds ?? []);
		const workspaces = registry.list() ?? [];
		const candidates = [];
		for (const workspace of workspaces) {
			let ids;
			try {
				ids = workspace.sessionIds ?? [];
			} catch {
				continue;
			}
			for (const id of ids) {
				if (archived.has(id)) continue;
				candidates.push({ id, workspace });
			}
		}
		// Read headers with bounded concurrency instead of serializing 300+ reads.
		const withHeaders = await mapLimit(candidates, 16, async ({ id, workspace }) => {
			let header;
			try {
				header = await registry.readSessionHeader(id);
			} catch {
				return null;
			}
			if (!isRootSessionHeader(header)) return null;
			return { id, workspace, header };
		});
		const roots = withHeaders.filter((item) => item !== null);
		if (typeof prefetchTitles === 'function' && roots.length > 0) {
			try {
				await prefetchTitles(roots.map((r) => r.id));
			} catch {}
		}
		const rows = await mapLimit(roots, 16, async ({ id, workspace, header }) => {
			let title = null;
			if (typeof titleOf === 'function') {
				try {
					const found = await titleOf(id);
					if (typeof found === 'string' && found !== '') title = found;
				} catch {
					// leave null
				}
			}
			const liveSession = sessionsSvc?.get?.(id);
			let presetId;
			if (typeof header?.agentPreset === 'string' && header.agentPreset !== '') {
				presetId = header.agentPreset;
			} else if (typeof header?.preset === 'string' && header.preset !== '') {
				presetId = header.preset;
			} else if (typeof liveSession?.projectionValues?.agentPreset === 'string') {
				presetId = liveSession.projectionValues.agentPreset;
			} else if (presetSvc !== undefined && typeof presetSvc.composedPreset === 'function') {
				const agentObj = agentBySessionId.get(id);
				if (agentObj?.ctx !== undefined) {
					try {
						const composed = presetSvc.composedPreset(agentObj.ctx);
						if (typeof composed === 'string' && composed !== '') presetId = composed;
					} catch {
						// ignore
					}
				}
			}
			const minimal = isMinimalPreset(presetId);
			const explicit = Object.hasOwn(state.sessions, id);
			const enabled = !minimal && isSessionEnabled(state, id);
			return {
				sessionId: id,
				title,
				workspaceId: workspace.id,
				workspaceName: workspace.title,
				createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
				cwd: typeof header.cwd === 'string' ? header.cwd : '',
				presetId: presetId ?? null,
				isMinimal: minimal,
				enabled,
				explicit
			};
		});
		rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
		return rows;
	};

	const litePayload = () => {
		const state = controller.get();
		return {
			newSessionEnabled: state.newSessionEnabled,
			map: { ...state.sessions }
		};
	};

	const statusPayload = async (lite = false) => {
		if (lite) return litePayload();
		const state = controller.get();
		const sessions = await listSessions(state);
		return {
			newSessionEnabled: state.newSessionEnabled,
			map: { ...state.sessions },
			sessions
		};
	};

	return [
		{
			kind: 'exact',
			path: ENABLEMENT_STATUS_PATH,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
					return;
				}
				if (req.method !== 'GET') {
					writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed' });
					return;
				}
				let lite = false;
				try {
					const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
					lite = parsed.searchParams.get('lite') === '1';
				} catch {}
				try {
					writeJson(res, 200, { ok: true, value: await statusPayload(lite) });
				} catch (error) {
					writeJson(res, 500, { ok: false, code: 'status-failed', message: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: 'exact',
			path: ENABLEMENT_DEFAULT_PATH,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
					return;
				}
				if (req.method !== 'POST') {
					writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed' });
					return;
				}
				const body = await readJsonBody(req);
				if (typeof body !== 'object' || body === null || typeof body.enabled !== 'boolean') {
					writeJson(res, 400, { ok: false, code: 'invalid-body', message: '`enabled` boolean is required' });
					return;
				}
				try {
					await controller.setDefault(body.enabled);
					writeJson(res, 200, { ok: true, value: litePayload() });
				} catch (error) {
					writeJson(res, 500, { ok: false, code: 'write-failed', message: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: 'exact',
			path: ENABLEMENT_SESSION_PATH,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
					return;
				}
				if (req.method !== 'POST') {
					writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed' });
					return;
				}
				const body = await readJsonBody(req);
				if (typeof body !== 'object' || body === null || typeof body.sessionId !== 'string' || body.sessionId.trim() === '' || typeof body.enabled !== 'boolean') {
					writeJson(res, 400, { ok: false, code: 'invalid-body', message: '`sessionId` string and `enabled` boolean are required' });
					return;
				}
				try {
					await controller.setSession(body.sessionId.trim(), body.enabled);
					writeJson(res, 200, { ok: true, value: litePayload() });
				} catch (error) {
					writeJson(res, 500, { ok: false, code: 'write-failed', message: error instanceof Error ? error.message : String(error) });
				}
			}
		}
	];
}

export { GATE_SETTINGS_NS };
