#!/usr/bin/env node
/**
 * The runnable check for the rename layer.
 *
 * Thirteen checks: name validation, collision and the store; the catalog wire
 * view (rename + label + archive filter) and its schema gate; the deletion of
 * the alias mechanism (no L2, no L1, old names do not resolve); description
 * validation and the optional-parameter contract.
 *
 *   ① name validation: a legal name passes; upper case, underscore, over 32
 *      characters, a leading digit and 'lead' are all refused WITH a reason;
 *   ② duplicate: a sibling's current name is refused; an OLD name reserves
 *      nothing (a rename is a rename, not an alias);
 *   ③ the store round-trips; setName OVERWRITES; a legacy 'aliases' field is
 *      ignored on read and gone from the file after the next write;
 *   ④ list_agents rows come from the wire view alone: with L1 gone, the new name
 *      and description still reach the row (the L1 redundancy proof);
 *   ⑤ there is no L2: createNamePatches touches no resolveName, and the module
 *      exports no wrapper for it;
 *   ⑥ the subagentCatalog view rewrite still passes a STRICT schema gate that
 *      mirrors dsh-subagent's own wire viewSchema;
 *   ⑦ the one installable layer mounts, skips safely, and restores;
 *   ⑧ the catalog view filters archived ids BEFORE renaming;
 *   ⑨ the filtered-and-renamed output still passes the strict schema gate;
 *   ⑩ a description reaches the wire view and the row list_agents projects;
 *   ⑪ description validation: empty, blank, 201 characters and a non-string are
 *      refused; 200 is accepted; neither field is refused; the output schema is
 *      closed on every branch and name/description are both optional;
 *   ⑫ description-only keeps the name, name-only keeps the description, both
 *      change both - and the record keeps no 'aliases';
 *   ⑬ a renamed child does not resolve by its old name.
 *
 * Run: node self-check-names.mjs
 *
 * @module dsh-subagent-manager/self-check-names
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ROOT_AGENT_NAME,
	descriptionError,
	isAgentName,
	nameError,
	nameHolder,
	readNames,
	setDescription,
	setName,
	writeNames
} from './lib/names.js';
import * as namesModule from './lib/names.js';
import { resolveSubagent } from './lib/model-policy.js';
import { RENAME_OUTPUT_SCHEMA, RENAME_PARAMETERS, renameRequestError } from './lib/rename.js';
import { createNamePatches, wrapCatalogView } from './lib/runtime-patch.js';
import * as patchModule from './lib/runtime-patch.js';

/** Sequence of { name, run } checks; a throw is that check's failure. */
const checks = [];
const check = (name, run) => checks.push({ name, run });

/* ------------------------------------------------------------------ ① */
check('name validation accepts legal names and names every refusal', () => {
	for (const valid of ['a', 'code-reviewer', 'a1-b', 'x'.repeat(32)]) {
		assert.equal(isAgentName(valid), true, valid + ' must be a legal name');
		assert.equal(nameError(valid), undefined, valid + ' must not be refused');
	}
	for (const invalid of ['Code', 'code_reviewer', 'x'.repeat(33), '1abc', ROOT_AGENT_NAME, '']) {
		const reason = nameError(invalid);
		assert.equal(typeof reason, 'string', JSON.stringify(invalid) + ' must be refused with a reason');
		assert.ok(reason.length > 0, 'the refusal must say why');
	}
	assert.equal(isAgentName('a-b-c'), true);
});

/* ------------------------------------------------------------------ ② */
check('duplicate detection: a sibling current name is refused, an old name is not', () => {
	const store = {
		s1: { name: 'taken', parentId: 'p1' },
		s2: { name: 'other', parentId: 'p1' },
		// A legacy record: 'aliases' is ignored, so its old text reserves nothing.
		s3: { name: 'elsewhere', parentId: 'p2', aliases: ['old-alias'] }
	};
	assert.equal(nameHolder(store, 'p1', 'taken', 's2'), 's1', 'a sibling current name must be refused');
	assert.equal(nameHolder(store, 'p1', 'other', 's2'), undefined, 'the target\'s own name is not a conflict');
	assert.equal(nameHolder(store, 'p2', 'old-alias', 's2'), undefined, 'an old name is not an alias and must be free');
	assert.equal(nameHolder(store, 'p1', 'free-name', 's2'), undefined, 'a free name must not be refused');
});

