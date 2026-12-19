#!/usr/bin/env node
// self-check-runtime.mjs — assert-based, node straight up, no framework.
//
// Runs the REAL apply() against a stub cordis context and then drives the real
// handlers, so the wiring a pure-module check cannot reach is proven against
// shipped code: the projection registration, both policy sections, both
// commands, both tools, and the ONE pre-execute gate whose internal order is the
// point of the merge (blueprint §5.4).
//
// Ported from dsh-cursor-plan/self-check-runtime.mjs. Every "exactly one" below
// is a merge invariant, not a leftover: a second tools/pre-execute would mean
// the two deleted owners came back, and the handler count of 1 is what makes the
// §5.4 ordering assertions meaningful at all.
//
// Run: node self-check-runtime.mjs

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';

import { GATE_DEFAULTS, NOTICE_PLUGIN } from './lib/cursor-plan.js';
import { BUILD_PATH, BUILD_TARGETS, buildText, makeBuildRoutes } from './lib/build.js';
import { GATE_BRIDGE_PREFIX, GATE_SETTINGS_NS, installGateSection, makeGateRoutes } from './lib/gate-settings.js';
// The event name is read from the projection, never re-spelled here: the merged
// plugin appends ONE cursormodes/state per switch, and an event rename that this
// file hard-coded would silently leave the fake session folding nothing.
import { MODE_EVENT, MODE_KEY, MODE_RECORD, PLAN_DOC_RECORD, setModeEventAppend } from './lib/projection.js';
import { MODE_RULES, UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL } from './lib/prompts.js';
import * as planModule from './lib/plan.js';
// The expected marker text is built by the SHIPPED function, not re-spelled here:
// the marker now carries a mode note, and a copy in this file would drift from it.
import { modeMarkerText, WORKSTYLE_MARKER_LINE } from './lib/state.js';

let passed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) {
		passed += 1;
		return;
	}
	failures.push(label);
}
function eq(actual, expected, label) {
	if (Object.is(actual, expected)) {
		passed += 1;
		return;
	}
	failures.push(label + ' — expected ' + show(expected) + ', got ' + show(actual));
}
function same(actual, expected, label) {
	try {
		assert.deepStrictEqual(actual, expected);
		passed += 1;
	} catch {
		failures.push(label + ' — expected ' + show(expected) + ', got ' + show(actual));
	}
}
function matches(value, pattern, label) {
	ok(typeof value === 'string' && pattern.test(value), label + ' — got ' + show(value));
}
function show(value) {
	if (typeof value === 'string') return JSON.stringify(value);
	try {
		const text = JSON.stringify(value);
		return text === undefined ? String(value) : text;
	} catch {
		return String(value);
	}
}

// Since 0.2.3 the commit writes a host PLUGIN RECORD through `appendPluginRecord`,
// which only accepts a real host Session. The fake Sessions below cannot receive
// it, so they observe the same call through this seam; self-check-fold.mjs proves
// what the shipped writer stamps on a real Session (type + `ignorable: true`).
setModeEventAppend((session, type, data) => session.append(type, data));

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The host dsh bin. apply() calls registerModeEventTypes(process.argv) FIRST,
 * and that walks the argv path up to the live @deepseek-ai/dsh-session
 * vocabulary Set — so an unresolvable bin fails the whole mount. Derived from
 * this package's own node_modules chain (with the launcher profile layout as a
 * fallback), never hard-coded: the check has to survive a moved pack, which is
 * exactly what the legacy hard-coded path did not.
 */
