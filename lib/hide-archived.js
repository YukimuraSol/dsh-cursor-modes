/**
 * Keep ARCHIVED subagents out of list_agents.
 *
 * ## The bug this closes
 *
 * subagent_archive moves a child's session directory into sessions-archive and
 * writes the official archive mark, so the card disappears from the parent
 * conversation and the session disappears from the session lists. list_agents does
 * not read the session store for its ROWS - it walks each parent's durable
 * subagent catalog (dsh-subagent/src/list-children.ts:67-130), and a catalog entry
 * whose session directory is gone makes the recursive child read throw, which that
 * walker records as a diagnostic row with reason 'unavailable' (:106-114). On the
 * 3080 instance that turned into 789 rows for 789 archived children: every
 * archived subagent is still listed, permanently, as unavailable.
 *
 * ## The fix: wrap the service, do not edit the kernel
 *
 * list_agents calls ctx.subagents.listDescendants(root.id, exec.signal)
 * (dsh-tool-subagent-control/lib/index.js:71), so the method on that object is the
 * one seam every caller shares. The wrap awaits the original and drops only the
 * rows whose id is in the archive set. Nothing in node_modules is touched, so an
 * upgrade cannot silently drop the behaviour (it would simply stop wrapping, which
 * the load-time log line reports).
 *
 * Assignment feasibility is CHECKED, not assumed: an accessor-only or frozen
 * property fails to take the assignment, and a silent failure would be invisible
 * forever. mountArchivedFilter() re-reads the property after writing it and
 * reports installed true/false. When it is false the caller installs the fallback
 * (a tools/post-execute filter on list_agents, see index.js), which reaches the
 * same result one layer higher.
 *
 * ## ONE id set: manifest UNION workspace registry
 *
 *   a) this plugin's own manifest (sessions-archive/manifest.json): exactly the
 *      sessions we moved. Precise, and it is what the archive action maintains.
 *   b) workspaceRegistry.archivedSessionIds: broader - it also covers marks made
 *      by dsh-archive-manager.
 *
 * The two used to be a priority order, so that list_agents only knew the manifest
 * while the subagentCatalog wire view knew the union; the ids the wrap missed were
 * covered by the post-execute fallback, i.e. half the rule lived in each of two
 * places and either could be changed alone without the other noticing. One union
 * now answers for both, and `source` still names who answered (`manifest` /
 * `workspace` / `union` / `none`) for the wrap's log line.
 *
 * The manifest half is cached by manifest.js (mtime + size, cleared by
 * writeManifest), so the union does not make every list_agents pay a second file
 * read: archiving still takes effect on the next list_agents because the archive
 * action moves mtime. `cached` carries that verdict into the same log line, so
 * whether the cache is actually working is visible instead of assumed.
 *
 * @module dsh-subagent-manager/hide-archived
 */
import { readManifestInfo } from './manifest.js';

/**
 * The ids to hide: manifest UNION workspaceRegistry.archivedSessionIds, plus
 * which source answered and whether the manifest came from its cache.
 * @param host - the inject-group host, for the workspace registry.
 * @param readInfo - manifest reader returning `{ rows, cached }` (a seam for the
 *   self-check; a plain rows reader is tolerated).
 */
export function archivedIdSet(host, readInfo = readManifestInfo) {
	const ids = new Set();
	let manifestRows = 0;
	let workspaceRows = 0;
	let cached = false;
	try {
		const read = readInfo();
		const rows = Array.isArray(read) ? read : read?.rows;
		if (!Array.isArray(read)) cached = read?.cached === true;
		for (const row of rows ?? []) {
			if (typeof row?.id !== 'string') continue;
			ids.add(row.id);
			manifestRows++;
		}
	} catch {
		/* no manifest yet, or an unreadable one: the registry below still answers */
	}
	try {
		const registry = host?.get?.('workspaceRegistry');
		for (const id of registry?.archivedSessionIds ?? []) {
			if (typeof id !== 'string') continue;
			ids.add(id);
			workspaceRows++;
		}
	} catch {
		/* no registry on this host: the manifest alone answers */
	}
	const source = manifestRows > 0
		? (workspaceRows > 0 ? 'union' : 'manifest')
		: (workspaceRows > 0 ? 'workspace' : 'none');
	return { ids, source, count: ids.size, cached };
}

/**
 * The ids EITHER source calls archived - the same union, ids only.
 *
 * Kept as its own name because the subagentCatalog wire view reads it
 * (runtime-patch.js) and the answer it needs is exactly archivedIdSet()'s set;
 * a second implementation is what let the two paths drift apart in the first place.
 * @param host - the inject-group host, for the workspace registry.
 * @param readInfo - manifest reader (a seam for the self-check).
 */
export function archivedIdUnion(host, readInfo = readManifestInfo) {
	return archivedIdSet(host, readInfo).ids;
}

/**
 * Drop archived entries from the subagentCatalog wire view.
 *
 * Applied BEFORE the rename rewrite (see lib/runtime-patch.js): an archived child
 * must not keep occupying a row or a name - catalogOf() reads this same wire view,
 * so its sibling-name check stops seeing the archived child. Filtering array
 * ELEMENTS cannot break wire.viewSchema.parse (it validates entries, not the count).
 * @param entries - subagentCatalog wire entries.
 * @param ids - archived session ids, either source (see archivedIdUnion).
 */