/* ------------------------------------------------------------------ ③ */
check('the store round-trips, setName overwrites, and legacy aliases drop out', () => {
	const dir = mkdtempSync(join(tmpdir(), 'subagent-names-'));
	const file = join(dir, 'storages', 'subagent-manager', 'names.json');
	try {
		assert.deepEqual(readNames(file), {}, 'a missing file is an empty table');
		const store = {};
		const first = setName(store, 's1', 'reviewer', 'p1');
		assert.equal(first.previous, undefined, 'the first rename has no previous name');
		const second = setName(store, 's1', 'code-reviewer', 'p1');
		assert.equal(second.previous, 'reviewer', 'the previous name is reported');
		assert.equal(store.s1.name, 'code-reviewer', 'the new name overwrites the old one');
		assert.equal('aliases' in store.s1, false, 'the old name is not kept as an alias');
		writeNames(store, file);
		assert.deepEqual(readNames(file), store, 'what is written is what is read back');
		assert.match(readFileSync(file, 'utf8'), /"version": 1/, 'the file is versioned');
		// A file from the alias era: the field is ignored on read and gone on write.
		writeFileSync(file, JSON.stringify({
			version: 1,
			names: { s1: { name: 'code-reviewer', parentId: 'p1', description: 'kept', aliases: ['reviewer'] } }
		}));
		const loaded = readNames(file);
		assert.equal(loaded.s1.aliases, undefined, 'a legacy alias is ignored, not resurrected');
		assert.equal(loaded.s1.description, 'kept', 'the other fields survive the migration');
		setName(loaded, 's1', 'gate-keeper', 'p1');
		writeNames(loaded, file);
		assert.doesNotMatch(readFileSync(file, 'utf8'), /aliases/, 'the legacy field is gone after the next write');
		assert.equal(readNames(file).s1.name, 'gate-keeper');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ ④ */
/**
 * What list_agents prints, mirrored from dsh-tool-subagent-control
 * src/list-agents.ts:27-37: name = path ?? id, description = entry.label. The
 * path is built by listDescendants() out of this same wire view, so asserting on
 * this projection covers the UI row and the model's row at once.
 */
function listAgentsRow(entry, path) {
	if (entry.mode !== 'continuable') return undefined;
	return { name: path ?? entry.id, status: 'inactive', description: entry.label };
}
check('list_agents rows need no L1: the wire view alone carries name and description', () => {
	const store = { c1: { name: 'code-reviewer', parentId: 'root', description: 'reviews diffs' } };
	const entries = [{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'stale label', name: 'reviewer' }];
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries } } };
	assert.equal(wrapCatalogView(registration, () => store).installed, true);
	const output = registration.def.wire.view({});
	// No L1 pass here: the row is projected straight from the L3 value.
	const row = listAgentsRow(output[0], output[0].name);
	assert.equal(row.name, 'code-reviewer', 'the row shows the new name without L1');
	assert.equal(row.description, 'reviews diffs', 'the row shows the new description without L1');
	assert.equal(namesModule.rewritePath, undefined, 'the alias rewriter is gone');
	assert.equal(namesModule.rewriteListAgentsValue, undefined, 'the L1 row rewriter is gone');
	const indexSource = readFileSync(new URL('./lib/subagent-manager.js', import.meta.url), 'utf8');
	assert.equal(indexSource.includes('rewriteListAgentsValue'), false, 'the manager entry no longer rewrites list_agents rows');
});

