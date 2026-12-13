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
import { withTeamTails } from './lib/multi-prompt.js';
import { boardOf } from './lib/board.js';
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
	['tools', 'sessionProjections'],
	// 2026-12-05: scoped tool-description shadows
	['tools', 'agents', 'agentPresets']
], 'the eleven inject groups are exactly the documented ones');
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
same(Object.keys(counts).sort(), [
	'agent/created',
	'agent/disposed',
	'agent/pre-step',
	'session/event',
	'tools/change',
	'tools/post-execute',
	'tools/pre-execute'
], 'exactly seven hook keys (modes + manager + tool-shadows): ' + show(Object.keys(counts).sort()));
eq(counts['agent/pre-step'], 2, 'agent/pre-step: the modes, then the manager');
eq(counts['tools/post-execute'], 2, 'tools/post-execute: the modes, then the manager');
eq(counts['tools/change'], 2, 'tools/change: the manager wrap retry + tool-shadows resync');
eq(counts['agent/created'], 2, 'agent/created: tool-shadows attaches per-agent descriptions, memory-tools mounts add/edit on a main agent');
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

eq(captured.effects, 5, 'both bridge groups, the memory routes, tool-shadows, and codebase-index cleanup mount through effect()');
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
eq(MODE_RULES.split('共享任务板').length - 1, 0, 'the constant carries NO board sentence: it is spliced per host');
eq(withTeamTails(MODE_RULES).split('共享任务板').length - 1, 1, 'the splice adds it exactly once');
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
// The action line's byte budget: 227 bytes after the 2026-11-30 change, which
// dropped the reuse clause and named the fork as the way to dispatch.
eq(Buffer.byteLength(multiLines[1], 'utf8'), 237,
	'unit: the multitask action line is 237 bytes');
	eq(Buffer.byteLength(modeMarkerText('plan').split('\n')[1], 'utf8'), 141,
	'unit: the plan action line is 141 bytes');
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
const mainDenied = await preExecuteHandler({ agent: makeAgent(mainGateSession), name: 'write', arguments: { file_path: 'C:\\tmp\\x.txt' } }, next);
eq(mainDenied?.kind, 'deny', 'the same call from a MAIN agent is still denied: 主代理路径未改');

// (d) the Agent Teams sentence is spliced per host (2026-11-23) --------------
// MODE_RULES does NOT carry the board sentence: a host without
// `team_task_create` must not read "instances with Agent Teams also have a
// board", and the instance decides. With the tool mounted, multi-prompt splices
// one 154-byte sentence behind the single "set to `true`." anchor.
const BOARD = '装了 Agent Teams 的实例还挂着一块共享任务板';
const BT = String.fromCharCode(96);
const ANCHOR = '而不是另起一个。';
const RETIRED_TAILS = ['When the user explicitly asks for Agent Teams', 'This holds for teammates too', 'not over-decomposition'];
const countIn = (text, needle) => text.split(needle).length - 1;
const sectionAt = () => planSection.text({ agent: markDefaultAgent });
const plain = sectionAt();
eq(countIn(plain, BOARD), 0, '(d) without the board the section never mentions it');
eq(plain.length, MODE_RULES.length, '(d) the section is the whole constant, not a fragment');
for (const tail of RETIRED_TAILS) eq(countIn(plain, tail), 0, '(d) a retired team tail is gone: ' + tail);
// The regression this section exists for: the tool IS registered and the
// session switch is OFF. Reading the registry said "board", so the model was
// told to use a tool its step could not reach. The switch is the answer.
installed.team_task_create = true;
installed.team_enabled = false;
eq(sectionAt(), plain, '(d) a registered but SWITCHED-OFF board reads as no board');
installed.team_enabled = true;
const teamText = sectionAt();
installed.team_enabled = false;
installed.team_task_create = false;
eq(teamText, withTeamTails(MODE_RULES), '(d) with the mount the section is the shared reducer applied to the constant');
eq(countIn(teamText, BOARD), 1, '(d) the board sentence arrives exactly once');
eq(Buffer.byteLength(teamText, 'utf8') - Buffer.byteLength(plain, 'utf8'), 154, '(d) exactly the one tail: +154 bytes');
eq(countIn(plain, ANCHOR), 1, '(d) the anchor is a single occurrence in the constant (a second one would silently stay unspliced)');
ok(teamText.indexOf(BOARD) > teamText.indexOf(ANCHOR), '(d) the tail lands after its anchor');
eq(sectionAt(), plain, '(d) the plain constant comes back, byte for byte, when the mount is gone');
installed.create_ui_block = false;
eq(sectionAt(), plain.replace(UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL), '(d) the tool-free wording applies on top of the plain variant');
installed.team_task_create = true;
installed.team_enabled = true;
eq(sectionAt(), teamText.replace(UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL), '(d) ... and on top of the team variant');
installed.team_enabled = false;
installed.team_task_create = false;
installed.create_ui_block = true;
// The byte baselines the plan and the lead pin, on the literal as written.
const PH = '$' + '{UI_BLOCK_SENTENCE}';
	eq(Buffer.byteLength(MODE_RULES.replace(UI_BLOCK_SENTENCE, PH), 'utf8'), 10393,
	'(d) the constant is 12,782 bytes: the board sentence is not baked in');
	eq(Buffer.byteLength(teamText.replace(UI_BLOCK_SENTENCE, PH), 'utf8'), 10547,
	'(d) the spliced text is 12,936 bytes');
// And the whole prompts.js stays free of the retired tool name, so an old tail
// cannot come back through the constant instead of the splice.
const promptsSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'lib', 'prompts.js'), 'utf8');
eq(promptsSource.split('spawn_teammate').length - 1, 0, '(d) prompts.js never names spawn_teammate');

// --- §5.4(b): the plan write gate, driven through the real handler ----------
// A refusal here must be the plan-mode sentence, name the target it refused, and
// name the way out. plan mode never blocks reads, so the writes below are the
// only real subject: the exemption list is asserted by flipping one path family
// at a time, and anything outside it stays refused.
const orderSession = makeSession(captured, 's-order');
const orderAgent = makeAgent(orderSession);
orderSession.append(MODE_EVENT, { mode: 'plan' });
eq(orderSession.projected.get(MODE_KEY)?.mode, 'plan', 'the fake session folds the plan mode out of the real projection');

