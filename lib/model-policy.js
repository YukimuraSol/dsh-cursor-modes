/**
 * Per-subagent model policy: auto (follow the caller) or fixed (a pinned route).
 *
 * ## What problem this solves
 *
 * The kernel only has "pick a model at delegation time" (the subagent tool's
 * provider / model / reasoning_effort arguments). A child created three days ago
 * keeps the route it was born with, so reusing an old teammate means running it on
 * a stale model. This module gives every subagent session a durable policy:
 *
 *   auto  - when the child is woken, take the CALLER's live selection
 *           (agent.model.current()). "Follow you" means follow you NOW, not the
 *           model you happened to use when the child was created.
 *   fixed - pin a route. The caller changing models does not move this child.
 *           For a standing post (the reviewer that always reviews).
 *
 * ## No record IS auto
 *
 * The store only holds fixed pins. A child with no record - newly created,
 * created before this plugin was installed, or switched back to auto - reads as
 * auto. There is no migration script and no historical data rewrite; the next
 * wake of a pre-existing child lands it in the new behaviour by itself.
 * policyOf() is that single decision, and the self-check asserts it.
 *
 * ## Where the policy is applied, and why not in agent/pre-step
 *
 * A step captures its selection BEFORE the agent/pre-step waterfall runs
 * (dsh-agent-loop/src/agent.ts:294 captures, :302 dispatches). Writing inside
 * pre-step is therefore one step late - the step already being prepared keeps the
 * old route. So the write happens at agent/created (the child is announced before
 * its first turn is proposed) and again after a send_message re-wakes a resident
 * child.
 *
 * The write is agent.model.select() - the Agent-owned durable selection - and
 * NEVER commands.selectModel / session.selectModel: that path validates the route
 * and also SAVES THE CHOICE AS THE USER'S DEFAULT MODEL, so pinning one child
 * would silently change the operator's global default.
 *
 * ## Storage
 *
 * DSH_HOME/subagent-model-policy.json. Not a session projection on purpose: a
 * plugin-owned durable projection needs three moving parts (a registered event
 * type, appendPluginRecord, a projection definition), and the framework's own note
 * says a session log carrying an unknown event type is refused on restore once the
 * plugin is uninstalled. One JSON file has none of those failure modes and the
 * same lifetime.
 *
 * @module dsh-subagent-manager/model-policy
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nameOf, readNames } from './names.js';
import { providerRegistered, validateRoute } from './models.js';
/** Loaded on demand: the self-check imports this module with no node_modules beside it. */
let toolsModule;
async function toolsDefineTool() {
	toolsModule ??= await import('@deepseek-ai/dsh-tools');
	return toolsModule.defineTool;
}

/** File name under DSH_HOME. */
export const STORE_FILE = 'subagent-model-policy.json';

/** Absolute store path for one instance. */
export function storePath(home = process.env.DSH_HOME) {
	return join(home ?? '.', STORE_FILE);
}

/**
 * Read the whole store: id -> { mode: 'fixed', model: {...} }.
 *
 * Any failure (no file, no DSH_HOME, bad JSON) is an EMPTY store, which is the
 * auto default - a corrupt file must not stop a delegation.
 * @param file - absolute store path.
 */
export function readStore(file = storePath()) {
	try {
		const parsed = JSON.parse(readFileSync(file, 'utf8'));
		const map = parsed?.subagents;
		if (map === null || typeof map !== 'object' || Array.isArray(map)) return {};
		return map;
	} catch {
		return {};
	}
}

/**
 * Replace the store atomically (write a sibling then rename).
 * @param map - the complete policy map.
 * @param file - absolute store path.
 */
export function writeStore(map, file = storePath()) {
	mkdirSync(dirname(file), { recursive: true });
	const temporary = file + '.tmp';
	writeFileSync(temporary, JSON.stringify({ version: 1, subagents: map }, null, '\t') + '\n');
	renameSync(temporary, file);
}

/**
 * THE DEFAULT, in one place: a child with no usable record is auto.
 * @param store - the policy map.
 * @param id - child session id.
 * @returns { mode: 'fixed', model } or { mode: 'auto' }.
 */
