#!/usr/bin/env node
// self-check-settings-ui.mjs — the delegation-gate card's UI, asserted by rendering
// the real lib/client.js with a fake React (the same trick self-check-bridge uses),
// plus the en/zh mirror the card's copy lives in.
//
// Why render instead of calling a helper: the things this file exists to pin are
// facts about the tree the user sees — two separate branches, which fields each
// branch carries, where the JEV connection lives, that the key box is always empty
// and masked — not about a value some function returns. The address rule and the
// request a blur sends are the exceptions: both are behaviour, so they are driven.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

let passed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) passed++;
	else failures.push(label);
}
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a === b) passed++;
	else failures.push(label + ' — got ' + a + ', want ' + b);
}

// ===========================================================================
// Load the client bundle the way the page does.
// ===========================================================================
const loaded = {};
const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => { warnings.push(args.join(' ')); };
globalThis.window = { __ModuleLoader__: { load: (spec) => { loaded.spec = spec; } } };
new Function('window', 'document', readFileSync(resolve(here, 'lib', 'client.js'), 'utf8'))(globalThis.window, undefined);
if (loaded.spec === undefined) {
	console.error('FAILED: lib/client.js never called window.__ModuleLoader__.load');
	process.exit(1);
}

/**
 * The card's state, injected through the fake hooks: the real component runs, the
 * real render happens, only the round trip to the host is replaced. Leaving
 * advanced undefined means "let the component's own default stand" — which is how
 * the collapsed disclosure is observed rather than asserted from a literal.
 */
const screen = { view: undefined, draft: undefined, error: undefined, busy: undefined, advanced: undefined, keyReveal: undefined };
let hookIndex = 0;
const react = {
	createElement: (type, props, ...children) => ({
		type,
		props: props ?? {},
		children: children.flat().filter((child) => child !== null && child !== undefined && child !== false && child !== true)
	}),
	Fragment: { fragment: true },
	// Six slots, in the component's own order: view, draft, error, busy,
	// advancedOpen, keyReveal.
	useState: (value) => {
		const slot = hookIndex++;
		const injected = [screen.view, screen.draft, screen.error, screen.busy, screen.advanced, screen.keyReveal][slot];
		return [injected === undefined ? value : injected, () => {}];
	},
	useRef: (value) => ({ current: value }),
	useEffect: () => {},
	memo: (component) => component
};
const primitives = { MarkdownText: () => null, Menu: () => null, IconChevronDownOutlineRegular: () => null };
const client = loaded.spec.factory((name) => {
	if (name === 'react') return react;
	if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
	throw new Error('the client asked for an unexpected module: ' + name);
});

let dicts = null;
const seats = [];
client.apply({
	effect: (body) => { body(); return () => {}; },
	locale: {
		register: (namespace, dictionaries) => { dicts = dictionaries; return () => {}; },
		bind: () => (key) => key
	},
	uiConversation: { events: { register: () => () => {} } },
	slots: {
		inject: (name, callback) => callback(),
		register: (options, component) => { seats.push({ options, component }); return () => {}; }
	}
});

const tab = seats.find((seat) => seat.options.name === 'settings.section' && seat.options.id === 'cursor-modes');
if (tab === undefined) {
	console.error('FAILED: the client never registered the unified cursor-modes settings.section');
	process.exit(1);
}
if (seats.some((seat) => seat.options.name === 'settings.plugins.tab')) {
	console.error('FAILED: settings.plugins.tab must be removed');
	process.exit(1);
}
const t = (key) => dicts.zh[key] ?? key;
const te = (key) => dicts.en[key] ?? key;
/** Backtick, without writing one into this file. */
const BT = String.fromCharCode(96);
const helpers = client.gateCardHelpers;
if (helpers === undefined) {
	console.error('FAILED: lib/client.js exports no gateCardHelpers');
	process.exit(1);
}

