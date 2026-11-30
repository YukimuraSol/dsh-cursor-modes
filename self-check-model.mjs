#!/usr/bin/env node
/**
 * The runnable check for the model policy and for hiding archived children.
 *
 * Run: node self-check-model.mjs
 *
 * Covers, with no host and no 4000 instance:
 *   · no record IS auto - the single default decision
 *   · a fixed pin is NOT overridden by the caller's model
 *   · auto resolves to the caller's CURRENT model at wake time
 *   · liveDescendants() is every descendant, never the caller, never a stranger
 *     (this is the "id omitted means every subagent" scope)
 *   · enforceOnChild() writes through agent.model.select with the right route
 *   · a corrupt store file reads as auto instead of throwing
 *   · filterArchived() drops only archived ids and clears a parent's hasChildren
 *     when every child under it was archived
 *   · archivedIdSet() is manifest UNION workspace registry, and source names who
 *     answered (manifest / workspace / union / none)
 *   · the manifest read is cached by mtime + size: a second read costs no file
 *     read, a moved mtime forces one, and writeManifest clears the cache
 *   · the wrap's log line reports whether the cache answered (cached: yes/no)
 *
 * @module dsh-subagent-manager/self-check-model
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectivePolicy, enforceOnChild, isSubagent, liveDescendants, looksLikeSessionId, policyOf, readStore, registerModelPolicy, resolveSubagent, selectionFor, storedSessionFacts, storePath, writeStore, renderState } from './lib/model-policy.js';
import { archivedIdSet, filterArchived, filterListAgentsValue, mountArchivedFilter } from './lib/hide-archived.js';
import { manifestPath, manifestReadStats, readManifest, readManifestInfo, writeManifest } from './lib/manifest.js';
import { registerListModels } from './lib/models.js';

const tempBase = (() => {
	for (const candidate of [tmpdir(), 'C:\\Users\\ASUS\\AppData\\Local\\Temp', 'C:\\Windows\\Temp']) {
		if (typeof candidate !== 'string' || candidate === undefined) continue;
		try {
			if (statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* next candidate */
		}
	}
	throw new Error('no writable temp directory');
})();

const root = mkdtempSync(join(tempBase, 'sm-selfcheck-'));
process.env.DSH_HOME = root;

// ① no record is auto
assert.deepEqual(policyOf({}, 'child-1'), { mode: 'auto' });
assert.deepEqual(policyOf(readStore(), 'child-1'), { mode: 'auto' }, 'an empty store must read as auto');
assert.equal(readStore().constructor, Object, 'readStore always returns a plain object');

// a record that is not a complete pin is also auto: half a policy is not a policy
assert.deepEqual(policyOf({ 'child-1': { mode: 'fixed' } }, 'child-1'), { mode: 'auto' });
assert.deepEqual(policyOf({ 'child-1': { mode: 'fixed', model: { provider: 'p' } } }, 'child-1'), { mode: 'auto' });
assert.deepEqual(policyOf({ 'child-1': { mode: 'auto', model: { provider: 'p', model: 'm' } } }, 'child-1'), { mode: 'auto' });

// ② a fixed pin survives the caller's model, and is exactly what gets applied
const pin = { provider: 'deepseek', model: 'pinned-model', reasoningEffort: 'high' };
assert.deepEqual(policyOf({ 'child-1': { mode: 'fixed', model: pin } }, 'child-1'), { mode: 'fixed', model: pin });
const callerModel = { provider: 'other', model: 'caller-model' };
assert.deepEqual(selectionFor({ mode: 'fixed', model: pin }, callerModel), pin, 'fixed must not be overridden by the caller');
assert.deepEqual(selectionFor({ mode: 'auto' }, callerModel), callerModel, 'auto takes the caller current model');

