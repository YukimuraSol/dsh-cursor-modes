/**
 * rename_subagent: give one subagent a new name, durably and visibly.
 *
 * ## What happens
 *
 *   1. the name and/or the description go into this plugin's table (lib/names.js)
 *      - nothing official is written, no other session's log is touched;
 *   2. the runtime patches read that table (lib/runtime-patch.js), so the catalog
 *      row's name and label, the model's list_agents line, name resolution for
 *      send_message and the child's own 'Your name is ...' prompt all report the
 *      new values from their next read on;
 *   3. the name the child leaves behind is GONE: setName() overwrites it, and no
 *      reader rewrites it. A rename is a rename, not an alias - the four tools
 *      that take a name refuse the old one, and the name is free for another
 *      child to take.
 *
 * ## What it refuses, and why each refusal exists
 *
 *   · an invalid name - the same predicate the official catalog schema uses
 *     (isAgentName): a name the wire view would reject must not be stored, or
 *     the UI's projection.parse would fail for the WHOLE value;
 *   · 'lead' - the root's own name is not a child name;
 *   · a name a sibling currently holds - two children must never answer to one
 *     address;
 *   · a description that is empty after trimming, longer than DESCRIPTION_MAX
 *     (200) characters, or not a string;
 *   · neither a name nor a description - the call would change nothing;
 *   · a target whose parent session cannot be read, and a target with no catalog
 *     name at all (a child created before names existed is addressed by session
 *     id, and renaming it would rename nothing the model can see);
 *   · a non-subagent - the root and ordinary forks are not this tool's objects.
 *
 * ## What the caller gets back
 *
 *   { id, name, previous?, address, description? } - address is what to write as
 *   send_message's 'agent', which is the full path from the tree root (a bare
 *   name only resolves for a direct child of the root). It is null when the path
 *   could not be read; the note then says to copy the name from list_agents
 *   instead. 'description' is present only when this call set one, and
 *   'previous' only when the name changed.
 *
 * @module dsh-subagent-manager/rename
 */
import {
	descriptionError,
	nameError,
	nameHolder,
	nameOf,
	readNames,
	recordOf,
	setDescription,
	setName,
	writeNames
} from './names.js';
import {
	isSubagent,
	looksLikeSessionId,
	resolveSubagent,
	serviceAt,
	storedSessionFacts,
	unknownTargetError
} from './model-policy.js';

/** Loaded on demand: the self-check imports the pure modules with no node_modules beside it. */
let toolsModule;
async function toolsDefineTool() {
	toolsModule ??= await import('@deepseek-ai/dsh-tools');
	return toolsModule.defineTool;
}

/** Depth cap for the path walk. A subagent tree deeper than this cannot be addressed by name anyway. */
const MAX_DEPTH = 24;

/**
 * One parent's durable catalog entries, released in every path.
 * @returns the subagentCatalog value, or undefined when it cannot be read.
 */
async function catalogOf(host, caller, sessionId, signal) {
	const query = serviceAt(host, caller, 'sessionQuery');
	if (query?.observeSession === undefined) return undefined;
	let observation;
	try {
		observation = await query.observeSession(sessionId, { projectionMode: 'all', signal });
		const entries = observation?.projections?.values?.subagentCatalog;
		return Array.isArray(entries) ? entries : undefined;
	} catch {
		return undefined;
	} finally {
		try { observation?.[Symbol.dispose]?.(); } catch { /* already released */ }
	}
}

/** A session's header: the live Agent's, else the stored one. */
async function headerOf(agents, host, caller, id, signal) {
	const live = agents?.get?.(id);
	if (live?.session?.header !== undefined) return live.session.header;
	return (await storedSessionFacts(host, caller, id, signal)).header;
}

/**
 * The name the target answers to right now: the table's, then its catalog entry,
 * then the last segment of the path a live member reports for itself.
 * @returns the name, or undefined when the child was created before names existed.
 */
function currentNameOf({ host, caller, agents, store, id, entries }) {
	const storedName = nameOf(store, id, undefined);
	if (typeof storedName === 'string') return storedName;
	const catalogName = (entries ?? []).find(entry => entry?.id === id && typeof entry?.name === 'string')?.name;
	if (catalogName !== undefined) return catalogName;
	const live = agents?.get?.(id);
	if (live !== undefined) {
		try {
			const self = serviceAt(host, caller, 'subagents')?.namesOf?.(live)?.self;
			if (typeof self === 'string' && self !== id && !looksLikeSessionId(self)) return self.slice(self.lastIndexOf('/') + 1);
		} catch { /* the member is not resident: no path to read */ }
	}
	return undefined;
}