// ===========================================================================
// Tree helpers.
// ===========================================================================
function nodes(node, out = []) {
	if (node === null || node === undefined || typeof node !== 'object') return out;
	out.push(node);
	for (const child of node.children ?? []) nodes(child, out);
	return out;
}
const all = (tree, predicate) => nodes(tree).filter(predicate);
function texts(node, out = []) {
	if (typeof node === 'string') { out.push(node); return out; }
	if (node === null || node === undefined || typeof node !== 'object') return out;
	for (const child of node.children ?? []) texts(child, out);
	return out;
}
function textOf(node) {
	return texts(node).join('');
}
const hasClass = (node, name) => String(node?.props?.className ?? '').trim().split(/\s+/).includes(name);
const buttons = (tree) => all(tree, (node) => node.type === 'button');
const inputs = (tree) => all(tree, (node) => node.type === 'input');
/** Every row of the card, in document order. */
const rows = (tree) => all(tree, (node) => hasClass(node, 'Cp8sVz_row'));
/** The row whose text starts with a label — map-key-free, so a rename shows up here. */
const rowByLabel = (tree, label) => rows(tree).find((row) => textOf(row).startsWith(label));
/** Every quiet line under a row label. */
const hintsIn = (node) => all(node, (child) => hasClass(child, 'Cp8sVz_hint'));
/** The advanced disclosure's own body, whichever branch shaped it. */
const advancedBox = (tree) => all(tree, (node) => hasClass(node, 'Cp8sVz_fields') || hasClass(node, 'Cp8sVz_grid'))[0];
const advancedInputs = (tree) => {
	const box = advancedBox(tree);
	return box === undefined ? [] : all(box, (node) => node.type === 'input');
};
/** The connection group's caption, above its three rows. */
const connectionHead = (tree) => all(tree, (node) => hasClass(node, 'Cp8sVz_groupHead'))[0];
/** Document order of the inputs and the segmented control. */
function order(tree) {
	const out = [];
	const walk = (node) => {
		if (typeof node === 'string') { out.push(node); return; }
		if (node === null || node === undefined || typeof node !== 'object') return;
		if (node.type === 'select') out.push('<select>');
		if (node.type === 'input') out.push('<input>');
		if (node.props?.role === 'group') out.push('<seg>');
		for (const child of node.children ?? []) walk(child);
	};
	walk(tree);
	return out;
}
/** Input labels, in document order: what this branch actually lets you edit. */
const inputLabels = (tree) => inputs(tree).map((node) => node.props['aria-label']);

// ===========================================================================
// The two branches' host state.
// ===========================================================================
const GATEWAY = 'http://127.0.0.1:7899/api/v1';
const JEV_VALUES = {
	enabled: true,
	backend: 'jev',
	model: '',
	baseUrl: GATEWAY,
	timeoutMs: 10000,
	allowConfidence: 0.8,
	workReject: 0.5,
	apiKeyRef: 'OPENROUTER_API_KEY'
};
/** The host answer: the effective values, and one boolean about the key. */
function viewWith({ apiKeyConfigured = false } = {}) {
	return { values: { ...JEV_VALUES }, apiKeyConfigured, status: null };
}
/** The follow-the-session branch: the shipped default, and the design's own state. */
const FOLLOW = { backend: 'llm', model: '' };
/** The draft the boxes render; the key is always seeded empty by the card. */
const draftWith = (patch = {}) => ({ ...JEV_VALUES, apiKey: '', ...patch });

/** One render; the whole screen state lives in screen, so each block states only what it changes. */
function render(patch = {}) {
	Object.assign(screen, { view: viewWith(), draft: draftWith(FOLLOW), error: null, busy: false, advanced: undefined, keyReveal: false }, patch);
	hookIndex = 0;
	return helpers.CursorPlanSettingsCard({ t });
}