// ③ store round-trip, and a corrupt file reads as auto rather than throwing
writeStore({ 'child-2': { mode: 'fixed', model: pin } });
assert.deepEqual(readStore(), { 'child-2': { mode: 'fixed', model: pin } });
assert.equal(storePath(), join(root, 'subagent-model-policy.json'));
writeFileSync(storePath(), 'not json at all');
assert.deepEqual(readStore(), {}, 'a corrupt store is an empty store, i.e. auto');
writeStore({});

// ④ lineage: a child is a subagent, a top-level session is not
assert.equal(isSubagent({ origin: 'subagent' }), true);
assert.equal(isSubagent({ delegationDepth: 1 }), true);
assert.equal(isSubagent({ origin: 'root', delegationDepth: 0 }), false);
assert.equal(isSubagent(undefined), false);

// ⑤ the id-omitted scope: every descendant, never the caller, never a stranger
const fakeAgent = (id, parent, extra = {}) => ({
	id,
	session: { header: parent === undefined ? { id, origin: 'root', delegationDepth: 0 } : { id, parentSession: parent, origin: 'subagent', delegationDepth: 1 } },
	...extra
});
const agents = [fakeAgent('me'), fakeAgent('c1', 'me'), fakeAgent('c2', 'c1'), fakeAgent('c3', 'me'), fakeAgent('stranger', 'session-elsewhere')];
const registry = {
	store: new Map(agents.map(agent => [agent.id, agent])),
	get(id) { return this.store.get(id); },
	list() { return [...this.store.values()]; }
};
const mine = liveDescendants(registry, 'me').map(agent => agent.id).sort();
assert.deepEqual(mine, ['c1', 'c2', 'c3'], 'id omitted must mean every descendant, at any depth');
assert.equal(mine.includes('me'), false, 'the caller is never its own target');
assert.equal(mine.includes('stranger'), false, 'another tree is never touched');
assert.deepEqual(liveDescendants(registry, 'nobody'), []);

// ⑥ the write itself goes through agent.model.select with the resolved route
const written = [];
const child = fakeAgent('c1', 'me', { model: { current: () => ({ provider: 'old', model: 'old' }), select: (selection) => written.push({ id: 'c1', selection }) } });
const parent = fakeAgent('me', undefined, { model: { current: () => callerModel, select: () => { throw new Error('the caller must never be written'); } } });
const tree = { store: new Map([['me', parent], ['c1', child]]), get(id) { return this.store.get(id); }, list() { return [...this.store.values()]; } };

const autoApplied = enforceOnChild(tree, 'c1', {});
assert.equal(autoApplied.applied, true);
assert.equal(autoApplied.mode, 'auto');
assert.deepEqual(written.at(-1), { id: 'c1', selection: callerModel }, 'auto takes the caller CURRENT model');

const fixedApplied = enforceOnChild(tree, 'c1', { c1: { mode: 'fixed', model: pin } });
assert.equal(fixedApplied.applied, true);
assert.deepEqual(written.at(-1), { id: 'c1', selection: pin }, 'fixed applies the pin, not the caller model');

assert.equal(enforceOnChild(tree, 'missing', {}).applied, false, 'an unloaded child is reported, not invented');

// ⑦ hiding archived children: only archived ids go, and a childless parent says so
const rows = [
	{ kind: 'child', id: 'c1', parentId: 'me', depth: 1, hasChildren: true },
	{ kind: 'child', id: 'c2', parentId: 'c1', depth: 2, hasChildren: false },
	{ kind: 'diagnostic', id: 'archived-1', parentId: 'me', depth: 1, reason: 'unavailable' },
	{ kind: 'diagnostic', id: 'genuinely-broken', parentId: 'me', depth: 1, reason: 'corrupt' }
];
const kept = filterArchived(rows, new Set(['archived-1']));
assert.deepEqual(kept.map(row => row.id), ['c1', 'c2', 'genuinely-broken'], 'an archived id goes, a corrupt one stays visible');
assert.equal(kept[0].hasChildren, true, 'c1 still has c2');
const emptied = filterArchived(rows, new Set(['c2', 'archived-1', 'genuinely-broken']));
assert.deepEqual(emptied.map(row => row.id), ['c1']);
assert.equal(emptied[0].hasChildren, false, 'a parent whose children were all archived must stop claiming children');
assert.equal(filterArchived(rows, new Set()), rows, 'nothing archived, nothing rebuilt');
assert.equal(filterArchived(rows, new Set(['nope'])), rows);