/**
 * The full path from the tree root, with the target's own segment renamed.
 *
 * The walk goes child -> parent -> ... and stops at the session with no
 * parentSession (the root, whose name 'lead' is never a segment). Each ancestor's
 * segment is the table's name first, so a parent that was itself renamed is
 * reproduced the way list_agents shows it.
 * @returns the address, or undefined when an ancestor is unnamed or the walk is too deep.
 */
async function addressOf({ host, caller, agents, store, id, name, signal }) {
	const segments = [name];
	let node = id;
	for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
		const header = await headerOf(agents, host, caller, node, signal);
		const parentId = header?.parentSession;
		if (typeof parentId !== 'string') return segments.join('/');
		if (node !== id) {
			const inTable = recordOf(store, node);
			let segment = typeof inTable?.name === 'string' ? inTable.name : undefined;
			if (segment === undefined) {
				const entries = await catalogOf(host, caller, parentId, signal);
				segment = (entries ?? []).find(entry => entry?.id === node && typeof entry?.name === 'string')?.name;
			}
			if (segment === undefined) return undefined;
			segments.unshift(segment);
		}
		node = parentId;
	}
	return undefined;
}

/** One line per fact for the model; an unchanged field is not printed. */
function renderRename(value) {
	if (value?.error !== undefined) return String(value.error);
	return [
		// 'renamed' only when the name actually changed; a description-only call
		// must not claim the child was renamed.
		value.id + (value.name === undefined ? '  updated' : '  renamed'),
		...(typeof value.name === 'string'
			? ['now: ' + value.name + (typeof value.previous === 'string' ? '  (was ' + value.previous + ')' : '')]
			: []),
		...(typeof value.description === 'string' ? ['description: ' + value.description] : []),
		'send_message address: ' + (value.address ?? '(unknown)'),
		...(typeof value.note === 'string' ? ['note: ' + value.note] : [])
	].join('\n');
}

/**
 * Why a rename_subagent call cannot proceed, or undefined when it can.
 *
 * Pure on purpose: the tool's execute() calls it and the self-check asserts the
 * same answer, so the validation the model meets is the validation tested.
 * @param args - { name?, description? } exactly as the caller passed them.
 * @returns a model-facing reason, or undefined.
 */
export function renameRequestError({ name, description }) {
	if (name === undefined && description === undefined) {
		return 'nothing to change: give a new name, a new description, or both';
	}
	if (name !== undefined) {
		const invalid = nameError(name);
		if (invalid !== undefined) return invalid;
	}
	if (description !== undefined) {
		const invalid = descriptionError(description);
		if (invalid !== undefined) return invalid;
	}
	return undefined;
}

/** The tool's parameters: id is required; name and description are equally optional. */
export const RENAME_PARAMETERS = {
	id: {
		type: 'string',
		required: true,
		description: 'Subagent name shown by list_agents, or a session id.'
	},
	name: {
		type: 'string',
		description: 'The new name: 1-32 lower-case letters, digits or hyphens, starting with a letter.'
	},
	description: {
		type: 'string',
		description: 'The new row label, 1-200 characters: replaces the text list_agents shows after the dash and the first line of the child\'s card.'
	}
};

/**
 * The result contract: one success branch, one { error } branch, both closed.
 * Exported so the self-check can assert additionalProperties:false stays on every
 * branch (a missing one was shipped twice before).
 */
export const RENAME_OUTPUT_SCHEMA = {
	oneOf: [
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				id: { type: 'string', required: true },
				// name and description appear only when this call changed them;
				// at least one of the two is always there.
				name: { type: 'string' },
				description: { type: 'string' },
				previous: { type: 'string' },
				address: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
				note: { type: 'string' }
			}
		},
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				error: { type: 'string', required: true }
			}
		}
	]
};

/**
 * Register rename_subagent.
 * @param host - the inject-group host; agents / sessionQuery are read per call so a
 *   host that mounts tools before those services still gets the tool.
 */