/** A recorded bridge call, so "this blur wrote nothing" is a fact about the wire. */
const posts = [];
globalThis.fetch = async (url, init) => {
	posts.push({ url, body: init?.body === undefined ? null : JSON.parse(init.body) });
	return {
		json: async () => ({ ok: true, value: { ...JEV_VALUES }, apiKeyConfigured: true, credential: null })
	};
};
const settle = () => new Promise((done) => setTimeout(done, 5));
/** The key box: the only password input the card can render. */
const keyBox = (tree) => inputs(tree).find((node) => node.props.type === 'password');

// ===========================================================================
// 1. The first row: title, the sentence with its inline code, one switch.
// ===========================================================================
{
	const tree = render({ view: viewWith(), draft: draftWith(FOLLOW) });
	const switches = all(tree, (node) => node.props?.role === 'switch');
	eq(switches.length, 1, 'the card carries exactly one switch');
	eq(switches[0].props['aria-label'], '委派门禁', 'and that switch is labelled 委派门禁');
	eq(switches[0].props['aria-checked'], true, 'on, because the stored gate is enabled');
	eq(texts(switches[0]).length, 0, 'the design draws the switch bare: its state is the knob, not a word');
	eq(all(switches[0], (node) => hasClass(node, 'Cp8sVz_knob')).length, 1, 'the knob is its own element, so the track can animate it');
	ok(texts(tree).includes('委派门禁'), 'the card title reads 委派门禁');
	eq(dicts.zh['settings.title'], '委派门禁', 'the Chinese card title is 委派门禁');
	eq(dicts.en['settings.title'], 'Delegation gate', 'the English card title says the same thing');
	const codes = all(tree, (node) => node.type === 'code');
	eq(codes.map(textOf), ['subagent', 'send_message'], 'the two gated tools are inline code, in sentence order');
	ok(textOf(tree).includes('都会先交给判官判定'), 'the description states delegations are judged without claiming to ask the user');
	ok(!textOf(tree).includes('判官拿不准再问你'), 'the outdated ask-user clause is gone');
	ok(textOf(tree).includes('改动即时生效'), 'including the applies-immediately clause');
	const head = rowByLabel(tree, '委派门禁');
	ok(head !== undefined, 'the header is one row of the card');
	ok(nodes(head).includes(switches[0]), 'and the switch sits inside that row');
	ok(hasClass(head, 'Cp8sVz_rowTop'), 'aligned to the top of it, so the 3-line sentence does not push it to the middle');
	// The card is one sheet with one silhouette: no nested floating cards.
	const sheet = all(tree, (node) => hasClass(node, 'Cp8sVz_card'));
	eq(sheet.length, 1, 'the whole card is one sheet');
	eq(hasClass(tree, 'Cp8sVz_card'), true, 'and the section itself is it');
	eq(texts(tree).filter((line) => line === '委派门禁').length, 1, 'the title appears once: the row is not repeated as a heading');
}

// ===========================================================================
// 2. 判官来源 (JEV) row is removed; card is always LLM mode with flat timing row.
// ===========================================================================
{
	const tree = render({ draft: draftWith(FOLLOW) });
	const groups = all(tree, (node) => node.props?.role === 'group');
	eq(groups.length, 1, 'only the 超时后行为 segmented toggle exists');
	eq(groups[0].props['aria-label'], '超时后行为', 'labelled 超时后行为');
	ok(!textOf(tree).includes('判官来源'), 'no 判官来源 label');
	ok(!textOf(tree).includes('JEV 专用判官'), 'no JEV option');
	ok(!textOf(tree).includes('高级设置'), 'no collapsible 高级设置 row');
	ok(!textOf(tree).includes('连接'), 'no JEV connection caption');
	ok(!textOf(tree).includes('模型 ID'), 'no JEV model id row');
	ok(!textOf(tree).includes('API 地址'), 'no JEV endpoint row');
	ok(!textOf(tree).includes('密钥'), 'no JEV key row');
	// Even if a legacy config still carries backend: 'jev', the card hides JEV rows.
	const legacy = render({ draft: draftWith({ backend: 'jev' }) });
	ok(!textOf(legacy).includes('判官来源'), 'legacy jev config still hides 判官来源');
	ok(!textOf(legacy).includes('模型 ID'), 'legacy jev config still hides JEV connection');
	eq(inputLabels(legacy), ['判官超时（毫秒）'], 'legacy jev config shows timeout directly');
}