// ⑧ the fallback path filters a list_agents value by name, and keeps breakage
const value = [
	{ name: 'agent-1', status: 'running' },
	{ name: 'archived-1', status: 'unavailable' },
	{ name: 'uuid-broken', status: 'corrupt' }
];
assert.deepEqual(filterListAgentsValue(value, new Set(['archived-1'])).map(row => row.name), ['agent-1', 'uuid-broken']);
assert.equal(filterListAgentsValue(value, new Set()), value);

// ⑨ the id set: ONE union of the manifest and the workspace registry, and the
//    source names who answered (manifest / workspace / union / none)
const registryHost = (archived) => ({ get: (name) => (name === 'workspaceRegistry' ? { archivedSessionIds: archived } : undefined) });
assert.equal(archivedIdSet(registryHost(['w1'])).source, 'workspace', 'an empty manifest answers from the registry');
assert.deepEqual([...archivedIdSet(registryHost(['w1'])).ids], ['w1']);

mkdirSync(join(manifestPath(), '..'), { recursive: true });
writeFileSync(manifestPath(), JSON.stringify([{ id: 'm1', bytes: 1 }]) + '\n');
const both = archivedIdSet(registryHost(['w1']));
assert.equal(both.source, 'union', 'both sources answering is a union, not a priority order');
assert.deepEqual([...both.ids], ['m1', 'w1'], 'an id archived under EITHER source is hidden');
assert.equal(archivedIdSet(registryHost([])).source, 'manifest', 'the manifest alone still names its own source');
assert.deepEqual([...archivedIdSet(registryHost([])).ids], ['m1']);

writeFileSync(manifestPath(), '[]\n');
assert.equal(archivedIdSet(registryHost(['w1'])).source, 'workspace', 'an empty manifest falls back to the registry');
assert.equal(archivedIdSet({ get: () => undefined }).source, 'none', 'nothing archived under either source');

// ⑨a the manifest cache: the second read costs no FILE read, and a moved mtime
//     still invalidates it (mtime + size; no TTL, which would serve a stale set
//     between two archive calls)
const stats = () => ({ ...manifestReadStats });
writeFileSync(manifestPath(), JSON.stringify([{ id: 'cache-1', bytes: 1 }]) + '\n');
let before = stats();
assert.deepEqual(readManifest().map((row) => row.id), ['cache-1']);
let afterFirst = stats();
assert.equal(afterFirst.fileReads - before.fileReads, 1, 'a cold read reads the file once');
before = afterFirst;
assert.deepEqual(readManifest().map((row) => row.id), ['cache-1']);
const afterSecond = stats();
assert.equal(afterSecond.fileReads - before.fileReads, 0, 'the second read produces NO file read at all (cache hit)');
assert.equal(afterSecond.cacheHits - before.cacheHits, 1, 'and the hit is counted as one');
assert.equal(readManifestInfo().cached, true, 'readManifestInfo says the answer came from the cache');
// same size, same path, newer timestamp: mtime alone has to invalidate it
const later = new Date(Date.now() + 5000);
writeFileSync(manifestPath(), JSON.stringify([{ id: 'cache-2', bytes: 1 }]) + '\n');
utimesSync(manifestPath(), later, later);
assert.deepEqual(readManifest().map((row) => row.id), ['cache-2'], 'a moved mtime forces a re-read');
// ...and our own write clears the cache it just filled
before = stats();
writeManifest([{ id: 'cache-3', bytes: 1 }]);
assert.deepEqual(readManifest().map((row) => row.id), ['cache-3'], 'the read after writeManifest sees the new rows');
assert.equal(stats().fileReads - before.fileReads, 1, 'so that read was a real one, not the pre-write cache');

