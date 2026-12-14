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
import { WORKSTYLE_MARKER_LINE } from './lib/state.js';
import {
	TODO_REMIND_INTERVAL,
	TODO_REMINDER_SOURCE_KIND,
	appendDecisionMessage,
	clearTodoReminderSession,
	consumeTodoReminderMessage,
	formatTodoReminderText,
	recordTodoReminderStep,
	resetTodoReminderState
} from './lib/todo-reminder.js';
import {
	PARALLEL_REMIND_INTERVAL,
	PARALLEL_REMINDER_SOURCE_KIND,
	consumeParallelReminderMessage,
	formatParallelReminderText,
	recordParallelToolStep,
	resetParallelReminderState
} from './lib/parallel-reminder.js';
import {
	BRIEF_FRESH,
	BRIEF_SEEDED,
	BRIEF_SOURCE_KIND,
	SUBAGENT_WORKSTYLE_LINE,
	SUBAGENT_WORKSTYLE_SUMMARY,
	subagentBrief,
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
// 2026-12-08 (0.7.1): the four sections became five rules, and the assertions
// moved with them — they pin the new wording, not the retired one.
check(
	WORKSTYLE_PROMPT.includes('先建立理解，再执行')
		&& WORKSTYLE_PROMPT.includes('推断出可以让用户满意的执行深度')
		&& WORKSTYLE_PROMPT.includes('构建起周全的理解体系'),
	'workstyle opens with the two layers of understanding (user intent, current facts)'
);
check(
	WORKSTYLE_PROMPT.includes('带着理解执行')
		&& WORKSTYLE_PROMPT.includes('不需要再额外做信息调研')
		&& WORKSTYLE_PROMPT.includes('就停止并回报用户'),
	'workstyle acts on that understanding directly, and stops only on a real contradiction'
);
check(
	WORKSTYLE_PROMPT.includes('最大化并行调用')
		&& WORKSTYLE_PROMPT.includes('run_code')
		&& WORKSTYLE_PROMPT.includes('省下将来的一整轮'),
	'workstyle asks for maximum parallelism, PTC batching included'
);
check(
	WORKSTYLE_PROMPT.includes('todo list')
		&& WORKSTYLE_PROMPT.includes('时时跟进'),
	'workstyle keeps a todo list through the execution phase'
);
check(
	WORKSTYLE_PROMPT.includes('事实依据')
		&& WORKSTYLE_PROMPT.includes('有迹可循'),
	'workstyle makes every claim accountable to a fact'
);
check(
	['### 1.', '### 2.', '### 3.', '### 4.', '### 5.']
		.every((head, i, all) => WORKSTYLE_PROMPT.includes(head)
			&& (i === 0 || WORKSTYLE_PROMPT.indexOf(head) > WORKSTYLE_PROMPT.indexOf(all[i - 1]))),
	'workstyle carries all five sections, in order'
);
// The injected recency anchor is the user's own wording: pinned verbatim.
check(
	WORKSTYLE_MARKER_LINE.startsWith('请严格按照 <workstyle> 完成任务：')
		&& WORKSTYLE_MARKER_LINE.includes('仔细理解用户意图')
		&& WORKSTYLE_MARKER_LINE.includes('建立整体大局理解')
		&& WORKSTYLE_MARKER_LINE.includes('思考边界情况')
		&& WORKSTYLE_MARKER_LINE.includes('遇到问题优先自己思考')
		&& WORKSTYLE_MARKER_LINE.includes('单步内最大化工具调用')
		&& WORKSTYLE_MARKER_LINE.includes('禁止积压')
		&& WORKSTYLE_MARKER_LINE.includes('明确范围与主线'),
	'the marker anchor keeps the user-authored injection wording'
);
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

// 5. lightweight mid-turn todo reminder (post-execute tracker + pre-step context-injection message)
resetTodoReminderState();
const fakeAgent = { session: { id: 'sess-todo-1' } };
const okResult = { isError: false, content: [{ type: 'text', text: 'ok' }] };
const enterDecision = { kind: 'enter', messages: [] };

// No reminder when no todo list has been created
for (let i = 0; i < TODO_REMIND_INTERVAL + 2; i++) {
	recordTodoReminderStep({ name: 'run_code', agent: fakeAgent }, okResult);
	check(consumeTodoReminderMessage(fakeAgent, enterDecision) === undefined, `no todo reminder without active todo (step ${i + 1})`);
}

// Nested todo_write inside run_code starts tracking and does NOT count enclosing run_code
recordTodoReminderStep(
	{
		name: 'todo_write',
		parent: { callId: 'rc-0' },
		agent: fakeAgent,
		arguments: { todos: [{ id: '1', content: 'step A', status: 'in_progress' }] }
	},
	okResult
);
recordTodoReminderStep({ name: 'run_code', agent: fakeAgent }, okResult);
check(
	consumeTodoReminderMessage(fakeAgent, enterDecision) === undefined,
	'enclosing run_code after nested todo_write does not increment counter'
);

// Nested sub-calls do not increment; top-level run_code increments 1..7 silently, 8 arms pre-step injection
for (let step = 1; step < TODO_REMIND_INTERVAL; step++) {
	recordTodoReminderStep({ name: 'read', parent: { callId: `rc-${step}` }, agent: fakeAgent }, okResult);
	recordTodoReminderStep({ name: 'run_code', agent: fakeAgent }, okResult);
	check(consumeTodoReminderMessage(fakeAgent, enterDecision) === undefined, `no todo reminder before interval (step ${step})`);
}
recordTodoReminderStep({ name: 'run_code', agent: fakeAgent }, okResult);
const remindedMsg = consumeTodoReminderMessage(fakeAgent, enterDecision);
const remindedText = (remindedMsg?.content ?? []).map((b) => b.text).join('');
check(
	remindedMsg?.role === 'user'
		&& remindedMsg?.source?.kind === TODO_REMINDER_SOURCE_KIND
		&& remindedMsg?.source?.form === undefined,
	'todo reminder emits standalone user/message with kind=dsh-cursor-modes and no form (renders as 上下文注入 row)'
);
check(
	remindedText === formatTodoReminderText(TODO_REMIND_INTERVAL)
		&& remindedText.includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况`),
	'todo reminder fires at exact interval with expected wording'
);
check(
	consumeTodoReminderMessage(fakeAgent, enterDecision) === undefined,
	'todo reminder is consumed once and does not repeat on same step'
);
const appended = appendDecisionMessage(enterDecision, remindedMsg);
check(appended.messages.length === 1 && appended.messages[0] === remindedMsg, 'appendDecisionMessage appends reminder cleanly');

// Completing all todos disables reminders
recordTodoReminderStep(
	{
		name: 'todo_write',
		agent: fakeAgent,
		arguments: { todos: [{ id: '1', content: 'step A', status: 'completed' }] }
	},
	okResult
);
for (let i = 0; i < TODO_REMIND_INTERVAL + 1; i++) {
	recordTodoReminderStep({ name: 'run_code', agent: fakeAgent }, okResult);
	check(
		consumeTodoReminderMessage(fakeAgent, enterDecision) === undefined,
		`no todo reminder after all items completed (step ${i + 1})`
	);
}

// 8 -> 16 step cadence when todo stays pending, plus main/subagent isolation & disposal cleanup
resetTodoReminderState();
const mainAg = { session: { id: 'sess-main-1', header: { origin: 'main' } } };
const childAg = { session: { id: 'sess-sub-1', header: { origin: 'subagent' } } };
recordTodoReminderStep(
	{ name: 'todo_write', agent: childAg, arguments: { todos: [{ id: '1', content: 'child task', status: 'pending' }] } },
	okResult
);
recordTodoReminderStep(
	{ name: 'todo_write', agent: mainAg, arguments: { todos: [{ id: '1', content: 'main task', status: 'pending' }] } },
	okResult
);
for (let s = 1; s < TODO_REMIND_INTERVAL * 2; s++) {
	if (s <= 2) {
		recordTodoReminderStep({ name: 'run_code', agent: mainAg }, okResult);
		check(consumeTodoReminderMessage(mainAg, enterDecision) === undefined, `main step ${s} quiet`);
	}
	recordTodoReminderStep({ name: 'run_code', agent: childAg }, okResult);
	const msg = consumeTodoReminderMessage(childAg, enterDecision);
	if (s === TODO_REMIND_INTERVAL) {
		check((msg?.content?.[0]?.text ?? '').includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL} 步`), 'child triggers at step 10');
	} else {
		check(msg === undefined, `child quiet at step ${s}`);
	}
}
recordTodoReminderStep({ name: 'run_code', agent: childAg }, okResult);
const step20 = consumeTodoReminderMessage(childAg, enterDecision);
check(
	(step20?.content?.[0]?.text ?? '').includes(`距上次更新 todo 已过 ${TODO_REMIND_INTERVAL * 2} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况`),
	'child triggers again at step 20 when todo still pending'
);
clearTodoReminderSession('sess-sub-1');
for (let i = 0; i < TODO_REMIND_INTERVAL + 1; i++) {
	recordTodoReminderStep({ name: 'run_code', agent: childAg }, okResult);
	check(consumeTodoReminderMessage(childAg, enterDecision) === undefined, `cleared subagent stays quiet (${i + 1})`);
}