// ===========================================================================
// 3. 判官模型: interactive Menu dropdown with 跟随当前会话模型 at top.
// ===========================================================================
{
	const tree = render({ draft: draftWith(FOLLOW) });
	ok(textOf(tree).includes('判官模型'), 'the card states its judge model');
	const modelRow = rowByLabel(tree, '判官模型');
	ok(modelRow !== undefined, 'in a row of its own');
	const menuNode = all(modelRow, (node) => node.type === primitives.Menu)[0];
	ok(menuNode !== undefined, 'uses the official primitives.Menu dropdown');
	eq(menuNode.props.items[0], { id: '', label: '跟随当前会话模型' }, 'top item is 跟随当前会话模型');
	eq(menuNode.props.selectedId, '', 'empty stored model selects the follow item');
	eq(menuNode.props.anchor.type, 'button', 'trigger is a clickable button');
	ok(hasClass(menuNode.props.anchor, 'Cp8sVz_selectBtn'), 'uses interactive button style');
	ok(!hasClass(menuNode.props.anchor, 'Cp8sVz_selectFixed'), 'no longer marked as fixed/non-interactive');
	posts.length = 0;
	menuNode.props.onSelect('server-relay::wbcn/deepseek-v4.1-flash');
	await settle();
	eq(posts.length, 1, 'picking a model commits once');
	eq(posts[0].url, '/api/dsh-cursor-modes/settings/mutate', 'through the settings bridge');
	eq(posts[0].body, { patch: { backend: 'llm', model: 'server-relay::wbcn/deepseek-v4.1-flash' } }, 'saves llm backend and selected provider::model');
	eq(inputLabels(tree), ['判官超时（毫秒）'], 'timeout input is visible directly without expanding');
}

// ===========================================================================
// 4. Flat 超时设置 + 超时后行为 row validation & persistence.
// ===========================================================================
{
	const numbers = render({ draft: draftWith({ backend: 'llm', timeoutMs: '' }), view: viewWith() });
	posts.length = 0;
	inputs(numbers)[0].props.onBlur();
	await settle();
	eq(posts.length, 0, 'an empty number box is not turned into zero');
	eq(dicts.zh['settings.numberInvalid'], '这里要填数字', 'the refusal is written, not silent');
	const toggleButtons = buttons(all(numbers, (node) => node.props?.role === 'group')[0]);
	eq(toggleButtons.map(textOf), ['拦截', '放行'], 'timeout action options are 拦截 / 放行');
	eq(toggleButtons.map((b) => b.props['aria-pressed']), [true, false], 'default timeout action is 拦截 (deny)');
	posts.length = 0;
	toggleButtons[1].props.onClick();
	await settle();
	eq(posts.length, 1, 'clicking 放行 commits once');
	eq(posts[0].body, { patch: { onTimeout: 'allow' } }, 'commits onTimeout=allow');
	const allowed = render({ draft: draftWith({ backend: 'llm', onTimeout: 'allow' }), view: viewWith() });
	eq(buttons(all(allowed, (node) => node.props?.role === 'group')[0]).map((b) => b.props['aria-pressed']), [false, true], 'allow state presses 放行');
	const failed = render({ draft: draftWith(FOLLOW), error: 'gate timeoutMs must be a positive integer' });
	const alert = all(failed, (node) => node.props?.role === 'alert')[0];
	ok(alert !== undefined, 'a refused write is shown, not swallowed');
	eq(textOf(alert), 'gate timeoutMs must be a positive integer', 'with the host message verbatim');
}

