#!/usr/bin/env node
/**
 * The one runnable check: all five refusals, plus the two facts the whole design
 * rests on (a `session-` directory is never counted as a subagent, and an
 * unreadable header is skipped rather than guessed into a bucket).
 *
 * Run: node self-check-guards.mjs
 * Exits 1 on the first failed assertion, so a broken predicate fails loudly.
 *
 * @module dsh-subagent-archive/self-check
 */
import assert from 'node:assert/strict';
import {
	SETTLE_MS,
	firstRefusal,
	refuseFresh,
	refuseLive,
	refuseNotSubagent,
	refuseRootByDirName,
	refuseSelf
} from './lib/guards.js';
import { isRootSessionDir, workspaceKeyOf } from './lib/layout.js';
import { descendantsOf } from './lib/scan.js';

const subagentHeader = { id: 'aaaaaaaa-0000-4000-8000-000000000001', parentSession: 'session-parent', origin: 'subagent', delegationDepth: 1, createdAt: 1 };
const rootHeader = { id: 'session-aaaaaaaa-0000-4000-8000-000000000002', createdAt: 1, delegationDepth: 0 };
const now = 1_700_000_000_000;

// ① root session by directory name
assert.match(refuseRootByDirName('session-abc'), /^①/);
assert.equal(refuseRootByDirName('aaaaaaaa-0000-4000-8000-000000000001'), undefined);

// ② the authoritative lineage test
assert.equal(refuseNotSubagent(subagentHeader), undefined);
assert.match(refuseNotSubagent(rootHeader), /^②/);
// a fork records the seed in parentSession with origin unset: parentSession alone still counts
assert.equal(refuseNotSubagent({ parentSession: 'session-x', delegationDepth: 0 }), undefined);
// origin alone counts (a subagent whose parent line was pruned)
assert.equal(refuseNotSubagent({ origin: 'subagent', delegationDepth: 0 }), undefined);
// no header at all is refusal ⑤, never a guess
assert.match(refuseNotSubagent(undefined), /^⑤/);

// ③ a live session
assert.match(refuseLive('x', new Set(['x'])), /^③/);
assert.equal(refuseLive('x', new Set(['y'])), undefined);

// ④ the caller itself
assert.match(refuseSelf('me', 'me'), /^④/);
assert.equal(refuseSelf('other', 'me'), undefined);

// ⑤ a log still settling
assert.match(refuseFresh(now - 1000, now), /^⑤/);
assert.equal(refuseFresh(now - SETTLE_MS - 1000, now), undefined);
assert.match(refuseFresh(Number.NaN, now), /^⑤/);

// order: the cheapest, safest refusal wins and names itself
const ctx = { callerId: 'me', liveIds: new Set(), now };
assert.match(firstRefusal({ id: 'session-a', dirName: 'session-a', header: rootHeader, mtimeMs: now }, ctx), /^①/);
assert.match(firstRefusal({ id: 'me', dirName: 'me', header: subagentHeader, mtimeMs: now }, ctx), /^④/);
assert.match(firstRefusal({ id: 'b', dirName: 'b', header: subagentHeader, mtimeMs: now }, { ...ctx, liveIds: new Set(['b']) }), /^③/);
assert.match(firstRefusal({ id: 'c', dirName: 'c', header: rootHeader, mtimeMs: now }, ctx), /^②/);
assert.match(firstRefusal({ id: 'd', dirName: 'd', header: subagentHeader, mtimeMs: now }, ctx), /^⑤/);
assert.equal(firstRefusal({ id: 'e', dirName: 'e', header: subagentHeader, mtimeMs: now - SETTLE_MS - 1 }, ctx), undefined);

// the layout facts the scan depends on
assert.equal(isRootSessionDir('session-abc'), true);
assert.equal(isRootSessionDir('abc'), false);
assert.equal(
	workspaceKeyOf('D:/x/sessions/--D-cursor--/aaa/session.v4.jsonl.zstd'),
	'--D-cursor--'
);

// descendant scope: the caller's whole subtree at any depth, caller never included
const headers = new Map();
const header = (id, parent) => headers.set(id, { header: parent === undefined ? { id } : { id, parentSession: parent } });
header('me');
header('child-a', 'me');
header('grandchild', 'child-a');
header('child-b', 'me');
header('unrelated', 'session-someone-else');
header('cycle-1', 'cycle-2');
header('cycle-2', 'cycle-1');
const mine = descendantsOf(headers, 'me');
assert.deepEqual([...mine].sort(), ['child-a', 'child-b', 'grandchild']);
assert.equal(mine.has('me'), false);
assert.equal(mine.has('unrelated'), false);
assert.deepEqual([...descendantsOf(headers, 'cycle-1')], ['cycle-2']);
assert.deepEqual([...descendantsOf(headers, 'nobody')], []);

console.log('self-check-guards: all assertions passed (5 refusals, order, layout, descendant scope)');