export function policyOf(store, id) {
	const record = store?.[id];
	if (record?.mode === 'fixed' && typeof record.model?.provider === 'string' && typeof record.model?.model === 'string') {
		return { mode: 'fixed', model: record.model };
	}
	return { mode: 'auto' };
}

/**
 * The policy a child actually runs under, after dropping a pin the instance can
 * no longer resolve.
 *
 * ONLY the provider is judged, and only synchronously: `readProviders()` is a
 * local registry read, while "does this exact model still exist" would need an
 * await (and, for some adapters, the network) inside `agent/created` and
 * `agent/pre-step` — both cannot await a child's first turn. It is also the
 * honest boundary: a model that disappeared while its provider stayed is a
 * availability question, not a name question, and that is not this plugin's to
 * decide.
 *
 * `undefined` from `providerRegistered` means "could not look" and is treated as
 * "say nothing": an unreachable catalog must not cost a user their pin.
 *
 * The deleted record is removed from the MAP the caller passed in (in memory);
 * the caller decides whether to persist, so `check_subagent_model_state` can
 * report the effective mode without ever writing.
 * @param host - the inject-group host.
 * @param store - the policy map, mutated in place when a pin is dropped.
 * @param id - child session id.
 * @returns the effective policy, plus `dropped` when a pin was discarded.
 */
export function effectivePolicy(host, store, id) {
	const policy = policyOf(store, id);
	if (policy.mode !== 'fixed') return policy;
	const registered = providerRegistered(host, undefined, policy.model.provider);
	if (registered !== false) return policy;
	delete store[id];
	return { mode: 'auto', dropped: policy.model };
}

/**
 * Drop the pin above and persist it, reporting once.
 * @returns the effective policy.
 */
export function settlePolicy(host, store, id, where) {
	const policy = effectivePolicy(host, store, id);
	if (policy.dropped === undefined) return policy;
	try {
		writeStore(store);
	} catch (error) {
		host.logger?.warn?.('dsh-subagent-manager: could not persist the dropped model pin: ' + String(error));
	}
	host.logger?.warn?.('dsh-subagent-manager: dropped the model pin on ' + id + ' (' + policy.dropped.provider + '/' + policy.dropped.model
		+ '): that provider is not registered in this instance, so the child now follows its caller (' + where + ')');
	return policy;
}

/**
 * The selection a child should run with next.
 * @param policy - its policy.
 * @param callerModel - the caller's live selection, read at wake time.
 * @returns a selection, or undefined when there is nothing to apply.
 */
export function selectionFor(policy, callerModel) {
	return policy.mode === 'fixed' ? policy.model : callerModel;
}

/** A child session, not a top-level one: the same predicate the rest of DSH uses. */
export function isSubagent(header) {
	if (header === undefined || header === null) return false;
	if (header.origin === 'subagent') return true;
	return typeof header.delegationDepth === 'number' && header.delegationDepth > 0;
}

/**
 * Write one policy onto one live child. Contained: this can run inside a
 * delegation, and a policy failure must never fail the delegation itself.
 * @param agents - the live Agent registry.
 * @param childId - the child session id.
 * @param store - the policy map.
 * @returns what happened, for the caller's log line.
 */
export function enforceOnChild(agents, childId, store) {
	const child = agents?.get?.(childId);
	if (child === undefined) return { applied: false, reason: 'child is not live' };
	const header = child.session?.header;
	const policy = policyOf(store, childId);
	let callerModel;
	if (policy.mode === 'auto') callerModel = agents.get?.(header?.parentSession)?.model?.current?.();
	const target = selectionFor(policy, callerModel);
	if (target === undefined || target === null) return { applied: false, mode: policy.mode, reason: 'no selection to apply' };
	child.model.select(target);
	return { applied: true, mode: policy.mode, selection: target };
}

/**
 * Every live descendant of one agent, at any depth, excluding the agent itself.
 * @param agents - the live Agent registry.
 * @param callerId - the agent whose subtree we want.
 */