// ===========================================================================
// 5. Deleted legacy elements stay deleted.
// ===========================================================================
{
	const a = render({ draft: draftWith(FOLLOW) });
	const words = textOf(a);
	ok(!words.includes('另选会单独计费'), 'no billing note');
	ok(!words.includes('最近判定'), 'no last-judgement row');
	ok(!words.includes('凭据引用'), 'no credential-reference row');
	ok(!words.includes('已配置'), 'no credential badge');
	ok(!words.includes('判官来源'), 'no 判官来源 row');
	ok(!words.includes('高级设置'), 'no collapsible 高级设置 row');
	for (const key of ['settings.billingNote', 'settings.lastVerdict', 'settings.noVerdict', 'settings.allow', 'settings.deny', 'settings.credential', 'settings.configured', 'settings.unconfigured', 'settings.apiKeyRef', 'settings.credentialHintJev', 'settings.credentialHintLlm', 'settings.credentialMissing', 'settings.credentialMissingHint', 'settings.sourceFollowHint', 'settings.sourceJevHint', 'settings.modelCustom', 'settings.modelCustomLabel', 'settings.modelCustomHint', 'settings.modelCustomPlaceholder', 'settings.modelJevDefault', 'settings.modelSessionModel', 'settings.sourceField', 'settings.saved', 'settings.unsaved', 'settings.saving']) {
		ok(!(key in dicts.zh), 'the dictionary no longer carries ' + key);
		ok(!(key in dicts.en), 'nor its English copy: ' + key);
	}
	eq(all(a, (node) => hasClass(node, 'Cp8sVz_badge')).length, 0, 'no badge element survives');
	eq(all(a, (node) => hasClass(node, 'Cp8sVz_meta')).length, 0, 'no meta line survives');
}

// ===========================================================================
// 6. Flat timing row layout check (no disclosure).
// ===========================================================================
{
	const tree = render({ draft: draftWith(FOLLOW) });
	const timing = all(tree, (node) => hasClass(node, 'Cp8sVz_timingRow'));
	eq(timing.length, 1, 'renders one flat timing row');
	eq(buttons(timing[0]).filter((node) => node.props?.['aria-expanded'] !== undefined).length, 0, 'no disclosure button in timing row');
	ok(textOf(timing[0]).includes('超时设置') && textOf(timing[0]).includes('ms'), 'timeout label and ms unit share the row');
	ok(textOf(timing[0]).includes('超时后行为') && textOf(timing[0]).includes('拦截') && textOf(timing[0]).includes('放行'), 'onTimeout segmented toggle shares the same row');
}

// ===========================================================================
// 7. Busy state locks switch, model picker, timeout input, and onTimeout toggle.
// ===========================================================================
{
	const busy = render({ draft: draftWith(FOLLOW), busy: true });
	eq(inputs(busy).filter((node) => node.props.disabled === true).length, 1, 'timeout input is disabled while busy');
	eq(all(busy, (node) => node.props?.role === 'switch')[0].props.disabled, true, 'switch is disabled while busy');
	const modelRow = rowByLabel(busy, '判官模型');
	eq(all(modelRow, (node) => node.type === primitives.Menu)[0].props.anchor.props.disabled, true, 'model dropdown is disabled while busy');
	eq(buttons(all(busy, (node) => node.props?.role === 'group')[0]).every((b) => b.props.disabled === true), true, 'onTimeout toggle buttons are disabled while busy');
}
{
	const failed = render({ draft: draftWith(FOLLOW), error: 'gate apiKey must be a string' });
	const alert = all(failed, (node) => node.props?.role === 'alert')[0];
	ok(alert !== undefined, 'a refused write is shown, not swallowed');
	eq(textOf(alert), 'gate apiKey must be a string', 'with the host message verbatim');
	const loading = render({ view: null, draft: null });
	const loadingEl = all(loading, (node) => node.props?.role === 'status')[0];
	ok(loadingEl !== undefined, 'loading state uses role=status instead of alert');
	eq(loadingEl?.props?.className, 'Cp8sVz_loading', 'loading state uses tertiary quiet class instead of error red');
	eq(all(loading, (node) => node.props?.role === 'alert').length, 0, 'loading state never renders an error alert');
	eq(textOf(loadingEl), '读取中…', 'and the first paint says it is reading');
}

