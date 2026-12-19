#!/usr/bin/env node
// self-check-minimal.mjs — dedicated self-check suite for:
//   1. `minimal` preset zero-intrusion (system prompts, mode marker, memory,
//      hooks, frontend UI guards, hard priority over newSessionEnabled & explicit true)
//   2. Dynamic Plan-mode exemption wording (all 4 combinations of hasUiBlock x hasAiBrowser)
//   3. Per-session enablement, legacy default ON, new-session freeze on first step,
//      and loopback enablement HTTP routes
//
// Usage: node self-check-minimal.mjs

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	ENABLEMENT_DEFAULT_PATH,
	ENABLEMENT_SESSION_PATH,
	ENABLEMENT_STATUS_PATH,
	createEnablementController,
	isFreshSession,
	isMinimalAgent,
	isMinimalPreset,
	isPluginActiveForAgent,
	isSessionEnabled,
	makeEnablementRoutes,
	normalizeEnablement,
	validateEnablement
} from './lib/enablement.js';
import { buildExemptionSentence, buildModeRules, MODE_RULES, UI_BLOCK_SENTENCE, UI_BLOCK_SENTENCE_WITHOUT_TOOL } from './lib/prompts.js';
import { wireWorkstyle } from './lib/workstyle.js';
import { wirePlan } from './lib/plan.js';
import { wireMemoryTools } from './lib/memory-tools.js';
import { createState } from './lib/state.js';

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const failures = [];
function ok(cond, label, detail) {
	if (cond) passed += 1;
	else failures.push(label + (detail === undefined ? '' : ' (' + detail + ')'));
}
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	ok(a === b, label, 'got ' + a + ', want ' + b);
}

// ---------------------------------------------------------------------------
// 1. Minimal preset detection & hard isolation priority
// ---------------------------------------------------------------------------
eq(isMinimalPreset('minimal'), true, 'minimal preset detected');
eq(isMinimalPreset(' MINIMAL '), true, 'case/whitespace insensitive minimal detection');
eq(isMinimalPreset('standard'), false, 'standard is not minimal');
eq(isMinimalPreset('ptc'), false, 'ptc is not minimal');
eq(isMinimalPreset('cordis'), false, 'cordis is not minimal');
eq(isMinimalPreset(undefined), false, 'undefined preset is not minimal');

const makeAgent = (id, preset, events = []) => ({
	ctx: {
		tools: {
			registered: [],
			register(def) {
				this.registered.push(def.name);
				return () => {
					this.registered = this.registered.filter((n) => n !== def.name);
				};
			}
		}
	},
	session: {
		id,
		header: { id, agentPreset: preset, cwd: here },
		snapshotEvents: () => events
	}
});

const fakeHost = {
	sections: [],
	tools: new Map(),
	handlers: new Map(),
	get: () => undefined,
	systemPrompt: {
		section(def) {
			fakeHost.sections.push(def);
			return () => {};
		}
	},
	on(name, fn) {
		if (!fakeHost.handlers.has(name)) fakeHost.handlers.set(name, []);
		fakeHost.handlers.get(name).push(fn);
		return () => {};
	}
};
fakeHost.tools.register = (def) => {
	fakeHost.tools.set(def.name, def);
	return () => fakeHost.tools.delete(def.name);
};
fakeHost.tools.get = (name) => fakeHost.tools.get(name);

const minimalAgent = makeAgent('session-min-1', 'minimal');
const standardAgent = makeAgent('session-std-1', 'standard');
const legacyAgent = makeAgent('session-leg-1', 'standard', [{ type: 'assistant/message' }]);
const freshAgentOn = makeAgent('session-new-on', 'ptc', []);
const freshAgentOff = makeAgent('session-new-off', 'ptc', []);