function findHostBin() {
	let dir = here;
	for (let step = 0; step < 10; step += 1) {
		const candidate = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
		if (existsSync(candidate)) return candidate;
		const up = dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	const profile = process.env.USERPROFILE;
	if (profile !== undefined && profile !== '') {
		const legacy = join(profile, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
		if (existsSync(legacy)) return legacy;
	}
	return undefined;
}

const hostBin = findHostBin();
ok(typeof hostBin === 'string', 'the host dsh bin resolves from this package tree (registerModeEventTypes needs it): ' + String(hostBin));

const fakeHome = mkdtempSync(join(tmpdir(), 'cursor-modes-home-'));
const realProfile = process.env.USERPROFILE;
const realDshHome = process.env.DSH_HOME;
process.env.USERPROFILE = fakeHome;
// isExistingUiBlock() reads DSH_HOME, so pin it inside the throwaway home: a
// .uiblock exemption check must not depend on the machine's real ~/.dsh.
process.env.DSH_HOME = join(fakeHome, '.dsh');

//
// Default shape = the 4000 deployment: create_ui_block mounted, Agent Teams not.
// The team branch is exercised by flipping `spawn_teammate` below, which stands in
// for a host that mounts it (a mount is fixed for the life of the process).
/** Which optional tools the stub host reports as installed. */
const installed = { create_ui_block: true, team_task_create: false, team_enabled: false };

/** Stub cordis context capturing everything the plugin registers. */
function makeContext(settingsService) {
	const captured = {
		handlers: new Map(),
		sections: [],
		/** Dynamic runtime-context contributions. The mode marker NO LONGER lives here: since 2026-11-16 it is a message `agent/pre-step` appends, so this bucket must stay empty. */
		contexts: [],
		projections: new Map(),
		tools: [],
		commands: [],
		/** Every inject this plugin makes, in order; the first is the core host set. */
		injects: [],
		injectedWith: undefined,
		routes: [],
		effects: 0,
		/** The live agent registry the build route reads. */
		agents: new Map(),
		/** The registry `list_running_agent` enumerates: its own set, so those fixtures never disturb the build route. */
		registry: new Map()
	};
	/** Every logger call, so a check can read the judgement trail back. */
	const logged = [];
	const host = {
		logger: {
			info: (...args) => logged.push(args),
			warn: (...args) => logged.push(args),
			error: (...args) => logged.push(args)
		},
		// The delegation gate resolves its credential on every judged call.
		get(name) {
			if (name === 'credentials') return { resolve: async () => ({ value: 'stub-credential' }) };
			// `list_running_agent` resolves the live registry per call. A Map here
			// lets the check below install exactly the agents it needs.
			if (name === 'agents') {
				return {
					get: (id) => captured.registry.get(id),
					list: () => [...captured.registry.values()]
				};
			}
			// The board predicate asks the SWITCH, not the registry: the official team
			// tools register once and gate per root session through `when`, so a
			// registered-but-switched-off tool must still read as "no board".
			if (name === 'agentTeams') return { isEnabled: () => installed.team_enabled };
			return undefined;
		},
		// 2026-11-30: the fork provider is registered on this service. The map is a
		// real registry: registerProvider stores, getProvider reads back, and the
		// disposer removes — the read-back in lib/fork-surface.js is what throws when
		// it does not stick.
		subagents: (() => {
			const providers = new Map();
			return {
				providers,
				registerProvider(provider) {
					if (providers.has(provider.name)) throw new Error('duplicate provider ' + provider.name);
					providers.set(provider.name, provider);
					return () => providers.delete(provider.name);
				},
				getProvider: (name) => providers.get(name)
			};
		})(),
		on(name, handler) {
			const list = captured.handlers.get(name) ?? [];
			list.push(handler);
			captured.handlers.set(name, list);
		},
		systemPrompt: {
			section(definition) {
				captured.sections.push(definition);
			},
			// A separate registry from sections: the marker must NOT be a section,
			// or it would sit in the cached prefix and defeat the whole change.
			context(definition) {
				captured.contexts.push(definition);
			}
		},
		sessionProjections: {
			register(definition) {
				captured.projections.set(definition.key, definition);
			},
			stateOf: (session, key) => session.projected.get(key),
			// `list_running_agent` reads labels through this cut. Each fixture stores
			// the unit's STATE, so apply the kernel's wire views for the two keys the
			// tool asks for: `subagent` is `{ identity }` and views to the identity
			// (or null), while `title` views to its own text.
			snapshot(session, keys) {
				const values = {};
				for (const key of keys ?? []) {
					if (session.projected?.has(key) !== true) continue;
					const state = session.projected.get(key);
					values[key] = key === 'subagent' ? (state.identity ?? null) : state;
				}
				return { values };
			}
		},
		tools: {
			register(definition) {
				captured.tools.push(definition);
			},
			// Two switches, because the merged plugin has two optional-tool
			// exemptions: create_ui_block (plan mode's draft half-sentence) and
			// spawn_teammate (multi mode's team tail). Default both installed so each
			// section renders its longest wording; the checks below flip one at a
			// time and assert that only that one wording degrades.
			get(name) {
				if (name === 'create_ui_block') return installed.create_ui_block ? {} : undefined;
				if (name === 'team_task_create') return installed.team_task_create ? {} : undefined;
			}
		},
		commands: {
			register(definition) {
				captured.commands.push(definition);
			}
		},
		settings: settingsService,
		agents: { get: (id) => captured.agents.get(id) },
		webServer: {
			register(route) {
				captured.routes.push(route);
				return () => {};
			}
		},
		// cordis effect() runs the callback inside the plugin fiber and keeps its
		// disposer; the routes exist only because the callback ran, so this stub
		// must CALL it — a no-op effect would report zero routes and look like a
		// wiring bug.
		effect(fn) {
			captured.effects += 1;
			return fn();
		}
	};
	const ctx = {
		inject(names, callback) {
			if (captured.injectedWith === undefined) captured.injectedWith = [...names];
			captured.injects.push([...names]);
			callback(host);
		},
		// Two things `apply()` itself needs since the preset derivation: the service
		// it declares in `apply.inject`, and `effect` for the registration disposer.
		// This `effect` deliberately does NOT touch `captured.effects`: that counter
		// is asserted to be exactly the two bridge groups below.
		agentPresets: { register: async () => async () => {} },
		effect(fn) {
			fn();
		}
	};
	return { ctx, captured, logged, host };
}

/** A fake session folding events through the registered projection. */
function makeSession(captured, id) {
	const projected = new Map();
	// The turnBoundary projection both mode halves read to decide pending vs commit.
	projected.set('turnBoundary', { openTurnStartSeq: null, lastTurn: 0 });
	for (const definition of captured.projections.values()) {
		if (!projected.has(definition.key)) projected.set(definition.key, definition.init());
	}
	const session = {
		id,
		projected,
		appended: [],
		// The derived history the next request would carry: the marker check reads
		// this, and a test pushes a step's messages in to mimic the loop's commit.
		history: [],
		deriveMessages() {
			return session.history.slice();
		},
		/** The log the brief dedupe reads: `subagentBrief` checks for its own source form. */
		snapshotEvents() {
			return session.appended.map((event, seq) => ({ type: event.type, seq, time: 1, data: event.data }));
		},
		append(type, data) {
			session.appended.push({ type, data });
			for (const definition of captured.projections.values()) {
				const current = projected.get(definition.key) ?? definition.init();
				projected.set(definition.key, definition.apply(current, { type, data }));
			}
		}
	};
	return session;
}

/** A fake agent over a session. */
function makeAgent(session) {
	const injected = [];
	const steered = [];
	return {
		session,
		inbox: {
			nextStep: [],
			removed: [],
			remove(id) {
				this.removed.push(id);
				this.nextStep = this.nextStep.filter((message) => message.id !== id);
			}
		},
		injected,
		steered,
		inject(message) {
			injected.push(message);
		},
		steer(message) {
			steered.push(message);
		}
	};
}

/**
 * Drive one bridge route the way the webserver does, and read its JSON body.
 * req is a real Readable so both body styles a handler may use (async iteration
 * and on('data')) see the same bytes — a hand-rolled emitter covers only one.
 */
async function callRoute(route, options = {}) {
	const { body, method = 'POST', remoteAddress = '127.0.0.1', host = '127.0.0.1:3080' } = options;
	const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
	const req = Readable.from(chunks, { objectMode: false });
	req.method = method;
	req.socket = { remoteAddress };
	req.headers = {
		host,
		'content-type': 'application/json',
		'content-length': String(chunks.length === 0 ? 0 : chunks[0].length)
	};
	let status = 0;
	let payload = '';
	const res = {
		writeHead(code) {
			status = code;
		},
		setHeader() {},
		end(text) {
			payload = text === undefined ? '' : String(text);
		}
	};
	await route.handler(req, res);
	return { status, body: payload === '' ? undefined : JSON.parse(payload) };
}

// --- mount ------------------------------------------------------------------
// The settings shim mounts a namespace; this stub only has to answer the two
// questions installGateSection asks (describe + installSection) so the mount
// takes the modern branch and its .then() logs instead of warning.
function makeApplySettings() {
	const applied = [];
	return {
		applied,
		service: {
			installSection(_owner, ns, schema, entry, hooks) {
				applied.push({ ns, entry });
				hooks.setSource(() => schema(entry));
				hooks.onChange();
			},
			describe: () => [{ ns: GATE_SETTINGS_NS, value: { ...GATE_DEFAULTS } }]
		}
	};
}

const applySettings = makeApplySettings();
const { ctx, captured, logged, host } = makeContext(applySettings.service);
const { apply } = await import('./lib/index.js');
ok(Object.hasOwn(planModule, 'dispatchedPlanBlock'), 'plan.js exports dispatchedPlanBlock');
const forkSurface = await import('./lib/fork-surface.js');
const savedArgv = process.argv.slice();
if (typeof hostBin === 'string') process.argv = ['node', hostBin, 'web'];
try {
	// `backend: 'jev'` is the fixture, not the default: the trail block below stubs
	// the JEV endpoint and asserts ITS numbers, so the mount names the backend it
	// exercises instead of following whatever the shipped default becomes.
	await apply(ctx, { gate: { enabled: true, backend: 'jev' } });
} finally {
	process.argv = savedArgv;
}

// --- the merge's registration surface (§6.3) ---------------------------------
same(captured.injects, [
	// 2026-11-30: the fork provider is registered before the presets are derived,
	// so it claims the first inject group. A host without the subagent service
	// simply never fires that callback.
	['subagents'],
	['workingDirectory'],
	['llm', 'systemPrompt', 'sessionProjections', 'tools'],
	['settings'],
	['webServer', 'agents'],
	['webServer', 'settings'],
	// 2026-12-09: the 会话记忆 settings section's three read-only routes.
	['webServer', 'workspaceRegistry'],
	// 0.4.0: the merged subagent manager's two groups, mounted at the end of apply,
	// plus the catalog tool's own group (it needs llm by definition, and a host
	// without llm must not cost the other two).
	['tools'],
	['tools', 'llm'],
	['tools', 'sessionProjections']
], 'the ten inject groups are exactly the documented ones');
same(captured.injectedWith, ['subagents'], 'the fork provider owns the first inject: the presets it feeds are derived straight after');
same(captured.injects[2], ['llm', 'systemPrompt', 'sessionProjections', 'tools'], 'the mode wiring keeps its own group behind workingDirectory');
ok(!captured.injects[2].includes('subagents'), 'the mode wiring itself never requires the subagent service');

// The provider the presets point at, read back off the stub registry.
const forkProvider = host.subagents.getProvider('fork-surface');
ok(forkProvider !== undefined, 'the fork provider is registered under fork-surface');
eq(forkProvider?.inheritsParentContext, true, 'it inherits the parent context: that is what makes it a fork');
eq(JSON.stringify(forkProvider?.capabilities), JSON.stringify({ agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true }),
	'its capabilities are the ones the fork tool advertises (unchanged by the seed source)');
ok(typeof forkProvider?.prepareContinuable === 'function', 'it seeds through prepareContinuable, like the shipped fork provider');
ok(typeof forkProvider?.start === 'undefined', 'and implements no start: the seed is the whole difference');

// --- the seed itself: surface in, a replayable log out -----------------------
// A fake parent with the three things prepareContinuable reads, so the trimming
// and the log skeleton are pinned without a real session log. The shape matters:
// messages alone load fine at creation and fail on the NEXT load, where every
// message must sit in an open turn and step and every tool/result needs the
// tool/call that started it.
const fakeParent = (events) => ({
	surface: { nodes: events.map((_, i) => i) },
	eventAt: (seq) => events[seq],
	deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data.message)
});
const text = (t2) => ({ type: 'text', text: t2 });
const call = (id, name) => ({ type: 'tool-call', id, name, arguments: '{}' });
const userMsg = (id) => ({ id, role: 'user', source: { kind: 'user' }, content: [text('go')] });
const assistantMsg = (id, blocks) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: blocks });
const resultMsg = (id, callId) => ({ id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false, content: [text('ok')] });
const ev = (type, data, seq) => ({ type, seq, time: 1, data, surfaceOp: 'append' });
const types = (seed) => seed.map((e) => e.type).join(',');

