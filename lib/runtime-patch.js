/**
 * The runtime patch that makes a rename visible, and its undo.
 *
 * ## One name, one seam
 *
 * A rename lives only in this plugin's table (lib/names.js). The UI card and the
 * model's list_agents row BOTH read the parent's 'subagentCatalog' projection,
 * whose value IS the wire view, and listChildren() resolves names out of it.
 * Wrapping 'registration.def.wire.view' therefore reaches every reader at once:
 *
 *   L3  the catalog row (list_agents AND the UI)  registration.def.wire.view
 *                                                 wrapped: the official view runs,
 *                                                 archived ids are dropped, then
 *                                                 ids get their name and label
 *
 * There is deliberately no name-RESOLUTION patch. A rename is a rename, not an
 * alias: send_message and the model-state tools resolve through the official
 * resolveName, which reads this same rewritten wire view, so the CURRENT name
 * resolves and the old one does not. Rewriting old names in front of the
 * official resolver (the former L2) was the alias mechanism and is gone.
 *
 * ## Why the wire view is enough
 *
 * 'viewCell()' reads 'registration.def.wire' on EVERY call
 * (dsh-session-projection lib/index.js:584-589), and so do the two other read
 * paths (viewCheckpoint:383, restore:432) - replacing 'def.wire.view' therefore
 * changes every consumer at once, and 'wire.viewSchema.parse' still validates our
 * output in the original call site. A name the official schema rejects cannot
 * reach a consumer: it is refused there, not silently stored.
 *
 * ## The archive filter rides on the same seam, and runs first
 *
 * The same wrapper also drops the ids in archivedIdUnion() - this plugin's manifest
 * UNION workspaceRegistry.archivedSessionIds. The union is what keeps the UI
 * identical to the static client patch this replaces: that patch only knew the
 * registry list, while the list_agents filter only knew the manifest, so hiding what
 * EITHER calls archived cannot make a card re-appear.
 *
 * Filtering runs BEFORE the rename on purpose: 'catalogOf' in lib/rename.js reads
 * this same wire view for its sibling-name check, so an archived child stops
 * counting as a sibling - an archived child must not keep reserving a name. Filtering
 * array ELEMENTS cannot disturb wire.viewSchema.parse, which validates each entry,
 * never the array length.
 *
 * ## The two disciplines
 *
 *   1. the original is kept, and restore only writes when our wrapper is still
 *      the current value - another plugin's patch on top is never stomped on;
 *   2. a layer that cannot be installed is a WARN plus that layer skipped, never
 *      an exception: the plugin must load and the other layers must work;
 *   3. every entry point retries (ensure is idempotent): the projection is
 *      registered by dsh-subagent, which may mount after this plugin.
 *
 * @module dsh-subagent-manager/runtime-patch
 */
import { archivedIdUnion, filterCatalogEntries } from './hide-archived.js';
import { readNames, rewriteCatalogEntries } from './names.js';

/** The projection key the UI reads a parent's subagent rows from. */
export const CATALOG_KEY = 'subagentCatalog';

/**
 * Write one property and prove it took.
 *
 * Two installers on purpose: a service reached through the harness's accessor can
 * be a read-only view whose set trap returns true and stores nothing, so the
 * read-back - not the absence of a throw - is the proof.
 * @returns whether the value reads back.
 */
function installProperty(target, key, value) {
	try { target[key] = value; } catch { /* the view may refuse out loud; defineProperty is next */ }
	if (target[key] !== value) {
		try { Object.defineProperty(target, key, { value, configurable: true, writable: true }); } catch { /* refuses both */ }
	}
	return target[key] === value;
}

/**
 * Put the original back, but only while ours is what is installed.
 * @returns whether the original reads back.
 */
function restoreProperty(target, key, current, original) {
	if (target[key] !== current) return false;
	try { target[key] = original; } catch { /* accessor-only property: defineProperty is next */ }
	if (target[key] !== original) {
		try { Object.defineProperty(target, key, { value: original, configurable: true, writable: true }); } catch { /* nothing more to try */ }
	}
	return target[key] === original;
}

/**
 * Wrap the subagentCatalog wire view: drop archived ids, then rename and relabel
 * what is left (the name is the row; the label is the interface's first line).
 * @param registration - the registry's registration object for that key.
 * @param readStore - table reader.
 * @param readArchived - archived-id reader (a seam for the self-check).
 * @returns { installed, reason?, restore? }
 */