// ⑨b the wrap's log line says whether the cache answered: cold run no, warm run yes
const logged = [];
const realLog = console.log;
console.log = (...args) => logged.push(args.join(' '));
try {
	const wrapOnce = async () => {
		const service = { async listDescendants() { return []; } };
		const host = {
			get: (name) => (name === 'subagents' ? service
				: name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined)
		};
		mountArchivedFilter(host);
		await service.listDescendants('root', undefined);
	};
	writeManifest([{ id: 'log-1', bytes: 1 }]); // clears the cache: the first run really reads
	await wrapOnce();
	await wrapOnce();
} finally {
	console.log = realLog;
}
assert.equal(logged.length, 2, 'one log line per wrap, the first call only');
assert.match(logged[0], /archive set 1 \(manifest, cached: no\)/, 'the cold wrap reports a real file read');
assert.match(logged[1], /archive set 1 \(manifest, cached: yes\)/, 'the warm wrap reports the cache hit');

// ⑩ the wrap itself: assignment feasibility, the drop count, the parent repair,
//    and the restore that keeps a reload from stacking layers
const serviceRows = [
	{ kind: 'child', id: 'keep-1', parentId: 'root', depth: 1, hasChildren: true },
	{ kind: 'diagnostic', id: 'gone-1', parentId: 'keep-1', depth: 2, reason: 'unavailable' }
];
const service = { calls: 0, async listDescendants(rootId, signal) { this.calls++; void rootId; void signal; return serviceRows.map(row => ({ ...row })); } };
// the wrap reads the archive set per call, so seed the manifest it will read
writeManifest([{ id: 'gone-1', bytes: 1 }]);
const serviceHost = { get: (name) => (name === 'subagents' ? service : name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined) };
const installed = mountArchivedFilter(serviceHost);
assert.equal(installed.installed, true, 'a plain service object must accept the wrap');
assert.equal(service.listDescendants.name, 'listDescendantsWithoutArchived', 'the property really now holds the wrap');
const filteredCall = await service.listDescendants('root', undefined);
assert.equal(service.calls, 1, 'the wrap must call through to the original exactly once');
assert.deepEqual(filteredCall.map(row => row.id), ['keep-1'], 'the archived id is dropped by the wrap (1 row)');
assert.equal(filteredCall[0].hasChildren, false, 'keep-1 claimed a child; its only child was archived, so the flag is repaired');

// restore: the original is back, and the wrap is gone
assert.equal(typeof installed.restore, 'function');
installed.restore();
assert.equal(service.listDescendants.name, 'listDescendants', 'restore puts the original method back');
const afterRestore = await service.listDescendants('root', undefined);
assert.equal(afterRestore.length, 2, 'after restore the archived row is listed again (no stacked wrap)');
assert.equal(service.calls, 2);

// a read-only method is reported, not assumed: this is the feasibility boundary
const frozen = Object.freeze({ listDescendants: async () => [] });
const refused = mountArchivedFilter({ get: (name) => (name === 'subagents' ? frozen : undefined) });
assert.equal(refused.installed, false);
assert.match(refused.reason, /read-only|threw/);
assert.equal(mountArchivedFilter({ get: () => undefined }).installed, false, 'no subagents service, no wrap, no throw');