/* ------------------------------------------------------------------ ⑤ */
check('there is no L2: no resolveName patch is exported or installed', async () => {
	assert.equal(patchModule.wrapResolveName, undefined, 'the L2 wrapper is gone from runtime-patch.js');
	const store = { c1: { name: 'code-reviewer', parentId: 'root' } };
	class FakeRuntime {
		async resolveName(_caller, name) { return 'resolved:' + name; }
	}
	const service = new FakeRuntime();
	const original = FakeRuntime.prototype.resolveName;
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => [] } } };
	const host = {
		get: (name) => (name === 'subagents' ? service : name === 'sessionProjections'
			? { registrations: new Map([['subagentCatalog', registration]]) } : undefined)
	};
	const logs = [];
	const { log, warn } = console;
	console.log = (...args) => logs.push(args.join(' '));
	console.warn = (...args) => logs.push(args.join(' '));
	try {
		const patches = createNamePatches({ host, readStore: () => store });
		const state = patches.ensure();
		assert.deepEqual(Object.keys(state), ['catalogView'], 'status names only the one layer left');
		assert.equal(state.catalogView, 'installed');
		assert.equal(FakeRuntime.prototype.resolveName, original, 'L2 changed nothing on the prototype');
		assert.equal(await service.resolveName({}, 'reviewer'), 'resolved:reviewer', 'old names are not rewritten before resolution');
		assert.equal(logs.some(line => line.includes('L2')), false, 'nothing logs an L2 install');
		patches.restoreAll();
	} finally {
		console.log = log;
		console.warn = warn;
	}
});

/* ------------------------------------------------------------------ ⑥ */
/**
 * A stand-in for dsh-subagent's subagentCatalog wire viewSchema: .strict() per
 * mode branch, name (when present) must satisfy isAgentName. Mirrors
 * dsh-subagent lib/index.js:813-887; see the module note above for why the real
 * zod schema is not imported here (this check runs with no node_modules beside it).
 */
function strictCatalogView(entries) {
	const allowed = {
		'one-shot': ['id', 'createdAt', 'mode', 'label'],
		external: ['id', 'createdAt', 'mode', 'label', 'name'],
		continuable: ['id', 'createdAt', 'mode', 'label', 'name'],
		unknown: ['id', 'createdAt', 'mode', 'label']
	};
	assert.ok(Array.isArray(entries), 'the view is an array');
	for (const entry of entries) {
		const keys = allowed[entry?.mode];
		assert.ok(keys !== undefined, 'unknown mode ' + String(entry?.mode) + ' would fail the official union');
		for (const key of Object.keys(entry)) assert.ok(keys.includes(key), 'key ' + key + ' is not in the ' + entry.mode + ' branch');
		assert.equal(typeof entry.id, 'string');
		assert.equal(typeof entry.createdAt, 'number');
		if (entry.name !== undefined) assert.equal(isAgentName(entry.name), true, JSON.stringify(entry.name) + ' must satisfy the official name schema');
	}
	return entries;
}
check('the catalog view rewrite still passes a strict schema gate', () => {
	const store = { c1: { name: 'code-reviewer', parentId: 'root' } };
	const entries = [
		{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'reviews', name: 'reviewer' },
		{ id: 'c2', createdAt: 2, mode: 'continuable', label: 'other', name: 'checker' },
		{ id: 'c3', createdAt: 3, mode: 'one-shot', label: 'one shot' },
		{ id: 'c4', createdAt: 4, mode: 'external', label: 'external', name: 'outside' },
		{ id: 'c5', createdAt: 5, mode: 'unknown', label: 'historical' }
	];
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries, viewSchema: { parse: strictCatalogView } } } };
	const attempt = wrapCatalogView(registration, () => store);
	assert.equal(attempt.installed, true, 'the view wrapper installs');
	const view = registration.def.wire.view;
	const output = registration.def.wire.viewSchema.parse(view({}));
	assert.equal(output[0].name, 'code-reviewer', 'the renamed id shows the new name');
	assert.equal(output[1].name, 'checker', 'an unrelated child keeps its name');
	assert.equal(output[2].name, undefined, 'a one-shot entry never gains a name (its schema branch has none)');
	assert.equal(output[3].name, 'outside', 'an external entry is rewritten by id too');
	// Over-long or illegal names are exactly what writeNames must never store;
	// prove the gate would catch one, so the assertion above means something.
	assert.throws(() => strictCatalogView([{ id: 'c1', createdAt: 1, mode: 'continuable', name: 'Not-Legal' }]));
	const unrenamed = { def: { key: 'subagentCatalog', wire: { view: () => entries } } };
	assert.equal(wrapCatalogView(unrenamed, () => ({})).installed, true, 'an empty table still installs (and changes nothing)');
	assert.equal(unrenamed.def.wire.view({}), entries, 'an empty table returns the original array');
	assert.equal(attempt.restore(), true, 'the view wrapper restores');
});