const balanced = [
	ev('user/message', userMsg('m1'), 0),
	ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read')]) }, 1),
	ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2),
	ev('assistant/message', { turn: 1, step: 2, stream: [{ n: 1 }], message: assistantMsg('m4', [call('c2', 'subagent_fork')]) }, 3)
];
const seedA = forkSurface.surfaceSeed(fakeParent(balanced));
eq(types(seedA), 'turn/start,step/start,user/message,assistant/message,tool/call,tool/result,session/end-seed,step/end,turn/end',
	'a seed is a whole replayable log: skeleton, the balanced surface, tool/call for each advertised call, then the closers');
eq(seedA.every((e, i) => e.seq === i), true, 'the seed is renumbered from zero');
eq(seedA.filter((e) => e.surfaceOp === 'append').map((e) => e.type).join(','), 'user/message,assistant/message,tool/result',
	'only the message events are surface appends; the skeleton and the closers are not');
eq(JSON.stringify(seedA[0].data), '{"turn":1}', 'the seed opens turn 1');
eq(JSON.stringify(seedA[1].data), '{"turn":1,"step":1}', 'and step 1');
eq(JSON.stringify(seedA[6].data), '{"inherited":true}', 'the inherited cut is marked, like the upstream seed');
eq(JSON.stringify(seedA[8].data), '{"turn":1,"reason":{"kind":"forked"}}',
	'the seed closes that turn as a fork cut, so turnBoundary.lastTurn is 1 and the child starts at turn 2');
eq(seedA[4].type, 'tool/call', 'the assistant message is followed by the tool/call its result needs');
eq(seedA[4].data.arguments, '{}', 'arguments are copied verbatim: the validator compares them by identity');
eq(seedA[3].data.stream.length, 0, 'the provider stream chunks are not copied; the validator only needs the array');
eq(Object.keys(seedA[2].data).includes('content'), true, 'a user message is its own payload, not wrapped in {message}');
eq(seedA[3].data.message.id, 'm2', 'the derived message keeps its durable id');

// The run_code shape: the nested call never reaches the surface, so the entry
// that gets dropped is the OUTER run_code message.
const viaScript = [
	ev('user/message', userMsg('m1'), 0),
	ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'run_code')]) }, 1)
];
const seedB = forkSurface.surfaceSeed(fakeParent(viaScript));
eq(types(seedB), 'turn/start,step/start,user/message,session/end-seed,step/end,turn/end',
	'a seed with nothing but a user turn is still a complete log');
eq(seedB[2].type, 'user/message', 'a fork called from inside run_code drops the outer run_code message, not a nested one');