const alwaysOnState = { newSessionEnabled: true, sessions: { 'session-min-1': true, 'session-std-1': false } };
eq(isMinimalAgent(fakeHost, minimalAgent), true, 'minimal agent detected from session header');
eq(isPluginActiveForAgent(fakeHost, alwaysOnState, minimalAgent), false, 'minimal overrides newSessionEnabled=true AND explicit sessions[id]=true');
eq(isPluginActiveForAgent(fakeHost, alwaysOnState, standardAgent), false, 'explicit false disables non-minimal session');
eq(isPluginActiveForAgent(fakeHost, alwaysOnState, legacyAgent), true, 'legacy session without explicit entry defaults to enabled');

// Verify DSH 0.3.0 `agent-preset/selected` event payload shape (`data.agentPreset`).
eq(
	isMinimalAgent(fakeHost, {
		ctx: {},
		session: {
			id: 's-ev-min',
			header: { id: 's-ev-min' },
			snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'minimal' } }]
		}
	}),
	true,
	'agent-preset/selected event with data.agentPreset=minimal detected'
);
const hostWithComposed = {
	get: (name) => (name === 'agentPresets' ? { composedPreset: () => 'minimal' } : undefined)
};
eq(isMinimalAgent(hostWithComposed, { ctx: {}, session: { id: 's-x', header: { id: 's-x' } } }), true, 'composedPreset minimal detected');

// ---------------------------------------------------------------------------
// 2. Backend sections & memory tool mounting respect isActive
// ---------------------------------------------------------------------------
const ctrl = createEnablementController({ initial: { newSessionEnabled: true, sessions: { 'session-std-1': false } } });
const isActive = (agent) => ctrl.isActive(fakeHost, agent);

wireWorkstyle(fakeHost, isActive);
const workstyleSec = fakeHost.sections.find((s) => s.name === 'cursorModes:workstyle');
eq(typeof workstyleSec.text, 'function', 'workstyle section uses dynamic predicate');
eq(workstyleSec.text({ agent: minimalAgent }), '', 'minimal receives empty workstyle prompt');
eq(workstyleSec.text({ agent: standardAgent }), '', 'disabled session receives empty workstyle prompt');
ok(workstyleSec.text({ agent: legacyAgent }).includes('<workstyle>'), 'active session receives workstyle prompt');

wirePlan(fakeHost, createState(), isActive);
const policySec = fakeHost.sections.find((s) => s.name === 'cursorPlan:policy');
eq(policySec.text({ agent: minimalAgent }), '', 'minimal receives empty MODE_RULES');
eq(policySec.text({ agent: standardAgent }), '', 'disabled session receives empty MODE_RULES');

// 4-combination dynamic exemption via wirePlan
const testPlanCombo = (hasUiBlock, hasAiBrowser, label) => {
	const h = {
		sections: [],
		tools: {
			get(name) {
				if (name === 'create_ui_block') return hasUiBlock ? {} : undefined;
				if (name === 'browser_open') return hasAiBrowser ? {} : undefined;
				return undefined;
			},
			register() { return () => {}; }
		},
		systemPrompt: { section(def) { h.sections.push(def); return () => {}; } }
	};
	wirePlan(h, createState(), () => true);
	const txt = h.sections[0].text({ agent: legacyAgent });
	eq(txt, buildModeRules({ hasUiBlock, hasAiBrowser }), 'wirePlan matches buildModeRules for ' + label);
	eq(txt.includes('create_ui_block'), hasUiBlock, label + ': create_ui_block presence');
	eq(txt.includes('list_pages'), hasUiBlock, label + ': list_pages presence');
	eq(txt.includes('capture_page'), hasUiBlock, label + ': capture_page presence');
	eq(txt.includes('ui-blocks'), hasUiBlock, label + ': ui-blocks path presence');
	eq(txt.includes('ui-captures'), hasUiBlock, label + ': ui-captures path presence');
	eq(txt.includes('对内置浏览器的部分操作'), hasAiBrowser, label + ': built-in browser line presence');
	if (!hasUiBlock) {
		ok(txt.includes('- `edit` —— 对计划文档进行有针对性的修改。'), label + ': clean edit line');
		ok(txt.includes('- `write` —— 替换计划文档。'), label + ': clean write line');
	}
};
testPlanCombo(true, true, '(true, true)');
testPlanCombo(false, true, '(false, true)');
testPlanCombo(true, false, '(true, false)');
testPlanCombo(false, false, '(false, false)');
eq(buildModeRules({ hasUiBlock: true, hasAiBrowser: true }), MODE_RULES, 'both true is byte-identical to MODE_RULES');
eq(buildExemptionSentence({ hasUiBlock: true, hasAiBrowser: true }), UI_BLOCK_SENTENCE, 'full exemption exact match');
eq(buildExemptionSentence({ hasUiBlock: false, hasAiBrowser: true }), UI_BLOCK_SENTENCE_WITHOUT_TOOL, 'tool-free exemption exact match');