/* ------------------------------------------------------------------ ⑦ */
check('the one installable layer mounts, skips safely, and restores', () => {
	const store = { c1: { name: 'code-reviewer', parentId: 'root' } };
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => [], viewSchema: { parse: (value) => value } } } };
	const registry = { registrations: new Map([['subagentCatalog', registration]]) };
	const hostOf = (projections) => ({ get: (name) => (name === 'sessionProjections' ? projections : undefined) });
	const before = registration.def.wire.view;
	const patches = createNamePatches({ host: hostOf(registry), readStore: () => store });
	const logs = [];
	const { log, warn } = console;
	console.log = (...args) => logs.push(args.join(' '));
	console.warn = (...args) => logs.push(args.join(' '));
	try {
		const state = patches.ensure();
		assert.equal(state.catalogView, 'installed', 'L3 must install on a registered projection');
		assert.notEqual(registration.def.wire.view, before, 'L3 changed the wire view');
		assert.deepEqual(Object.keys(state), ['catalogView'], 'no other layer exists');
		patches.restoreAll();
	} finally {
		console.log = log;
		console.warn = warn;
	}
	assert.equal(registration.def.wire.view, before, 'L3 returned the original view identity');

	// A shape change is a SKIP with a warn, never a throw and never a failed load.
	const quiet = { log: console.log, warn: console.warn };
	const warnings = [];
	console.log = () => {};
	console.warn = (...args) => warnings.push(args.join(' '));
	let skipped;
	try {
		skipped = createNamePatches({ host: hostOf({}), readStore: () => store }).ensure();
	} finally {
		console.log = quiet.log;
		console.warn = quiet.warn;
	}
	assert.equal(skipped.catalogView, 'skipped', 'a shape change skips the layer instead of throwing');
	assert.ok(warnings.some(line => line.includes('L3')), 'the skip is reported');
});

/* ------------------------------------------------------------------ ⑧ */
check('the catalog view drops archived ids BEFORE renaming, and keeps everything else', () => {
	const store = {
		c1: { name: 'code-reviewer', parentId: 'root' },
		a1: { name: 'archived-renamed', parentId: 'root' }
	};
	// a1 is BOTH archived and renamed: it must disappear, not show up with its new name.
	const archived = new Set(['a1', 'a2']);
	const entries = [
		{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'reviews', name: 'reviewer' },
		{ id: 'a1', createdAt: 2, mode: 'continuable', label: 'archived, also renamed', name: 'old' },
		{ id: 'a2', createdAt: 3, mode: 'unknown', label: 'archived, no name' },
		{ id: 'c2', createdAt: 4, mode: 'one-shot', label: 'kept' },
		{ id: 'c3', createdAt: 5, mode: 'external', label: 'outside', name: 'outside' }
	];
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries } } };
	const attempt = wrapCatalogView(registration, () => store, () => archived);
	assert.equal(attempt.installed, true, 'the filtering wrapper installs');
	const output = registration.def.wire.view({});
	assert.equal(output.length, 3, 'both archived entries are gone');
	assert.equal(output.some(entry => entry.id === 'a1' || entry.id === 'a2'), false, 'no archived id survives');
	assert.equal(output[0].name, 'code-reviewer', 'the rename still applies to what is left');
	assert.equal(output[1], entries[3], 'a kept one-shot entry is the same object');
	assert.equal(output[2].name, 'outside', 'an unrelated external entry keeps its name');
	// An empty archive set changes nothing and returns the original array.
	const untouched = { def: { key: 'subagentCatalog', wire: { view: () => entries } } };
	assert.equal(wrapCatalogView(untouched, () => ({}), () => new Set()).installed, true);
	assert.equal(untouched.def.wire.view({}), entries, 'no archived ids = the original array, unwrapped');
	assert.equal(attempt.restore(), true, 'the wrapper restores');
});