// A balanced surface is copied whole; parallel calls count one each.
const parallel = [
	ev('user/message', userMsg('m1'), 0),
	ev('assistant/message', { turn: 1, step: 1, stream: [], message: assistantMsg('m2', [call('c1', 'read'), call('c2', 'glob')]) }, 1),
	ev('tool/result', { turn: 1, step: 1, message: resultMsg('m3', 'c1') }, 2),
	ev('tool/result', { turn: 1, step: 1, message: resultMsg('m4', 'c2') }, 3)
];
const seedParallel = forkSurface.surfaceSeed(fakeParent(parallel));
eq(seedParallel.filter((e) => e.type === 'tool/call').length, 2, 'two parallel calls advertise two tool/call records');
eq(types(seedParallel), 'turn/start,step/start,user/message,assistant/message,tool/call,tool/call,tool/result,tool/result,session/end-seed,step/end,turn/end',
	'a balanced surface is copied whole, including parallel calls');
const halfParallel = parallel.slice(0, 3);
eq(forkSurface.surfaceSeed(fakeParent(halfParallel)).filter((e) => e.type !== 'user/message').length, 5,
	'half of a parallel pair drops the message and the result it already had, leaving the user turn and the skeleton');
eq(forkSurface.surfaceSeed(fakeParent([])).length, 0, 'an empty surface seeds nothing, so the child starts fresh');

// --- DSH 0.3.0 readEvents interception ---------------------------------------
{
	const freshProvider = new forkSurface.ForkSurfaceProvider('fork-surface');
	let originalCalls = 0;
	const fullLog = [{ type: 'sentinel/full-log', seq: 0, time: 1, data: {} }];
	const liveSession = {
		...fakeParent(balanced),
		readEvents(fromSeq, toSeqExclusive) {
			originalCalls += 1;
			return Promise.resolve(fullLog);
		}
	};
	eq(forkSurface.attachForkSurfaceReader(liveSession, () => freshProvider), true, 'attachForkSurfaceReader wraps a session once');
	eq(forkSurface.attachForkSurfaceReader(liveSession, () => freshProvider), false, 'attachForkSurfaceReader is idempotent on the same session');
	const unarmed = await liveSession.readEvents(0, 999);
	eq(unarmed[0]?.type, 'sentinel/full-log', 'before inheritsParentContext is read, readEvents passes through to the original log');
	eq(originalCalls, 1, 'original readEvents ran while unarmed');
	eq(freshProvider.inheritsParentContext, true, 'reading inheritsParentContext returns true and arms the fork window');
	const forked = await liveSession.readEvents(0, 999);
	eq(types(forked), types(seedA), 'while armed, readEvents(0, forkAsOf) returns surfaceSeed instead of the full log');
	eq(originalCalls, 1, 'original readEvents was NOT called during the armed fork');
	const nonZeroRange = await liveSession.readEvents(5, 10);
	eq(nonZeroRange[0]?.type, 'sentinel/full-log', 'a non-zero fromSeq read still passes through even while armed');
	eq(originalCalls, 2, 'original readEvents ran for non-zero fromSeq');
}

eq(captured.projections.has('mode'), true, 'the merged plugin registers the mode projection');
eq(captured.projections.has('cursorPlan'), false, 'the legacy cursorPlan projection is gone');
const modeDefinition = captured.projections.get('mode');
eq(modeDefinition?.key, MODE_KEY, 'the projection key is the module constant');
eq(modeDefinition?.stateVersion, 4, 'the mode projection is stateVersion 4');
// The fake session replays init()/apply(), so the two shapes it depends on are
// pinned here: init() is the full latch state a session starts from, and the
// VIEW is the two-field read the client uses. Folding the view instead of the
// state would make every mode check below pass against the wrong object.
same(modeDefinition?.init(), {
	plan: false,
	multi: false,
	mode: 'default',
	modeAtHeader: 'default',
	wanted: null,
	running: null
}, 'modeInit() is the latch state a session starts from');
same(
	modeDefinition?.wire?.view({ plan: true, multi: false, mode: 'plan', modeAtHeader: 'plan', wanted: true, running: null }),
	{ mode: 'plan', pending: true },
	'modeView() is exactly { mode, pending }'
);

const sectionOf = (name) => captured.sections.find((entry) => entry.name === name);
const workstyleSection = sectionOf('cursorModes:workstyle');
const planSection = sectionOf('cursorPlan:policy');
const multiSection = sectionOf('mode:policy');
eq(captured.sections.length, 3, 'three sections register (workstyle 500 + mode:policy 501 + cursorPlan:policy 502)');
eq(workstyleSection?.order, 500, 'cursorModes:workstyle sits at 500');
eq(multiSection?.order, 501, 'mode:policy sits at 501');
eq(planSection?.order, 502, 'cursorPlan:policy sits at 502, past workstyle (500) and before team:policy (600)');
ok(500 < 501 && 501 < 502 && 502 < 600, 'the three orders sit cleanly before team:policy (600)');

// 2026-10-23: both mode commands were deleted. The mode control's bridge plus
// agent/pre-step is the only way in, so a command appearing here again is the
// regression this pins.
eq(captured.commands.length, 0, 'no mode command registers at all');

eq(captured.tools.length, 6, 'six tools register synchronously: create_plan, read_lints, codebase_search, read_memory (0.7.0), and the merged manager\'s two');
const toolOf = (name) => captured.tools.find((entry) => entry.name === name);
const planTool = toolOf('create_plan');
same(captured.tools.map((entry) => entry.name).sort(), ['codebase_search', 'create_plan', 'list_running_agent', 'read_lints', 'read_memory', 'subagent_archive'],
	'the model-facing tools this package owns, the merged manager included');
eq(toolOf('request_more_edits'), undefined, 'the quota request tool is gone with the quota mechanism (2026-11-16)');