// ===========================================================================
// 10. The address rule, asserted directly: what may be stored.
// ===========================================================================
{
	eq(helpers.normalizeBaseUrl(' http://127.0.0.1:7899/api/v1/// '), GATEWAY, 'a stored address loses its whitespace and every trailing slash');
	eq(helpers.normalizeBaseUrl(''), '', 'an empty address stays empty: that is how the card says "use the default"');
	eq(helpers.normalizeBaseUrl(undefined), '', 'and a field the host never sent reads as empty');
	eq(helpers.baseUrlProblem(''), null, 'empty is storable');
	eq(helpers.baseUrlProblem('   '), null, 'so is whitespace only');
	eq(helpers.baseUrlProblem(GATEWAY), null, 'the local gateway is storable');
	eq(helpers.baseUrlProblem('https://example.test/v1'), null, 'an https address is storable');
	eq(helpers.baseUrlProblem('https://example.test/v1///'), null, 'a trailing slash is stripped, not refused');
	eq(helpers.baseUrlProblem('ftp://example.test/v1'), 'settings.baseUrlInvalid', 'ftp is refused');
	eq(helpers.baseUrlProblem('127.0.0.1:7899/api/v1'), 'settings.baseUrlInvalid', 'so is an address with no protocol');
	eq(helpers.baseUrlProblem('https://'), 'settings.baseUrlInvalid', 'and one with no host');
	eq(helpers.baseUrlProblem('http:/x'), 'settings.baseUrlInvalid', 'and a half-written scheme');
	eq(dicts.zh['settings.baseUrlInvalid'], '这里要填 http(s) 地址', 'the refusal is written in the card language');
	eq(helpers.DEFAULT_BASE_URL, GATEWAY, 'the placeholder names this machine gateway, not a public one');
	eq(helpers.GATE_FIELDS.map((field) => field.key), ['timeoutMs', 'allowConfidence', 'workReject'], 'the advanced stack edits exactly the three thresholds');
	eq(helpers.GATE_FIELDS.filter((field) => field.jevOnly === true).map((field) => field.key), ['allowConfidence', 'workReject'], 'two of them are JEV-only');
	eq(helpers.CONNECTION_FIELDS.map((field) => field.key), ['model', 'baseUrl', 'apiKey'], 'the connection edits exactly the model id, the endpoint and the key');
	eq(helpers.CONNECTION_FIELDS.map((field) => field.label), ['settings.modelId', 'settings.baseUrl', 'settings.apiKey'], 'in that order, with their own labels');
	ok(!('CUSTOM_MODEL' in helpers), 'the custom-model escape hatch is gone with the select');
}

