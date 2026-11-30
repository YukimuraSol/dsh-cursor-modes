/**
 * The five refusals, as pure predicates.
 *
 * They are written as separate functions rather than inline `if`s because each
 * one has to be provable on its own: a refusal that cannot be demonstrated is
 * only a comment. `self-check-guards.mjs` exercises all five.
 *
 * The rule behind all of them is the same — **any layer that says "not a
 * subagent" wins, and anything that cannot be decided is skipped, never
 * guessed.** Refusal ⑤ is the important one: reading no header means we cannot
 * confirm lineage, so the session is left alone and reported.
 *
 * @module dsh-subagent-archive/guards
 */
import { ROOT_SESSION_PREFIX } from './layout.js';

/** How recently a file may have been written and still be considered unsettled. */
export const SETTLE_MS = 5 * 60 * 1000;

/**
 * ① A directory named `session-<uuid>` is a root session: never archived.
 * @param dirName - the session directory name.
 * @returns a refusal reason, or undefined when the name passes the fast filter.
 */
export function refuseRootByDirName(dirName) {
	return dirName.startsWith(ROOT_SESSION_PREFIX)
		? '① directory name starts with "' + ROOT_SESSION_PREFIX + '": this is a root session, never archived'
		: undefined;
}

/**
 * ② The only authoritative lineage test: the session header's `parentSession`.
 *
 * A fork records the session it was seeded from in the same field, so
 * `parentSession` alone is not proof of a subagent — `origin === 'subagent'`
 * or a positive `delegationDepth` is. A header that is missing entirely cannot
 * be decided here and is refused by ⑤, not by this predicate.
 *
 * @param header - the session header from the persistence listing.
 * @returns a refusal reason, or undefined when the header is a subagent.
 */
export function refuseNotSubagent(header) {
	if (header === undefined || header === null) return '⑤ session header unavailable: cannot confirm it is a subagent';
	const byOrigin = header.origin === 'subagent';
	const byDepth = typeof header.delegationDepth === 'number' && header.delegationDepth > 0;
	const byParent = typeof header.parentSession === 'string' && header.parentSession !== '';
	if (byOrigin || byDepth || byParent) return undefined;
	return '② header carries no parentSession, no origin "subagent" and no delegation depth: not a subagent';
}

/**
 * ③ A session in the live agent registry may still be appending: refuse.
 * @param id - the session id.
 * @param liveIds - ids from `ctx.get('agents').list()`.
 * @returns a refusal reason, or undefined when the session is not live.
 */
export function refuseLive(id, liveIds) {
	return liveIds.has(id)
		? '③ session is loaded in this process (a live agent): it may still be writing, refused'
		: undefined;
}

/**
 * ④ The calling session itself: refusing here is what keeps the tool from
 * moving the session that is running it.
 * @param id - the session id.
 * @param callerId - `exec.agent.id`.
 * @returns a refusal reason, or undefined when the ids differ.
 */
export function refuseSelf(id, callerId) {
	return callerId !== undefined && id === callerId
		? '④ session is the caller itself: a tool must not move the session running it'
		: undefined;
}

/**
 * ⑤ A log written within the last few minutes may still be settling: refuse.
 * @param mtimeMs - last write of the session's log artifact.
 * @param now - current epoch milliseconds.
 * @returns a refusal reason, or undefined when the file is old enough.
 */
export function refuseFresh(mtimeMs, now = Date.now()) {
	if (!Number.isFinite(mtimeMs)) return '⑤ session log has no readable mtime: cannot prove it is settled';
	return now - mtimeMs < SETTLE_MS
		? '⑤ session log was written less than 5 minutes ago: it may still be finishing, refused'
		: undefined;
}

/**
 * The first refusal that applies, in order, or undefined when the session may
 * be archived.
 *
 * @param candidate - `{ id, dirName, header, mtimeMs }`.
 * @param context - `{ callerId, liveIds, now }`.
 */
export function firstRefusal(candidate, context) {
	const { id, dirName, header, mtimeMs } = candidate;
	return refuseRootByDirName(dirName)
		?? refuseSelf(id, context.callerId)
		?? refuseLive(id, context.liveIds)
		?? refuseNotSubagent(header)
		?? refuseFresh(mtimeMs, context.now);
}