// --- one handler per hook (§5.4a) -------------------------------------------
//
// 2026-11-23: the subagent manager moved INTO this package (0.4.0), so its hooks
// register here too. The modes' handlers are still FIRST on each key, which is
// what the lookups below rely on.
//
// 2026-11-29: the `todos` handover is deleted, and it took two handlers with it —
// the schema patch's `tools/change` and its `agent/created` latch. What is left is
// the modes plus the manager's own three.
const counts = Object.fromEntries([...captured.handlers].map(([key, list]) => [key, list.length]));
// 2026-12-14 (0.7.10): `agent/disposed` joins the list — the memory tools need it to
// drop a fork child's temporary mount when its agent goes away, so a resumed session
// with the same id is not left thinking the tools are still registered.
same(Object.keys(counts).sort(), [
	'agent/created',
	'agent/disposed',
	'agent/pre-step',
	'session/event',
	'tools/change',
	'tools/post-execute',
	'tools/pre-execute'
], 'exactly seven hook keys (modes + manager + memory cleanup, tool-shadows retired): ' + show(Object.keys(counts).sort()));
eq(counts['agent/pre-step'], 2, 'agent/pre-step: the modes, then the manager');
eq(counts['tools/post-execute'], 2, 'tools/post-execute: the modes, then the manager');
eq(counts['tools/change'], 1, 'tools/change: the manager wrap retry');
eq(counts['agent/created'], 1, 'agent/created: memory-tools mounts add/edit on a main agent');
ok(counts['agent/inbox/claimed'] === undefined, 'no agent/inbox/claimed: the quota wake observer is gone');
ok(counts['agent/inbox/inserted'] === undefined, 'no agent/inbox/inserted: the commit lives in agent/pre-step now');
const preExecute = captured.handlers.get('tools/pre-execute');
eq(preExecute?.length, 1, '§5.4(a) exactly ONE tools/pre-execute — the merged gate runs both branches internally');
const preExecuteHandler = preExecute[0];
const preStep = captured.handlers.get('agent/pre-step')[0];
const postExecute = captured.handlers.get('tools/post-execute')[0];

/**
 * Switch a session the way the composer's mode control does: POST the choice to
 * the /stage bridge, then run the next step with a claimed user message — the
 * only step a staged selection may land on (口径 S1).
 *
 * @param {object} targetAgent
 * @param {string} target
 * @param {object} [message]
 * @returns {Promise<object>} the decision the pre-step handed back
 */
async function postStage(sessionId, target) {
	const stage = captured.routes.find((route) => route.path === '/api/dsh-cursor-modes/switch/stage');
	if (stage === undefined) throw new Error('the switch bridge is not mounted');
	const req = Readable.from([Buffer.from(JSON.stringify({ sessionId, target }))]);
	req.method = 'POST';
	req.socket = { remoteAddress: '127.0.0.1' };
	req.headers = { host: '127.0.0.1:4000', 'content-type': 'application/json' };
	let body;
	await stage.handler(req, { writeHead() {}, setHeader() {}, end(text) { body = JSON.parse(text); } });
	eq(body?.ok, true, 'the switch bridge accepted ' + target + ' for ' + sessionId);
	return body;
}
async function switchTo(targetAgent, target, message = { role: 'user', source: { kind: 'user' } }) {
	await postStage(targetAgent.session.id, target);
	return preStep({ agent: targetAgent, signal: { aborted: false } }, async () => ({ kind: 'allow', messages: [message] }));
}

eq(captured.effects, 4, 'both bridge groups, the memory routes, and codebase-index cleanup mount through effect()');
eq(captured.routes.length, 9, 'nine HTTP routes register (build + plan-state + 4 switch + 3 settings card)');
ok(captured.routes.every((route) => route.kind === 'exact'), 'exact paths only');
ok(captured.routes.every((route) => String(route.path).startsWith('/api/dsh-cursor-modes/')), 'every route is under the merged prefix');
eq(new Set(captured.routes.map((route) => route.path)).size, 9, 'nine distinct paths');

// --- create_plan schema survives real defineTool validation ------------------
eq(planTool?.parameters?.type, 'object', 'create_plan parameters are an object schema');
same(planTool?.parameters?.required, ['plan'], 'only the plan field is required');
same(Object.keys(planTool?.parameters?.properties ?? {}).sort(), ['name', 'overview', 'plan'], 'the three parameters, sorted');
eq(planTool?.parameters?.properties?.todos, undefined, 'the checklist is NOT a parameter any more: it is a section of the plan body (2026-11-23)');
eq(planTool?.parameters?.properties?.plan?.description,
	'The complete plan, as markdown, starting with a # heading that names it. The execution checklist belongs in the body as its own section.',
	'the plan parameter says where the checklist lives');
ok(String(planTool?.description ?? '').startsWith('Use this tool to create a concise plan'), 'the shipped description is verbatim');
ok(String(planTool?.description ?? '').includes('The execution checklist is a section of the plan BODY, not a field of this call'),
	'the description points the checklist at the body, not at a parameter');
eq(planTool?.output?.schema?.type, 'object', 'the output schema is an object');
eq(planTool?.output?.schema?.additionalProperties, false, 'the output schema is closed');
same(Object.keys(planTool?.output?.schema?.properties ?? {}).sort(), ['path', 'title'], 'the output carries the path and the title, and no checklist');
eq(planTool?.output?.schema?.properties?.todos, undefined, 'no todos rides back out: the body is the only copy');
eq(planTool?.output?.schema?.properties?.path?.type, 'string', 'path is a string');
ok((planTool?.output?.schema?.required ?? []).includes('path'), 'path is required on output');
ok((planTool?.output?.schema?.required ?? []).includes('title'), 'title is required on output');

// --- the constant: one text for every mode, on every request -----------------
// 2026-10-29 (stable prefix): the section no longer varies with the mode. That is
// the property a switch survives the provider's prompt cache on, and it is asserted
// first; the marker block further down proves the mode still reaches the model.
const session = makeSession(captured, 's1');
const agent = makeAgent(session);
const allowed = { kind: 'allow' };
const next = async () => allowed;
eq(planSection?.text({ agent }), MODE_RULES, 'default mode already renders the whole constant: no empty state is left');

const enter = await switchTo(agent, 'plan');
same(session.appended, [{ type: MODE_RECORD, data: { mode: 'plan' } }], 'entering appends ONE plugin:cursormodes/state record, not the legacy pair');
const enterTexts = (enter.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text).join(''));
eq(enterTexts.length, 3, 'the entry step carries the user message, one switch notice, and the resident memory index (0.7.0)');
eq(enterTexts[1], 'The user switched this session to plan mode.', 'the notice says which mode it entered');
eq(planSection?.text({ agent }), MODE_RULES, 'plan mode renders the same constant, not a plan-only set');
// A request header makes the mode "told". The bytes must not move for that either:
// a header-dependent section is how the second request of a session used to miss.
session.append('request/header', { reason: 'change' });
eq(planSection?.text({ agent }), MODE_RULES, 'after a header -> the same section, byte for byte');

