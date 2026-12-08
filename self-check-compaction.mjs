#!/usr/bin/env node
// self-check-compaction.mjs — which compaction engine the derived presets mount.
//
// 2026-12-08: the deployment asked for the shipped engine back. This package
// still ships its own 9-section engine (lib/compaction.js), but the three derived
// presets now keep the shipped `compaction-basic` row UNLESS the deployment opts
// in. The switch is Config.compaction.enabled (default false), read once at load
// and handed to derivePresets — deliberately NOT volatile, and deliberately not
// in the settings card: the card must not offer a compaction switch.
//
// The two failures this guards, both silent:
//   1. the switch never reaches the derivation (apply() calling
//      derivePresets(ctx) without the options), so the 9-section engine is
//      swapped in no matter what the profile says;
//   2. a field added to Config is .volatile() and therefore shows up on the
//      card as a control nobody asked for.
//
// Usage: node self-check-compaction.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Config } from './lib/index.js';
import { resolveConfig } from './lib/cursor-plan.js';
import { PRESETS, derivePreset, findRowDeep } from './lib/preset-derive.js';

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const failures = [];
const ok = (value, label, detail) => {
	if (value) passed += 1;
	else failures.push(label + (detail === undefined ? '' : ' (' + detail + ')'));
};
const eq = (actual, expected, label) => ok(actual === expected, label, 'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected));

const SHIPPED = '@deepseek-ai/dsh-compaction-basic';
const OURS = 'dsh-cursor-modes/compaction';
const COMPACTION_ROW = 'compaction-basic';

// --- 1. the config block ------------------------------------------------------
// A schemastery object keeps its fields in `.dict`; `Config.compaction` is undefined.
const block = Config.dict?.compaction;
ok(block !== undefined && block !== null, 'Config declares a compaction block');
// The default lives on the schema's `meta.default` (there is no getDefaultValue).
const defaultValue = block?.meta?.default;
eq(JSON.stringify(defaultValue), JSON.stringify({ enabled: false }), 'and it defaults to the shipped engine (enabled: false)');

// The volatile marker is what makes a Config field reach the settings card: the
// card commits an edit into the running plugin's live reference instead of
// remounting. Asserting its ABSENCE is how "no switch on the UI" is proven at
// the schema level — `gate` carries it, `compaction` must not.
// `.volatile()` lands on the schema's `meta.volatile`, not on the object.
ok(Config.dict?.gate?.meta?.volatile === true, 'the gate block is volatile, which is what gives it a card');
ok(block?.meta?.volatile !== true, 'the compaction block is NOT volatile, so the card has no control for it');

// The card's own field lists are literal, so a key absent from them cannot be
// rendered. Read the file rather than importing the client bundle.
const clientSource = readFileSync(join(here, 'lib', 'client.js'), 'utf8');
for (const list of ['GATE_FIELDS', 'CONNECTION_FIELDS']) {
	const at = clientSource.indexOf('const ' + list + ' = [');
	ok(at > 0, list + ' is declared in the settings card');
	const body = clientSource.slice(at, clientSource.indexOf('];', at));
	ok(!body.includes('compaction'), 'the card field list ' + list + ' offers no compaction control');
}
ok(!/settings\.compaction/.test(clientSource), 'no locale key exists for a compaction control');

// --- 2. the deployment config is validated ------------------------------------
eq(JSON.stringify(resolveConfig({})), JSON.stringify({ defaultSection: '' }), 'an unconfigured plugin resolves with no compaction key at all');
eq(
	JSON.stringify(resolveConfig({ compaction: { enabled: false } })),
	JSON.stringify({ defaultSection: '', compaction: { enabled: false } }),
	'a profile may pin the shipped engine explicitly'
);
eq(
	JSON.stringify(resolveConfig({ compaction: { enabled: true } }).compaction),
	JSON.stringify({ enabled: true }),
	'and may opt back into the 9-section engine'
);
for (const [raw, why] of [
	[{ compaction: { enabled: 'yes' } }, 'a string is not a boolean'],
	[{ compaction: { nope: 1 } }, 'an unknown key is refused, not ignored'],
	[{ compaction: true }, 'the block itself must be an object']
]) {
	let threw = false;
	try {
		resolveConfig(raw);
	} catch {
		threw = true;
	}
	ok(threw, 'resolveConfig refuses a bad compaction block: ' + why);
}

// --- 3. what the presets actually mount ---------------------------------------
// The three presets are the whole surface of this switch: a row that is not
// rewritten here stays the shipped engine.
for (const id of PRESETS) {
	const derived = await derivePreset(id, import.meta.url, { compaction: { enabled: false } });
	eq(findRowDeep(derived.plugins, COMPACTION_ROW)?.name, SHIPPED, 'preset ' + id + ': the shipped engine stays when the switch is off');
}
{
	const unset = await derivePreset('ptc', import.meta.url, {});
	eq(findRowDeep(unset.plugins, COMPACTION_ROW)?.name, SHIPPED, 'an omitted compaction option is the same as off, not as on');
	const on = await derivePreset('ptc', import.meta.url, { compaction: { enabled: true } });
	eq(findRowDeep(on.plugins, COMPACTION_ROW)?.name, OURS, 'and the switch still works: on mounts this package 9-section engine');
	const envOff = await derivePreset('ptc', import.meta.url, { compaction: { enabled: false } });
	eq(findRowDeep(envOff.plugins, COMPACTION_ROW)?.name, SHIPPED, 'explicit off is stable across calls');
}

// --- 4. the wiring that carries the switch ------------------------------------
// The failure this catches is the one that existed until today: apply() called
// derivePresets(ctx) with no options, so options.compaction was always
// undefined and isCompactionDisabled always said "not disabled".
const indexSource = readFileSync(join(here, 'lib', 'index.js'), 'utf8');
const call = /derivePresets\(ctx[^)]*\)/.exec(indexSource);
ok(call !== null, 'apply() derives the presets');
ok(call !== null && call[0].includes('compaction'), 'and hands the compaction switch to the derivation', call?.[0]);

const summary = failures.length === 0
	? 'self-check-compaction: ' + passed + ' passed, 0 failed'
	: 'self-check-compaction: ' + passed + ' passed, ' + failures.length + ' failed\n' + failures.map((f) => 'FAIL ' + f).join('\n');
console.log(summary);
process.exit(failures.length === 0 ? 0 : 1);