export function filterCatalogEntries(entries, ids) {
	if (!Array.isArray(entries) || ids.size === 0) return entries;
	const kept = entries.filter(entry => !(typeof entry?.id === 'string' && ids.has(entry.id)));
	return kept.length === entries.length ? entries : kept;
}

/**
 * Drop archived rows and fix the parents they leave childless.
 *
 * hasChildren is a fact the walker computes from the catalog, which still lists
 * an archived child; without the repair a parent would claim children that are no
 * longer listed anywhere. It is recomputed here, in the wrap, so the row the model
 * sees is consistent with the rows below it.
 * @param rows - SubagentDescendantListEntry array from the original call.
 * @param ids - archived session ids.
 */
export function filterArchived(rows, ids) {
	if (!Array.isArray(rows) || ids.size === 0) return rows;
	const kept = [];
	let dropped = 0;
	for (const row of rows) {
		if (typeof row?.id === 'string' && ids.has(row.id)) {
			dropped++;
			continue;
		}
		kept.push(row);
	}
	if (dropped === 0) return rows;
	const parents = new Set();
	for (const row of kept) if (typeof row?.parentId === 'string') parents.add(row.parentId);
	return kept.map(row => row?.kind === 'child' && row.hasChildren === true && !parents.has(row.id)
		? { ...row, hasChildren: false }
		: row);
}

/**
 * Filter one list_agents result value against the archive set.
 *
 * The fallback path: when the service method cannot be wrapped, the same filter is
 * applied to the tool's own result. The list_agents value is an array of rows that
 * carry name / status; a row that is unavailable AND whose name is an archived
 * session id is one we moved. A row is never dropped on status alone - a genuinely
 * corrupt session must stay visible.
 * @param value - the list_agents result value.
 * @param ids - archived session ids.
 */
export function filterListAgentsValue(value, ids) {
	if (!Array.isArray(value) || ids.size === 0) return value;
	const kept = value.filter(row => !(typeof row?.name === 'string' && ids.has(row.name)));
	return kept.length === value.length ? value : kept;
}

/**
 * Wrap one listDescendants method so archived children stop being listed.
 *
 * Takes the SERVICE, not a context, because the service is not always reachable
 * from this plugin's own scope: dsh-subagent can be mounted inside an agent preset,
 * where a profile-level plugin sees nothing (measured on 4000: host.get('subagents')
 * was undefined at mount AND on every tools/change). The callers that do hold a
 * reachable copy are the agents themselves (agent.ctx), so the index passes the
 * service in from there.
 * @param service - the object that owns listDescendants.
 * @param host - the inject-group host, for the archive set.
 * @param log - a logger, optional.
 */
export function wrapListDescendants(service, host, log) {
	if (service === undefined || service === null) return { installed: false, reason: 'no subagents service' };
	const original = service.listDescendants;
	if (typeof original !== 'function') return { installed: false, reason: 'listDescendants is not a function' };

	let reported = false;
	const wrapped = async function listDescendantsWithoutArchived(rootSessionId, signal) {
		const rows = await original.call(this, rootSessionId, signal);
		const { ids, source, cached } = archivedIdSet(host);
		const filtered = filterArchived(rows, ids);
		if (!reported) {
			reported = true;
			// stdout, like the boot line: ctx.logger.info never reaches web-start.log.
			console.log('[subagent-manager] list_agents wrap ran: rows ' + rows.length + ' -> ' + filtered.length
				+ ', archive set ' + ids.size + ' (' + source + ', cached: ' + (cached ? 'yes' : 'no') + ')');
		}
		return filtered;
	};

	// Two ways to install, because the plain one can be silently swallowed: a
	// service reached through the harness's own accessor is a read-only view whose
	// set trap returns true and stores nothing (measured on 4000: 108 SubagentRuntime
	// instances, every plain assignment read back unchanged, no throw).
	try {
		service.listDescendants = wrapped;
	} catch (error) {
		return { installed: false, reason: 'assignment threw: ' + String(error) };
	}
	if (service.listDescendants !== wrapped) {
		try {
			Object.defineProperty(service, 'listDescendants', { value: wrapped, configurable: true, writable: true });
		} catch { /* a view that refuses both is simply not ours to change */ }
	}
	if (service.listDescendants !== wrapped) {
		return { installed: false, reason: 'the service view is read-only (assignment and defineProperty both discarded)' };
	}
	const restore = () => {
		try {
			if (service.listDescendants === wrapped) service.listDescendants = original;
		} catch (error) {
			log?.warn?.('dsh-subagent-manager: could not restore subagents.listDescendants: ' + String(error));
		}
	};
	return { installed: true, restore, source: () => archivedIdSet(host) };
}

/**
 * Wrap ctx.subagents.listDescendants when this host can see the service.
 * @param host - the inject-group host.
 * @param log - a logger (host.logger), optional.
 * @returns { installed, reason?, restore?, source? } - installed true only when the
 *   assignment is proven to have taken effect.
 */
export function mountArchivedFilter(host, log) {
	const subagents = host.get?.('subagents');
	if (subagents === undefined || subagents === null) return { installed: false, reason: 'no subagents service on this host' };
	return wrapListDescendants(subagents, host, log);
}