// Memory tools skip minimal & disabled sessions, and reconcile unmounts on toggle off
const memDisposer = wireMemoryTools(fakeHost, () => null, isActive);
memDisposer.retryAttach(minimalAgent);
memDisposer.retryAttach(standardAgent);
memDisposer.retryAttach(legacyAgent);
eq(minimalAgent.ctx.tools.registered, [], 'minimal never mounts add_memory/edit_memory');
eq(standardAgent.ctx.tools.registered, [], 'disabled session never mounts add_memory/edit_memory');
eq(legacyAgent.ctx.tools.registered.sort(), ['add_memory', 'edit_memory'], 'active session mounts add_memory/edit_memory');
await ctrl.setSession('session-leg-1', false);
memDisposer.reconcile([minimalAgent, standardAgent, legacyAgent]);
eq(legacyAgent.ctx.tools.registered, [], 'reconcile unmounts memory tools when disabled');
await ctrl.setSession('session-leg-1', true);
memDisposer.reconcile([minimalAgent, standardAgent, legacyAgent]);
eq(legacyAgent.ctx.tools.registered.sort(), ['add_memory', 'edit_memory'], 'reconcile re-mounts memory tools when re-enabled');
memDisposer();

// ---------------------------------------------------------------------------
// 3. New-session freeze & legacy default ON
// ---------------------------------------------------------------------------
const fc = createEnablementController({ initial: { newSessionEnabled: true, sessions: {} } });
eq(isFreshSession(freshAgentOn.session), true, 'empty event list is fresh');
eq(isFreshSession(legacyAgent.session), false, 'session with assistant/message is not fresh');
eq(fc.freezeIfFresh(fakeHost, freshAgentOn), true, 'fresh session freezes true when default is ON');
await fc.setDefault(false);
eq(fc.isActive(fakeHost, freshAgentOn), true, 'flipping default OFF does not affect already-frozen ON session');
eq(fc.freezeIfFresh(fakeHost, freshAgentOff), false, 'new fresh session freezes false when default is OFF');
await fc.setDefault(true);
eq(fc.isActive(fakeHost, freshAgentOff), false, 'flipping default ON does not affect already-frozen OFF session');
eq(fc.freezeIfFresh(fakeHost, minimalAgent), false, 'minimal never freezes as enabled even with default ON');
eq(Object.hasOwn(fc.get().sessions, 'session-min-1'), false, 'minimal is not recorded into sessions map');
eq(isSessionEnabled(fc.get(), 'session-never-seen-legacy'), true, 'legacy session absent from map defaults to enabled');

// Config validation
eq(validateEnablement({ newSessionEnabled: false, sessions: { a: true } }).ok, true, 'valid enablement accepted');
eq(validateEnablement({ extra: true }).ok, false, 'unknown key rejected');
eq(validateEnablement({ newSessionEnabled: 'yes' }).ok, false, 'non-boolean default rejected');
eq(validateEnablement({ sessions: { a: 'yes' } }).ok, false, 'non-boolean session value rejected');
eq(normalizeEnablement(undefined), { newSessionEnabled: true, sessions: {} }, 'undefined normalizes to default ON');