/* ------------------------------------------------------------------ ⑨ */
check('the filtered-and-renamed output still passes the strict wire schema gate', () => {
	const store = { c1: { name: 'code-reviewer', parentId: 'root' } };
	const archived = new Set(['a1', 'a2', 'a3', 'a4']);
	const entries = [
		{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'reviews', name: 'reviewer' },
		{ id: 'a1', createdAt: 2, mode: 'continuable', label: 'archived', name: 'old-name' },
		{ id: 'c2', createdAt: 3, mode: 'one-shot', label: 'one shot' },
		{ id: 'a2', createdAt: 4, mode: 'one-shot', label: 'archived one-shot' },
		{ id: 'c3', createdAt: 5, mode: 'external', label: 'outside', name: 'outside' },
		{ id: 'a3', createdAt: 6, mode: 'external', label: 'archived external', name: 'old-outside' },
		{ id: 'c4', createdAt: 7, mode: 'unknown', label: 'historical' },
		{ id: 'a4', createdAt: 8, mode: 'unknown', label: 'archived unknown' }
	];
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries, viewSchema: { parse: strictCatalogView } } } };
	wrapCatalogView(registration, () => store, () => archived);
	const output = registration.def.wire.viewSchema.parse(registration.def.wire.view({}));
	assert.equal(output.length, 4, 'one entry per mode survives the filter');
	assert.deepEqual(output.map(entry => entry.id), ['c1', 'c2', 'c3', 'c4'], 'only the unarchived ids remain, in order');
	assert.equal(output[0].name, 'code-reviewer', 'the rename survives the schema gate');
});

/* ------------------------------------------------------------------ ⑩ */
check('a description reaches the wire view and the row list_agents projects from it', () => {
	const store = {
		c1: { name: 'code-reviewer', parentId: 'root', description: 'reviews diffs' },
		c2: { name: 'checker', parentId: 'root' }
	};
	const entries = [
		{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'stale label', name: 'reviewer' },
		{ id: 'c2', createdAt: 2, mode: 'continuable', label: 'kept label', name: 'checker' }
	];
	const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries, viewSchema: { parse: strictCatalogView } } } };
	const attempt = wrapCatalogView(registration, () => store);
	assert.equal(attempt.installed, true, 'the view wrapper installs');
	const output = registration.def.wire.viewSchema.parse(registration.def.wire.view({}));
	assert.equal(output[0].label, 'reviews diffs', 'the UI first line shows the stored description');
	assert.equal(output[0].name, 'code-reviewer', 'the rename still applies');
	const row = listAgentsRow(output[0], output[0].name);
	assert.equal(row.name, 'code-reviewer', 'list_agents lists the new name');
	assert.equal(row.description, 'reviews diffs', 'list_agents prints the new description after the dash');
	assert.equal(output[1].label, 'kept label', 'a child with no stored description keeps its label');
	assert.equal(output[1], entries[1], 'an untouched entry keeps its identity');
	assert.equal(attempt.restore(), true, 'the wrapper restores');
});

