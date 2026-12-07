#!/usr/bin/env node
// self-check-workstyle.mjs — verifies workstyle ordering & content,
// hybrid tool-shadows strategy, and 9-section compaction helpers + preset-derive hook.

import assert from 'node:assert/strict';
import {
	WORKSTYLE_ORDER,
	WORKSTYLE_PROMPT,
	WORKSTYLE_SECTION_NAME,
	wireWorkstyle
} from './lib/workstyle.js';
import {
	TODO_REMIND_INTERVAL,
	attachTodoReminder,
	clearTodoReminderSession,
	resetTodoReminderState
} from './lib/todo-reminder.js';
import {
	SUBAGENT_WORKSTYLE_LINE,
	SUBAGENT_WORKSTYLE_SUMMARY,
	subagentWorkstyleNotice
} from './lib/subagent-brief.js';
import { TOOL_DESCRIPTION_BUILDERS } from './lib/tool-shadows.js';
import {
	COMPACTION_INSTRUCTION,
	createCursorModesCompactionEngineClass,
	extractSummaryBlocks,
	isCompactionDisabled,
	replaceTrailingCompactionInstruction
} from './lib/compaction.js';

let passed = 0;
let failed = 0;
function check(cond, name) {
	if (cond) {
		passed++;
	} else {
		failed++;
		console.error('FAIL:', name);
	}
}