// ---------------------------------------------------------------------------
// 4. Loopback enablement HTTP routes
// ---------------------------------------------------------------------------
const CHILD_ID = 'session-child-1';
const ARCHIVED_ID = 'session-arch-1';
const MIN_ID = 'session-min-route';
const STD_ID = 'session-std-route';
const headers = {
	[MIN_ID]: { id: MIN_ID, cwd: here, agentPreset: 'minimal', createdAt: 300 },
	[STD_ID]: { id: STD_ID, cwd: here, agentPreset: 'standard', createdAt: 200 },
	[CHILD_ID]: { id: CHILD_ID, cwd: here, origin: 'subagent', parentSession: STD_ID, createdAt: 400 },
	[ARCHIVED_ID]: { id: ARCHIVED_ID, cwd: here, agentPreset: 'standard', createdAt: 100 }
};
const routeRegistry = {
	archivedSessionIds: [ARCHIVED_ID],
	list: () => [{ id: 'ws', title: 'W', sessionIds: [MIN_ID, STD_ID, CHILD_ID, ARCHIVED_ID] }],
	readSessionHeader: async (id) => headers[id]
};
const routeCtrl = createEnablementController({ initial: { newSessionEnabled: true, sessions: {} } });
const routes = makeEnablementRoutes(routeCtrl, () => routeRegistry, () => fakeHost, async (id) => 'T:' + id);
eq(routes.map((r) => r.path), [ENABLEMENT_STATUS_PATH, ENABLEMENT_DEFAULT_PATH, ENABLEMENT_SESSION_PATH], 'enablement routes registered');

const callRoute = async (route, { method = 'GET', url, body, remoteAddress = '127.0.0.1' } = {}) => {
	const req = {
		method,
		url: url ?? route.path,
		headers: { host: '127.0.0.1:4000' },
		socket: { remoteAddress },
		async *[Symbol.asyncIterator]() {
			if (body !== undefined) yield Buffer.from(JSON.stringify(body));
		}
	};
	let status = 0;
	let parsed = null;
	await route.handler(req, {
		writeHead(s) { status = s; },
		end(t) { parsed = JSON.parse(t); }
	});
	return { status, body: parsed };
};

const denied = await callRoute(routes[0], { remoteAddress: '10.0.0.9' });
eq(denied.status, 403, 'non-loopback refused');
const lite = await callRoute(routes[0], { url: ENABLEMENT_STATUS_PATH + '?lite=1' });
eq(lite.status, 200, 'lite status route returns 200');
eq(lite.body.value.newSessionEnabled, true, 'lite status carries newSessionEnabled');
eq(Object.hasOwn(lite.body.value, 'sessions'), false, 'lite status skips session enumeration');
const st = await callRoute(routes[0]);
eq(st.status, 200, 'status route returns 200');
eq(st.body.value.sessions.map((s) => s.sessionId), [MIN_ID, STD_ID], 'archived and subagent sessions excluded');
eq(st.body.value.sessions[0].isMinimal, true, 'minimal row flagged');
eq(st.body.value.sessions[0].enabled, false, 'minimal row forced disabled');
eq(st.body.value.sessions[1].enabled, true, 'legacy standard row defaults enabled');
eq(st.body.value.sessions[1].explicit, false, 'legacy row marked not explicit');

const setDef = await callRoute(routes[1], { method: 'POST', body: { enabled: false } });
eq(setDef.status, 200, 'set-default 200');
eq(setDef.body.value.newSessionEnabled, false, 'newSessionEnabled updated to false');
eq(Object.hasOwn(setDef.body.value, 'sessions'), false, 'set-default returns lightweight payload without re-scanning sessions');