export function liveDescendants(agents, callerId) {
	const byParent = new Map();
	for (const agent of agents?.list?.() ?? []) {
		const parent = agent?.session?.header?.parentSession;
		if (typeof parent !== 'string') continue;
		const siblings = byParent.get(parent);
		if (siblings === undefined) byParent.set(parent, [agent]);
		else siblings.push(agent);
	}
	const out = [];
	const seen = new Set([callerId]);
	const stack = [callerId];
	for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
		for (const child of byParent.get(id) ?? []) {
			if (seen.has(child.id)) continue;
			seen.add(child.id);
			out.push(child);
			stack.push(child.id);
		}
	}
	return out;
}

/** Whether two selections name the same route and the same effort. */
function sameSelection(left, right) {
	if (left === undefined || left === null || right === undefined || right === null) return left === right;
	return left.provider === right.provider && left.model === right.model && left.reasoningEffort === right.reasoningEffort;
}

/** A selection as the two tools report and accept it, or null. */
function selectionValue(selection) {
	if (selection === undefined || selection === null) return null;
	if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null;
	return selection.reasoningEffort === undefined
		? { provider: selection.provider, model: selection.model }
		: { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort };
}

/** A durable session id: `session-…` or a bare uuid, the two forms the sessions directory uses. */
const SESSION_ID_PATTERN = /^(?:session-[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Whether a reference is written as a session id rather than a name. */
export function looksLikeSessionId(reference) {
	return typeof reference === 'string' && SESSION_ID_PATTERN.test(reference);
}

/** The one refusal both tools give for a reference that names nothing. */
export function unknownTargetError(reference) {
	return 'no subagent matches ' + JSON.stringify(reference)
		+ '; pass a name shown by list_agents or a session id from the sessions directory';
}

/** One service, from the caller's own scope first: a preset-scoped service (subagents, agents) is not always on the plugin host. */
export function serviceAt(host, caller, name) {
	try {
		const scoped = caller?.ctx?.get?.(name);
		if (scoped !== undefined) return scoped;
	} catch {
		/* the caller's scope does not expose it; fall through to the plugin host */
	}
	return host.get?.(name);
}

/**
 * The id of a direct child whose catalog name or label is `reference`.
 *
 * The parent's durable `subagentCatalog` lists finished children too, so this
 * finds a name after the child left the live registry. Reads projections only,
 * never the log.
 * @param host - the inject-group host.
 * @param caller - the agent making the call.
 * @param reference - the `id` argument.
 * @param signal - the call's cancellation signal.
 * @returns the child session id, or undefined when no catalog row matches.
 */
async function catalogNameTarget(host, caller, reference, signal) {
	const query = serviceAt(host, caller, 'sessionQuery');
	if (query?.observeSession === undefined) return undefined;
	let observation;
	try {
		observation = await query.observeSession(caller.id, { projectionMode: 'all', signal });
		const entries = observation?.projections?.values?.subagentCatalog ?? [];
		for (const entry of entries) {
			if (entry?.name === reference || entry?.label === reference) return entry.id;
		}
	} catch {
		/* no readable catalog: the live route is still tried below */
	} finally {
		try { observation?.[Symbol.dispose]?.(); } catch { /* already released */ }
	}
	return undefined;
}

/**
 * Resolve one reference through the official routes only.
 *
 * Two forms, tried in order: a live session id, then a name - the same name
 * resolution send_message uses (subagents.resolveName), then the parent's
 * durable catalog by name/label, then the live registry - where THIS PLUGIN's
 * table answers for a renamed child and namesOf().self only for one it has no
 * record of. A reference none of them matches is undefined, never a guess.
 * @param host - the inject-group host.
 * @param agents - the live Agent registry.
 * @param caller - the agent making the call.
 * @param reference - the `id` argument.
 * @param signal - the call's cancellation signal.
 * @returns the session id, or undefined when the reference names nothing known.
 */
async function resolveSubagentOnce(host, agents, caller, reference, signal) {
	if (typeof reference !== 'string' || reference === '') return undefined;
	if (agents?.get?.(reference) !== undefined) return reference;
	const subagents = serviceAt(host, caller, 'subagents');
	if (subagents?.resolveName !== undefined) {
		try {
			const id = await subagents.resolveName(caller, reference, signal);
			// resolveName echoes an unmatched single token back as if it were an id,
			// so only a live agent or an id-shaped result counts as a real match. A
			// finished child is a valid target even when its Agent is no longer loaded.
			if (typeof id === 'string' && (agents?.get?.(id) !== undefined || looksLikeSessionId(id))) return id;
		} catch {
			/* an unmatched path or an unreadable catalog: fall through to the catalog */
		}
	}
	const byCatalog = await catalogNameTarget(host, caller, reference, signal);
	if (byCatalog !== undefined) return byCatalog;
	// The table first, namesOf second. SubagentActivation.path - what namesOf reports -
	// is frozen when the child is materialized, so a LIVE renamed child still says its
	// old name there; letting namesOf answer would keep the old name working. A child
	// with no table record has never been renamed, so namesOf is correct for it.
	const store = readNames();
	for (const child of liveDescendants(agents, caller.id)) {
		try {
			const stored = nameOf(store, child.id, undefined);
			const self = typeof stored === 'string' ? stored : subagents?.namesOf?.(child)?.self;
			if (self === reference) return child.id;
		} catch {
			/* not a resident tree member: skip it */
		}
	}
	return undefined;
}

/**
 * Resolve the tools' `id` argument to a session id: CURRENT names only.
 *
 * A rename is a rename, not an alias: the name a child has left behind must not
 * select it any more, so there is deliberately no pre-rewrite of the reference
 * here. Every route inside resolveSubagentOnce answers from the rewritten catalog
 * (the wire view) or from this plugin's table, and both hold the current name.
 * @param host - the inject-group host.
 * @param agents - the live Agent registry.
 * @param caller - the agent making the call.
 * @param reference - the `id` argument.
 * @param signal - the call's cancellation signal.
 * @returns the session id, or undefined when the reference names nothing known.
 */
export async function resolveSubagent(host, agents, caller, reference, signal) {
	if (typeof reference !== 'string' || reference === '') return undefined;
	return resolveSubagentOnce(host, agents, caller, reference, signal);
}

/** The model recorded by the newest `request/header` event, else the newest `model/selection`. */
function modelFromEvents(events) {
	for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event?.type !== 'request/header') continue;
		const selection = selectionValue(event.data?.header?.config);
		if (selection !== null) return selection;
	}
	for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event?.type !== 'model/selection') continue;
		const selection = selectionValue(event.data);
		if (selection !== null) return selection;
	}
	return null;
}