// ⑪ the id argument takes a live session id OR a list_agents name, resolved the
//    same way send_message resolves one (resolveName, then namesOf().self)
const namesById = new Map([['c1', 'noop'], ['c2', 'pinned-child']]);
const treeAgents = {
	store: new Map([['me', fakeAgent('me')], ['c1', fakeAgent('c1', 'me')], ['c2', fakeAgent('c2', 'me')]]),
	get(id) { return this.store.get(id); },
	list() { return [...this.store.values()]; }
};
const nameService = {
	async resolveName(_caller, reference) { return reference === 'noop' ? 'c1' : reference; },
	namesOf(agent) { return { self: namesById.get(agent.id) ?? agent.id }; }
};
const resolutionHost = { get: (name) => (name === 'subagents' ? nameService : undefined) };
const resolverCaller = treeAgents.get('me');
assert.equal(await resolveSubagent(resolutionHost, treeAgents, resolverCaller, 'c2'), 'c2', 'a live session id resolves first');
assert.equal(await resolveSubagent(resolutionHost, treeAgents, resolverCaller, 'noop'), 'c1', 'a list_agents name resolves');
assert.equal(await resolveSubagent(resolutionHost, treeAgents, resolverCaller, 'not-a-member'), undefined, 'an unknown reference resolves to nothing');
// a finished child is no longer in the Agent registry, but its name still resolves
// to a session id through the catalog: resolveName echoing a bare token back must
// not be mistaken for that
const finishedId = '11111111-2222-4333-8444-555555555555';
const finishedNames = { async resolveName(_caller, reference) { return reference === 'finished' ? finishedId : reference; }, namesOf() { return {}; } };
const finishedHost = { get: (name) => (name === 'subagents' ? finishedNames : undefined) };
assert.equal(await resolveSubagent(finishedHost, treeAgents, resolverCaller, 'finished'), finishedId, 'a finished child name resolves to its session id');
assert.equal(await resolveSubagent(finishedHost, treeAgents, resolverCaller, 'not-a-member'), undefined, 'an echoed non-id token is not a match');
delete nameService.resolveName;
assert.equal(await resolveSubagent(resolutionHost, treeAgents, resolverCaller, 'noop'), 'c1', 'the live namesOf().self fallback resolves when the catalog route is gone');
assert.equal(looksLikeSessionId('e7eb1a66-1111-4222-8333-444455556666'), true);
assert.equal(looksLikeSessionId('session-abc_DEF-1'), true);
assert.equal(looksLikeSessionId('noop'), false);

// the parent's durable catalog still names a finished child; no resolveName needed
const catalogQuery = {
	async observeSession(id) {
		return {
			header: { id, origin: 'root' },
			projections: { values: { subagentCatalog: [{ id: 'catalog-child', name: 'catalog-name', label: 'Catalog Label' }] } },
			[Symbol.dispose]() {}
		};
	}
};
const catalogHost = { get: (name) => (name === 'sessionQuery' ? catalogQuery : undefined) };
assert.equal(await resolveSubagent(catalogHost, treeAgents, resolverCaller, 'catalog-name'), 'catalog-child');
assert.equal(await resolveSubagent(catalogHost, treeAgents, resolverCaller, 'Catalog Label'), 'catalog-child');

// a finished child's durable header and its last recorded request are readable
const finishedFactsQuery = {
	async observeSession(id) {
		return {
			header: { id, origin: 'subagent', delegationDepth: 1 },
			projections: { values: { modelSelection: { lastUsed: { provider: 'logged', model: 'logged-model' } } } },
			[Symbol.dispose]() {}
		};
	}
};
const factsHost = { get: (name) => (name === 'sessionQuery' ? finishedFactsQuery : undefined) };
const facts = await storedSessionFacts(factsHost, resolverCaller, 'child-x', undefined);
assert.equal(isSubagent(facts.header), true, 'the stored header says subagent');
assert.deepEqual(facts.model, { provider: 'logged', model: 'logged-model' }, 'the last recorded request names the model');