// ===========================================================================
// 11. The copy: en and zh carry the same keys, and locale/*.json mirrors both.
// ===========================================================================
{
	const zhKeys = Object.keys(dicts.zh).sort();
	const enKeys = Object.keys(dicts.en).sort();
	eq(zhKeys, enKeys, 'both dictionaries carry the same keys, so no card falls back to a raw key');
	eq(enKeys.length, 90, 'the namespace has the ninety keys the seats and unified cursor-modes section read');
	const zhFile = JSON.parse(readFileSync(resolve(here, 'locale', 'zh.json'), 'utf8'));
	const enFile = JSON.parse(readFileSync(resolve(here, 'locale', 'en.json'), 'utf8'));
	const entries = (object) => Object.keys(object).sort().map((key) => [key, object[key]]);
	eq(entries(zhFile), entries(dicts.zh), 'locale/zh.json mirrors the registered Chinese dictionary key for key');
	eq(entries(enFile), entries(dicts.en), 'locale/en.json mirrors the registered English dictionary key for key');
	const source = readFileSync(resolve(here, 'lib', 'client.js'), 'utf8');
	const asked = [...source.matchAll(/"(settings\.[A-Za-z0-9.]+)"/g)]
		.map((match) => match[1])
		.filter((key) => key !== 'settings.plugins.tab' && key !== 'settings.section');
	const used = [...new Set(asked)].sort();
	ok(used.length >= 30, 'the scan really finds the settings.* keys the card asks for');
	eq(used.filter((key) => !(key in dicts.zh)), [], 'every settings.* key the card asks for exists in Chinese');
	eq(used.filter((key) => !(key in dicts.en)), [], 'and in English');
	eq(used.filter((key) => !(key in zhFile)), [], 'and in locale/zh.json');
	eq(used.filter((key) => !(key in enFile)), [], 'and in locale/en.json');
	for (const key of ['settings.connection', 'settings.modelId', 'settings.modelIdHint', 'settings.apiKey', 'settings.apiKeyHint', 'settings.apiKeyPlaceholder', 'settings.apiKeySaved', 'settings.show', 'settings.hide', 'settings.modelFollowHint', 'settings.timeout', 'settings.allowConfidence', 'settings.workReject', 'settings.advanced', 'settings.summaryTimeout', 'settings.summaryAllow', 'settings.summaryWorkReject', 'settings.baseUrl', 'settings.baseUrlHint', 'settings.timeoutHint']) {
		ok(typeof dicts.zh[key] === 'string' && dicts.zh[key] !== '', 'zh has ' + key);
		ok(typeof dicts.en[key] === 'string' && dicts.en[key] !== '', 'en has ' + key);
		ok(dicts.zh[key] !== dicts.en[key], key + ' is actually translated, not copied');
	}
	eq(te('settings.sourceFollow'), 'Use current model', 'the English source label is real English');
	eq(te('settings.sourceJev'), 'Dedicated JEV judge', 'the English JEV label matches the design wording');
	eq(dicts.zh[tab.options.label()], 'cursor-modes', 'the settings section is labelled cursor-modes');
	eq(dicts.en[tab.options.label()], 'cursor-modes', 'and its English label says the same');
	eq(dicts.zh['settings.desc'].split(BT).length, 5, 'the description carries exactly two inline code spans');
	ok(dicts.en['settings.desc'].includes(BT + 'subagent' + BT) && dicts.en['settings.desc'].includes(BT + 'send_message' + BT),
		'both languages mark the same two tools');
	for (const key of ['settings.connection', 'settings.modelId', 'settings.modelIdHint', 'settings.apiKeyHint', 'settings.apiKeyPlaceholder', 'settings.apiKeySaved', 'settings.modelFollowHint', 'settings.baseUrlHint', 'settings.timeoutHint', 'settings.allowConfidenceHint', 'settings.workRejectHint']) {
		ok(dicts.zh[key].length <= 24, 'the Chinese copy stays one line: ' + key);
		ok(dicts.en[key].length <= 60, 'and so does the English one: ' + key);
	}
	eq(dicts.zh['settings.apiKeyPlaceholder'], '粘贴密钥', 'the empty key box asks for a paste');
	eq(dicts.zh['settings.apiKeySaved'], '已保存，留空不改', 'and a stored one says so');
	eq(dicts.zh['settings.show'], '显示', 'the reveal control is 显示');
	eq(dicts.zh['settings.hide'], '隐藏', 'and 隐藏 once pressed');
}