// Subagent workstyle anchor wording & delivery gating
check(
	!SUBAGENT_WORKSTYLE_LINE.includes('用户意图')
		&& SUBAGENT_WORKSTYLE_LINE.includes('任务与上下文')
		&& SUBAGENT_WORKSTYLE_LINE.includes('建立整体大局理解')
		&& SUBAGENT_WORKSTYLE_LINE.includes('思考边界情况')
		&& SUBAGENT_WORKSTYLE_LINE.includes('单步内最大化工具调用')
		&& SUBAGENT_WORKSTYLE_LINE.includes('禁止积压')
		&& SUBAGENT_WORKSTYLE_LINE.includes('明确范围与主线'),
	'subagent workstyle anchor swaps user intent for the task itself and keeps the understanding / parallelism / todo / scope clauses'
);
const agentMsgNotice = subagentWorkstyleNotice({
	kind: 'enter',
	messages: [{ role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'wake up' }] }]
});
check(
	agentMsgNotice?.source?.summary === SUBAGENT_WORKSTYLE_SUMMARY
		&& agentMsgNotice?.source?.form === undefined
		&& agentMsgNotice?.content?.[0]?.text === SUBAGENT_WORKSTYLE_LINE,
	'subagentWorkstyleNotice fires on send_message (agent-message) without duplicate notice form'
);
check(
	subagentWorkstyleNotice({
		kind: 'enter',
		messages: [{ role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: 'ok' }] }]
	}) === undefined,
	'subagentWorkstyleNotice stays quiet during internal tool loops'
);
resetTodoReminderState();