// ⑫ every real outcome of both tools passes the REGISTERED output schema, checked
//    with the same validator defineTool uses (deployments have dsh-tools; a source
//    checkout without node_modules skips this section and says so)
const toolsModule = await import('@deepseek-ai/dsh-tools').catch((error) => {
	if (error?.code === 'ERR_MODULE_NOT_FOUND') return undefined;
	throw error;
});
// A bare checkout carries a defineTool-only stub; the real deployment carries the
// compiler and validator defineTool itself uses. Only the latter proves the schema.
if (typeof toolsModule?.validateJsonSchemaValue !== 'function') {
	console.log('self-check-model: schema assertions skipped (run this from the deployed plugin, where the real @deepseek-ai/dsh-tools resolves)');
} else {
	const registered = new Map();
	const schemaCaller = fakeAgent('root', undefined, {
		model: {
			current: () => ({ provider: 'caller', model: 'caller-model' }),
			select: () => { throw new Error('the caller must never be selected onto'); }
		}
	});
	const noRecordChild = fakeAgent('child-1', 'root', { model: { current: () => undefined, select: () => {} } });
	const recordedChild = fakeAgent('child-2', 'root', { model: { current: () => pin, select: () => {} } });
	const namedChild = fakeAgent('child-3', 'root', { model: { current: () => undefined, select: () => {} } });
	const liveTree = {
		store: new Map([['root', schemaCaller], ['child-1', noRecordChild], ['child-2', recordedChild], ['child-3', namedChild]]),
		get(id) { return this.store.get(id); },
		list() { return [...this.store.values()]; }
	};
	const finishedId = '11111111-2222-4333-8444-555555555555';
	const liveNames = {
		async resolveName(_caller, reference) {
			if (reference === 'stand-in') return 'child-3';
			if (reference === 'finished') return finishedId;
			return reference;
		},
		namesOf(agent) { return { self: agent.id === 'child-3' ? 'stand-in' : agent.id }; }
	};
	const storedQuery = {
		async observeSession(id) {
			if (id === finishedId) {
				return {
					header: { id, origin: 'subagent', delegationDepth: 1 },
					projections: { values: { modelSelection: { lastUsed: { provider: 'logged', model: 'logged-model' } } } },
					[Symbol.dispose]() {}
				};
			}
			return { header: { id, origin: 'root' }, projections: { values: {} }, [Symbol.dispose]() {} };
		}
	};
	// The instance catalog the pin is checked against: one provider that exists
	// (`deepseek`, model `pinned-model`, efforts high/low) and one that does not.
	const llmService = {
		listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'other', name: 'Other' }],
		listModels: async (provider) => (provider === 'deepseek'
			? [{ provider: 'deepseek', id: 'pinned-model', name: 'Pinned Model' }]
			: []),
		resolveModelInfo: async (provider, model) => {
			if (provider !== 'deepseek' || model !== 'pinned-model') throw new Error('no such route: ' + provider + '/' + model);
			return {
				provider,
				id: model,
				name: 'Pinned Model',
				defaultMaxTokens: 8192,
				reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] }
			};
		}
	};
	const toolHost = {
		tools: { register: (tool) => registered.set(tool.name, tool) },
		get: (name) => (name === 'agents' ? liveTree : name === 'subagents' ? liveNames : name === 'sessionQuery' ? storedQuery : name === 'llm' ? llmService : undefined),
		on: () => {},
		logger: { warn: () => {} }
	};
	await registerModelPolicy(toolHost);
	await registerListModels(toolHost);

	const validate = (name, value, label) => {
		const tool = registered.get(name);
		assert.ok(tool !== undefined, name + ' must register');
		const violations = toolsModule.validateJsonSchemaValue(tool.output.schema, value, 'value');
		assert.deepEqual(violations, [], label + ' must satisfy the registered output schema of ' + name);
		return value;
	};
	const run = (name, args) => registered.get(name).execute(args, { agent: schemaCaller, signal: new AbortController().signal });

	// check: no record (currentModel null), a fixed record, self, by name, unknown
	const noRecord = await run('check_subagent_model_state', { id: 'child-1' });
	assert.equal(noRecord.currentModel, null, 'a child with no readable model reports null');
	validate('check_subagent_model_state', noRecord, 'check of a child with no record');

	writeStore({ 'child-2': { mode: 'fixed', model: pin } });
	const recorded = await run('check_subagent_model_state', { id: 'child-2' });
	assert.equal(recorded.mode, 'fixed');
	assert.deepEqual(recorded.currentModel, pin);
	validate('check_subagent_model_state', recorded, 'check of a child with a fixed record');

	const self = await run('check_subagent_model_state', {});
	assert.equal(self.id, 'root');
	validate('check_subagent_model_state', self, 'check of the caller itself');

	const byName = await run('check_subagent_model_state', { id: 'stand-in' });
	assert.equal(byName.id, 'child-3');
	validate('check_subagent_model_state', byName, 'check by list_agents name');

	// a finished child: the durable header classifies it as a subagent, and the
	// last recorded request supplies the model (the live registry does not)
	writeStore({ 'child-2': { mode: 'fixed', model: pin }, [finishedId]: { mode: 'fixed', model: pin } });
	const finished = await run('check_subagent_model_state', { id: 'finished' });
	assert.equal(finished.id, finishedId);
	assert.equal(finished.mode, 'fixed');
	assert.deepEqual(finished.currentModel, { provider: 'logged', model: 'logged-model' }, 'the stored request wins over the pin');
	assert.equal(finished.isSubagent, true, 'the stored header says subagent, not top-level');
	assert.match(finished.note, /last recorded request/);
	assert.deepEqual(finished.policyModel, pin, 'the pin is reported as its own fact, not folded into currentModel');
	// The rendered line is what a model actually reads: "fixed at <route>" must name
	// the pin in the store, never the last recorded request. Those two differ for a
	// finished child, and printing the request there claimed a pin nobody wrote.
	const rendered = renderState(finished);
	assert.match(rendered, new RegExp('policy: fixed at ' + pin.provider + '/' + pin.model), 'the rendered pin names the stored route');
	assert.doesNotMatch(rendered, /policy: fixed at logged-provider/, 'the rendered pin never borrows the recorded request');
	validate('check_subagent_model_state', finished, 'check of a finished child by name');

	const checkMissing = await run('check_subagent_model_state', { id: 'not-a-member' });
	assert.equal(typeof checkMissing.error, 'string');
	validate('check_subagent_model_state', checkMissing, 'check of an unknown reference');

	// switch: no id, by name, unknown - the same three shapes
	const switchedAll = await run('switch_subagent_model_state', { type: 'auto' });
	assert.deepEqual(switchedAll.changed.sort(), ['child-1', 'child-2', 'child-3']);
	assert.equal(switchedAll.model, null);
	validate('switch_subagent_model_state', switchedAll, 'switch with no id');
	assert.equal(switchedAll.mode, 'auto');

	const switchedOne = await run('switch_subagent_model_state', { type: 'fixed', id: 'stand-in', model: pin });
	assert.equal(switchedOne.mode, 'fixed');
	assert.deepEqual(switchedOne.changed, ['child-3']);
	validate('switch_subagent_model_state', switchedOne, 'switch by list_agents name');

	const switchMissing = await run('switch_subagent_model_state', { type: 'fixed', id: 'not-a-member', model: pin });
	assert.equal(typeof switchMissing.error, 'string');
	validate('switch_subagent_model_state', switchMissing, 'switch of an unknown reference');

	// a finished child keeps the policy and says it applies on the next wake
	const switchedFinished = await run('switch_subagent_model_state', { type: 'fixed', id: 'finished', model: pin });
	assert.deepEqual(switchedFinished.changed, [finishedId]);
	assert.match(switchedFinished.note, /next wake/, 'a finished target must not be a silent success');
	validate('switch_subagent_model_state', switchedFinished, 'switch of a finished child by name');
	const recheckFinished = await run('check_subagent_model_state', { id: 'finished' });
	assert.equal(recheckFinished.mode, 'fixed', 'the stored policy for a finished child is readable again');
	validate('check_subagent_model_state', recheckFinished, 're-check after switching a finished child');

	// ⑬ the catalog tool, and the four refusals a pinned write must give
	const catalog = await run('list_models', {});
	assert.deepEqual(catalog.providers.map((row) => row.id), ['deepseek', 'other']);
	validate('list_models', catalog, 'the provider listing');

	const models = await run('list_models', { provider: 'deepseek' });
	assert.deepEqual(models.models.map((row) => row.id), ['pinned-model']);
	validate('list_models', models, 'one provider model list');

	const route = await run('list_models', { provider: 'deepseek', model: 'pinned-model' });
	assert.deepEqual(route.route.efforts.map((row) => row.id), ['high', 'low']);
	assert.equal(route.route.efforts.find((row) => row.isDefault === true)?.id, 'high', 'the default effort is marked');
	validate('list_models', route, 'one exact route');

	const noProvider = await run('list_models', { provider: 'nope' });
	assert.match(noProvider.error, /not registered/, 'an unknown provider names the registered ones');
	validate('list_models', noProvider, 'an unknown provider');

	// every pin that cannot resolve is refused, and nothing is written:
	// no catalog / unknown provider / unknown model / unknown effort
	const originalGet = toolHost.get.bind(toolHost);
	const refuse = async (hostPatch, model, expected, label) => {
		const before = readStore();
		const saved = toolHost.get;
		if (hostPatch !== undefined) toolHost.get = hostPatch(originalGet);
		try {
			const out = await run('switch_subagent_model_state', { type: 'fixed', id: 'child-3', model });
			assert.match(String(out.error), expected, label + ' must be refused, and say why');
			validate('switch_subagent_model_state', out, label);
		} finally {
			toolHost.get = saved;
		}
		assert.deepEqual(readStore(), before, label + ' must not write the store');
	};
	await refuse((base) => (name) => (name === 'llm' ? undefined : base(name)), { provider: 'deepseek', model: 'pinned-model' }, /catalog is unavailable/, 'a pin with no catalog');
	await refuse(undefined, { provider: 'nope', model: 'pinned-model' }, /not registered/, 'a pin with an unknown provider');
	await refuse(undefined, { provider: 'deepseek', model: 'nope' }, /did not resolve/, 'a pin with an unknown model');
	await refuse(undefined, { provider: 'deepseek', model: 'pinned-model', reasoningEffort: 'bogus' }, /no reasoning effort/, 'a pin with an unknown effort');

	// ...and the provider going away is what turns an existing pin back into auto,
	// in memory only until a wake persists it
	writeStore({ 'child-2': { mode: 'fixed', model: pin } });
	const goneCatalog = (base) => (name) => (name === 'llm'
		? { listProviders: () => [{ id: 'other', name: 'Other' }] }
		: base(name));
	const goneHost = { ...toolHost, get: goneCatalog(originalGet) };
	const gonePolicy = effectivePolicy(goneHost, readStore(), 'child-2');
	assert.equal(gonePolicy.mode, 'auto', 'a pin whose provider left the instance reads as auto');
	assert.deepEqual(gonePolicy.dropped, pin, 'and says which pin it dropped');
	// the tool captured the host at registration, so the catalog swap has to go
	// through that same object - and the read must stay read-only
	const savedGet = toolHost.get;
	toolHost.get = goneCatalog(originalGet);
	let goneCheck;
	try {
		goneCheck = await run('check_subagent_model_state', { id: 'child-2' });
	} finally {
		toolHost.get = savedGet;
	}
	assert.equal(goneCheck.mode, 'auto', 'check reports the effective mode, not the dead record');
	assert.match(String(goneCheck.note), /not registered in this instance/);
	assert.deepEqual(readStore(), { 'child-2': { mode: 'fixed', model: pin } }, 'check must never persist the dropped pin');
	validate('check_subagent_model_state', goneCheck, 'check of a pin whose provider is gone');
	writeStore({});
}

rmSync(root, { recursive: true, force: true });
console.log('self-check-model: all assertions passed (no record is auto, fixed survives the caller model, auto follows it, id omitted = every descendant, select() routes, corrupt store is auto, archived rows hidden + hasChildren repaired, manifest-union-registry id set with its cache and cached: log flag, id accepts a session id or a list_agents name, every real tool output passes the registered schema)');