// --- the exemption paragraph adapts to whether create_ui_block is installed --
// A deployment without the ui-block plugin must not be pointed at a tool it
// cannot call, so the paragraph loses exactly that half-sentence and nothing else.
installed.create_ui_block = false;
const bareSession = makeSession(captured, 's-bare');
const bareAgent = makeAgent(bareSession);
await switchTo(bareAgent, 'plan');
const bareEntry = planSection?.text({ agent: bareAgent });
eq(bareEntry, MODE_RULES.replace(UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL), 'no create_ui_block -> the tool-free constant');
ok(typeof bareEntry === 'string' && !bareEntry.includes('create_ui_block'), 'the absent tool is never named');
bareSession.append('request/header', { reason: 'change' });
const bareContinue = planSection?.text({ agent: bareAgent });
eq(bareContinue, MODE_RULES.replace(UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL), 'no create_ui_block -> the tool-free constant, and still the same after a header');
ok(typeof bareContinue === 'string' && !bareContinue.includes('create_ui_block'), 'the absent tool is never named here either');
installed.create_ui_block = true;

// --- multi: the second policy section renders nothing, in every mode ---------
// The multitask wording moved into the constant, so this slot must stay EMPTY: two
// sections answering the same constant would print the rules twice.
const teamSession = makeSession(captured, 's-team');
const teamAgent = makeAgent(teamSession);
eq(multiSection?.text({ agent: teamAgent }), '', 'the second policy section is empty outside multi mode');
const enterMulti = await switchTo(teamAgent, 'multi');
same(teamSession.appended, [{ type: MODE_RECORD, data: { mode: 'multi' } }], 'entering multi appends the same plugin record');
ok((enterMulti.messages ?? []).some((m) => /The user switched this session to multitask mode\./.test(String(m?.content?.[0]?.text ?? ''))), 'entering multi carries the switch notice');
eq(multiSection?.text({ agent: teamAgent }), '', 'and still empty inside multi mode: the rules are rendered once, by the constant');
	ok(MODE_RULES.includes('绝不要在等待运行中的子代理完成时挂起或休眠'), 'the multitask rules are in the constant verbatim');
ok(!MODE_RULES.includes('spawn_teammate'), 'the board sentence names the task board, never spawn_teammate');
eq(MODE_RULES.split('共享任务板').length - 1, 0, 'the constant carries NO board sentence');
eq(MODE_RULES.split('team_task_create').length - 1, 0, 'the constant never mentions team_task_create');
installed.team_task_create = true;
installed.team_enabled = true;
eq(planSection?.text({ agent: teamAgent }), MODE_RULES, 'enabling Agent Teams does NOT alter MODE_RULES');
installed.team_task_create = false;
installed.team_enabled = false;
for (const retired of ['This holds for teammates too', 'not over-decomposition', 'When the user explicitly asks for Agent Teams']) {
	eq(MODE_RULES.split(retired).length - 1, 0, 'the retired English team tail is gone: ' + retired);
}

// --- the mode marker: one line, appended by agent/pre-step -------------------
// 2026-11-16: the marker left the runtime-context provider (it could be a
// snapshot several turns old). It is now one line the pre-step appends after the
// step's own messages, and ONLY when that line is missing or names another mode:
// a tool loop must not grow a marker per step.
// The SAME prefix pattern lib/state.js uses: the marker line is followed by the
// mode's one-line rule, so an anchored `$` would find nothing here either.
const markerIn = (decision) => (decision?.messages ?? [])
	.filter((message) => typeof message.content?.[0]?.text === 'string' && /^<当前模式>[^<]+<\/当前模式>/.test(message.content[0].text))
	.map((message) => message.content[0].text);
const markerText = (mode) => modeMarkerText(mode);
// Since 2026-11-21 the marker may carry a THIRD line (记忆库：.dsh/knowledge/<code>/)
// when the session has a short code. This check cannot know that code, so the
// two-line text is a PREFIX requirement; the first line must still be exactly
// <当前模式>…</当前模式>.
function sameMarker(actual, mode, label) {
	const text = actual.length === 1 ? actual[0] : null;
	const expectedHead = markerText(mode).split('\n').slice(0, 2).join('\n');
	ok(
		typeof text === 'string'
			&& text.startsWith(expectedHead)
			&& text.endsWith('\n' + WORKSTYLE_MARKER_LINE)
			&& /^<当前模式>[^<>\n]+<\/当前模式>\n/.test(text),
		label + ' — got ' + show(actual),
	);
}
// 2026-12-08 (0.7.0): the marker is THREE lines in every mode. The memory
// directory line is gone — the memory index and project.md are injected as
// their own resident context, so naming a path here was a second copy of
// something the model already had (and one that cannot be right: the path
// follows the session TREE, not the session that writes the marker).
const multiLines = modeMarkerText('multi').split('\n');
eq(multiLines.length, 3, 'unit: the marker has three lines (tag + rule + workstyle anchor)');
eq(multiLines[2], WORKSTYLE_MARKER_LINE, 'unit: the workstyle anchor is line 3, with no memory line above it');
eq(modeMarkerText('multi', '4f5909b6').split('\n').length, 3, 'unit: a short code no longer adds a line');
eq(multiLines[1], '按 multitask 的准则行动：对接用户，将现有的任务用 subagent_fork 交给子代理；记忆索引与 project.md 已在上下文，更新走 add/edit_memory；派活时先让每个子代理把清单建成自己的 todo 再动手',
	'unit: the multitask action line matches verbatim');
eq(modeMarkerText('plan').split('\n')[1], '按 plan 的准则行动：和用户进行充分的讨论规划互动，方案成熟时主动写计划，不要执行；计划里只写最终期望的效果，不复述研讨过程；同一个尚未派发的规划过程中，对计划的更正不要再调用 create_plan，而是用 edit 工具直接在原有计划文件上修改，修改后检验计划中是否残留过时信息或前后冲突。',
	'unit: the plan action line matches verbatim');
eq(modeMarkerText('default').split('\n')[0], '<当前模式>agent</当前模式>', 'unit: default mode marker uses agent');
eq(modeMarkerText('default').split('\n')[1], '按 agent 准则行动：亲自完成任务。', 'unit: agent action line matches verbatim');
// The appended clause is the third of the four places the checklist discipline is
// said out loud (Build tail, mode rules, marker); its wording must not drift.
ok(multiLines[1].endsWith('；派活时先让每个子代理把清单建成自己的 todo 再动手'),
	'unit: the multitask action line ends with the build-your-own-todo clause');