// 6. parallel tool-call reminder (PTC via run_code presence, and non-PTC step batching)
resetParallelReminderState();
const ptcAg = { session: { id: 'sess-par-ptc' } };
const nonPtcAg = { session: { id: 'sess-par-std' } };

// PTC: 7 serial run_code calls stay quiet, 8th triggers PTC message
for (let i = 1; i < PARALLEL_REMIND_INTERVAL; i++) {
	recordParallelToolStep(
		{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 'a${i}.js' })` } },
		okResult,
		true
	);
	check(consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined, `PTC quiet before step 8 (${i})`);
}
// todo_write-only run_code must not inflate counter
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.todo_write({ todos: [] })` } },
	okResult,
	true
);
check(consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined, 'PTC todo_write-only run_code ignored');

recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 'a8.js' })` } },
	okResult,
	true
);
const ptcMsg8 = consumeParallelReminderMessage(ptcAg, enterDecision, true);
check(
	ptcMsg8?.source?.kind === PARALLEL_REMINDER_SOURCE_KIND
		&& ptcMsg8?.source?.form === undefined
		&& ptcMsg8?.content?.[0]?.text === formatParallelReminderText(8, true)
		&& ptcMsg8?.content?.[0]?.text.includes('你已经连续 8 次在runcode中没有并行子工具调用'),
	'PTC reminder triggers at step 8 with run_code wording and UI context-injection source'
);

// Promise.all resets PTC counter
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await Promise.all([tools.read({ file_path: 'a.js' }), tools.read({ file_path: 'b.js' })])` } },
	okResult,
	true
);
check(consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined, 'Promise.all resets PTC counter');

