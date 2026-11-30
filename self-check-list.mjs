#!/usr/bin/env node
/**
 * The runnable check for `list_running_agent`.
 *
 * This tool used to live in dsh-cursor-modes; its self-check went with the move.
 * These assertions are the coverage that keeps the tool honest:
 *
 *   · only RUNNING children are listed - inactive, finished and archived ones are not
 *   · the render shape: '(no running subagents)' when empty, one 'id - label' line per row
 *   · the subagent predicate: origin 'subagent' OR delegationDepth > 0, one case each,
 *     and a top-level session is neither
 *   · scope: only the caller's own subtree; include_descendants=false is direct children
 *     only, true adds parent and depth
 *   · no live Agent registry: the tool reports it (it does not silently answer empty)
 *   · the label falls back from the creation label to the session title to '(no label)'
 *
 * Run: node self-check-list.mjs
 *
 * @module dsh-subagent-manager/self-check-list
 */
import assert from 'node:assert/strict';
import { registerListRunningAgent } from './lib/list-running-agent.js';

/** A captured tool definition plus the two host services it reads. */
function mount({ agents, labels = {} } = {}) {
	let definition;
	const host = {
		tools: {
			register(tool) {
				definition = tool;
				return () => {};
			}
		},
		sessionProjections: {
			snapshot(session) {
				return { values: labels[session?.header?.id] ?? {} };
			}
		},
		get(name) {
			return name === 'agents' ? agents : undefined;
		}
	};
	registerListRunningAgent(host);
	assert.equal(definition?.name, 'list_running_agent', 'the tool must register under its own name');
	return definition;
}

/** One fake live agent. */
const agent = (id, header, status = 'running') => ({
	id,
	status,
	session: { header: { id, ...header } }
});

const subagent = (id, parent = 'me', depth = 1) => ({ id, parentSession: parent, origin: 'subagent', delegationDepth: depth });
const registry = (list) => ({
	store: new Map(list.map(entry => [entry.id, entry])),
	get(id) { return this.store.get(id); },
	list() { return [...this.store.values()]; }
});

const caller = agent('me', { origin: 'root', delegationDepth: 0 });

// ① only running, and only my own subtree
const tree = registry([
	caller,
	agent('child-running', subagent('child-running')),
	agent('child-inactive', subagent('child-inactive'), 'inactive'),
	agent('child-finished', subagent('child-finished'), 'completed'),
	agent('stranger', subagent('stranger', 'session-elsewhere')),
	agent('grandchild', subagent('grandchild', 'child-running', 2))
]);
const tool = mount({ agents: tree });
const directIds = (await tool.execute({}, { agent: caller })).map(entry => entry.id);
assert.deepEqual(directIds, ['child-running'], 'only a running DIRECT child of the caller');

const allIds = (await tool.execute({ include_descendants: true }, { agent: caller })).map(entry => entry.id).sort();
assert.deepEqual(allIds, ['child-running', 'grandchild'], 'a descendant at depth 2 joins only when asked for');
const grandchild = await tool.execute({ include_descendants: true }, { agent: caller });
const depthRow = grandchild.find(entry => entry.id === 'grandchild');
assert.equal(depthRow.depth, 2);
assert.equal(depthRow.parent, 'child-running');
// direct-children mode carries no depth field at all
const directRow = (await tool.execute({}, { agent: caller }))[0];
assert.deepEqual(Object.keys(directRow).sort(), ['id', 'label', 'status']);

// ② render: the empty answer and the one-line-per-row answer
const emptyWithNothing = mount({ agents: registry([caller]) });
assert.deepEqual(await emptyWithNothing.execute({}, { agent: caller }), []);
assert.equal(emptyWithNothing.output.render({}, [])[0].text, '(no running subagents)');
assert.equal(emptyWithNothing.output.render({}, [])[0].type, 'text');
const twoLabels = mount({
	agents: registry([caller, agent('a-1', subagent('a-1')), agent('b-2', subagent('b-2'))]),
	labels: { 'a-1': { subagent: { label: 'reviewer' } }, 'b-2': { title: 'builder' } }
});
const twoRows = await twoLabels.execute({}, { agent: caller });
const rendered = twoLabels.output.render({}, twoRows)[0].text.split('\n');
assert.deepEqual(rendered, ['a-1 — reviewer', 'b-2 — builder'], 'one line per row: id, an em dash, the label');
// the same rows in descendant mode add parent and depth
const renderedDeep = twoLabels.output.render({ include_descendants: true }, await twoLabels.execute({ include_descendants: true }, { agent: caller }))[0].text.split('\n');
assert.match(renderedDeep[0], /^a-1 — reviewer parent=me depth=1$/);

// ③ the label chain: creation label, else session title, else the fallback
const labels = mount({
	agents: registry([caller, agent('with-label', subagent('with-label')), agent('with-title', subagent('with-title')), agent('no-label', subagent('no-label'))]),
	labels: { 'with-label': { subagent: { label: 'reviewer' }, title: 'ignored' }, 'with-title': { title: 'builder' } }
});
const labelMap = new Map((await labels.execute({}, { agent: caller })).map(entry => [entry.id, entry.label]));
assert.equal(labelMap.get('with-label'), 'reviewer', 'the creation label wins over the title');
assert.equal(labelMap.get('with-title'), 'builder');
assert.equal(labelMap.get('no-label'), '(no label)');

// ④ the subagent predicate, both halves, one case each
const byOrigin = registry([caller, agent('by-origin', { parentSession: 'me', origin: 'subagent', delegationDepth: 0 })]);
assert.deepEqual((await mount({ agents: byOrigin }).execute({}, { agent: caller })).map(entry => entry.id), ['by-origin'], 'origin subagent counts');
const byDepth = registry([caller, agent('by-depth', { parentSession: 'me', delegationDepth: 2 })]);
assert.deepEqual((await mount({ agents: byDepth }).execute({}, { agent: caller })).map(entry => entry.id), ['by-depth'], 'delegationDepth > 0 counts');
const topLevel = registry([caller, agent('top-level', { parentSession: 'me', origin: 'root', delegationDepth: 0 })]);
assert.deepEqual(await mount({ agents: topLevel }).execute({}, { agent: caller }), [], 'a top-level session is not a subagent');

// ⑤ a host with no live Agent registry reports it instead of answering "none"
const naked = mount({ agents: undefined });
await assert.rejects(() => naked.execute({}, { agent: caller }), /requires the live Agent registry/);
// and no calling agent is refused outright
await assert.rejects(() => mount({ agents: registry([caller]) }).execute({}, {}), /requires a calling agent/);

console.log('self-check-list: all assertions passed (running only, subtree scope, render shape, label chain, origin/depth predicate, no-registry and no-caller refusals)');