ok(modeMarkerText('plan').split('\n')[1].includes('todo') === false, 'unit: plan mode action line carries no todo clause (its delegation is read-only research)');
/** Mimic the loop: the messages a step returned are the next step's history. */
const commitMessages = (target, decision) => {
	for (const message of decision?.messages ?? []) target.session.history.push(message);
	return decision;
};
/** Run one enter step with these claimed messages, then commit them. */
const markerStep = async (target, messages) => commitMessages(
	target,
	await preStep({ agent: target, signal: { aborted: false } }, async () => ({ kind: 'enter', messages }))
);

// The context provider is GONE: a provider would put the line in the snapshot,
// where a stale one could outlive the user message that changed the mode.
eq(captured.contexts.length, 0, 'no runtime-context provider registers any more: the marker is a message, not a snapshot section');
eq(captured.sections.some((entry) => entry.name === 'cursor-modes:mode'), false, 'and it is not a section either: a section would live in the cached prefix');

const markDefaultSession = makeSession(captured, 's-marker-default');
const markDefaultAgent = makeAgent(markDefaultSession);
const markPlanSession = makeSession(captured, 's-marker-plan');
const markPlanAgent = makeAgent(markPlanSession);
const markMultiSession = makeSession(captured, 's-marker-multi');
const markMultiAgent = makeAgent(markMultiSession);
markPlanSession.append(MODE_EVENT, { mode: 'plan' });
markMultiSession.append(MODE_EVENT, { mode: 'multi' });

// (a) the section is the same bytes in every mode: the marker is the only moving part
eq(planSection.text({ agent: markDefaultAgent }), planSection.text({ agent: markPlanAgent }), '(a) the section renders byte-identical text in default and plan');
eq(planSection.text({ agent: markDefaultAgent }), MODE_RULES, '(a) ... and those bytes are the constant itself, not a copy');
eq(planSection.text({ agent: markMultiAgent }), planSection.text({ agent: markPlanAgent }), '(a) plan and multitask render the same bytes too');

// (b) a step that delivers the user's message carries the marker for the mode in
//     force, spelled the way the rules spell it
const defaultMarker = await markerStep(markDefaultAgent, [{ role: 'user', source: { kind: 'user' } }]);
sameMarker(markerIn(defaultMarker), 'default', '(b) default mode is marked default');
const planMarker = await markerStep(markPlanAgent, [{ role: 'user', source: { kind: 'user' } }]);
sameMarker(markerIn(planMarker), 'plan', '(b) plan mode is marked plan');
const multiMarker = await markerStep(markMultiAgent, [{ role: 'user', source: { kind: 'user' } }]);
sameMarker(markerIn(multiMarker), 'multi', '(b) multi is spelled multitask, the word the rules use, not the persisted id');
eq(markerIn(multiMarker)[0].includes('multi<'), false, '(b) ... and never the bare persisted id');

// (c) a step that delivered no user message appends nothing: the marker already
//     sits after the latest one, so a tool loop cannot repeat it
const quietStep = await markerStep(markPlanAgent, [{ role: 'user', source: { kind: 'subagent-settled' } }]);
same(markerIn(quietStep), [], '(c) no user delivery -> no second marker');
const quietAgain = await markerStep(markPlanAgent, [{ role: 'user', source: { kind: 'tool-jobs' } }]);
same(markerIn(quietAgain), [], '(c) ... and still none on the step after it');

// (d) a marker that disagrees with the mode in force is followed by the right one
markPlanSession.append(MODE_EVENT, { mode: 'multi' });
const movedStep = await markerStep(markPlanAgent, [{ role: 'user', source: { kind: 'schedule' } }]);
sameMarker(markerIn(movedStep), 'multi', '(d) a stale marker is not trusted: the right one follows it');

// (e) compaction folds the marker away -> the next step puts it back, WITHOUT a
//     new user message. That is what makes compression a trigger, not a risk.
markMultiSession.history = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }];
const foldedStep = await markerStep(markMultiAgent, [{ role: 'user', source: { kind: 'subagent-settled' } }]);
sameMarker(markerIn(foldedStep), 'multi', '(e) a compaction that dropped the marker brings it back on the next step');

// (f) the marker rides the step, not the section: a switch cannot touch the bytes
const switchSession = makeSession(captured, 's-marker-switch');
const switchAgent = makeAgent(switchSession);
switchSession.append(MODE_EVENT, { mode: 'plan' });
const bytesInPlan = planSection.text({ agent: switchAgent });
await switchTo(switchAgent, 'multi');
eq(planSection.text({ agent: switchAgent }), bytesInPlan, '(f) switching plan -> multitask leaves the section byte-identical');
eq(captured.sections.length, 3, '(f) the switch registered no section: the section registry is untouched');

// (g) one round, several steps -> exactly ONE marker in the whole round. This is
//     the case the prefix match above is for: with the old anchored pattern the
//     dedup could not see its own marker (it now carries a note), so every step
//     of the loop would have stacked another one.
const roundSession = makeSession(captured, 's-marker-round');
const roundAgent = makeAgent(roundSession);
const roundSteps = [];
roundSteps.push(await markerStep(roundAgent, [{ role: 'user', source: { kind: 'user' } }]));
roundSteps.push(await markerStep(roundAgent, [{ role: 'user', source: { kind: 'tool-jobs' } }]));
roundSteps.push(await markerStep(roundAgent, [{ role: 'user', source: { kind: 'subagent-settled' } }]));
const roundMarkers = roundSteps.flatMap((step) => markerIn(step));
eq(roundMarkers.length, 1, '(g) three steps of one round carry exactly one marker, not one per step');
sameMarker(roundMarkers, 'default', '(g) ... and that one marker is the default-mode line, note included');
eq(roundSession.history.filter((message) => markerIn({ messages: [message] }).length === 1).length, 1, '(g) the history the next step reads holds that same single marker');


