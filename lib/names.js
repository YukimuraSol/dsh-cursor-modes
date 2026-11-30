/**
 * Durable display names and descriptions for subagents.
 *
 * ## Why a plugin-owned table instead of a catalog event
 *
 * A child's name is one fact: the 'name' field of the 'subagent/catalog' event
 * its parent recorded, and that event is append-only - no update, no delete.
 * Every reader takes the FIRST matching entry (resolveAgentPath '.find',
 * listDescendants' visited-set by id), so appending a second catalog event with
 * the new name ADDS a row instead of renaming: the old name still resolves and
 * the UI shows the same child twice. There is no write path in the official log
 * that means "rename", and this plugin does not invent one - it never rewrites
 * another session's log (the same rule as the archive half of this package).
 *
 * The name lives here instead, and the catalog wire view patch in
 * 'runtime-patch.js' makes it visible to the model's list_agents rows, name
 * resolution and the UI card at once (all three read that value).
 *
 * ## A rename is a rename, not an alias
 *
 * setName() OVERWRITES the name. The name a child leaves behind is not kept and
 * does not resolve any more: no reader rewrites it, and no table maps it back.
 * The old name is free for another child to take. A legacy 'aliases' field in an
 * older store file is ignored on read and dropped on the next write, so an
 * upgrade cannot resurrect old names.
 *
 * ## Shape
 *
 *   <DSH_HOME>/storages/subagent-manager/names.json
 *   { "version": 1,
 *     "names": { "<session id>": {
 *       "name": "code-reviewer",      // what everyone should see now
 *       "parentId": "session-...",    // the creator whose catalog holds the old name
 *       "description": "..."          // optional: replaces the catalog label
 *     } } }
 *
 * A finished or archived child needs no live Agent to be renamed; only this
 * table is written. 'description' is optional and additive - a version-1 reader
 * of an older file simply does not set a label.
 *
 * A missing, unreadable or corrupt file is an EMPTY table - the no-rename
 * default. A broken store must never make a subagent unreachable.
 *
 * @module dsh-subagent-manager/names
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Store location under DSH_HOME. */
export const STORE_FILE = join('storages', 'subagent-manager', 'names.json');

/** Absolute store path for one instance. */
export function storePath(home = process.env.DSH_HOME) {
	return join(home ?? '.', STORE_FILE);
}

/** The root agent's fixed name; no child may take it (official rule). */
export const ROOT_AGENT_NAME = 'lead';

/** One lower-case segment of at most 32 characters, exactly as dsh-subagent defines it. */
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;

/** Whether a string is a valid child name (same predicate the official schema enforces). */
export function isAgentName(value) {
	return typeof value === 'string' && NAME_PATTERN.test(value) && value !== ROOT_AGENT_NAME;
}

/**
 * Why a candidate name cannot be used, or undefined when it can.
 * @param value - candidate name.
 * @returns a model-facing reason, or undefined.
 */
export function nameError(value) {
	if (typeof value !== 'string' || value === '') return 'a name is required: 1-32 lower-case letters, digits or hyphens, starting with a letter';
	if (value === ROOT_AGENT_NAME) return 'the name ' + JSON.stringify(ROOT_AGENT_NAME) + ' is the root agent\'s own name; choose another';
	if (!NAME_PATTERN.test(value)) {
		return 'agent name ' + JSON.stringify(value) + ' is invalid; use 1-32 lower-case letters, digits, or hyphens starting with a letter, other than "' + ROOT_AGENT_NAME + '"';
	}
	return undefined;
}

/** Longest description this plugin accepts, in characters after trimming. */
export const DESCRIPTION_MAX = 200;

/**
 * Why a candidate description cannot be used, or undefined when it can.
 *
 * The official catalog types the field as a plain string with no length or
 * character rule (dsh-subagent lib/index.js:813-843, viewSchema :852-887), so a
 * label write can never be refused by the schema. The bound here is this
 * plugin's own: an empty label tells the model nothing on a list_agents row, and
 * a very long one crowds the row it sits in.
 * @param value - candidate description.
 * @returns a model-facing reason, or undefined.
 */
export function descriptionError(value) {
	if (typeof value !== 'string') return 'description must be a string';
	const text = value.trim();
	if (text === '') return 'description must not be empty';
	if (text.length > DESCRIPTION_MAX) {
		return 'description is ' + text.length + ' characters after trimming; the limit is ' + DESCRIPTION_MAX;
	}
	return undefined;
}

/** Whether a value is the map this module owns. */
function usableMap(map) {
	return map !== null && typeof map === 'object' && !Array.isArray(map);
}

/**
 * One record reduced to the fields this reader owns. Any other field in an older
 * file - 'aliases' above all - is ignored, which is also how it disappears on
 * the next write: the normalized map is what writeNames() stores.
 * @param record - a raw record from the file.
 * @returns the normalized record, or undefined when it is not one.
 */
function normalizeRecord(record) {
	if (!usableMap(record)) return undefined;
	const out = {};
	if (typeof record.name === 'string') out.name = record.name;
	if (typeof record.parentId === 'string') out.parentId = record.parentId;
	if (typeof record.description === 'string') out.description = record.description;
	return out;
}

/**
 * Read the whole table: session id -> { name, parentId?, description? }.
 * A legacy 'aliases' field is ignored (the old name no longer addresses anyone).
 * @param file - absolute store path.
 */