/* ------------------------------------------------------------------ ⑪ */
check('description validation, the { error } shape, optional parameters, and closed output branches', () => {
	for (const bad of ['', '   ', ' \t\n ', 'x'.repeat(201), 42, null, undefined]) {
		const reason = descriptionError(bad);
		assert.equal(typeof reason, 'string', JSON.stringify(bad) + ' must be refused with a reason');
		assert.ok(reason.length > 0, 'the refusal must say why');
	}
	assert.equal(descriptionError('x'.repeat(200)), undefined, '200 characters is the limit, inclusive');
	assert.equal(descriptionError('  ok  '), undefined, 'surrounding whitespace is tolerated');
	// The shape execute() returns for a refused call: exactly one key, { error }.
	const refused = (args) => {
		const reason = renameRequestError(args);
		return reason === undefined ? undefined : { error: reason };
	};
	assert.deepEqual(Object.keys(refused({})), ['error'], 'neither name nor description must come back as { error }');
	assert.equal(typeof refused({})?.error, 'string', 'and it must say what is missing');
	assert.equal(typeof refused({ description: '' })?.error, 'string', 'an empty description is refused');
	assert.equal(typeof refused({ description: 'x'.repeat(201) })?.error, 'string', 'a 201-character description is refused');
	assert.equal(typeof refused({ description: 42 })?.error, 'string', 'a non-string description is refused');
	assert.equal(typeof refused({ name: 'Code' })?.error, 'string', 'an illegal name is refused');
	assert.equal(refused({ description: 'only a description' }), undefined, 'one field alone is enough');
	assert.equal(refused({ name: 'code-reviewer' }), undefined, 'name alone is enough');
	assert.equal(refused({ name: 'code-reviewer', description: 'both' }), undefined, 'both together are fine');
	// The contract the model sees: description and name are the SAME tool's equally
	// optional parameters, and every output branch stays closed.
	assert.equal(RENAME_PARAMETERS.id.required, true, 'id is required');
	assert.equal(RENAME_PARAMETERS.name.required, undefined, 'name is optional');
	assert.equal(RENAME_PARAMETERS.description.required, undefined, 'description is optional');
	assert.equal(RENAME_OUTPUT_SCHEMA.oneOf.length, 2, 'one success branch and one error branch');
	for (const branch of RENAME_OUTPUT_SCHEMA.oneOf) {
		assert.equal(branch.additionalProperties, false, 'additionalProperties:false must stay on every branch');
	}
	assert.equal(RENAME_OUTPUT_SCHEMA.oneOf[1].properties.error.required, true, 'the error branch requires error');
});