const setSes = await callRoute(routes[2], { method: 'POST', body: { sessionId: STD_ID, enabled: false } });
eq(setSes.status, 200, 'set-session 200');
eq(setSes.body.value.map[STD_ID], false, 'session explicitly set false');
eq(Object.hasOwn(setSes.body.value, 'sessions'), false, 'set-session returns lightweight payload without re-scanning sessions');
const stAfter = await callRoute(routes[0]);
eq(stAfter.body.value.sessions[1].enabled, false, 'listed row reflects disabled after refresh');
eq(stAfter.body.value.sessions[1].explicit, true, 'listed row now marked explicit after refresh');

// ---------------------------------------------------------------------------
// 5. Frontend UI guards (zero ModeSwitch / PlanCard / SwitchNoticeLine for minimal)
// ---------------------------------------------------------------------------
const loaded = {};
globalThis.window = { __ModuleLoader__: { load: (spec) => { loaded.spec = spec; } } };
new Function('window', 'document', readFileSync(resolve(here, 'lib', 'client.js'), 'utf8'))(globalThis.window, undefined);
const reactStub = {
	createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
	Fragment: {},
	useState: (v) => [v, () => {}],
	useRef: (v) => ({ current: v }),
	useEffect: () => {},
	memo: (c) => c
};
const client = loaded.spec.factory((name) => {
	if (name === 'react') return reactStub;
	if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null, Menu: () => null, IconChevronDownOutlineRegular: () => null };
	throw new Error('unexpected import ' + name);
});
const eh = client.enablementHelpers;
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'minimal', sessionId: 'blank-min', isBlank: true, plan: undefined, mode: undefined,
	enablement: { loaded: true, newSessionEnabled: true, map: {} }, hasSessionsService: true
}), false, 'frontend ModeSwitch hidden for minimal blank session even when newSessionEnabled=true');
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'minimal', sessionId: 'started-min', isBlank: false, plan: null, mode: null,
	enablement: { loaded: true, newSessionEnabled: true, map: { 'started-min': true } }, hasSessionsService: true
}), false, 'frontend ModeSwitch hidden for minimal started session even if map says true');
eq(eh.shouldHideUiForSession({
	agentPreset: 'minimal', sessionId: 's-1', enablement: { loaded: true, newSessionEnabled: true, map: {} }
}), true, 'frontend chat nodes/cards hidden for minimal');
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'standard', sessionId: 'blank-std', isBlank: true, plan: undefined, mode: undefined,
	enablement: { loaded: true, newSessionEnabled: true, map: {} }, hasSessionsService: true
}), true, 'frontend ModeSwitch SHOWN on blank non-minimal session when newSessionEnabled=true');
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'standard', sessionId: 'blank-std', isBlank: true, plan: undefined, mode: undefined,
	enablement: { loaded: true, newSessionEnabled: false, map: {} }, hasSessionsService: true
}), false, 'frontend ModeSwitch HIDDEN on blank non-minimal session when newSessionEnabled=false');
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'standard', sessionId: 'legacy-std', isBlank: false, plan: null, mode: null,
	enablement: { loaded: true, newSessionEnabled: false, map: {} }, hasSessionsService: true
}), true, 'frontend ModeSwitch SHOWN on legacy session even when newSessionEnabled=false');
eq(eh.shouldShowModeSwitch({
	subagent: false, agentPreset: 'standard', sessionId: 'off-std', isBlank: false, plan: null, mode: null,
	enablement: { loaded: true, newSessionEnabled: true, map: { 'off-std': false } }, hasSessionsService: true
}), false, 'frontend ModeSwitch HIDDEN when session explicitly disabled');

if (failures.length > 0) {
	console.error('self-check-minimal: ' + passed + ' passed, ' + failures.length + ' failed');
	for (const f of failures) console.error('  FAIL: ' + f);
	process.exit(1);
}
console.log('self-check-minimal: ' + passed + ' passed, 0 failed');