eq(await preExecuteHandler({ name: 'pwsh', arguments: { command: 'rm -rf x' }, agent: orderAgent }, next), allowed, 'plan mode never blocks shell');
eq(
	await preExecuteHandler({ name: 'write', arguments: { file_path: 'D:\\x\\plan.md', content: 'x' }, agent: orderAgent }, next),
	allowed,
	'writing a markdown file is planning material'
);
eq(
	await preExecuteHandler({ name: 'str_replace_editor', arguments: { command: 'create', path: 'p.markdown', file_text: 'x' }, agent: orderAgent }, next),
	allowed,
	'str_replace_editor create on .markdown is allowed'
);
eq(await preExecuteHandler({ name: 'read', arguments: { file_path: 'a.py' }, agent: orderAgent }, next), allowed, 'read is never blocked');
eq(
	await preExecuteHandler({ name: 'str_replace_editor', arguments: { command: 'view', path: 'a.py' }, agent: orderAgent }, next),
	allowed,
	'str_replace_editor view is a read, not a mutation'
);
// An EXISTING .uiblock draft is planning material; only creating one is not.
const draftPath = join(process.env.DSH_HOME, 'ui-blocks', 'draft.uiblock');
mkdirSync(dirname(draftPath), { recursive: true });
writeFileSync(draftPath, '<div></div>', 'utf8');
eq(
	await preExecuteHandler({ name: 'edit', arguments: { file_path: draftPath, old_string: 'a', new_string: 'b' }, agent: orderAgent }, next),
	allowed,
	'revising an existing .uiblock draft is allowed in plan mode'
);

