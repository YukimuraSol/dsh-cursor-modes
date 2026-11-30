#!/usr/bin/env node
// self-check-seed-replay.mjs — assert-based, node straight up, no framework.
//
// The fork seed is only useful if the child's log can be LOADED AGAIN. Writing a
// seed validates event shape; loading it runs the format's replay state machine,
// which is where a bag of messages dies ("system/message does not match an open
// turn and step"). This check runs that exact validator over seeds built by the
// real \`surfaceSeed\`, so the shape is pinned against shipped code instead of a
// hand-written fixture:
//
//   1. every synthetic surface -> seed -> replay must pass;
//   2. a REAL session log on this machine, if one is there, must survive the same
//      round trip — real message payloads, real tool calls, real parallel calls.
//
// Run: node self-check-seed-replay.mjs

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

import { surfaceSeed } from './lib/fork-surface.js';

const failures = [];
let passed = 0;

function ok(value, label) {
	if (value) { passed += 1; return; }
	failures.push(label);
}

function eq(actual, expected, label) {
	const same = JSON.stringify(actual) === JSON.stringify(expected);
	if (same) { passed += 1; return; }
	failures.push(label + ' (expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual) + ')');
}

/** The harness packages sit one level above the profile: <pack>/profiles/node_modules. */
const HARNESS = new URL('../../../node_modules/@deepseek-ai/', import.meta.url);
const session = await import(new URL('dsh-session/lib/index.js', HARNESS).href);
const format = await import(new URL('dsh-session-format-v3-to-v4/lib/index.js', HARNESS).href);
const KNOWN = session.KNOWN_SESSION_EVENT_TYPES;

/**
 * Replay one seed the way loading a child session replays it.
 *
 * @param seed the events \`surfaceSeed\` produced
 * @returns the failure message, or undefined when the log is loadable
 */
function replayFailure(seed) {
	try {
		format.assertReleasedV4Relationships(
			{ events: seed, inheritedEventCount: seed.length, header: { id: 'seed-replay-probe' } },
			KNOWN
		);
		return undefined;
	} catch (error) {
		return String(error?.message ?? error);
	}
}

// --- fixtures: a fake parent, the three things surfaceSeed reads --------------
const fakeParent = (events) => ({
	surface: { nodes: events.map((_, index) => index) },
	eventAt: (seq) => events[seq],
	deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data.message)
});
const text = (value) => ({ type: 'text', text: value });
const call = (id, name, args = '{}') => ({ type: 'tool-call', id, name, arguments: args });
const userMsg = (id) => ({ id, role: 'user', source: { kind: 'user' }, content: [text('go')] });
const assistantMsg = (id, blocks) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: blocks });
const resultMsg = (id, callId) => ({ id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false, content: [text('ok')] });
const ev = (type, data, seq) => ({ type, seq, time: 1_700_000_000_000 + seq, data, surfaceOp: 'append' });

const shapes = [
	['a balanced surface with one answered call', [
		ev('user/message', userMsg('m1'), 0),
		ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read')]) }, 1),
		ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2)
	]],
	['a surface ending on the delegation call itself', [
		ev('user/message', userMsg('m1'), 0),
		ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read')]) }, 1),
		ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2),
		ev('assistant/message', { turn: 1, step: 2, stream: [{ n: 1 }], message: assistantMsg('m4', [call('c2', 'subagent_fork')]) }, 3)
	]],
	['a parallel pair, both answered', [
		ev('user/message', userMsg('m1'), 0),
		ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read'), call('c2', 'glob')]) }, 1),
		ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2),
		ev('tool/result', { turn: 1, step: 1, message: resultMsg('m4', 'c2') }, 3)
	]],
	['a half-answered parallel pair', [
		ev('user/message', userMsg('m1'), 0),
		ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read'), call('c2', 'glob')]) }, 1),
		ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2)
	]],
	['an empty surface', []]
];

for (const [label, events] of shapes) {
	const seed = surfaceSeed(fakeParent(events));
	if (seed.length === 0) {
		eq(seed.length, 0, label + ': nothing to inherit seeds nothing');
		continue;
	}
	const failure = replayFailure(seed);
	ok(failure === undefined, label + ': the seed replays (' + (failure ?? 'ok') + ')');
	eq(seed[0]?.type, 'turn/start', label + ': the seed opens a turn');
	eq(seed[seed.length - 1]?.type, 'turn/end', label + ': and closes it');
	eq(seed.map((e) => e.seq).join(','), seed.map((_, index) => index).join(','), label + ': seq runs 0..n-1');
}

// The one property that made the first version fail on load: a tool/result whose
// call was never advertised as tool/call.
const answered = surfaceSeed(fakeParent(shapes[0][1]));
eq(answered.filter((e) => e.type === 'tool/result').length, answered.filter((e) => e.type === 'tool/call').length,
	'every tool/result in a seed has its tool/call');
eq(answered.find((e) => e.type === 'tool/call')?.data?.arguments, '{}', 'the call arguments travel verbatim');

// --- the real thing: a logged session on this machine ------------------------
/** Multi-frame zstd: one frame per append batch. */
function inflate(buffer) {
	const parts = [];
	let offset = 0;
	const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
	while (offset < buffer.length) {
		const next = buffer.indexOf(magic, offset + 4);
		const end = next === -1 ? buffer.length : next;
		try { parts.push(zstdDecompressSync(buffer.subarray(offset, end))); } catch { break; }
		offset = end;
	}
	return Buffer.concat(parts).toString('utf8');
}

const sessionsRoot = fileURLToPath(new URL('../../../../sessions/', import.meta.url));
let realSeed;
try {
	for (const workspace of readdirSync(sessionsRoot, { withFileTypes: true })) {
		if (!workspace.isDirectory()) continue;
		const workspacePath = join(sessionsRoot, workspace.name);
		for (const child of readdirSync(workspacePath, { withFileTypes: true })) {
			if (!child.isDirectory()) continue;
			const file = join(workspacePath, child.name, 'session.v4.jsonl.zstd');
			let raw;
			try { raw = readFileSync(file); } catch { continue; }
			const rows = inflate(raw).split('\n').filter(Boolean).map((line) => JSON.parse(line));
			const surface = rows.filter((row) => row.surfaceOp === 'append');
			// Only a log with a tool round trip proves the tool/call repair.
			const hasCall = surface.some((row) => row.type === 'assistant/message'
				&& (row.data?.message?.content ?? []).some((block) => block?.type === 'tool-call'));
			if (!hasCall || surface.length < 6) continue;
			const seed = surfaceSeed(fakeParent(surface));
			const failure = replayFailure(seed);
			ok(failure === undefined, 'a real logged session replays (' + child.name + ': ' + (failure ?? 'ok') + ')');
			eq(seed.filter((e) => e.type === 'tool/result').length, seed.filter((e) => e.type === 'tool/call').length,
				'the real seed pairs every result with its call');
			realSeed = { id: child.name, events: seed.length, surface: surface.length };
			break;
		}
		if (realSeed !== undefined) break;
	}
} catch (error) {
	ok(false, 'the real-session probe could not run: ' + String(error?.message ?? error));
}
if (realSeed === undefined) ok(false, 'no logged session with a tool round trip was found to replay');

// --- summary -----------------------------------------------------------------
for (const failure of failures) console.error('FAIL: ' + failure);
if (realSeed !== undefined) console.log('replayed real session ' + realSeed.id + ': ' + realSeed.surface + ' surface events -> ' + realSeed.events + ' seed events');
console.log('self-check-seed-replay: ' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length > 0) process.exit(1);
