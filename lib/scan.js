/**
 * `scan`: count the calling session's own descendant subagent sessions.
 *
 * The scope is deliberately not a parameter. The tool exists to clean up the
 * batch one task delegated, so the candidate set is exactly the caller's
 * descendants — a workspace-wide count would only invite "should I archive
 * those 1622?" and there is no switch to ask for it.
 *
 * Two sources, joined on the session id:
 *
 *   · the persistence service → every header in one pass, which is the only
 *     place `parentSession` lives (`list()` reads ONE Zstd frame per session,
 *     never the whole log; 2745 sessions in 1.8 s measured on 3080).
 *   · the directory tree → how many bytes a session directory occupies
 *     (`layout.js`), looked up only for ids that are already descendants.
 *
 * Lineage is rebuilt in memory: parent → children, then a BFS from the caller.
 * The caller itself is never a descendant of itself, so it can never be counted.
 *
 * The scan is a snapshot, not a lock: a session archived while it runs simply
 * disappears from the next scan.
 *
 * @module dsh-subagent-archive/scan
 */
import { statSync } from 'node:fs';
import { dirBytes, isRootSessionDir, listSessionDirs } from './layout.js';
import { refuseFresh, refuseNotSubagent, refuseRootByDirName } from './guards.js';

const MB = 1048576;

/** Local calendar day of an epoch-millisecond timestamp, as `YYYY-MM-DD`. */
function dayOf(epochMs) {
	if (!Number.isFinite(epochMs)) return 'unknown';
	const d = new Date(epochMs);
	const pad = (n) => String(n).padStart(2, '0');
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/**
 * Header, artifact path and size for every stored session, via the persistence
 * service. Returns an empty map when the service is not mounted here, which the
 * caller reports as "lineage unavailable" rather than guessing descendants.
 *
 * Exported so `archive` derives its candidate set from exactly the same
 * headers, and therefore the same scope, as `scan`.
 *
 * @param persistence - the `sessionPersistence` service, or undefined.
 */
export async function headersOf(persistence) {
	if (persistence === undefined || typeof persistence.list !== 'function') return new Map();
	const snapshots = await persistence.list();
	const map = new Map();
	for (const snapshot of snapshots ?? []) {
		const id = snapshot?.header?.id;
		if (typeof id !== 'string') continue;
		map.set(id, {
			header: snapshot.header,
			path: snapshot.location?.path,
			sizeBytes: snapshot.sizeBytes
		});
	}
	return map;
}

/**
 * Every descendant of `callerId`, at any depth, from the headers alone.
 *
 * The relation is `parentSession`: a direct child of the caller, a child of
 * that child, and so on. A header whose parent is unknown contributes nothing
 * here (its own subtree is still reachable through the headers that do carry a
 * parent). Cycles are cut by the visited set, and the caller is never added, so
 * the caller cannot appear in its own descendant set.
 *
 * @param headers - id → `{ header }` map from {@link headersOf}.
 * @param callerId - the session that issued the tool call.
 * @returns the descendant ids, in breadth-first order.
 */
export function descendantsOf(headers, callerId) {
	const children = new Map();
	for (const [id, known] of headers) {
		const parent = known?.header?.parentSession;
		if (typeof parent !== 'string' || parent === '') continue;
		const bucket = children.get(parent) ?? [];
		bucket.push(id);
		children.set(parent, bucket);
	}
	const out = new Set();
	const queue = [callerId];
	while (queue.length > 0) {
		const current = queue.shift();
		for (const child of children.get(current) ?? []) {
			if (child === callerId || out.has(child)) continue;
			out.add(child);
			queue.push(child);
		}
	}
	return out;
}

/**
 * Byte size of one session directory, counted from its own entries.
 *
 * @param dir - absolute session directory, or undefined when the session has no
 *   directory on disk any more.
 * @param fallback - `sizeBytes` reported by persistence.
 */
function bytesOf(dir, fallback) {
	const total = dir === undefined ? 0 : dirBytes(dir);
	return total > 0 ? total : (Number.isFinite(fallback) ? fallback : 0);
}

/**
 * Run one scan over the caller's descendants.
 *
 * @param options - `{ persistence, callerId, liveIds }`.
 * @returns `{ caller, subagentSessions, totalBytes, byDay, unreadable, refused }`.
 */
export async function scan(options) {
	const { persistence, callerId, liveIds } = options;
	if (typeof callerId !== 'string' || callerId === '') {
		return { error: 'scan needs the calling session id (exec.agent was undefined): a descendant set cannot be derived without it' };
	}
	const now = Date.now();
	const headers = await headersOf(persistence);
	const report = {
		caller: callerId,
		subagentSessions: 0,
		totalBytes: 0,
		byDay: [],
		unreadable: [],
		refused: []
	};
	if (headers.size === 0) {
		report.note = persistence === undefined
			? 'sessionPersistence service is not mounted in this host: lineage is unavailable, so nothing is counted'
			: 'no readable session headers: lineage is unavailable, so nothing is counted';
		return withMegabytes(report);
	}

	// Only descendants are candidates, so the directory walk is used as a lookup
	// table and never as the source of the candidate set.
	const dirById = new Map();
	for (const entry of listSessionDirs()) dirById.set(entry.id, entry);
	const dayMap = new Map();

	for (const id of descendantsOf(headers, callerId)) {
		const known = headers.get(id);
		const entry = dirById.get(id);
		const bytes = bytesOf(entry?.dir, known?.sizeBytes);

		if (known === undefined) {
			// ⑤ No header: lineage is undecidable, so the session is left alone and
			//   reported by name. Never guessed into either bucket.
			report.unreadable.push({
				id,
				reason: 'no readable header for this session (log missing, malformed, or an unsupported format version)'
			});
			continue;
		}

		const dirNameRefusal = refuseRootByDirName(id);
		if (dirNameRefusal !== undefined) {
			report.refused.push({ id, reason: dirNameRefusal });
			continue;
		}
		// ④ The caller is excluded by construction; the predicate stays here so the
		//   rule is also enforced at the point where a session is counted.
		if (id === callerId) {
			report.refused.push({ id, reason: '④ session is the caller itself' });
			continue;
		}
		const notSubagent = refuseNotSubagent(known.header);
		if (notSubagent !== undefined) {
			report.refused.push({ id, reason: notSubagent });
			continue;
		}
		if (liveIds.has(id)) {
			report.refused.push({ id, reason: '③ session is loaded in this process (a live agent)' });
			continue;
		}

		const fresh = refuseFresh(mtimeOf(known.path), now);
		if (fresh !== undefined) {
			report.refused.push({ id, reason: fresh });
			continue;
		}

		report.subagentSessions += 1;
		report.totalBytes += bytes;

		const day = dayOf(known.header?.createdAt);
		const bucket = dayMap.get(day) ?? { day, sessions: 0, bytes: 0 };
		bucket.sessions += 1;
		bucket.bytes += bytes;
		dayMap.set(day, bucket);
	}

	report.byDay = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
	return withMegabytes(report);
}

/** Last write time of one file, or NaN when it cannot be read. */
function mtimeOf(path) {
	if (typeof path !== 'string' || path === '') return Number.NaN;
	try {
		return statSync(path).mtimeMs;
	} catch {
		return Number.NaN;
	}
}

/** Add the rounded MB figures the operator reads at a glance. */
function withMegabytes(report) {
	const mb = (n) => Math.round((n / MB) * 10) / 10;
	return {
		...report,
		totalMB: mb(report.totalBytes),
		byDay: report.byDay.map((d) => ({ ...d, mb: mb(d.bytes) }))
	};
}