// Generated material under <DSH_HOME>/ui-captures is a product, not source, so plan
// mode lets write/edit touch it (2026-11-11). The boundary is the RESOLVED absolute
// path: a `..` escape into ui-blocks and a lookalike sibling both stay blocked, and a
// block is still rebuilt with create_ui_block rather than hand-edited.
const captures = join(process.env.DSH_HOME, 'ui-captures');
const captureFile = join(captures, 'pintia-exam', 'entry.html');
eq(
	await preExecuteHandler({ name: 'edit', arguments: { file_path: captureFile, old_string: 'a', new_string: 'b' }, agent: orderAgent }, next),
	allowed,
	'editing a generated capture under ui-captures is allowed in plan mode'
);
eq(
	await preExecuteHandler({ name: 'write', arguments: { file_path: captureFile.toUpperCase(), content: 'x' }, agent: orderAgent }, next),
	allowed,
	'... and the upper-case spelling is the same directory on Windows, so folding case opens no hole'
);
const demoDenied = await preExecuteHandler(
	{ name: 'edit', arguments: { file_path: join(process.env.DSH_HOME, 'ui-blocks', 'demo.uiblock'), old_string: 'a', new_string: 'b' }, agent: orderAgent },
	next
);
eq(demoDenied?.kind, 'deny', 'a block is still refused: it is rebuilt with create_ui_block, never hand-edited');
matches(demoDenied?.reason, /only planning material may be edited/, '... with the plan-mode sentence, unchanged');
matches(demoDenied?.reason, /~\/\.dsh\/ui-captures\//, '... which names the one new exemption, so the refusal stays accurate');
const escapeDenied = await preExecuteHandler(
	{ name: 'edit', arguments: { file_path: join(captures, '..', 'ui-blocks', 'x.uiblock'), old_string: 'a', new_string: 'b' }, agent: orderAgent },
	next
);
eq(escapeDenied?.kind, 'deny', 'ui-captures\\..\\ui-blocks\\x.uiblock resolves OUT of the exemption, so it is denied');
const siblingDenied = await preExecuteHandler(
	{ name: 'write', arguments: { file_path: join(process.env.DSH_HOME, 'ui-captures-x', 'a.html'), content: 'x' }, agent: orderAgent },
	next
);
eq(siblingDenied?.kind, 'deny', 'ui-captures-x is a sibling, not a child: the prefix must end on a separator');
const sourceDenied = await preExecuteHandler(
	{ name: 'write', arguments: { file_path: 'D:\\work\\src\\index.js', content: 'x' }, agent: orderAgent },
	next
);
eq(sourceDenied?.kind, 'deny', 'workspace source stays read-only: the exemption is a directory, not a mood');

// --- §5.4(b): the plan write gate still refuses, with the plan sentence ------
// The multitask quota gate that used to sit behind this branch was removed on
// 2026-11-16; what must survive is the plan write gate itself: a non-exempt write
// is refused, the refusal names the target, and the way out is spelled out.
const planDenied = await preExecuteHandler(
	{ name: 'write', arguments: { file_path: 'D:\\work\\notes.py', content: 'print(1)' }, agent: orderAgent },
	next
);
eq(planDenied?.kind, 'deny', '§5.4(b) a non-exempt write in plan mode is denied');
matches(planDenied?.reason, /plan/i, '§5.4(b) the refusal is the plan-mode sentence');
matches(planDenied?.reason, /notes\.py/, '§5.4(b) the refusal names the target it refused');
matches(planDenied?.reason, /Only the user can change the mode/, '§5.4(b) the refusal names the way out without naming a deleted command');
const tsDenied = await preExecuteHandler({ name: 'edit', arguments: { file_path: 'a.ts', old_string: 'a', new_string: 'b' }, agent: orderAgent }, next);
eq(tsDenied?.kind, 'deny', '§5.4(b) editing a .ts file in plan mode is denied');
matches(tsDenied?.reason, /plan/i, '§5.4(b) ... with the plan sentence again');
// ... and the same write in multi mode is not the plan gate's business: with the
// quota gone, nothing denies it.
const multiOrderSession = makeSession(captured, 's-order-multi');
const multiOrderAgent = makeAgent(multiOrderSession);
multiOrderSession.append(MODE_EVENT, { mode: 'multi' });
eq(
	await preExecuteHandler({ name: 'edit', arguments: { file_path: 'a.ts', old_string: 'a', new_string: 'b' }, agent: multiOrderAgent }, next),
	allowed,
	'in multi mode the same edit is not denied: no quota counter is left to refuse it'
);

// --- the delegation gate's judgement trail ----------------------------------
// This is the only place the real pre-execute branch runs with the judge
// enabled, so the trail is asserted by DRIVING it, not by reading the source.
// Both sinks must carry the line: the host logger, and stderr — the sink a host
// log file captures, since this deployment registers no logger exporter.
const judgeCalls = [];
const stderrLogged = [];
const realConsoleError = console.error;
console.error = (...args) => stderrLogged.push(args);
const TRAIL_PREFIX = 'dsh-cursor-modes: delegation gate ';
const trailOf = () => logged.filter((args) => String(args[0]).startsWith(TRAIL_PREFIX));
const stderrTrailOf = () => stderrLogged.filter((args) => String(args[0]).startsWith(TRAIL_PREFIX));
const trailSession = makeSession(captured, 's-trail');
const trailAgent = makeAgent(trailSession);
trailSession.append(MODE_EVENT, { mode: 'plan' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	judgeCalls.push(JSON.parse(init.body).state);
	return new Response(JSON.stringify({
		answers: { intent: { choice: 'read_only_research', confidence: 0.9 }, work: { noul: 0.1 } }
	}), { status: 200, headers: { 'content-type': 'application/json' } });
};
try {
	eq(
		await preExecuteHandler(
			{ name: 'subagent', arguments: { description: 'look', prompt: 'Read src/app.js and report what it does.' }, agent: trailAgent },
			next
		),
		allowed,
		'a confident read-only judgement lets the delegation through'
	);
} finally {
	globalThis.fetch = realFetch;
}
eq(judgeCalls.length, 1, 'the judge saw the task text once');
eq(judgeCalls[0], 'look\n\nRead src/app.js and report what it does.', 'description and prompt join into the judged payload');
eq(trailOf().length, 1, 'every judgement leaves exactly one host log line');
const trail = trailOf().length > 0 ? format(...trailOf()[0]) : '';
matches(trail, /allow=true/, 'the line carries the verdict');
matches(trail, /intent=read_only_research/, 'the line carries the judged intent');
matches(trail, /confidence=0\.9/, 'the line carries the confidence');
matches(trail, /change-probability=0\.1/, 'the line carries the change-probability');
eq(stderrTrailOf().length, 1, 'the same judgement reaches stderr exactly once');
eq(stderrTrailOf().length > 0 ? format(...stderrTrailOf()[0]) : undefined, trail, 'both sinks render the identical line');
// A branch with no audit — here an empty payload — logs its reason instead.
logged.length = 0;
stderrLogged.length = 0;
const unjudged = await preExecuteHandler({ name: 'subagent', arguments: {}, agent: trailAgent }, next);
eq(unjudged?.kind, 'deny', 'a delegation with no task text still fails closed');
eq(trailOf().length, 1, 'the unjudged branch also leaves one line');
matches(
	trailOf().length > 0 ? format(...trailOf()[0]) : '',
	/allow=false intent=n\/a confidence=n\/a change-probability=n\/a reason=nothing to judge/,
	'the no-audit line names the reason'
);
eq(stderrTrailOf().length, 1, 'the unjudged branch also reaches stderr');
eq(
	stderrTrailOf().length > 0 ? format(...stderrTrailOf()[0]) : undefined,
	trailOf().length > 0 ? format(...trailOf()[0]) : '',
	'both sinks agree on the no-audit line'
);
console.error = realConsoleError;

// --- tool execute + render ---------------------------------------------------
const result = await planTool.execute({ name: 'Add install docs', overview: 'Short.', plan: '# Add install docs\n\nDo it.\n' }, {});
ok(typeof result?.path === 'string' && result.path.endsWith('.plan.md'), 'the plan lands in a .plan.md: ' + show(result?.path));
eq(result?.title, 'Add install docs', 'the title is the first heading');
eq(result?.todos, undefined, 'the plan result carries no checklist field: it lives in the body now');
ok(typeof result?.path === 'string' && result.path.startsWith(join(fakeHome, '.dsh', 'plans')), 'landed under the throwaway home, never the real ~/.dsh/plans');
ok(typeof result?.path === 'string' && existsSync(result.path), 'the plan file exists on disk');
const written = typeof result?.path === 'string' && existsSync(result.path) ? readFileSync(result.path, 'utf8') : '';
ok(written.startsWith('---\n'), 'frontmatter opens the file');
ok(written.includes('name: Add install docs'), 'the frontmatter carries the name');
ok(written.includes('overview: Short.'), 'the frontmatter carries the overview');
ok(written.includes('# Add install docs'), 'the body is present');
matches(result?.path, /add_install_docs_[0-9a-f]{8}\.plan\.md$/, 'slug + 8 hex');
const rendered = planTool.output.render({ name: 'Add install docs', overview: 'Short.', plan: '# Add install docs\n' }, result);
eq(rendered?.[0]?.type, 'text', 'the render is one text block');
ok(
	typeof rendered?.[0]?.text === 'string' && rendered[0].text.startsWith('Plan file: ' + result.path + '\n'),
	'the card scrapes this first line: ' + show(String(rendered?.[0]?.text ?? '').split('\n')[0])
);
// 2026-11-23: the checklist is a section of the BODY, so it must survive on disk
// as prose and must NOT be copied into frontmatter (the tool has no `todos`
// parameter, so an argument by that name is ignored).
const planned = await planTool.execute({
	name: 'Checklist plan',
	plan: '# Checklist plan\n\n## 方案设计\n\n...\n\n## 执行清单\n\n- back up the files\n- restart the instance\n',
	todos: [{ id: 'backup', content: 'back up the files', status: 'pending' }]
}, {});
eq(planned?.todos, undefined, 'a `todos` argument is ignored: the result has no checklist field');
const plannedText = existsSync(planned.path) ? readFileSync(planned.path, 'utf8') : '';
ok(plannedText.includes('- back up the files'), 'the checklist stays in the body, verbatim');
ok(!plannedText.includes('todos'), 'the frontmatter carries no todos key any more');
// The plan-doc section below asserts WHAT one call publishes, so it runs with ONE
// plan file in `plans/`. `notePlanActivity` claims every `*.plan.md` whose BIRTH
// falls inside the window of the call in flight (lib/plan.js:222-230), and the two
// files above are written ~2 ms apart — so when the first section's pre-execute
// lands between them, this second plan is claimed too, loses the "newest mtime"
// contest twice, and is then published on the unrelated `notes.md` call. That is
// the "expected 3, got 4" flake: a real rule (born-in-window) meeting a spacing
// the test never promised. Its turn is over; drop the file so the section has one.
if (existsSync(planned.path)) rmSync(planned.path, { force: true });

// A plan with no # heading is refused, so a malformed plan never reaches disk.
await assert.rejects(async () => planTool.execute({ plan: 'no heading here' }, {}), /starting with a # heading/);
await assert.rejects(async () => planTool.execute({ plan: '   ' }, {}), /starting with a # heading/);
passed += 2;

// --- planDoc: the CALL's mount, before the turn's closing reply ---------------
const docSession = makeSession(captured, 's-doc');
const docAgent = makeAgent(docSession);
docSession.append(MODE_EVENT, { mode: 'plan' });
docSession.projected.set('turnBoundary', { openTurnStartSeq: null, lastTurn: 3 });
const revised = '# Add install docs\n\nRevised body.\n';
const beforeDoc = docSession.appended.length;
const postAccept = { kind: 'accept' };
// One simulated call: pre-execute stamps the window's t0, the tool changes the
// disk, post-execute decides what to mount.
const preDoc = (name, args) => preExecuteHandler(
	{ name, arguments: args, agent: docAgent },
	async () => postAccept
);
const postDoc = (name, args, value) => postExecute(
	{ name, arguments: args, agent: docAgent },
	{ isError: false, content: [], value },
	async () => postAccept
);
// Claim source A: create_plan's own return value names the file it wrote.
await preDoc('create_plan', {});
writeFileSync(result.path, revised, 'utf8');
await postDoc('create_plan', {}, { title: 'Add install docs', path: result.path, todos: [] });
eq(docSession.appended.length, beforeDoc + 1, 'the call that wrote the plan appends exactly one planDoc');
same(docSession.appended.at(-1), { type: PLAN_DOC_RECORD, data: { turn: 3, path: result.path, plan: revised } }, 'the planDoc is the plugin:cursormodes/plandoc record and carries turn, path and body');
// A second write in the SAME turn appends a second record: the client keeps one
// card per turn and shows the last record before the closing reply.
//
// The publish decision is "this file's mtime differs from the mtime I last
// published" (lib/plan.js:240). Two `writeFileSync` calls can land on the SAME
// mtime value, and then the second record is legitimately not published — the
// "expected 3, got 2" flake, a property of the clock, not of the plugin. So the
// write is repeated until the mtime actually moves, which is what a real pair of
// tool calls guarantees anyway (they are never in the same instant).
const firstPublished = statSync(result.path).mtimeMs;
const revised2 = revised + 'Second pass.\n';
await preDoc('write', { file_path: result.path });
writeFileSync(result.path, revised2, 'utf8');
let mtime2 = statSync(result.path).mtimeMs;
for (let attempt = 0; mtime2 === firstPublished && attempt < 50; attempt += 1) {
	writeFileSync(result.path, revised2, 'utf8');
	mtime2 = statSync(result.path).mtimeMs;
}
ok(mtime2 !== firstPublished, 'the second write lands on a new mtime, so the publish rule can see it: ' + firstPublished + ' -> ' + mtime2);
const writeDecision = await postDoc('write', { file_path: result.path, content: revised2 }, undefined);
eq(writeDecision, postAccept, 'post-execute hands the decision on untouched');
eq(docSession.appended.length, beforeDoc + 2, 'a second write in the same turn appends a second planDoc');
eq(docSession.appended.at(-1)?.data?.plan, revised2, 'the later record carries the later body');
// Non-plan markdown must not publish: only a *.plan.md is the plan document.
// The 3 ms gap is the real one: two tool calls are never in the same ms, and
// the window is stamped with Date.now()'s integer.
await new Promise((resolve) => setTimeout(resolve, 3));
await preDoc('write', { file_path: join(fakeHome, 'notes.md') });
writeFileSync(join(fakeHome, 'notes.md'), 'x', 'utf8');
await postDoc('write', { file_path: join(fakeHome, 'notes.md'), content: 'x' }, undefined);
eq(docSession.appended.length, beforeDoc + 2, 'notes.md publishes no planDoc');

// --- the Build bridge is the only build path --------------------------------
eq(planSection?.text({ agent }), MODE_RULES, 'still the same section before the build');

// --- the Build bridge: one message, no command, no mode logic ---------------
const buildSession = makeSession(captured, 's-build');
const buildAgent = makeAgent(buildSession);
captured.agents.set('s-build', buildAgent);
const buildRoute = captured.routes.find((route) => route.path === BUILD_PATH);
ok(buildRoute !== undefined, 'the build bridge is registered through the webServer effect');
eq(buildRoute?.kind, 'exact', 'the build bridge is one exact path');

const built = await callRoute(buildRoute, { body: { sessionId: 's-build', choice: 'multi' } });
eq(built.status, 200, 'a loopback POST naming a live session is accepted');
// No planFile in the body: nothing to stamp, so the reply says dispatched:false.
// The stamp itself is covered by self-check-policy (plan-state) and the card.
same(
	built.body,
	{ ok: true, value: { sessionId: 's-build', choice: 'multi', mode: BUILD_TARGETS.multi, dispatched: false } },
	'the response names the staged mode and reports that no plan file was stamped'
);
eq(buildAgent.steered.length, 1, 'a Build click steers exactly one message');
const builtMessage = buildAgent.steered[0];
eq(builtMessage?.role, 'user', 'user role is what the switch hook applies a staged mode at');
eq(builtMessage?.source?.kind, NOTICE_PLUGIN, 'stamped as this plugin, so a later sweep can recognise its own line');
eq(builtMessage?.source?.form, 'notice', 'and as a notice, not a command');
eq(builtMessage?.content?.[0]?.text, buildText('multi'), 'the model reads exactly the multi message');
matches(builtMessage?.content?.[0]?.text, /^The user clicked "Build in Multi"\./, 'the opening line names the button pressed');
matches(builtMessage?.content?.[0]?.text, /Implement the plan as specified/, 'the instruction survives the merge');
matches(builtMessage?.content?.[0]?.text, /do NOT edit the plan file itself/, 'the plan file is kept');
same(buildSession.appended, [], 'the build route appends no session event of its own');

const builtDefault = await callRoute(buildRoute, { body: { sessionId: 's-build', choice: 'default' } });
eq(builtDefault.body?.value?.mode, 'default', 'the default button stages default');
eq(buildAgent.steered.length, 2, 'the second click steers a second message');
matches(buildAgent.steered[1]?.content?.[0]?.text, /^The user clicked "Build in Default"\./, 'the other button says the other thing');
ok(buildText('default') !== buildText('multi'), 'the two buttons say different things');

// Refusals steer nothing: an unknown choice, a session with no live agent, and a
// request from another origin or another verb.
eq((await callRoute(buildRoute, { body: { sessionId: 's-build', choice: 'sideways' } })).body?.code, 'unknown-choice', 'an unknown choice is refused');
const gone = await callRoute(buildRoute, { body: { sessionId: 'nobody', choice: 'default' } });
eq(gone.status, 409, 'a session with no live agent is 409');
eq(gone.body?.code, 'session-not-live', 'and names that reason');
eq((await callRoute(buildRoute, { remoteAddress: '10.0.0.5' })).status, 403, 'another origin is refused');
eq((await callRoute(buildRoute, { host: 'evil.example:3080' })).status, 403, 'another host header is refused');
eq((await callRoute(buildRoute, { method: 'GET' })).status, 405, 'another verb is refused');
eq((await callRoute(buildRoute)).status, 400, 'a missing body is refused');
eq(buildAgent.steered.length, 2, 'only a loopback POST naming a live session steers');

// --- no checklist reaches the session any more (2026-11-23) -----------------
// The execution checklist is a section of the plan BODY. The Build route writes
// the ONE message and nothing else: no staging, no `todo/write`, no "Todo from
// the plan" line. A `todos` field in the body — what the card still sends until
// its second-phase cleanup — is ignored, not validated, and never written.
const checklistIn = (decision) => (decision?.messages ?? []).filter((message) => JSON.stringify(message).includes('Todo from the plan:'));
const todoSession = makeSession(captured, 's-build-todos');
const todoAgent = makeAgent(todoSession);
captured.agents.set('s-build-todos', todoAgent);
const checkedBuild = await callRoute(buildRoute, { body: {
	sessionId: 's-build-todos',
	choice: 'default',
	todos: [{ id: 'a', content: 'back up', status: 'pending' }]
} });
eq(checkedBuild.status, 200, 'a build carrying a legacy todos field is still accepted');
eq(todoAgent.steered.length, 1, 'and steers the one build message');
eq(todoAgent.steered[0]?.content?.[0]?.text, buildText('default'), 'the message is the Default text');
ok(String(todoAgent.steered[0]?.content?.[0]?.text ?? '').includes('execution-checklist section into your own todo list'),
	'Default asks the agent to build its own list; it never carries one itself');

/** One step the way the loop runs it: this turn's `turn/start`, then the pre-step. */
const enterStep = async (target, turn) => {
	target.session.append('turn/start', { turn });
	return preStep({ agent: target, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [] }));
};
const firstTurn = await enterStep(todoAgent, 1);
same(todoSession.appended, [{ type: 'turn/start', data: { turn: 1 } }],
	'the step the click opened writes NO todo/write: the plugin never seeds a list');
same(checklistIn(firstTurn), [], 'and no "Todo from the plan" notice is appended any more');

eq((await callRoute(buildRoute, { body: { sessionId: 's-build-todos', choice: 'multi', todos: [] } })).status, 200,
	'a multi build with an empty list is accepted too');
eq(todoAgent.steered.length, 2, 'and steers its own message');
await enterStep(todoAgent, 2);
eq(todoSession.appended.filter((event) => event.type === 'todo/write').length, 0, 'still zero todo/write after a second turn');

// A click steers and appends nothing, whichever button was pressed.
for (const choice of ['default', 'multi']) {
	const orderLog = [];
	captured.agents.set('s-build-order-' + choice, {
		session: { id: 's-build-order-' + choice, append: (type) => orderLog.push('append:' + type) },
		steer: () => orderLog.push('steer')
	});
	await callRoute(buildRoute, { body: { sessionId: 's-build-order-' + choice, choice } });
	same(orderLog, ['steer'], 'a ' + choice + ' click steers the message and appends nothing');
}

// The board predicate itself: three branches, and the one that was wrong before.
const regOnly = { tools: { get: (n) => (n === 'team_task_create' ? {} : undefined) } };
eq(boardOf(regOnly, undefined), false, 'board: no agent (outside a step) means no board');
eq(boardOf({ get: () => ({ isEnabled: () => true }) }, {}), true, 'board: the switch saying yes is a board');
eq(boardOf({ get: () => ({ isEnabled: () => false }) }, {}), false, 'board: the switch saying no wins over a registered tool');
eq(boardOf({ get: () => ({ isEnabled: () => { throw new Error('UNAUTHORIZED'); } }) }, {}), false,
	'board: a switch that cannot answer reads as no board, never as a crash');
eq(boardOf(regOnly, {}), true, 'board: with no Team service at all an unconditionally registered tool is the board');
eq(boardOf({ get: () => undefined, tools: { get: () => undefined } }, {}), false, 'board: no service and no tool means no board');

// The board variant is chosen by the probe, once per click.
const boardRoutes = makeBuildRoutes({ get: (id) => captured.agents.get(id) }, () => true);
const boardRoute = boardRoutes.find((route) => route.path === BUILD_PATH);
const boardSession = makeSession(captured, 's-build-board');
const boardAgent = makeAgent(boardSession);
captured.agents.set('s-build-board', boardAgent);
eq((await callRoute(boardRoute, { body: { sessionId: 's-build-board', choice: 'multi' } })).status, 200, 'the board host accepts the same click');
eq(boardAgent.steered[0]?.content?.[0]?.text, buildText('multi', true), 'a host with team_task_create gets the board handover');
ok(String(boardAgent.steered[0]?.content?.[0]?.text ?? '').includes('team_task_create'), '... which names the board');
ok(!String(boardAgent.steered[0]?.content?.[0]?.text ?? '').includes('as the subagent `todos` argument'), '... and drops the todos-argument half-sentence');
// 2026-11-29: the board variant keeps the BOARD half-sentence (the board IS the
// checklist, so the workers are not told to list the same items again) but still
// ends with the shared reuse note — that part is not about where the list lives.
ok(!String(boardAgent.steered[0]?.content?.[0]?.text ?? '').includes('write those items as your own todo list'), '... and never asks for a second list beside the board');
ok(!String(boardAgent.steered[0]?.content?.[0]?.text ?? '').includes('rewrite only its description'), '... and the retired reuse note is gone from the board variant too');
eq(Buffer.byteLength(String(boardAgent.steered[0]?.content?.[0]?.text ?? ''), 'utf8'), 621, '... and the board message is 621 bytes');

// --- stale notice withdrawal -------------------------------------------------
// The one switch notice rides the step's own messages, so a switch injects
// nothing. The sweep stays wired for a line an older revision left pending: it
// may only remove THIS plugin's own kinds, never a foreign plugin's.
agent.inbox.nextStep.push({ id: 'stale-1', source: { kind: 'cursor-plan', form: 'notice', summary: 'The user switched this session to plan mode.' } });
agent.inbox.nextStep.push({ id: 'other-1', source: { kind: 'plugin', plugin: 'plan-mode', form: 'notice' } });
const swept = await switchTo(agent, 'multi');
eq(agent.injected.length, 0, 'a switch injects nothing: the notice rides the step');
// TEETH: the sweep is keyed by message id, so the fake inbox records the ids it
// was asked to withdraw. Passing the CATEGORY ('plan'/'switch') instead
// of message.id shows up here as ['plan'] — a removal that never happened.
same(agent.inbox.removed, ['stale-1'], 'only this plugin stale notice is withdrawn');
same(agent.inbox.nextStep, [{ id: 'other-1', source: { kind: 'plugin', plugin: 'plan-mode', form: 'notice' } }], 'a foreign notice is left alone');
matches((swept.messages ?? []).at(-1)?.content?.[0]?.text, /from plan mode to multitask mode/, 'the cross-mode notice names the origin it left');

// --- S1 at the step boundary: only the user's own message lands it ----------
// The regression this pins is the retired behaviour, where any wake (a goal, a
// schedule, a stray steer) could consume the staged choice.
session.projected.set('turnBoundary', { openTurnStartSeq: 7, lastTurn: 1 });
await postStage('s1', 'plan');
eq(session.projected.get(MODE_KEY)?.mode, 'multi', 'a staged switch does not commit before a step runs');
await preStep({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [{ role: 'user', source: { kind: 'schedule' } }] }));
eq(session.projected.get(MODE_KEY)?.mode, 'multi', 'a step that claimed no user message leaves the selection pending');
const landed = await preStep({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' } }] }));
eq(session.projected.get(MODE_KEY)?.mode, 'plan', 'the step that claims the user message commits it');
eq(
	(landed.messages ?? []).find((message) => message.source?.form === 'notice')?.source?.summary,
	'dsh-cursor-modes: switched to plan mode',
	'and carries the one-line summary the GUI can show'
);
sameMarker(markerIn(landed), 'plan', 'and the step that landed the switch also carries the new mode marker');
session.projected.set('turnBoundary', { openTurnStartSeq: null, lastTurn: 1 });

// --- settings namespace + bridge against stub services ----------------------
eq(GATE_SETTINGS_NS, 'cursor-modes', 'the settings namespace is the MERGED plugin id, not the retired cursor-plan');

/** Minimal settings provider: one namespace, a composition base, a user layer. */
function makeSettingsStub(base) {
	const state = { resolved: null, section: {}, updates: [] };
	const service = {
		installSection(_owner, ns, schema, entry, hooks) {
			state.ns = ns;
			state.schema = schema;
			state.entry = entry;
			state.resolved = schema(entry);
			hooks.setSource(() => state.resolved);
			hooks.onChange();
		},
		describe: () => [{ ns: GATE_SETTINGS_NS, value: state.resolved }],
		async update(ns, patch) {
			state.updates.push({ ns, patch });
			state.section = { ...state.section, ...patch };
			state.resolved = state.schema({ ...state.entry, ...state.section });
		}
	};
	return { service, state };
}

const baseGate = { ...GATE_DEFAULTS, enabled: true, timeoutMs: 4000 };
const { service, state } = makeSettingsStub(baseGate);
let live = () => baseGate;
eq(
	await installGateSection({}, service, baseGate, {
		setSource: (source) => {
			live = () => ({ ...baseGate, ...(source() ?? {}) });
		},
		onChange: () => {}
	}),
	'installSection',
	'this harness answers the modern installSection API'
);
eq(state.ns, GATE_SETTINGS_NS, 'the namespace is the card key');
same(live(), baseGate, 'the composed config is the base layer');

const verdicts = { last: null };
const routes = makeGateRoutes(service, {
	gate: () => live(),
	verdicts,
	credential: async () => ({ ref: live().apiKeyRef, configured: false })
});
const routeOf = (path) => routes.find((route) => route.path === path);
same(routes.map((route) => route.path), [
	GATE_BRIDGE_PREFIX + '/describe',
	GATE_BRIDGE_PREFIX + '/mutate',
	GATE_BRIDGE_PREFIX + '/status'
], 'the card speaks three exact paths');
ok(routes.every((route) => route.kind === 'exact'), 'exact paths only');

const described = await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/describe'));
eq(described.status, 200, 'describe answers');
eq(described.body?.ok, true, 'describe is ok');
eq(described.body?.value?.ns, GATE_SETTINGS_NS, 'describe names the merged namespace');
eq(described.body?.value?.values?.timeoutMs, 4000, 'the composed value is described');
eq(described.body?.value?.values?.enabled, true, 'the composed enabled flag is described');
const publicDefaults = { ...GATE_DEFAULTS };
delete publicDefaults.apiKey;
same(described.body?.value?.defaults, publicDefaults, 'the defaults are the module defaults, minus the key itself');
eq(described.body?.value?.apiKeyConfigured, false, 'the card is told whether a key is stored, not what it is');
ok(!JSON.stringify(described.body).includes('"apiKey":'), 'and no /describe answer carries an apiKey member');
same(
	described.body?.value?.credential,
	{ ref: 'OPENROUTER_API_KEY', configured: false },
	'the credential is reported as ref + boolean, never a value'
);

// A card edit: one field, merged into the user layer, live for the next call.
const mutated = await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'), { body: { patch: { enabled: false } } });
eq(mutated.status, 200, 'mutate answers');
eq(mutated.body?.ok, true, 'mutate is ok');
eq(mutated.body?.value?.enabled, false, 'the response carries the new effective value');
same(state.updates, [{ ns: GATE_SETTINGS_NS, patch: { enabled: false } }], 'the write goes through the merged namespace');
eq(live().enabled, false, 'the judge sees the new value with no restart');
eq(live().timeoutMs, 4000, 'the composed fields the card did not touch survive the merge');

// A rejected patch is a 200 carrying a code and the field's own message.
const rejected = await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'), { body: { patch: { nope: 1 } } });
eq(rejected.status, 200, 'a refused patch is still a 200');
same(rejected.body, { ok: false, code: 'settings-rejected', message: 'gate has unknown key(s) nope' }, 'the refusal names the unknown key');
eq(state.updates.length, 1, 'a refused patch writes nothing');
eq(
	(await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'), { body: { patch: { timeoutMs: 0 } } })).body?.message,
	'gate `timeoutMs` must be a positive integer',
	'timeoutMs is validated'
);
eq(
	(await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'), { body: { patch: { enabled: 'yes' } } })).body?.message,
	'gate `enabled` must be a boolean',
	'enabled is validated'
);
eq(
	(await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'), { body: { patch: 'x' } })).body?.message,
	'gate must be an object',
	'a non-object patch is refused'
);

// The status line reads the in-memory last verdict and the effective numbers.
eq((await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/status'))).body?.value?.lastVerdict, null, 'no judgement yet');
verdicts.last = { allow: false, reason: 'judged implementation_work (confidence 0.1, change-probability 0.9)', at: 1 };
const status = await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/status'));
eq(status.body?.value?.enabled, false, 'status reports the live enabled flag');
eq(status.body?.value?.effectiveTimeoutMs, 4000, 'status reports the live timeout');
eq(status.body?.value?.allowConfidence, GATE_DEFAULTS.allowConfidence, 'status reports the live threshold');
eq(status.body?.value?.lastVerdict?.reason, verdicts.last.reason, 'status reports the last judgement verbatim');
eq(status.body?.value?.apiKeyConfigured, false, 'status reports no stored key yet');

// --- the JEV connection: which endpoint, model and key the judge really gets --
// The card writes three fields and nothing else. The plugin's live gate is the
// object it handed this file's settings stub (0.1.7 hands the seam a live
// reference), so writing it here is what a card save does to the running judge.
// Then the REAL pre-execute runs the REAL delegationBlock and the request the
// judge would have received is read off the wire.
const connGate = applySettings.applied[0]?.entry;
ok(connGate !== undefined && typeof connGate === 'object', 'the mount handed the settings seam its own gate object');
const routesOf = (gateValues) => makeGateRoutes(service, {
	gate: () => ({ ...GATE_DEFAULTS, ...gateValues }),
	verdicts,
	credential: async () => ({ ref: GATE_DEFAULTS.apiKeyRef, configured: false })
});
const requests = [];
const realFetchAgain = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	requests.push({ url: String(url), auth: init?.headers?.Authorization, body: JSON.parse(init.body) });
	return new Response(JSON.stringify({
		answers: { intent: { choice: 'read_only_research', confidence: 0.9 }, work: { noul: 0.1 } }
	}), { status: 200, headers: { 'content-type': 'application/json' } });
};
try {
	const delegate = () => preExecuteHandler({
		name: 'subagent',
		arguments: { description: 'look', prompt: 'Read src/app.js and report what it does.' },
		agent: trailAgent
	}, next);

	// (1) a stored key and a saved endpoint are the ones the request uses
	Object.assign(connGate, {
		apiKey: 'sk-test-123',
		baseUrl: 'http://127.0.0.1:4599/api/v1',
		model: 'my/custom-judge-1'
	});
	const connRoutes = routesOf(connGate);
	eq((await callRoute(connRoutes[0])).body?.value?.apiKeyConfigured, true, 'the saved key reads back as configured');
	eq(await delegate(), allowed, 'the JEV branch judges with the saved connection');
	eq(requests.length, 1, 'exactly one judge request leaves the gate');
	eq(requests[0]?.url, 'http://127.0.0.1:4599/api/v1/systemone', 'the saved API address is the endpoint, with /systemone appended');
	eq(requests[0]?.auth, 'Bearer sk-test-123', 'the stored plain key is the bearer, and it wins over the credential reference');
	eq(requests[0]?.body?.model, 'my/custom-judge-1', 'the saved model id is what the judge is asked with');

	// (2) reading the card never echoes the key, and never clears it
	ok(!JSON.stringify(await callRoute(connRoutes[0])).includes('sk-test-123'), 'no bridge answer echoes the stored key');
	eq(connGate.apiKey, 'sk-test-123', 'the stored key survives the card read');

	// (3) a replacement key is the next request's bearer
	Object.assign(connGate, { apiKey: 'sk-test-456' });
	requests.length = 0;
	await delegate();
	eq(requests[0]?.auth, 'Bearer sk-test-456', 'the next judgement carries the replacement key');

	// (4) the follow branch reads neither the key nor the endpoint
	Object.assign(connGate, { backend: 'llm' });
	requests.length = 0;
	logged.length = 0;
	const followed = await delegate();
	eq(requests.length, 0, 'the follow branch sends nothing to the JEV endpoint, even with a key and an address stored');
	eq(followed?.kind, 'deny', 'and fails closed here, because this stub host exposes no llm service');
	matches(format(...logged.filter((args) => String(args[0]).startsWith('dsh-cursor-modes: delegation gate '))), /backend=llm/, 'the follow judgement is logged as backend=llm');
	eq((await callRoute(routesOf(connGate)[0])).body?.value?.values?.baseUrl, 'http://127.0.0.1:4599/api/v1', 'the saved endpoint is still stored while the follow branch ignores it');
} finally {	globalThis.fetch = realFetchAgain;
}

// Guards: another origin, another verb, and a malformed body never reach a handler.
eq((await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/describe'), { remoteAddress: '10.0.0.5' })).status, 403, 'the card bridge is loopback only (address)');
eq((await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/describe'), { host: 'evil.example:3080' })).status, 403, 'the card bridge is loopback only (host header)');
eq((await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/describe'), { method: 'GET' })).status, 405, 'the card bridge is POST only');
eq((await callRoute(routeOf(GATE_BRIDGE_PREFIX + '/mutate'))).status, 400, 'a missing body is refused');

// Without the namespace registered — or without a settings service at all —
// both editable routes refuse cleanly instead of throwing.
const bare = makeSettingsStub(baseGate);
const bareHooks = { gate: () => baseGate, verdicts, credential: async () => ({ ref: 'R', configured: false }) };
const bareRoutes = makeGateRoutes({ ...bare.service, describe: () => [] }, bareHooks);
const unavailableDescribe = await callRoute(bareRoutes[0]);
eq(unavailableDescribe.status, 200, 'an unregistered namespace still answers 200');
eq(unavailableDescribe.body?.ok, false, 'with a refusal body');
eq(unavailableDescribe.body?.code, 'settings-unavailable', 'and the settings-unavailable code');
eq((await callRoute(bareRoutes[1], { body: { patch: { enabled: true } } })).body?.code, 'settings-unavailable', 'mutate refuses the same way');
const noServiceRoutes = makeGateRoutes(undefined, bareHooks);
eq((await callRoute(noServiceRoutes[0])).body?.code, 'settings-unavailable', 'no settings service at all is refused, not thrown');
eq((await callRoute(noServiceRoutes[1], { body: { patch: {} } })).body?.code, 'settings-unavailable', 'mutate too');
// The status route still answers: it reports the runtime, not the settings doc.
eq((await callRoute(noServiceRoutes[2])).body?.ok, true, 'status answers without a settings service');

// --- the bundle patch frees the three preset ids ---------------------------
// lib/preset-derive.js registers `cordis`, `ptc` and `standard` under the SAME ids
// the shipped rows use, so those rows must be disabled before it runs. That
// disable lives in this package's own bundle patch, not in the profile: a bundle
// patch is applied in `dsh.profile.bundles` order and this package sits after
// `@deepseek-ai/dsh-web-app`. A fresh profile used to fail to activate at all
// (Duplicate agent preset) with the fix written only inside the error text.
const packageDir = dirname(fileURLToPath(import.meta.url));
const bundlePatchPath = join(packageDir, 'cordis.patch.yml');
ok(existsSync(bundlePatchPath), 'the package ships a bundle patch at cordis.patch.yml');
const YAML = (await import('js-yaml')).default;
const bundlePatch = YAML.load(readFileSync(bundlePatchPath, 'utf8'));
ok(Array.isArray(bundlePatch), 'the bundle patch parses as a top-level entry list');

// Every id this module derives must have its shipped row disabled here, or the
// registration throws. Read from PRESETS so a new preset cannot be added without
// its stub: an id in that list with no row here is exactly the failure this whole
// change exists to prevent.
const { PRESETS } = await import('./lib/preset-derive.js');
for (const id of PRESETS) {
	const row = bundlePatch.find((entry) => entry?.id === 'preset-' + id);
	ok(row !== undefined, 'the bundle patch disables the shipped preset-' + id + ' row');
	eq(row?.disabled, true, 'preset-' + id + ' is disabled: true');
}
// `minimal` ships but is not derived, so its row must stay exactly as it ships —
// disabling it would remove a preset from the roster for no reason.
ok(!bundlePatch.some((entry) => entry?.id === 'preset-minimal'),
	'preset-minimal is left alone: it is not derived, so its shipped row stays');

// The mount row itself must survive: the presets being freed does not replace
// the one insert that puts this plugin in the tree.
const mount = bundlePatch.find((entry) => Array.isArray(entry?.insert));
ok(mount !== undefined, 'the bundle patch still inserts the plugin itself');
eq(mount?.insert?.[0]?.id, 'cursor-modes', 'the inserted row keeps its id');
eq(mount?.insert?.[0]?.name, 'dsh-cursor-modes', 'and names this package');

// --- summary -----------------------------------------------------------------
if (realProfile === undefined) delete process.env.USERPROFILE;
else process.env.USERPROFILE = realProfile;
if (realDshHome === undefined) delete process.env.DSH_HOME;
else process.env.DSH_HOME = realDshHome;
rmSync(fakeHome, { recursive: true, force: true });

for (const failure of failures) console.error('FAIL: ' + failure);
console.log('self-check-runtime: ' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length > 0) process.exit(1);