export function wrapCatalogView(registration, readStore = readNames, readArchived = () => new Set()) {
	const wire = registration?.def?.wire;
	if (wire === undefined || wire === null) return { installed: false, reason: 'registration.def.wire is absent' };
	const original = wire.view;
	if (typeof original !== 'function') return { installed: false, reason: 'registration.def.wire.view is not a function' };
	const wrapped = function catalogViewWithNamesAndArchive(state) {
		// Archive first, then rewrite: an archived child must not keep a row or a name.
		const visible = filterCatalogEntries(original.call(this, state), readArchived());
		return rewriteCatalogEntries(visible, readStore());
	};
	if (!installProperty(wire, 'view', wrapped)) {
		return { installed: false, reason: 'the wire.view property refused the assignment and defineProperty' };
	}
	return {
		installed: true,
		restore: () => restoreProperty(wire, 'view', wrapped, original)
	};
}

/** The registration for one key, by key first and by scanning second. */
function registrationOf(registrations, key) {
	try {
		const direct = registrations.get?.(key);
		if (direct !== undefined && direct !== null) return direct;
	} catch { /* not a Map-shaped view: scan below */ }
	try {
		for (const registration of registrations.values?.() ?? []) {
			if (registration?.def?.key === key) return registration;
		}
	} catch { /* unreachable */ }
	return undefined;
}

/**
 * The install bookkeeping: idempotent 'ensure', one warn per layer, and one undo
 * that returns every patched property to its original.
 * @param options - host: the inject-group host (for the services and the archive
 *   set); log: a logger; readStore: table reader; readArchived: archived-id reader
 *   (both seams for the self-check).
 */
export function createNamePatches({ host, log, readStore = readNames, readArchived = () => archivedIdUnion(host) } = {}) {
	let patchedRegistrations = new WeakSet();
	const restores = [];
	let skippedCatalog;
	let catalogInstalls = 0;

	/** stderr for a skip (launcher.err.log), plus the logger when the host has one. */
	const warn = (layer, reason, consequence) => {
		const text = '[subagent-manager] names patch ' + layer + ' SKIPPED: ' + reason + ' — ' + consequence;
		console.warn(text);
		try { log?.warn?.(text); } catch { /* a logger that throws must not matter here */ }
	};

	/** The caller's own scope first: a preset-scoped service is not on the plugin host. */
	const serviceFrom = (agent, key) => {
		try {
			const scoped = agent?.ctx?.get?.(key);
			if (scoped !== undefined && scoped !== null) return scoped;
		} catch { /* the caller's scope does not expose it; fall through */ }
		try { return host?.get?.(key); } catch { return undefined; }
	};

	/* L3: the subagentCatalog wire view. */
	const ensureCatalogView = () => {
		if (skippedCatalog !== undefined) return;
		const registry = serviceFrom(undefined, 'sessionProjections');
		if (registry === undefined || registry === null) return; // the projection service is not up yet
		const registrations = registry.registrations ?? registry.viewCells;
		if (registrations === undefined || registrations === null || typeof registrations.get !== 'function') {
			skippedCatalog = 'the sessionProjections registry has no readable registrations map ('
				+ String(registry?.constructor?.name ?? 'unknown object') + ')';
			warn('L3 subagentCatalog wire.view', skippedCatalog, 'the UI keeps showing the old name');
			return;
		}
		const registration = registrationOf(registrations, CATALOG_KEY);
		if (registration === undefined) return; // dsh-subagent has not registered it yet: retried
		if (patchedRegistrations.has(registration)) return;
		const attempt = wrapCatalogView(registration, readStore, readArchived);
		if (attempt.installed !== true) {
			skippedCatalog = attempt.reason;
			warn('L3 subagentCatalog wire.view', skippedCatalog, 'the UI keeps showing the old name');
			return;
		}
		patchedRegistrations.add(registration);
		restores.push(attempt.restore);
		catalogInstalls += 1;
		console.log('[subagent-manager] names patch L3 installed: subagentCatalog wire.view filters archived ids (manifest ∪ workspaceRegistry) then rewrites names and labels (archived cards stay hidden; the UI first line, the list_agents row and send_message resolution all read this value)');
	};

	/** What each layer is, right now. */
	const status = () => ({
		catalogView: skippedCatalog !== undefined ? 'skipped' : catalogInstalls > 0 ? 'installed' : 'pending'
	});

	/**
	 * Install whatever is reachable right now. Idempotent; never throws.
	 * @param agent - the calling agent, whose scope may reach the services first.
	 */
	const ensure = (agent) => {
		try { ensureCatalogView(); } catch (error) { warn('L3 subagentCatalog wire.view', String(error), 'the UI keeps showing the old name'); }
		return status();
	};

	/** Unload: put every original back, and forget so a reload starts clean. */
	const restoreAll = () => {
		for (const restore of restores.splice(0)) {
			try { restore(); } catch { /* an undo that cannot run leaves the original in place anyway */ }
		}
		catalogInstalls = 0;
		patchedRegistrations = new WeakSet();
	};

	return { ensure, restoreAll, status };
}