// --- a subagent gets NOTHING (2026-11-23) ------------------------------------
// This package serves the MAIN agent: a child session must receive neither the
// mode rules nor the per-step marker, and the plan-mode gate must not judge its
// calls. 判据 subagent-scope.js: origin === 'subagent' || delegationDepth > 0,
// the same predicate list-running-agent used before it moved out.
const childSession = makeSession(captured, 's-child');
childSession.header = { id: 's-child', createdAt: 0, isSeeded: true, origin: 'subagent', parentSession: 's1', delegationDepth: 1 };
const childAgent = makeAgent(childSession);
eq(planSection.text({ agent: childAgent }), '', 'ASSERT 1: a subagent session gets an EMPTY policy section');
eq(planSection.text({ agent }), MODE_RULES, 'ASSERT 2: a main-agent session still gets the whole constant');
const depthSession = makeSession(captured, 's-depth');
depthSession.header = { id: 's-depth', delegationDepth: 2 };
eq(planSection.text({ agent: makeAgent(depthSession) }), '', 'a positive delegationDepth alone also means subagent');
const forkSession = makeSession(captured, 's-fork');
forkSession.header = { id: 's-fork', parentSession: 's1' };
eq(planSection.text({ agent: makeAgent(forkSession) }), MODE_RULES, 'a fork is NOT a subagent: parentSession alone must not swallow the rules');
const childStep = await markerStep(childAgent, [{ role: 'user', source: { kind: 'user' } }]);
same(markerIn(childStep), [], 'a subagent step carries no <当前模式> marker');

// --- the role brief (2026-11-30): one notice before the task, plus workstyle anchor after task ---
const taskMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '去数一下目录' }] };
const briefStep = await preStep({ agent: childAgent, signal: { aborted: false } },
	async () => ({ kind: 'enter', messages: [taskMessage] }));
const briefMessages = Array.isArray(briefStep?.messages) ? briefStep.messages : [];
eq(briefMessages.length, 3, 'initial subagent dispatch carries [role brief, task, workstyle anchor]');
eq(briefMessages[0]?.source?.form, 'notice', 'the brief comes FIRST, ahead of the task it explains');
eq(briefMessages[0]?.source?.form, 'notice', 'and it wears the SAME form the mode marker does, so the renderer shows a notice row, not a user bubble');
eq(briefMessages[0]?.source?.kind, 'dsh-cursor-modes', 'it is stamped with the plugin source kind, like the mode marker');
eq(briefMessages[0]?.source?.summary, '子代理角色简报', 'the one line the conversation can show for it');
eq(briefMessages[1], taskMessage, 'the task stays in the middle and untouched');
eq(briefMessages[2]?.source?.summary, '子代理执行纪律', 'the subagent workstyle anchor trails the task');
eq(briefMessages[2]?.content?.[0]?.text.includes('根据用户意图决定执行深度'), false, 'subagent anchor excludes main-agent user-intent clause');
eq(briefMessages[0]?.content?.[0]?.text.includes('上面这些是主代理之前的对话记录'), true,
	'a seeded child is told the history above it is inherited background');
eq(briefMessages[0]?.content?.[0]?.text.includes('只服从主代理'), true, 'and that the main agent is now its only source of orders');
eq(briefMessages[0]?.content?.[0]?.text.includes('不要出计划'), true, 'the mode rules it inherited do not apply to it any more');

// Once logged, the brief never repeats: the log itself is the dedupe.
// A subsequent `send_message` (`agent-message`) carries ONLY the trailing workstyle anchor,
// while internal tool-loop steps carry nothing.
childSession.append('user/message', briefMessages[0]);
const sendMsg = { role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: '继续补充核查' }] };
const afterBrief = await preStep({ agent: childAgent, signal: { aborted: false } },
	async () => ({ kind: 'enter', messages: [sendMsg] }));
eq(Array.isArray(afterBrief?.messages) ? afterBrief.messages.length : 0, 2, 'send_message wakeup carries no second brief, only task + workstyle anchor');
eq(afterBrief?.messages?.[1]?.source?.summary, '子代理执行纪律', 'send_message appends the subagent workstyle anchor');
const toolLoopStep = await preStep({ agent: childAgent, signal: { aborted: false } },
	async () => ({ kind: 'enter', messages: [] }));
eq(Array.isArray(toolLoopStep?.messages) ? toolLoopStep.messages.length : 0, 0, 'internal tool-loop step carries neither brief nor workstyle anchor');

// An INHERITED switch notice wears the same kind+form. It must not count as the
// brief: a fork inherits the parent's "switched to plan mode" row, and matching on
// form alone swallowed the brief for good (found on a real child, 2026-11-30).
const inheritedNoticeSession = makeSession(captured, 's-inherited-notice');
inheritedNoticeSession.header = { id: 's-inherited-notice', createdAt: 0, isSeeded: true, origin: 'subagent', delegationDepth: 1 };
inheritedNoticeSession.append('user/message', {
	content: [{ type: 'text', text: 'The user switched this session to plan mode.' }],
	source: { kind: 'dsh-cursor-modes', form: 'notice', summary: 'dsh-cursor-modes: switched to plan mode' }
});
const inheritedStep = await preStep({ agent: makeAgent(inheritedNoticeSession), signal: { aborted: false } },
	async () => ({ kind: 'enter', messages: [] }));
eq(inheritedStep?.messages?.[0]?.source?.summary, '子代理角色简报',
	'an inherited mode-switch notice does not suppress the brief: the summary is the discriminator');

// A child that inherited nothing gets the shorter wording, not a lie about history.
const freshChildSession = makeSession(captured, 's-fresh-child');
freshChildSession.header = { id: 's-fresh-child', createdAt: 0, origin: 'subagent', delegationDepth: 1 };
const freshStep = await preStep({ agent: makeAgent(freshChildSession), signal: { aborted: false } },
	async () => ({ kind: 'enter', messages: [] }));
const freshText = freshStep?.messages?.[0]?.content?.[0]?.text ?? '';
eq(freshText.includes('上面这些是主代理之前的对话记录'), false, 'an unseeded child is not told about history it does not have');
eq(freshText.includes('只服从主代理'), true, 'but it still learns what it is');

// The main agent never gets one, however its step is shaped.
const mainBriefStep = await preStep({ agent }, async () => ({ kind: 'enter', messages: [taskMessage] }));
eq((mainBriefStep?.messages ?? []).some((message) => message?.source?.summary === '子代理角色简报'), false,
	'the brief is for subagents only: the main agent path is untouched');
eq((mainBriefStep?.messages ?? []).some((message) => /你现在是一个子代理/.test(message?.content?.[0]?.text ?? '')), false,
	'and no main-agent step ever carries the brief wording');
childSession.append(MODE_EVENT, { mode: 'plan' });
same(await preExecuteHandler({ agent: childAgent, name: 'write', arguments: { file_path: 'C:\\tmp\\x.txt' } }, next),
	{ kind: 'allow' }, 'the plan write gate does not judge a subagent call');
const mainGateSession = makeSession(captured, 's-main-gate');
mainGateSession.append(MODE_EVENT, { mode: 'plan' });