export function readNames(file = storePath()) {
	try {
		const parsed = JSON.parse(readFileSync(file, 'utf8'));
		const map = parsed?.names;
		if (!usableMap(map)) return {};
		const out = {};
		for (const [id, raw] of Object.entries(map)) {
			const record = normalizeRecord(raw);
			if (record !== undefined) out[id] = record;
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Replace the table atomically (write a sibling then rename).
 * @param map - the complete id -> record map.
 * @param file - absolute store path.
 */
export function writeNames(map, file = storePath()) {
	mkdirSync(dirname(file), { recursive: true });
	const temporary = file + '.tmp';
	writeFileSync(temporary, JSON.stringify({ version: 1, names: map }, null, '\t') + '\n');
	renameSync(temporary, file);
}

/** One record, or undefined. */
export function recordOf(store, id) {
	const record = store?.[id];
	return usableMap(record) ? record : undefined;
}

/**
 * The CURRENT name of one child: the table's, else the caller's fallback.
 * @param store - the table.
 * @param id - child session id.
 * @param fallback - catalog name or id.
 */
export function nameOf(store, id, fallback) {
	const record = recordOf(store, id);
	return typeof record?.name === 'string' ? record.name : fallback;
}

/**
 * Index 1: id -> record, for the exact-seam lookups (the wire view carries ids).
 * @param store - the table.
 */
export function byId(store) {
	const map = new Map();
	for (const [id, record] of Object.entries(store ?? {})) {
		if (usableMap(record) && typeof record.name === 'string') map.set(id, record);
	}
	return map;
}

/**
 * Index 2: "parentId\u0000name" -> id, for the sibling collision check.
 * A record without a parentId lands under the empty key: it can still be found
 * when a rename tries to claim a name, which is the only use of this index.
 * @param store - the table.
 */
export function byParentAndName(store) {
	const map = new Map();
	for (const [id, record] of Object.entries(store ?? {})) {
		if (!usableMap(record) || typeof record.name !== 'string') continue;
		map.set(parentKey(record.parentId, record.name), id);
	}
	return map;
}

/** The composite key of index 2. */
function parentKey(parentId, name) {
	return String(typeof parentId === 'string' ? parentId : '') + '\u0000' + name;
}

/**
 * Whether some OTHER child under the same parent already answers to this name.
 * Only a CURRENT name can collide: an old name is not kept, so it reserves
 * nothing (a rename is a rename, not an alias).
 * @param store - the table.
 * @param parentId - the target's creator (undefined when unreadable).
 * @param name - the name being claimed.
 * @param id - the child claiming it.
 * @returns the holder's id, or undefined when the name is free.
 */
export function nameHolder(store, parentId, name, id) {
	const holder = byParentAndName(store).get(parentKey(parentId, name));
	return holder === id ? undefined : holder;
}

/**
 * Record a new name for one child, overwriting the old one.
 * @param store - the table, mutated in place.
 * @param id - child session id.
 * @param name - the new name (already validated).
 * @param parentId - the child's creator, when known.
 * @returns the previous name, when the table had one.
 */
export function setName(store, id, name, parentId) {
	const previous = recordOf(store, id);
	const previousName = typeof previous?.name === 'string' ? previous.name : undefined;
	const record = { name };
	// A rename must not drop the row label: only setName is called for a
	// description-only change, and it must carry the field it does not own.
	if (typeof previous?.description === 'string') record.description = previous.description;
	const owner = typeof parentId === 'string' ? parentId : previous?.parentId;
	if (typeof owner === 'string') record.parentId = owner;
	store[id] = record;
	return { previous: previousName };
}

/**
 * Record a description for one child, leaving its name untouched.
 *
 * Called after setName() in the rename tool, so the record already exists; the
 * record returned by recordOf() is the live object, hence one assignment.
 * @param store - the table, mutated in place.
 * @param id - child session id.
 * @param description - the new description (already validated and trimmed).
 * @returns the updated record, or undefined when the table has none for this id.
 */
export function setDescription(store, id, description) {
	const record = recordOf(store, id);
	if (record === undefined) return undefined;
	record.description = description;
	return record;
}

/**
 * Rewrite catalog entries by session id - the exact seam of the UI projection.
 *
 * This is the ONE write that every reader sees: ProjectionSnapshot.values is the
 * wire view (dsh-session-projection), and both the model's list_agents
 * (listChildren reads parent.projections.values.subagentCatalog) and the UI read
 * that value. Hence the two overrides below reach the interface's first line
 * (label) and its row label (list_agents projects entry.label as description).
 *
 * Only an EXISTING name is replaced: the wire schema's union gives the one-shot
 * branch no 'name' property at all (dsh-subagent provider viewSchema), so adding
 * one to a one-shot entry would be rejected by wire.viewSchema.parse and take the
 * whole UI value down. An unnamed child therefore keeps its session-id row.
 * 'label' exists in every union branch as a plain string, so it is always safe.
 * @param entries - subagentCatalog wire entries.
 * @param store - the table.
 */
export function rewriteCatalogEntries(entries, store) {
	if (!Array.isArray(entries) || entries.length === 0) return entries;
	// Index 1 answers by session id, which is the one field a catalog entry always has.
	const records = byId(store);
	let changed = false;
	const next = entries.map(entry => {
		const record = records.get(entry?.id);
		if (record === undefined) return entry;
		const changes = {};
		if (typeof entry.name === 'string' && typeof record.name === 'string' && record.name !== entry.name) {
			changes.name = record.name;
		}
		if (typeof record.description === 'string' && record.description !== entry.label) {
			changes.label = record.description;
		}
		if (Object.keys(changes).length === 0) return entry;
		changed = true;
		return { ...entry, ...changes };
	});
	return changed ? next : entries;
}