export async function registerRename(host) {
	const defineTool = await toolsDefineTool();
	host.tools.register(defineTool({
		name: 'rename_subagent',
		description: 'Give one subagent a new NAME, a new DESCRIPTION, or both. Give at least one of the two. '
			+ 'The name must satisfy the official catalog rule: 1-32 lower-case letters, digits or hyphens, starting with a letter, other than "lead"; it must not be a sibling\'s current name. '
			+ 'The description replaces the row label: the text list_agents prints after the dash, and the first line of the child\'s card in the UI. It is 1-200 characters after trimming; an empty or longer value is refused. '
			+ 'id is a subagent name shown by list_agents, or a session id. Returns { id, address, name, previous, description }: address is what to write as send_message\'s agent, name and previous appear only when the name changed, description only when this call set one. '
			+ 'The change is durable (it survives a restart) and every reader reports it from its next read on - list_agents, send_message resolution and the UI card. Text already written down (an old message, its earlier turns) is not rewritten. A finished or archived child can be changed too - it does not need to be running. '
			+ 'It refuses a non-subagent, a target whose lineage cannot be read, a target that has no catalog name yet, and any name collision.',
		parameters: RENAME_PARAMETERS,
		output: {
			// previous is absent for a child this plugin had never renamed; address is
			// null when the full path could not be read. Exactly one branch.
			schema: RENAME_OUTPUT_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderRename(value) }]
		},
		execute: async (args, exec) => {
			const caller = exec.agent;
			if (caller === undefined) throw new Error('rename_subagent requires a calling agent');
			// At least one of name / description, both validated; { error } from the
			// same predicate the self-check asserts on.
			const invalid = renameRequestError(args);
			if (invalid !== undefined) return { error: invalid };
			const description = args.description === undefined ? undefined : args.description.trim();

			const agents = serviceAt(host, caller, 'agents');
			const id = await resolveSubagent(host, agents, caller, args.id, exec.signal);
			if (id === undefined) return { error: unknownTargetError(args.id) };

			const header = await headerOf(agents, host, caller, id, exec.signal);
			if (!isSubagent(header)) return { error: id + ' is not a subagent (origin/delegationDepth say top-level)' };
			const parentId = header?.parentSession;
			if (typeof parentId !== 'string') {
				return { error: 'could not read the parent session of ' + id + '; refusing to rename a child whose tree I cannot identify' };
			}

			const store = readNames();
			const entries = await catalogOf(host, caller, parentId, exec.signal);
			const previous = currentNameOf({ host, caller, agents, store, id, entries });
			if (previous === undefined) {
				return {
					error: 'the subagent ' + id + ' has no catalog name yet (it was created before names existed), so it is addressed by session id; a rename would not change anything the model can see'
				};
			}

			// A description-only call keeps the name it already has.
			const name = args.name ?? previous;
			const renamed = name !== previous;
			if (args.name !== undefined && !renamed && description === undefined) {
				return { error: 'the subagent ' + id + ' is already named ' + JSON.stringify(name) + '; give a different name or a description' };
			}
			if (renamed) {
				const sibling = (entries ?? []).find(entry => entry?.id !== id && entry?.name === name);
				if (sibling !== undefined) {
					return { error: 'agent name ' + JSON.stringify(name) + ' is already used by ' + sibling.id + ' under the same parent; choose another name' };
				}
				const holder = nameHolder(store, parentId, name, id);
				if (holder !== undefined) {
					return { error: 'agent name ' + JSON.stringify(name) + ' is still an earlier name of ' + holder + '; choose another name' };
				}
			}

			// setName is always called (it carries the record the description lands on);
			// with no new name it stores the current one, which changes nothing.
			const { previous: storedPrevious } = setName(store, id, name, parentId);
			if (description !== undefined) setDescription(store, id, description);
			try {
				writeNames(store);
			} catch (error) {
				return { error: 'could not write the name table: ' + String(error) };
			}

			const address = await addressOf({ host, caller, agents, store, id, name, signal: exec.signal });
			const before = storedPrevious ?? previous;
			const value = { id, address: address ?? null };
			// Only what changed is reported: name when the name moved, description when
			// this call set one. At least one of the two is always present.
			if (renamed) {
				value.name = name;
				value.previous = before;
			}
			if (description !== undefined) value.description = description;
			if (address === null) value.note = 'the full path from the root could not be read (an ancestor is unnamed or the tree is too deep); copy the name from list_agents instead of writing it by hand';
			return value;
		}
	}));
}