/**
 * Header and last-used model of a stored session, live or finished.
 *
 * `sessionQuery.observeSession` is projection-only (no log copy) and is the
 * preferred route; when it is not mounted, persistence metadata gives the header
 * and a read handle gives the log. Any failure is an empty answer, never a throw.
 * @param host - the inject-group host.
 * @param caller - the agent making the call.
 * @param id - the stored session id.
 * @param signal - the call's cancellation signal.
 * @returns `{ header?, model }`; model is null when nothing recorded one.
 */
export async function storedSessionFacts(host, caller, id, signal) {
	const query = serviceAt(host, caller, 'sessionQuery');
	if (query?.observeSession !== undefined) {
		let observation;
		try {
			observation = await query.observeSession(id, { projectionMode: 'all', signal });
			const lastUsed = observation?.projections?.values?.modelSelection?.lastUsed ?? null;
			return { header: observation?.header, model: selectionValue(lastUsed) };
		} catch {
			/* not observable through the query service: try persistence below */
		} finally {
			try { observation?.[Symbol.dispose]?.(); } catch { /* already released */ }
		}
	}
	const persistence = serviceAt(host, caller, 'sessionPersistence');
	if (persistence?.stat === undefined) return { header: undefined, model: null };
	let header;
	try {
		header = (await persistence.stat(id, { signal }))?.header;
	} catch {
		/* no stored header: leave undefined */
	}
	if (persistence.open === undefined) return { header, model: null };
	let handle;
	try {
		handle = await persistence.open(id, 'read', { signal });
		const read = await handle.read(0, undefined, { signal });
		return { header, model: modelFromEvents(read.events) };
	} catch {
		return { header, model: null };
	} finally {
		try { await handle?.close?.(); } catch { /* already closed */ }
	}
}