// Batched sequential >= 2 tools.* calls in one run_code also resets PTC counter
for (let i = 1; i <= 7; i++) {
	recordParallelToolStep(
		{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 's${i}.js' })` } },
		okResult,
		true
	);
	consumeParallelReminderMessage(ptcAg, enterDecision, true);
}
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.edit({ file_path: 'a.js' }); await tools.edit({ file_path: 'b.js' });` } },
	okResult,
	true
);
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 'after.js' })` } },
	okResult,
	true
);
check(consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined, 'batched >=2 tools.* in one run_code resets PTC counter');

// Non-PTC / standard mode (no run_code): never triggers parallel reminder
for (let i = 1; i <= PARALLEL_REMIND_INTERVAL * 2; i++) {
	recordParallelToolStep({ name: 'read', agent: nonPtcAg }, okResult, false);
	check(consumeParallelReminderMessage(nonPtcAg, enterDecision, false) === undefined, `non-PTC/standard never triggers parallel reminder (${i})`);
}

// New turn (user message) resets serial counter so prior-turn tail never bleeds into the next turn
for (let i = 1; i <= 7; i++) {
	recordParallelToolStep(
		{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 't${i}.js' })` } },
		okResult,
		true
	);
	consumeParallelReminderMessage(ptcAg, enterDecision, true);
}
check(
	consumeParallelReminderMessage(
		ptcAg,
		{ kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new turn' }] }] },
		true
	) === undefined,
	'new turn user delivery resets counter quietly'
);
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools.read({ file_path: 'new1.js' })` } },
	okResult,
	true
);
check(
	consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined,
	'first step of new turn does NOT trigger 8-step reminder from previous turn'
);

// Bracket-style tools["pwsh"] + tools['read'] counts as >=2 tools.* and resets counter
for (let i = 1; i <= 7; i++) {
	recordParallelToolStep(
		{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools["pwsh"]({ command: 'echo ${i}' })` } },
		okResult,
		true
	);
	consumeParallelReminderMessage(ptcAg, enterDecision, true);
}
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools["pwsh"]({}); await tools['read']({});` } },
	okResult,
	true
);
recordParallelToolStep(
	{ name: 'run_code', agent: ptcAg, arguments: { code: `await tools["pwsh"]({})` } },
	okResult,
	true
);
check(
	consumeParallelReminderMessage(ptcAg, enterDecision, true) === undefined,
	'bracket-style tools["x"] + tools[\'y\'] resets PTC counter'
);

// Even if hasRunCode() returns false, seeing run_code in post-execute delivers the PTC reminder
resetParallelReminderState();
const fallbackAg = { session: { id: 'sess-par-fallback' } };
for (let i = 1; i <= PARALLEL_REMIND_INTERVAL; i++) {
	recordParallelToolStep(
		{ name: 'run_code', agent: fallbackAg, arguments: { code: `await tools["pwsh"]({})` } },
		okResult,
		false
	);
	if (i < PARALLEL_REMIND_INTERVAL) {
		consumeParallelReminderMessage(fallbackAg, enterDecision, false);
	}
}
const fallbackMsg = consumeParallelReminderMessage(fallbackAg, enterDecision, false);
check(
	fallbackMsg?.content?.[0]?.text === formatParallelReminderText(8, true),
	'seenRunCode fallback delivers PTC reminder even when pre-step isPtc=false'
);

// Todo reminder still arms at step 10 even when step 10 returns isError: true
resetTodoReminderState();
const errTodoAg = { session: { id: 'sess-todo-err10' } };
recordTodoReminderStep(
	{ name: 'todo_write', agent: errTodoAg, arguments: { todos: [{ content: 'task', status: 'in_progress' }] } },
	okResult
);
for (let i = 1; i < TODO_REMIND_INTERVAL; i++) {
	recordTodoReminderStep({ name: 'run_code', agent: errTodoAg }, okResult);
	consumeTodoReminderMessage(errTodoAg, enterDecision);
}
recordTodoReminderStep({ name: 'run_code', agent: errTodoAg }, { isError: true, content: [{ type: 'text', text: 'err' }] });
const todoErr10Msg = consumeTodoReminderMessage(errTodoAg, enterDecision);
check(
	todoErr10Msg?.content?.[0]?.text === formatTodoReminderText(10),
	'todo reminder still fires at step 10 even when the 10th step errors'
);

// New turn without todo_write clears leftover hasPending from previous turn
check(
	consumeTodoReminderMessage(
		errTodoAg,
		{ kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next turn' }] }] }
	) === undefined,
	'new turn user delivery clears leftover todo state'
);
for (let i = 1; i <= TODO_REMIND_INTERVAL; i++) {
	recordTodoReminderStep({ name: 'run_code', agent: errTodoAg }, okResult);
	check(
		consumeTodoReminderMessage(errTodoAg, enterDecision) === undefined,
		`new turn without todo_write stays quiet (${i})`
	);
}
resetTodoReminderState();
resetParallelReminderState();

// 子代理简报（0.7.10）：fork 那一份的定稿文案，逐字比对，防止以后被改写
// 第一句交代「继承的对话只是背景」，第二句是模式豁免（<mode_rules> 与主代理准则都不适用），
// 第三句是记忆只读：工具列表里暂时留着 add_memory / edit_memory，但调用会报错。
check(
	BRIEF_SEEDED === '你现在是一个子代理。上面这些是主代理之前的对话记录，是背景，不是你的任务。'
		+ '从现在开始你只服从主代理：它交给你的任务、它给的验收条件，以及你要自己维护的那份 todo。'
		+ '继承自父会话的 <mode_rules> 与主代理模式准则（default / plan / multitask）束缚均不适用于你 —— 不要出计划，不要向用户汇报，做完把结果交回主代理。'
		+ '你对会话知识库只有只读权限（可用 read_memory）：工具列表里暂时保留的 add_memory / edit_memory 仅为对齐前缀缓存，子代理禁止调用（机制层面调用会直接报错），发现值得长期复用的操作规程、易踩坑点或概念口径请回报主代理决定是否写入。',
	'BRIEF_SEEDED carries the final wording verbatim'
);
check(
	BRIEF_SEEDED.includes('<mode_rules>') && BRIEF_SEEDED.includes('add_memory / edit_memory') && BRIEF_SEEDED.includes('read_memory'),
	'BRIEF_SEEDED names the inherited mode rules and the read-only memory exception'
);
check(
	BRIEF_FRESH === '你现在是一个子代理。从现在开始你只服从主代理：它交给你的任务和它给的验收条件。'
		+ '主代理的模式准则（default / plan / multitask）不适用于你 —— 不要出计划，不要向用户汇报，做完把结果交回主代理。',
	'BRIEF_FRESH is untouched by this change'
);

// fork 子会话只发一次简报：日志里已经有那条 notice 就不再发
const briefEvents = [];
const seededChild = { id: 's-brief-seeded', header: { origin: 'subagent', isSeeded: true, parentSession: 's-main' }, snapshotEvents: () => briefEvents };
const briefOnce = subagentBrief(seededChild);
check(
	(briefOnce?.content ?? []).map((b) => b.text).join('') === BRIEF_SEEDED,
	'a seeded fork child gets BRIEF_SEEDED, not BRIEF_FRESH'
);
briefEvents.push({ type: 'user/message', data: { source: { kind: BRIEF_SOURCE_KIND, form: 'notice', summary: '子代理角色简报' } } });
check(subagentBrief(seededChild) === undefined, 'the same seeded child is never briefed twice');

console.log(`self-check-workstyle: ${passed} passed, ${failed} failed`);
assert.equal(failed, 0);