/* ------------------------------------------------------------------ ⑫ */
check('description-only keeps the name, name-only keeps the description, both change both', () => {
	const dir = mkdtempSync(join(tmpdir(), 'subagent-desc-'));
	const store = { c1: { name: 'code-reviewer', parentId: 'root', description: 'first pass' } };
	// The execute path, reduced to what it writes: name = args.name ?? current,
	// then setName, then setDescription only when the caller gave one.
	const apply = (args, current) => {
		const name = args.name ?? current;
		setName(store, 'c1', name, 'root');
		if (args.description !== undefined) setDescription(store, 'c1', args.description);
		return { renamed: name !== current, described: args.description !== undefined };
	};
	try {
		// ① description only
		assert.deepEqual(apply({ description: 'second pass' }, store.c1.name), { renamed: false, described: true });
		assert.equal(store.c1.name, 'code-reviewer', 'the name must not move');
		assert.equal(store.c1.description, 'second pass');
		// ② name only
		assert.deepEqual(apply({ name: 'reviewer' }, store.c1.name), { renamed: true, described: false });
		assert.equal(store.c1.name, 'reviewer');
		assert.equal(store.c1.description, 'second pass', 'a rename must not drop the description');
		assert.equal('aliases' in store.c1, false, 'the old name is not recorded');
		// ③ both
		assert.deepEqual(apply({ name: 'gate-keeper', description: 'third pass' }, store.c1.name), { renamed: true, described: true });
		assert.equal(store.c1.name, 'gate-keeper');
		assert.equal(store.c1.description, 'third pass');
		// Both readers follow the last state.
		const entries = [{ id: 'c1', createdAt: 1, mode: 'continuable', label: 'stale', name: 'reviewer' }];
		const registration = { def: { key: 'subagentCatalog', wire: { view: () => entries } } };
		wrapCatalogView(registration, () => store);
		const output = registration.def.wire.view({});
		assert.equal(output[0].name, 'gate-keeper', 'the wire view shows the new name');
		assert.equal(output[0].label, 'third pass', 'and the new description');
		// Durable: the description is part of the record the file round-trips.
		const file = join(dir, 'names.json');
		writeNames(store, file);
		assert.equal(readNames(file).c1.description, 'third pass', 'the description survives a write and read');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ ⑬ */
/**
 * A stand-in for the official runtime as the resolver meets it: resolveName
 * answers from the rewritten catalog (current names only), namesOf answers from
 * the path frozen when the child was materialized (the OLD name), and the catalog
 * projection holds the current name. That is the shape measured on 4000.
 */
function fakeSubagentTree({ childId, current, stale, label }) {
	const child = { id: childId, session: { header: { parentSession: 'root', origin: 'subagent' } } };
	const agents = {
		get: (id) => (id === childId ? child : id === 'root' ? { id: 'root' } : undefined),
		list: () => [{ id: 'root', session: { header: {} } }, child]
	};
	const subagents = {
		async resolveName(_caller, name) {
			if (name === current) return childId;
			// The official echo: an unmatched single token comes back as if it were an id.
			if (name.includes('/')) throw new Error('AGENT_NAME_NOT_FOUND');
			return name;
		},
		namesOf: () => ({ self: stale, parent: 'lead' })
	};
	const sessionQuery = {
		async observeSession() {
			return {
				projections: { values: { subagentCatalog: [{ id: childId, createdAt: 1, mode: 'continuable', label, name: current }] } },
				[Symbol.dispose]() {}
			};
		}
	};
	const services = { subagents, sessionQuery };
	return { host: { get: (key) => services[key] }, agents, caller: { id: 'root', ctx: { get: (key) => services[key] } } };
}
check('a renamed child does not resolve by its old name: the table beats namesOf', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'subagent-resolve-'));
	const previousHome = process.env.DSH_HOME;
	const tree = fakeSubagentTree({ childId: 'c1', current: 'code-reviewer', stale: 'agent-1', label: 'reviews' });
	try {
		process.env.DSH_HOME = dir;
		writeNames({ c1: { name: 'code-reviewer', parentId: 'root' } });
		assert.equal(await resolveSubagent(tree.host, tree.agents, tree.caller, 'code-reviewer', undefined), 'c1', 'the current name resolves');
		assert.equal(await resolveSubagent(tree.host, tree.agents, tree.caller, 'c1', undefined), 'c1', 'the session id resolves');
		assert.equal(await resolveSubagent(tree.host, tree.agents, tree.caller, 'agent-1', undefined), undefined,
			'the old name must not resolve while the table holds the new one (the live namesOf route is the leak this closes)');
		// Control: with an empty table the same runtime DOES answer the old name through
		// namesOf - so the assertion above is the table's doing, not a fake that cannot answer.
		writeNames({});
		assert.equal(await resolveSubagent(tree.host, tree.agents, tree.caller, 'agent-1', undefined), 'c1',
			'the control: namesOf alone would still answer the old name');
	} finally {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ run */
let passed = 0;
const failed = [];
for (const [index, entry] of checks.entries()) {
	try {
		await entry.run();
		passed += 1;
		console.log('ok ' + (index + 1) + ' - ' + entry.name);
	} catch (error) {
		failed.push({ name: entry.name, error });
		console.log('not ok ' + (index + 1) + ' - ' + entry.name + ': ' + (error?.message ?? String(error)));
	}
}
console.log('\npassed: ' + passed + ', failed: ' + failed.length);
if (failed.length > 0) process.exitCode = 1;