/** One line per fact for the model. */
export function renderState(value) {
	if (value?.error !== undefined) return String(value.error);
	const current = value.currentModel === null
		? 'unknown'
		: value.currentModel.provider + '/' + value.currentModel.model
			+ (value.currentModel.reasoningEffort === undefined ? '' : ' (' + value.currentModel.reasoningEffort + ')');
	// The pin and the live route are different facts and must not share a line: a
	// finished child's currentModel comes from its LAST recorded request (often the
	// parent's route at spawn time), so printing it after "fixed at" claimed a pin
	// the store never held. A route line is one fact each.
	const pinned = value.policyModel === undefined
		? 'unknown'
		: value.policyModel.provider + '/' + value.policyModel.model
			+ (value.policyModel.reasoningEffort === undefined ? '' : ' (' + value.policyModel.reasoningEffort + ')');
	return [
		value.id + '  ' + (value.isSubagent ? 'subagent' : 'top-level session'),
		'policy: ' + value.mode + (value.mode === 'fixed' ? ' at ' + pinned : ''),
		'current model: ' + current,
		...(typeof value.note === 'string' ? ['note: ' + value.note] : [])
	].join('\n');
}

/** One line per fact for a switch. */
function renderSwitch(value) {
	if (value?.error !== undefined) return String(value.error);
	const head = 'policy set to ' + value.mode + ' for ' + value.changed.length + ' subagent(s)'
		+ (value.mode === 'fixed' && value.model !== undefined ? ' at ' + value.model.provider + '/' + value.model.model : '');
	return [
		head,
		...value.changed.map(id => '  ' + id),
		...value.failed.map(item => '  FAIL  ' + item.id + '  ' + item.reason),
		...(typeof value.note === 'string' ? ['note: ' + value.note] : [])
	].join('\n');
}

/**
 * The session id a send_message call woke: the same name resolution the two
 * model-state tools use for their `id` argument (see resolveSubagent), so a
 * name works the same way everywhere.
 * @param host - the inject-group host.
 * @param agents - the live Agent registry.
 * @param caller - the agent that sent the message.
 * @param reference - the agent reference from the call's arguments.
 * @param signal - the call's cancellation signal.
 * @returns the child session id, or undefined when it cannot be resolved.
 */
async function wakeTarget(host, agents, caller, reference, signal) {
	return resolveSubagent(host, agents, caller, reference, signal);
}

/**
 * Register both model-state tools and the two application points.
 * @param host - the inject-group host: tools, and agents read per call.
 */