// ===========================================================================
// 12. The classes the card names are the classes the sheet defines, and the
// sheet paints with tokens only.
// ===========================================================================
{
	const source = readFileSync(resolve(here, 'lib', 'client.js'), 'utf8');
	const defined = new Set([...source.matchAll(/\.(Cp8sVz_[A-Za-z0-9]+)\{/g)].map((match) => match[1]));
	const named = [...source.matchAll(/([A-Za-z0-9]+): "(Cp8sVz_[A-Za-z0-9]+)"/g)].map((match) => [match[1], match[2]]);
	ok(named.length >= 20, 'the card names its classes through one map');
	eq(named.filter(([, className]) => !defined.has(className)).map(([key]) => key), [], 'every class the map names is defined in the injected sheet');
	const cardStart = source.indexOf('function CursorPlanSettingsCard({ t })');
	const cardSource = source.slice(cardStart, source.indexOf('//#endregion', cardStart));
	const mapKeys = new Set(named.map(([key]) => key));
	const used = [...new Set([...cardSource.matchAll(/(?<!["'])settings\.([A-Za-z0-9]+)/g)].map((match) => match[1]))];
	eq(used.filter((key) => !mapKeys.has(key)), [], 'every settings.<class> the card renders exists in that map');
	for (const key of ['card', 'row', 'rowTop', 'info', 'title', 'label', 'hint', 'switch', 'knob', 'seg', 'segBtn', 'segOn', 'segOff', 'selectRow', 'selectFixed', 'selectText', 'input', 'groupHead', 'grid', 'cell', 'cellLabel', 'cellHint', 'inputWide', 'reveal', 'foot', 'fields', 'field']) {
		ok(mapKeys.has(key), 'the design blocks all come from named classes: ' + key);
	}
	const sheetStart = source.indexOf('const settingsCss = [');
	const sheet = source.slice(sheetStart, source.indexOf('].join("")', sheetStart));
	eq(sheet.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], 'the sheet hard-codes no hex colour');
	eq(sheet.match(/\brgba?\(/g) ?? [], [], 'and no literal rgb() colour');
	ok(sheet.includes('var(--dsw-alias-'), 'every colour comes from a theme token');
	ok(sheet.includes('font-weight:600'), 'the title is the one 600');
	ok(sheet.includes('font:var(--dsw-font-xs-13)'), 'row labels come from the theme type scale');
	ok(sheet.includes('var(--dsw-radius-sm)'), 'the sheet corners come from the theme radius scale');
	const literalRadii = [...new Set([...sheet.matchAll(/border-radius:(?!var\()[^;}]+/g)].map((match) => match[0].slice('border-radius:'.length)))].sort();
	eq(literalRadii, ['10px', '50%', '6px'], 'the only hand-written radii are the pills, their knobs, and the 6px control step');
	ok(sheet.includes('.Cp8sVz_input{'), 'the inputs share one box style, so every control is the same height');
	ok(/\.Cp8sVz_input\{[^}]*height:28px/.test(sheet), 'which is 28px');
	ok(/\.Cp8sVz_reveal\{[^}]*height:28px/.test(sheet), 'and so is the reveal button beside the key');
	ok(/\.Cp8sVz_input\{[^}]*border-radius:6px/.test(sheet), 'with the same 6px corner as the reveal button');
	ok(/\.Cp8sVz_input\{[^}]*box-sizing:border-box/.test(sheet), 'and border-box, so the reach does not depend on the box');
	const rest = source.slice(0, sheetStart) + source.slice(source.indexOf('].join("")', sheetStart));
	ok(!/Cp8sVz_(chip|chevronOpen|cardOpen)/.test(rest), 'no chip/chevron/open-modifier leftovers');
}

console.warn = realWarn;

if (failures.length > 0) {
	console.error('FAILED: ' + failures.length + ' of ' + (passed + failures.length) + ' assertions');
	for (const failure of failures) console.error('  ✗ ' + failure);
	process.exit(1);
}
console.log('settings-ui: ' + passed + ' assertions passed');