// 1. workstyle section ordering & scoping
check(WORKSTYLE_SECTION_NAME === 'cursorModes:workstyle', 'workstyle section name');
check(WORKSTYLE_ORDER === 500, 'workstyle order is 500 (before mode:policy 501 & cursorPlan:policy 502)');
check(
	WORKSTYLE_PROMPT.includes('在工作时请严格遵循以下原则：')
		&& !WORKSTYLE_PROMPT.includes('仅适用于允许动手的上下文'),
	'workstyle uses universal opening without mode-exemption preamble'
);
check(
	WORKSTYLE_PROMPT.includes('先判任务预算与期望深度')
		&& WORKSTYLE_PROMPT.includes('不要盲目追求最大化细致化'),
	'workstyle opens section 1 with task budget / expected depth judgement'
);
check(WORKSTYLE_PROMPT.includes('Promise.all'), 'workstyle mentions PTC Promise.all batching');
check(WORKSTYLE_PROMPT.includes('最大化并行调用'), 'workstyle includes section 4 parallel calls');
check(
	WORKSTYLE_PROMPT.includes('todo_write')
		&& WORKSTYLE_PROMPT.includes('执行类任务先建 Todo')
		&& WORKSTYLE_PROMPT.includes('禁止积压多步 todo 一次性勾完'),
	'workstyle encourages todo_write for execution tasks and forbids batch-completing backlog'
);
check(WORKSTYLE_PROMPT.includes('codebase_search') && WORKSTYLE_PROMPT.includes('read_lints'), 'workstyle references codebase_search & read_lints');
check(WORKSTYLE_PROMPT.includes('连续尝试修复 3 次') && WORKSTYLE_PROMPT.includes('意外改动保护'), 'workstyle includes 3-strike breaker & unexpected edit guard');
check(!/\$HOME|won't|cannot|refuse/i.test(WORKSTYLE_PROMPT), 'workstyle contains no refusal boilerplate');

let registeredSection = null;
wireWorkstyle({
	systemPrompt: {
		section(arg) {
			registeredSection = arg;
			return () => {};
		}
	}
});
check(registeredSection?.name === WORKSTYLE_SECTION_NAME && registeredSection?.order === 500, 'wireWorkstyle registers at order 500');
check(registeredSection?.interpolate === false, 'wireWorkstyle disables template interpolation');

// 2. tool-shadows hybrid strategy
const expectedTools = ['read', 'write', 'edit', 'todo_write', 'ask_user_question', 'web_fetch', 'web_search', 'bash', 'pwsh'];
for (const name of expectedTools) {
	check(typeof TOOL_DESCRIPTION_BUILDERS[name] === 'function', `builder exists for ${name}`);
}
check(!Object.hasOwn(TOOL_DESCRIPTION_BUILDERS, 'glob'), 'glob is NOT shadowed');
check(!Object.hasOwn(TOOL_DESCRIPTION_BUILDERS, 'grep'), 'grep is NOT shadowed');
check(!Object.hasOwn(TOOL_DESCRIPTION_BUILDERS, 'subagent'), 'subagent is NOT shadowed');
check(!Object.hasOwn(TOOL_DESCRIPTION_BUILDERS, 'subagent_fork'), 'subagent_fork is NOT shadowed');

const pwshOut = TOOL_DESCRIPTION_BUILDERS.pwsh({ description: 'NATIVE_PWSH_SANDBOX_CONTRACT' });
check(pwshOut.startsWith('NATIVE_PWSH_SANDBOX_CONTRACT\n\n'), 'pwsh preserves native description prefix');
check(pwshOut.includes('Promise.all') && pwshOut.includes('setTimeout'), 'pwsh appends PTC & no-sleep guidance');

const bashOut = TOOL_DESCRIPTION_BUILDERS.bash({ description: 'NATIVE_BASH_SANDBOX_CONTRACT' });
check(bashOut.startsWith('NATIVE_BASH_SANDBOX_CONTRACT\n\n'), 'bash preserves native description prefix');

// 3. compaction helpers
check(isCompactionDisabled({}, {}) === false, 'compaction enabled by default');
check(isCompactionDisabled({}, { DSH_CURSOR_MODES_DISABLE_COMPACTION: '1' }) === true, 'compaction disabled via env=1');
check(isCompactionDisabled({}, { DSH_CURSOR_MODES_DISABLE_COMPACTION: 'false' }) === false, 'compaction not disabled via env=false');
check(isCompactionDisabled({ enabled: false }, {}) === true, 'compaction disabled via config.enabled=false');

const m0 = { role: 'system', content: [{ type: 'text', text: 'sys' }] };
const m1 = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
const m2 = { role: 'user', content: [{ type: 'text', text: 'old compact directive' }] };
const swapped = replaceTrailingCompactionInstruction([m0, m1, m2]);
check(swapped[0] === m0 && swapped[1] === m1, 'replaceTrailingCompactionInstruction preserves prefix object identity');
check(swapped[2] !== m2 && swapped[2].content[0].text === COMPACTION_INSTRUCTION, 'trailing user message replaced');

const extracted = extractSummaryBlocks([
	{ type: 'text', text: '<analysis>scratch</analysis>\n<summary>\n1. Primary Request and Intent: test\n</summary>' }
]);
check(extracted.length === 1 && extracted[0].text === '1. Primary Request and Intent: test', 'extractSummaryBlocks strips analysis and unwraps summary');

// 4. subclassing BasicCompactionEngine
class FakeBase {
	constructor(ctx) { this.ctx = ctx; }
	async summarize(input) {
		const res = await this.ctx.llm.stream({ messages: input.messages });
		return { summary: res };
	}
}
const Derived = createCursorModesCompactionEngineClass(FakeBase);
let captured = null;
const inst = new Derived({
	llm: {
		async stream(opts) {
			captured = opts.messages;
			return [{ type: 'text', text: '<analysis>x</analysis><summary>clean</summary>' }];
		}
	}
});
const out = await inst.summarize({ messages: [m0, m1, m2] });
check(captured[0] === m0 && captured[1] === m1, 'subclass stream keeps prefix references');
check(captured[2].content[0].text === COMPACTION_INSTRUCTION, 'subclass stream swaps trailing directive');
check(out.summary[0].text === 'clean', 'subclass summarize unwraps clean summary');

// 5. lightweight mid-turn todo reminder
resetTodoReminderState();
const fakeAgent = { session: { id: 'sess-todo-1' } };
const okResult = { isError: false, content: [{ type: 'text', text: 'ok' }] };
const accept = { kind: 'accept' };

// No reminder when no todo list has been created
for (let i = 0; i < TODO_REMIND_INTERVAL + 2; i++) {
	const d = attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept);
	check(d === accept, `no todo reminder without active todo (step ${i + 1})`);
}

// Nested todo_write inside run_code starts tracking and does NOT count enclosing run_code
attachTodoReminder(
	{
		name: 'todo_write',
		parent: { callId: 'rc-0' },
		agent: fakeAgent,
		arguments: { todos: [{ id: '1', content: 'step A', status: 'in_progress' }] }
	},
	okResult,
	accept
);
check(
	attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept) === accept,
	'enclosing run_code after nested todo_write does not increment counter'
);