export async function registerModelPolicy(host) {
	const defineTool = await toolsDefineTool();
	host.tools.register(defineTool({
		name: 'check_subagent_model_state',
		description: 'Read one subagent\'s durable MODEL POLICY: auto (it takes the caller\'s current model each time it is woken) or fixed (a pinned route the caller cannot move). '
			+ 'Omit id to check the calling agent itself; pass a subagent name shown by list_agents, or a session id, to check that child. '
			+ 'A subagent with no stored record reads as auto - that is the default, including for subagents created before this tool existed. '
			+ 'currentModel is the route the agent would use for its next step (null when nothing names one); isSubagent says whether the target is a delegated child at all. '
			+ 'Use it before relying on a fixed post staying fixed, and after switch_subagent_model_state to confirm the write.',
		parameters: {
			id: {
				type: 'string',
				description: 'Subagent name shown by list_agents, or a session id. Omit to check the calling agent.'
			}
		},
		output: {
			// currentModel is null whenever no selection is readable (a child with no
			// stored record); the schema must accept that, or the whole call fails
			// validation. Exactly one branch: a success report or a named refusal.
			schema: {
				oneOf: [
					{
						type: 'object',
						additionalProperties: false,
						properties: {
							id: { type: 'string', required: true },
							mode: { type: 'string', required: true, enum: ['auto', 'fixed'] },
							currentModel: {
								required: true,
								oneOf: [
									{
										type: 'object',
										additionalProperties: false,
										properties: {
											provider: { type: 'string', required: true },
											model: { type: 'string', required: true },
											reasoningEffort: { type: 'string' }
										}
									},
									{ type: 'null' }
								]
							},
							policyModel: {
								// The route the store holds, present only when mode is fixed. Kept
								// apart from currentModel: one is the decision, the other is what
								// the child last ran, and they routinely differ.
								type: 'object',
								additionalProperties: false,
								properties: {
									provider: { type: 'string', required: true },
									model: { type: 'string', required: true },
									reasoningEffort: { type: 'string' }
								}
							},
							isSubagent: { type: 'boolean', required: true },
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
			},
			render: (_args, value) => [{ type: 'text', text: renderState(value) }]
		},
		execute: async (args, exec) => {
			const caller = exec.agent;
			if (caller === undefined) throw new Error('check_subagent_model_state requires a calling agent');
			const agents = serviceAt(host, caller, 'agents');
			const store = readStore();
			let id = caller.id;
			let named = false;
			if (typeof args.id === 'string' && args.id !== '') {
				const resolved = await resolveSubagent(host, agents, caller, args.id, exec.signal);
				if (resolved !== undefined) {
					id = resolved;
					// A non-id reference can only resolve through a name in this agent's
					// own subagent tree, which is proof of subagent lineage on its own.
					named = !looksLikeSessionId(args.id);
				} else if (store[args.id] !== undefined || looksLikeSessionId(args.id)) id = args.id;
				else return { error: unknownTargetError(args.id) };
			}
			const agent = agents?.get?.(id) ?? (id === caller.id ? caller : undefined);
			// The effective mode, not what the file says: a pin whose provider left this
			// instance is already dead, and the next wake deletes it. Reading the raw
			// store here would report a route that will never be used. The in-memory
			// delete below is never persisted - this tool stays read-only.
			const policy = effectivePolicy(host, store, id);
			let header = agent?.session?.header;
			let currentModel = selectionValue(agent?.model?.current?.());
			let note;
			if (currentModel === null) {
				const stored = await storedSessionFacts(host, caller, id, exec.signal);
				header ??= stored.header;
				currentModel = stored.model;
				if (currentModel !== null) {
					note = 'currentModel is from the last recorded request; the agent is not loaded in this process';
				} else if (policy.mode === 'fixed') {
					// No readable request and no live route: the stored pin is exactly the
					// route the child takes on its next wake.
					currentModel = policy.model;
					note = 'currentModel is the stored fixed policy; the agent is not loaded in this process';
				} else {
					note = 'currentModel is unknown: the agent is not loaded and its session log records no model request';
				}
			}
			const value = {
				id,
				mode: policy.mode,
				currentModel,
				isSubagent: isSubagent(header) || named
			};
			if (policy.mode === 'fixed') value.policyModel = policy.model;
			if (note !== undefined) value.note = note;
			if (policy.dropped !== undefined) {
				value.note = 'the stored fixed route ' + policy.dropped.provider + '/' + policy.dropped.model
					+ ' is not registered in this instance (its provider is gone), so this subagent runs as auto'
					+ ' until its next wake deletes the record'
					+ (note === undefined ? '' : '; ' + note);
			}
			return value;
		}
	}));

	host.tools.register(defineTool({
		name: 'switch_subagent_model_state',
		description: 'Change one or more subagents\' durable MODEL POLICY. '
			+ 'type:"auto" makes them follow the caller: each time a child is woken it takes the caller\'s current model (this also overwrites a model picked by hand in the UI - to hold a route, use fixed). '
			+ 'type:"fixed" pins provider/model (reasoningEffort optional) so the caller changing models does not move the child; run list_models first to see which providers and models this instance has - a route it cannot resolve is refused and nothing is written. '
			+ 'With no id it applies to EVERY live subagent of the calling session; with an id (a name shown by list_agents, or a session id) it applies to that one child only. '
			+ 'The write goes through the agent-owned selection, never the user\'s saved default model. '
			+ 'fixed requires model.provider and model.model. A finished child is a valid target: the policy is stored and the result says it applies on that child\'s next wake. A reference that matches no live child, no stored policy and no session id is refused.',
		parameters: {
			type: {
				type: 'string',
				required: true,
				enum: ['auto', 'fixed'],
				description: 'auto: follow the caller on every wake. fixed: pin the route below.'
			},
			id: {
				type: 'string',
				description: 'One subagent name shown by list_agents, or a session id. Omit to apply to every live subagent of the calling session.'
			},
			model: {
				type: 'object',
				additionalProperties: false,
				description: 'The pinned route; required for type fixed.',
				properties: {
					provider: { type: 'string', description: 'LLM provider id.' },
					model: { type: 'string', description: 'Model id within that provider.' },
					reasoningEffort: { type: 'string', description: 'Optional reasoning effort id; omit for the adapter default.' }
				}
			}
		},
		output: {
			// model is the pinned route only for a successful fixed switch and null
			// for auto, so it must accept null rather than require an object.
			schema: {
				oneOf: [
					{
						type: 'object',
						additionalProperties: false,
						properties: {
							mode: { type: 'string', required: true, enum: ['auto', 'fixed'] },
							model: {
								required: true,
								oneOf: [
									{
										type: 'object',
										additionalProperties: false,
										properties: {
											provider: { type: 'string', required: true },
											model: { type: 'string', required: true },
											reasoningEffort: { type: 'string' }
										}
									},
									{ type: 'null' }
								]
							},
							changed: { type: 'array', required: true, items: { type: 'string' } },
							failed: {
								type: 'array',
								required: true,
								items: {
									type: 'object',
									additionalProperties: false,
									properties: {
										id: { type: 'string', required: true },
										reason: { type: 'string', required: true }
									}
								}
							},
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
			},
			render: (_args, value) => [{ type: 'text', text: renderSwitch(value) }]
		},
		execute: async (args, exec) => {
			const caller = exec.agent;
			if (caller === undefined) throw new Error('switch_subagent_model_state requires a calling agent');
			const agents = serviceAt(host, caller, 'agents');
			const store = readStore();
			const model = args.type === 'fixed' ? selectionValue(args.model) : null;
			if (args.type === 'fixed' && model === null) {
				return { error: 'type fixed requires model.provider and model.model' };
			}
			// Usable or not - one verdict, before anything is written. A pin is
			// durable, so an unresolvable route would fail on every future wake while
			// this call reported success.
			if (args.type === 'fixed') {
				const verdict = await validateRoute(host, caller, model, exec.signal);
				if (verdict.ok !== true) return { error: verdict.error };
			}
			const targets = [];
			if (typeof args.id === 'string' && args.id !== '') {
				const resolved = await resolveSubagent(host, agents, caller, args.id, exec.signal);
				let id = resolved;
				if (id === undefined) {
					if (store[args.id] !== undefined || looksLikeSessionId(args.id)) id = args.id;
					else return { error: unknownTargetError(args.id) };
				}
				const named = !looksLikeSessionId(args.id);
				const agent = agents?.get?.(id);
				if (agent !== undefined) {
					if (!isSubagent(agent?.session?.header)) {
						return { error: id + ' is not a subagent (origin/delegationDepth say top-level)' };
					}
					targets.push({ id, live: true });
				} else {
					// A finished child keeps its durable header even though its Agent is
					// gone. A name already proves lineage; a bare id is classified here.
					const stored = await storedSessionFacts(host, caller, id, exec.signal);
					if (!named && stored.header !== undefined && !isSubagent(stored.header)) {
						return { error: id + ' is not a subagent (origin/delegationDepth say top-level)' };
					}
					targets.push({ id, live: false });
				}
			} else {
				for (const agent of liveDescendants(agents, caller.id)) targets.push({ id: agent.id, live: true });
				if (targets.length === 0) {
					return { mode: args.type, model, changed: [], failed: [], note: 'no live subagent of the calling session; nothing changed' };
				}
			}

			const changed = [];
			const failed = [];
			for (const target of targets) {
				if (args.type === 'fixed') store[target.id] = { mode: 'fixed', model };
				else delete store[target.id];
				changed.push(target.id);
			}
			try {
				writeStore(store);
			} catch (error) {
				return { error: 'could not write the policy store: ' + String(error) };
			}
			// Apply now, so the change reaches a resident child before its next wake.
			for (const id of changed) {
				try {
					if (args.type === 'fixed') agents?.get?.(id)?.model?.select?.(model);
					else {
						const live = readStore();
						settlePolicy(host, live, id, 'switch to auto');
						enforceOnChild(agents, id, live);
					}
				} catch { /* the next wake retries; the record is already durable */ }
			}
			const finished = targets.filter(target => target.live !== true).map(target => target.id);
			let note;
			if (finished.length > 0) {
				note = 'the ' + (args.type === 'fixed' ? 'policy is stored' : 'policy entry is cleared')
					+ ' for ' + finished.length + ' finished target(s); it applies on their next wake '
					+ '(they are not loaded in this process)';
			}
			return { mode: args.type, model, changed, failed, ...(note === undefined ? {} : { note }) };
		}
	}));

	// Application point 1: the child is announced before its first turn is
	// proposed, so this lands ahead of its first step's selection capture.
	host.on('agent/created', (payload) => {
		try {
			const agent = payload?.agent;
			if (!isSubagent(agent?.session?.header)) return;
			const store = readStore();
			const agents = host.get?.('agents');
			const policy = settlePolicy(host, store, agent.id, 'agent/created');
			let callerModel;
			if (policy.mode === 'auto') callerModel = agents?.get?.(agent.session.header?.parentSession)?.model?.current?.();
			const target = selectionFor(policy, callerModel);
			if (target !== undefined && target !== null) agent.model.select(target);
		} catch (error) {
			host.logger?.warn?.('dsh-subagent-manager: model policy on agent/created: ' + String(error));
		}
	}, { global: true });

	// The lazy net: the child's own pre-step. Wakes have more sources than the two
	// hooks above (a resumed session, a continuation, a re-arming turn), and an
	// enumeration would be wrong the day a fourth appears. So every subagent step
	// re-checks its policy and writes once when the route differs. Written BEFORE
	// next() so it runs at the head of the waterfall, not after the todo handover
	// hold. It is still one step late by construction (agent.ts:294 captures before
	// the waterfall) - the step that is already prepared keeps its route, the next
	// one is right.
	host.on('agent/pre-step', (payload, next) => {
		try {
			const agent = payload?.agent;
			if (isSubagent(agent?.session?.header)) {
				const agents = host.get?.('agents');
				const policy = settlePolicy(host, readStore(), agent.id, 'agent/pre-step');
				const callerModel = policy.mode === 'auto'
					? agents?.get?.(agent.session.header?.parentSession)?.model?.current?.()
					: undefined;
				const target = selectionFor(policy, callerModel);
				if (target !== undefined && target !== null && !sameSelection(target, agent.model.current())) agent.model.select(target);
			}
		} catch (error) {
			host.logger?.warn?.('dsh-subagent-manager: model policy on agent/pre-step: ' + String(error));
		}
		return next();
	}, { global: true });

	// Application point 2: a resident child woken by send_message gets the same
	// treatment. The child id comes from the call's own argument (an agent
	// reference) resolved inside the caller's tree: the subagent tools return only
	// an activation NAME, never an id, so a name lookup is the only route.
	host.on('tools/post-execute', async (exec, result, next) => {
		const decision = await next();
		try {
			// send_message's own result carries only messageId, so the child id has to
			// come from the INPUT: the call names its target in arguments.agent.
			if (exec?.name === 'send_message' && result?.isError !== true) {
				const agents = host.get?.('agents');
				const caller = exec.agent;
				const reference = exec.arguments?.agent;
				if (agents !== undefined && caller !== undefined && typeof reference === 'string') {
					const childId = await wakeTarget(host, agents, caller, reference, exec.signal);
					if (childId !== undefined) {
						const store = readStore();
						settlePolicy(host, store, childId, 'send_message wake');
						enforceOnChild(agents, childId, store);
					}
				}
			}
		} catch (error) {
			host.logger?.warn?.('dsh-subagent-manager: model policy after send_message: ' + String(error));
		}
		return decision;
	}, { global: true });
}