// Nested sub-calls do not increment; top-level run_code increments 1..7 silently, 8 triggers reminder
for (let step = 1; step < TODO_REMIND_INTERVAL; step++) {
	attachTodoReminder({ name: 'read', parent: { callId: `rc-${step}` }, agent: fakeAgent }, okResult, accept);
	const d = attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept);
	check(d === accept, `no todo reminder before interval (step ${step})`);
}
const reminded = attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept);
const remindedText = (reminded?.content ?? []).map((b) => b.text).join('');
check(
	remindedText.includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况`),
	'todo reminder fires at exact interval with expected wording'
);
check(
	attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept) === accept,
	'todo reminder throttles on step interval+1'
);

// Completing all todos disables reminders
attachTodoReminder(
	{
		name: 'todo_write',
		agent: fakeAgent,
		arguments: { todos: [{ id: '1', content: 'step A', status: 'completed' }] }
	},
	okResult,
	accept
);
for (let i = 0; i < TODO_REMIND_INTERVAL + 1; i++) {
	check(
		attachTodoReminder({ name: 'run_code', agent: fakeAgent }, okResult, accept) === accept,
		`no todo reminder after all items completed (step ${i + 1})`
	);
}

// 8 -> 16 step cadence when todo stays pending, plus main/subagent isolation & disposal cleanup
resetTodoReminderState();
const mainAg = { session: { id: 'sess-main-1', header: { origin: 'main' } } };
const childAg = { session: { id: 'sess-sub-1', header: { origin: 'subagent' } } };
attachTodoReminder(
	{ name: 'todo_write', agent: childAg, arguments: { todos: [{ id: '1', content: 'child task', status: 'pending' }] } },
	okResult,
	accept
);
attachTodoReminder(
	{ name: 'todo_write', agent: mainAg, arguments: { todos: [{ id: '1', content: 'main task', status: 'pending' }] } },
	okResult,
	accept
);
for (let s = 1; s < TODO_REMIND_INTERVAL * 2; s++) {
	// Main agent runs only 2 steps; must not trigger or affect child agent
	if (s <= 2) {
		check(attachTodoReminder({ name: 'run_code', agent: mainAg }, okResult, accept) === accept, `main step ${s} quiet`);
	}
	const res = attachTodoReminder({ name: 'run_code', agent: childAg }, okResult, accept);
	const txt = (res?.content ?? []).map((b) => b.text).join('');
	if (s === TODO_REMIND_INTERVAL) {
		check(txt.includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL} 步`), 'child triggers at step 8');
	} else {
		check(res === accept, `child quiet at step ${s}`);
	}
}
const step16 = attachTodoReminder({ name: 'run_code', agent: childAg }, okResult, accept);
check(
	(step16?.content ?? []).map((b) => b.text).join('').includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL * 2} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况`),
	'child triggers again at step 16 when todo still pending'
);
clearTodoReminderSession('sess-sub-1');
for (let i = 0; i < TODO_REMIND_INTERVAL + 1; i++) {
	check(attachTodoReminder({ name: 'run_code', agent: childAg }, okResult, accept) === accept, `cleared subagent stays quiet (${i + 1})`);
}

// Subagent workstyle anchor wording & delivery gating
check(
	!SUBAGENT_WORKSTYLE_LINE.includes('根据用户意图决定执行深度')
		&& SUBAGENT_WORKSTYLE_LINE.includes('预算预期')
		&& SUBAGENT_WORKSTYLE_LINE.includes('禁止将相互无依赖关系的调用分散多轮')
		&& SUBAGENT_WORKSTYLE_LINE.includes('禁止积压多步 todo 一次性勾完'),
	'subagent workstyle anchor omits user-intent clause and keeps execution clauses'
);
const agentMsgNotice = subagentWorkstyleNotice({
	kind: 'enter',
	messages: [{ role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'wake up' }] }]
});
check(
	agentMsgNotice?.source?.summary === SUBAGENT_WORKSTYLE_SUMMARY
		&& agentMsgNotice?.content?.[0]?.text === SUBAGENT_WORKSTYLE_LINE,
	'subagentWorkstyleNotice fires on send_message (agent-message)'
);
check(
	subagentWorkstyleNotice({
		kind: 'enter',
		messages: [{ role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: 'ok' }] }]
	}) === undefined,
	'subagentWorkstyleNotice stays quiet during internal tool loops'
);
resetTodoReminderState();

console.log(`self-check-workstyle: ${passed} passed, ${failed} failed`);
assert.equal(failed, 0);
