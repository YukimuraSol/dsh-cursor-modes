#!/usr/bin/env node
// self-check-policy.mjs — the model-facing policy text of the merged
// dsh-cursor-modes plugin: the plan prompts (lib/prompts.js), the multitask
// section (lib/multi-prompt.js) and the two Build buttons (lib/build.js).
//
// Node straight up, no framework. It imports the real lib modules beside it, so
// an edit that changes what the model reads breaks here instead of in a session.
// Each family has teeth for one specific failure:
//
//  * prompts.js — the write exemption must appear exactly ONCE per prompt, and the
//    tool-free variant must be reachable by one substitution. A prompt that keeps
//    naming create_ui_block in a deployment without that tool teaches the model to
//    call a tool that does not exist; a prompt that loses the ~/.dsh/ui-blocks
//    allowlist makes plan mode refuse the one write it is supposed to allow.
//  * multi-prompt.js — the Agent Teams variant of the multitask section is DERIVED
//    from MODE_RULES by three splices, so the plain run must stay clean of team
//    wording while the variant is that run plus exactly those tails. The
//    reconstruction assertion at the end of that section fails the moment either
//    copy is hand-edited.
//  * build.js — "Build in Default" is byte-for-byte the pre-change message (its
//    sha256 is frozen here) and "Build in Multi" is that message plus one handoff
//    sentence. The two buttons carry different instructions, so drift between them
//    changes what the model does right after a click.
//
// Usage: node self-check-policy.mjs
// Prints "self-check-policy: N passed, M failed" and exits 1 on any failure.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as prompts from './lib/prompts.js';
import * as multiPrompt from './lib/multi-prompt.js';
import * as build from './lib/build.js';
// The build route stages a default build's checklist in the one state bag; these
// checks drive the route directly, so they hand it a throwaway bag.
import { createState } from './lib/state.js';
// The plan-mode write gate lives in plan.js; section 9 drives its real function.
import * as plan from './lib/plan.js';

let passed = 0;
const failures = [];
function ok(condition, label) {
	if (condition) passed++;
	else failures.push(label);
}
const short = (value) => {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	return text.length > 140 ? text.slice(0, 137) + '...' : text;
};
function eq(actual, expected, label) {
	if (Object.is(actual, expected)) passed++;
	else failures.push(label + ' (got ' + short(actual) + ', want ' + short(expected) + ')');
}

// A literal backtick, spelled out: the policy text is full of them, and a stray
// one inside a template literal is how an edit silently eats the rest of a prompt.
const BT = String.fromCharCode(96);
const tick = (token) => BT + token + BT;
const count = (text, needle) => text.split(needle).length - 1;
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

// ===========================================================================
// 1. exports — the surface the rest of the plugin imports by name
// ===========================================================================
const PROMPT_EXPORTS = [
	'UI_BLOCK_SENTENCE',
	'UI_BLOCK_SENTENCE_WITHOUT_TOOL',
	'MODE_RULES',
	'CREATE_PLAN_DESCRIPTION',
	'policyText'
];
for (const name of PROMPT_EXPORTS) ok(Object.hasOwn(prompts, name), 'prompts.js exports ' + name);
for (const name of PROMPT_EXPORTS.slice(0, 4)) eq(typeof prompts[name], 'string', name + ' is a string');
// Exactly these five, and no second plan prompt: a CONTINUE_PROMPT reappearing
// here is precisely the regression this change fixes (two sets = two cache
// misses per entry), so a sixth name has to be a deliberate, argued change.
eq(Object.keys(prompts).sort().join(','), PROMPT_EXPORTS.slice().sort().join(','), 'prompts.js exports exactly these five names');
ok(!Object.hasOwn(prompts, 'CONTINUE_PROMPT'), 'the continuation set is gone: plan mode renders one section for its whole life');
eq(typeof prompts.policyText, 'function', 'policyText is still a function');
// 2026-11-29: renderChecklist went with the todos handover it served. Keeping it
// would be a second way to say "here is your checklist" that nothing calls.
eq(Object.hasOwn(prompts, 'renderChecklist'), false, 'renderChecklist is gone: the todos handover it served was deleted');
// A default export would be a second way to reach the same text, and nobody
// would keep the two in sync.
ok(!Object.hasOwn(prompts, 'default'), 'prompts.js carries no default export');

const MULTI_EXPORTS = ['MULTI_ID', 'withTeamTails'];
eq(
	Object.keys(multiPrompt).sort().join(','),
	MULTI_EXPORTS.slice().sort().join(','),
	'multi-prompt.js exports exactly these two names'
);
// 2026-11-16: the quota copies left with the quota mechanism itself. A brief or a
// tool description reappearing here would mean a second home for "how many calls
// are left" — the thing this change removed.
for (const gone of ['BUDGET_RECEIPT', 'budgetBrief', 'quotaToolDescription']) {
	ok(!Object.hasOwn(multiPrompt, gone), 'multi-prompt.js no longer exports ' + gone);
}
ok(!Object.hasOwn(multiPrompt, 'TEAM_TAILS'), 'TEAM_TAILS stays private: the splices are an implementation detail');
// The team variant is DERIVED, and nothing exports a pre-built copy of it: withTeamTails
// is the only seam, so there is no second constant for an edit to miss.
ok(!Object.hasOwn(multiPrompt, 'MULTI_SECTION_TEAM'), 'no pre-built team constant is exported: the splice below is the only one');

// ===========================================================================
// 2. the write-exemption paragraph (the two variants and their one difference)
// ===========================================================================
// Spelled out rather than imported: a check that reads the constant it is
// checking cannot notice the constant changing. 2026-12-08: the block is Chinese
// now, and the tool-free variant drops THREE lines (the whole ui-block family),
// not the one half-sentence it used to drop.
const TOGGLE_LINES = [
	'- ' + tick('create_ui_block') + ' —— 在 ' + tick('~/.dsh/ui-blocks/') + ' 下构建 UI 草稿；草稿属于规划材料。',
	'- ' + tick('list_pages') + ' —— 列出浏览器扩展正在上报的标签页，配合 ' + tick('capture_page') + ' 使用。',
	'- ' + tick('capture_page') + ' —— 抓取网页素材。'
].join('\n');
const WITHOUT_TOOL = [
	'以下几种非只读操作不属于执行，是被允许的。在 plan 模式下，允许以下操作用来协助 plan：',
	'- ' + tick('create_plan') + ' —— 编写计划文档本身；计划是规划产物，不是对系统的更改。',
	'- ' + tick('edit') + ' —— 对计划文档、现有的 ' + tick('~/.dsh/ui-blocks/*.uiblock') + ' 或 ' + tick('~/.dsh/ui-captures/') + ' 下生成的材料进行有针对性的修改。',
	'- ' + tick('write') + ' —— 替换上述文件之一。',
	'- 对内置浏览器的部分操作。'
].join('\n');
const FULL_SENTENCE = WITHOUT_TOOL.replace('- ' + tick('edit'), TOGGLE_LINES + '\n- ' + tick('edit'));
eq(prompts.UI_BLOCK_SENTENCE_WITHOUT_TOOL, WITHOUT_TOOL, 'the tool-free exemption is verbatim');
eq(prompts.UI_BLOCK_SENTENCE, FULL_SENTENCE, 'the full exemption is verbatim');
// The teeth: one substitution is all the section needs to swap variants, so the
// two strings may differ by those three lines and by nothing else.
eq(
	prompts.UI_BLOCK_SENTENCE.replace(TOGGLE_LINES + '\n', ''),
	prompts.UI_BLOCK_SENTENCE_WITHOUT_TOOL,
	'the two variants differ by exactly the three ui-block lines'
);
eq(
	count(prompts.UI_BLOCK_SENTENCE, TOGGLE_LINES),
	1,
	'the removed three-line block occurs once, so the swap cannot delete more than intended'
);
ok(prompts.UI_BLOCK_SENTENCE.includes(tick('create_ui_block')), 'the full variant names the ui-block tool, which is why the swap exists');
for (const gone of ['create_ui_block', 'list_pages', 'capture_page']) {
	ok(!WITHOUT_TOOL.includes(tick(gone)), 'the tool-free variant never names the absent tool: ' + gone);
}
ok(WITHOUT_TOOL.includes(tick('~/.dsh/ui-blocks/*.uiblock')), 'the tool-free variant still allows revising an existing draft');
ok(WITHOUT_TOOL.includes(tick('~/.dsh/ui-captures/')), 'both variants allow generated material under ui-captures');
ok(WITHOUT_TOOL.includes('进行有针对性的修改'), 'both variants say the change is targeted');
ok(WITHOUT_TOOL.includes(tick('create_plan')), 'the tool-free variant keeps the plan document half');
ok(WITHOUT_TOOL.endsWith('。'), 'the tool-free variant ends on a full stop');
ok(WITHOUT_TOOL.includes('对内置浏览器的部分操作'), 'both variants leave the in-product browser tools alone');
eq(count(WITHOUT_TOOL, '允许以下操作用来协助 plan'), 1, 'the tool-free variant states the rule once');
ok(!WITHOUT_TOOL.includes(', 。'), 'no orphaned comma left behind');
ok(!WITHOUT_TOOL.includes('\n\n'), 'the paragraph is still one block, not two');
ok(prompts.UI_BLOCK_SENTENCE.length > WITHOUT_TOOL.length, 'the tool-free variant is the shorter one');
// Stated as a boundary, never as an invitation.
for (const cheer of ['可以随意', '放心', '随便']) {
	ok(!WITHOUT_TOOL.includes(cheer), 'the exemption carries no encouraging phrasing: ' + cheer);
	ok(!prompts.UI_BLOCK_SENTENCE.includes(cheer), 'the full exemption carries no encouraging phrasing: ' + cheer);
}

// ===========================================================================
// 3. MODE_RULES — the ONE constant, and the paragraph sits in it once
// ===========================================================================
const E = prompts.MODE_RULES;
const D = prompts.CREATE_PLAN_DESCRIPTION;

const ENTRY_FREE = E.replace(prompts.UI_BLOCK_SENTENCE, prompts.UI_BLOCK_SENTENCE_WITHOUT_TOOL);

eq(count(E, prompts.UI_BLOCK_SENTENCE), 1, 'the plan section carries the exemption exactly once');
// Exactly-once is what makes the swap safe: a second copy would survive it and
// the tool-free prompt would still name the missing tool.
for (const gone of ['create_ui_block', 'list_pages', 'capture_page']) {
	ok(!ENTRY_FREE.includes(tick(gone)), 'ONE substitution removes the tool name from the plan section: ' + gone);
}
eq(count(ENTRY_FREE, prompts.UI_BLOCK_SENTENCE_WITHOUT_TOOL), 1, 'the swapped section carries the tool-free variant once');
eq(
	ENTRY_FREE.length,
	E.length - (prompts.UI_BLOCK_SENTENCE.length - prompts.UI_BLOCK_SENTENCE_WITHOUT_TOOL.length),
	'the swap changed the plan section by that paragraph and nothing else'
);
ok(ENTRY_FREE.includes('绝不能进行任何允许情况之外的编辑或非只读操作'), 'the swap leaves the blanket prohibition standing');

// --- entry set --------------------------------------------------------------
// Counted INSIDE the plan section: the multitask section carries a numbered list
// of its own (the foreground does four things now), and a whole-constant count
// would read that list as extra plan entries.
const PLAN_SECTION = E.slice(E.indexOf('## 当模式为 plan 时'), E.indexOf('## 当模式为 multitask 时'));
eq((PLAN_SECTION.match(/^\d+\. /gm) ?? []).length, 11, 'the entry set has its eleven numbered items');
eq((E.match(/^\d+\. /gm) ?? []).length, 15, 'and the multitask section contributes exactly its four (11 + 4)');
for (let n = 1; n <= 11; n++) ok(E.includes('\n' + n + '. '), 'entry item ' + n + ' is present');
ok(E.includes('通过调用 ' + tick('create_plan') + ' 工具来呈现计划'), 'entry names create_plan as how a plan is presented');
ok(E.includes('用 ' + tick('ask_user_question') + ' 向用户询问具体意图'), 'entry routes ambiguous intent through ask_user_question');
ok(E.includes('可以通过 ' + tick('subagent') + ' 工具并行启动只读子代理进行探索'), 'entry names this harness subagent tool for read-only research');
ok(E.includes('卡片会自动链接到它'), 'entry states the card links the plan body instead of pasting it');
ok(E.includes('不要把计划正文直接粘贴到你的回复中'), 'entry forbids pasting the plan body');
ok(E.includes('<mermaid_syntax>'), 'entry keeps the mermaid syntax block');
ok(!E.includes('exit_plan_mode'), 'the entry no longer names a tool this deployment does not install');
ok(!E.includes('may be used only to serve the plan'), 'the retired delegation paragraph stays out');
ok(E.includes('你绝不能进行任何允许情况之外的编辑或非只读操作'), 'the write ban is the section opening, and it is absolute');
ok(E.includes('只有用户能够切换模式'), 'the only-way-out sentence lives in the one section the model reads');
ok(E.includes('后续的反馈用于修订计划'), 'and says what later feedback is: a revision, not a go-ahead');
ok(E.includes('将其整合到计划文档中，而不是直接执行'), 'feedback is folded into the document instead of executed');
ok(E.includes('即使用户明确下达执行指令，也不构成批准'), 'an explicit order to execute is still not approval while the marker reads plan');

// --- the retired continuation must not come back as a second section --------
// Each line below used to be asserted against CONTINUE_PROMPT. That constant is
// gone, so the same absences are asserted against the one remaining section: the
// continuation reappearing shows up as one of these strings. Its four duplicated
// checks (question routing, delegation rule, only-way-out, blanket prohibition)
// are asserted in the entry-set block above, where those rules now live.
eq((E.match(/^- "/gm) ?? []).length, 0, 'the section carries no example list: the execution examples were the continuation\'s');
ok(!E.includes('Plan mode is still active'), 'no continuation opening: the section reads the same on every turn');
ok(!E.includes('To speed up initial research'), 'the retired entry-list variant stays gone');
ok(!E.includes('go ahead and do so'), 'the retired A3 go-ahead line stays gone');
ok(!E.includes('The ONLY time execution happens'), 'the conflicting execution sentence stays gone');

// --- ordering: the exemption is appended, never substituted ------------------
const RULES_ANCHOR = '11. Every question to the user';
const DELEGATION_RULE =
	'Never use them, or any other tool, to execute or implement the plan — even if the user asks you to.';
// One reminder block per section: the section is spliced in as a unit, and a
// half-open tag would swallow whatever follows in the system prompt.
eq(count(E, '<mode_rules>'), 1, 'the constant has one opening mode-rules tag');
eq(count(E, '</mode_rules>'), 1, 'the constant has one closing mode-rules tag');
ok(E.trimEnd().endsWith('</mode_rules>'), 'the constant closes mode_rules at the very end');
ok(!E.includes('<system_reminder>'), 'the plan-only reminder wrapper is gone: all three modes read this one block');
// The exemption is appended AFTER the rules, never spliced into them: appending
// is what lets the rules keep their wording.
ok(E.indexOf(RULES_ANCHOR) < E.indexOf(prompts.UI_BLOCK_SENTENCE), 'the plan section appends the exemption after its rules');
// The delegation paragraph is retired (rule 5 plus the blanket prohibition carry
// it now); with only one section left, nothing may reintroduce it verbatim.
ok(!E.includes(DELEGATION_RULE), 'the retired delegation rule stays out of the section');
ok(!E.includes('Rules:'), 'and so does the continuation rule list it lived in');

// --- variants that must stay out (the section and the tool description) -----
// One section now, so each banned variant is checked against two texts instead
// of three. The two continuation markers are listed too: the retired set is the
// variant most likely to creep back, so its absence is asserted systematically.
const BANNED = [
	'<begin_plan_mode/>',
	'Current plan mode progress',
	'<concrete_plans>',
	'<build_with_multitask_instructions>',
	'SwitchMode',
	'AskQuestion',
	'mcp_create_plan',
	'CreatePlan',
	'# Examples',
	'When NOT to execute the plan'
];
for (const banned of BANNED) {
	for (const [label, text] of [['ENTRY_PROMPT', E], ['CREATE_PLAN_DESCRIPTION', D]]) {
		ok(!text.includes(banned), label + ' must not contain ' + banned);
	}
}

// --- the plan's two headings, named once for this whole section -------------
const OVERVIEW_HEADING = '## 方案设计';
const DETAIL_HEADING = '## 技术细节';
const CHECKLIST_HEADING = '## 执行清单';

// --- the tool description: short, and it points at the ONE shape spec -------
// 2026-10-24 (planv3): the description used to BE the spec. It now defers to the
// plan-mode instructions in ENTRY_PROMPT, so these lines check the pointer plus
// few rules the tool still owns; the body rules themselves are asserted against
// the entry set below. A description that quietly grew a second copy of them is
// the drift this split exists to prevent, so the moved rules are asserted ABSENT
// here, not merely unasserted.
ok(D.includes('Use this tool to create a concise plan'), 'description opens by saying what the tool is for');
ok(D.includes('at the end of the planning phase'), 'description says when to call it');
ok(D.includes('once the shape of the change is settled'), 'description pins the end of planning to a settled shape');
ok(D.includes('finalize and store the plan'), 'description says the call stores the plan');
ok(D.includes('The first line MUST BE A TITLE'), 'description pins the title rule');
ok(D.includes('a plan without one is rejected'), 'description says the title is enforced, not advised');
ok(
	D.includes("The document's shape is fixed by the plan-mode instructions"),
	'description hands the shape to the plan-mode instructions instead of restating it'
);
ok(!D.includes(tick('todos')), 'the description no longer names a todos argument at all (2026-11-23)');
ok(D.includes('The execution checklist is a section of the plan BODY, not a field of this call'),
	'description points the checklist at the body, never at a parameter');
ok(D.includes('write it into the markdown as its own section'), 'description says the checklist is markdown in the body');
ok(D.includes('one line per item'), 'description caps an item at one line');
ok(D.includes('The file is the single source of truth'), 'description names the file as the one source');
ok(D.includes('a later edit, the card, and the Build click all read the body'),
	'description says the edit, the card and the Build click all read the body');
ok(!D.includes('create_ui_block'), 'the description never names the ui-block tool');
ok(!D.includes(prompts.UI_BLOCK_SENTENCE), 'the description never carries the write exemption');
ok(!D.includes('implementation details'), 'the description no longer closes on an implementation-detail focus line');
ok(!D.includes('UPDATING THE PLAN:'), 'the update rules left the description for the plan-mode entry set');
ok(!D.includes('read and edit'), 'the read-and-edit revision rule moved with them');
ok(!D.includes('ask_user_question'), 'so did the question rule: the entry set owns it');
ok(
	!D.includes(OVERVIEW_HEADING) && !D.includes(DETAIL_HEADING),
	'and the two section headings are not restated here'
);
ok(!D.includes(CHECKLIST_HEADING), 'nor is the checklist heading');

// --- the plan's shape: ONE sketch, inside the entry set ----------------------
// 2026-10-24 (planv4): the fixed <plan_document> spec is gone. The model did not
// follow a mandatory section list, so the prompt now sketches a shape in one
// prose paragraph ("an extra section is fine") and fixes the voice separately.
// These lines assert the sketch's anchors, and that the retired hard rules did
// not creep back in: absence is asserted, not merely left unasserted.
const SHAPE_OPEN = '计划的大致结构';
const SHAPE_CLOSE = '再次调用工具会创建第二个文件。已派发的计划已关闭：见第 11 条。';
eq(count(E, SHAPE_OPEN), 1, 'the plan shape is sketched once');
eq(count(E, SHAPE_CLOSE), 1, 'and closed once');
const SHAPE_AT = E.indexOf(SHAPE_OPEN);
const DOC = E.slice(SHAPE_AT, E.indexOf(SHAPE_CLOSE) + SHAPE_CLOSE.length);
ok(DOC.length > 200, 'the sketch is the real spec, not a stub');
ok(SHAPE_AT > E.indexOf(RULES_ANCHOR), 'the sketch follows the numbered rules');
ok(SHAPE_AT < E.indexOf(prompts.UI_BLOCK_SENTENCE), 'and precedes the write exemption');
// The two headings are still named, verbatim, once each.
eq(count(E, OVERVIEW_HEADING), 1, 'the sketch names the design heading exactly once, verbatim');
eq(count(E, DETAIL_HEADING), 1, 'the sketch names the detail heading exactly once, verbatim');
ok(DOC.includes('长度视改动需求而定'), 'the sketch names the usual minimum');
ok(DOC.includes('可以增加一个额外章节'), 'one extra section is allowed when the change needs it');
ok(DOC.includes('但应保持简短'), 'while capping that extra section, and only it');
ok(!DOC.includes('不超过两节'), 'the two-section ceiling is gone');
ok(!DOC.includes('不要写太长'), 'the short-it-down nudge is gone');
// 2026-12-08: the design section is 方案设计 and its job flipped from
// "one-line overview" to "the plan itself". The old phrase is what made it read
// as a summary, so its absence is asserted, not just left unasserted.
ok(DOC.includes('这是计划本身，而不是计划摘要'), 'the design section is the plan itself, never a summary of it');
ok(DOC.includes('说明具体会实现什么样的效果') && !DOC.includes('一两句概括改动'),
	'the design section says what the change will achieve, not the retired one-line overview phrase');
ok(DOC.includes('具体的篇幅视情况而定') && DOC.includes('表达清楚需求即可') && !DOC.includes('越短越好'),
	'the design section has no word limit and stays as specific as the change requires');
ok(DOC.includes('但不要口语化') && !DOC.includes('越口语越好'),
	'the design section keeps the one voice rule: plain, not colloquial');
// The detail section: one anchor per line, each with its own check.
ok(DOC.includes('逐行给出锚点'), 'the detail section is one anchor per line');
ok(!DOC.includes('最多八条'), 'the eight-line cap is gone');
ok(DOC.includes(tick('file:line')), 'an anchor starts with file:line');
ok(DOC.includes('说明现状 -> 改动后状态'), 'an anchor names the change it makes');
ok(DOC.includes('以及如何验证'), 'an anchor says how it is verified');
ok(DOC.includes('写给执行者看，而不是给读者看'), 'the detail section says who it is for');
ok(DOC.includes('追求精确，而非简短'), 'and that precision beats brevity there');
ok(DOC.includes('长度视改动需求而定'), 'so it may be as long as the change needs');
ok(DOC.includes('不要把属于方案设计的内容放到这里'), 'the design stays in 方案设计, not here');
ok(DOC.includes('这都是一份失败的计划'), 'and offloading the design into it is named as a failure');
ok(!DOC.includes('永不贴代码'), 'the detail-section code-paste ban is gone');
ok(DOC.includes('执行清单作为正文中的一个独立章节，每项占一行'),
	'the checklist is a section of the plan document, never a tool argument');
ok(!E.includes(CHECKLIST_HEADING), 'the prompt never asks for an execution checklist inside the body');
// Revision stays a file edit, not a second plan.
ok(DOC.includes('要修改尚未派发的计划，请直接读取并编辑文件本身'), 'the sketch sends a revision to the file in place');
ok(DOC.includes('再次调用工具会创建第二个文件'), 'the sketch says a second call makes a second file');
// A dispatched plan is closed: the rule and the reason that makes it credible.
ok(E.includes('frontmatter 中带有 dispatched 标记的计划文件已关闭'), 'entry forbids editing a dispatched plan');
ok(E.includes('两个 Build 按钮再也不会出现'), 'and gives the reason: the card stays Dispatched and the buttons never return');
ok(E.includes('新文件会获得自己的卡片和自己的按钮'), 'and names the way out: a new plan is a new file');
ok(E.includes('除非该计划已经派发'), 'the re-display fallback is scoped to undispatched plans');
ok(DOC.includes('已派发的计划已关闭：见第 11 条'), 'the shape paragraph points at item 11 instead of quietly contradicting it');
ok(!E.includes(tick('[backend/src/foo.ts](backend/src/foo.ts)')), 'the markdown-link example left with the fixed spec');
for (const marker of ['不做：', '复用：', '前提：']) {
	ok(!DOC.includes(marker), 'the optional decision marker left with the fixed spec: ' + marker);
}
ok(!E.includes('No emojis'), 'the no-emoji rule left with the fixed spec');

// --- the voice constraint (2026-12-08: Chinese wording) ---------------------
// Concise is not colloquial: the one register rule the prompt carries. Each
// phrase below is load-bearing, and the three colloquial tells stay named.
ok(E.includes('语言风格：平实、陈述式'), 'the prompt pins the register: plain and declarative');
ok(E.includes('简洁不等于口语化'), 'and says brevity does not license a spoken voice');
ok(E.includes('只陈述事实和将要发生的变化'), 'the register is defined by what it states');
for (const aside of ['不要出现口头插话', '反问句', '不要第二人称闲聊', '不要夸大宣传']) {
	ok(E.includes(aside), 'the voice rule names it: ' + aside);
}
for (const marker of ['说白了', '其实', '你看']) {
	ok(E.includes(marker), 'the colloquial tell is named: ' + marker);
}
// --- the numbered rules the model acts on -----------------------------------
ok(E.includes('不编造信息，进行推导时要有对应的依据'), 'item 5 marks an unknown instead of inventing a fact');
ok(E.includes('亲自仔细调研相关的代码'), 'item 2 sends the model to the codebase itself');
ok(E.includes('用 ' + tick('ask_user_question') + ' 向用户询问具体意图'), 'item 3 routes ambiguous intent through ask_user_question');
ok(E.includes('对话中的「好的/同意」不代表批准执行'), 'item 8: a yes in chat approves nothing');
ok(E.includes('将确认后的决定整合进计划并重新提交'), 'item 8 folds the confirmation into the plan instead of starting work');
ok(E.includes('在规划阶段不要使用 ' + tick('todo_write')), 'item 9 keeps the checklist out of the planning pass');
ok(E.includes('具体的篇幅视情况而定'), 'item 11 keeps the plan proportional');
ok(!E.includes('this deployment does not install it'), 'the retired exit_plan_mode sentence stays out of the entry set');

// ===========================================================================
// 4. policyText — ONE answer, whatever the mode and whatever the header
// ===========================================================================
// 2026-10-29 (stable prefix): the answer stopped depending on the mode at all.
// A mode-dependent section is exactly what made a switch invalidate the cached
// prefix, so "ignores both arguments" is the invariant these lines pin.
eq(prompts.policyText('plan', null), E, 'plan mode with no header yet -> the constant');
eq(prompts.policyText('plan', 'default'), E, 'header said default -> the same constant');
eq(prompts.policyText('plan', 'plan'), E, 'header already said plan -> the SAME constant: there is no second set');
eq(prompts.policyText('plan', 'multi'), E, 'any other header value -> the same constant too');
eq(prompts.policyText('plan', undefined), E, 'an absent header -> the same constant');
eq(
	prompts.policyText('plan', 'plan'),
	prompts.policyText('plan', null),
	'the section is byte-identical on the entry turn and every turn after it'
);
eq(prompts.policyText.length, 2, 'the 2-arg signature is kept: callers still pass the header, it just selects nothing');
eq(prompts.policyText(null, null), E, 'an absent mode -> the whole constant, so default is never textless');
eq(prompts.policyText('multi', 'multi'), E, 'multitask mode -> the same constant');
eq(prompts.policyText('multi', null), E, 'multitask mode without a header -> the same constant');
eq(prompts.policyText('default', 'default'), E, 'the default mode -> the same constant');
eq(prompts.policyText('', ''), E, 'the empty mode -> the same constant');
eq(prompts.policyText('PLAN', 'plan'), E, 'a case variant -> the same constant: nothing selects on the string');
eq(prompts.policyText('plan ', 'plan'), E, 'and neither does whitespace');
// One answer across the whole cross product: never a fragment, never a variant
// chosen by the caller. The section applies the create_ui_block substitution
// itself, after this call, so policyText stays the pure constant.
const answers = new Set();
for (const mode of ['plan', 'multi', 'default', null, '', 'cursor-plan', 'PLAN', 'plan ']) {
	for (const header of [mode, null, undefined, 'plan', 'default']) answers.add(prompts.policyText(mode, header));
}
eq(answers.size, 1, 'every mode/header pair answers exactly the same text');
eq([...answers][0], E, 'and that text is the constant itself, not a copy');
eq(prompts.policyText('plan', 'plan').length, E.length, 'the answer is the constant itself, not a copy');
eq(prompts.policyText('plan', null).length, E.length, 'and the same answer measures the same');

// ===========================================================================
// 5. MULTI_ID / the multitask section of MODE_RULES and its derived team variant
// ===========================================================================
// The multitask rules have exactly ONE home: the multitask section of prompts.js
// MODE_RULES, which is what `cursorPlan:policy` (order 502) renders. A second copy
// used to live in multi-prompt.js as MULTI_SECTION, feeding a `mode:policy` section
// that renders '' — text that never reached the model while looking authoritative.
// It is gone, so every assertion below slices the LIVE constant instead: what is
// pinned here is the text the model actually reads.
const RULES = prompts.MODE_RULES;
const MULTI_HEAD = '## 当模式为 multitask 时';
const MULTI_END = '\n\n</mode_rules>';
const BASE = RULES.slice(RULES.indexOf(MULTI_HEAD), RULES.indexOf(MULTI_END));
const TEAM = multiPrompt.withTeamTails(BASE);
const OPENING = MULTI_HEAD;
eq(multiPrompt.MULTI_ID, 'multi', 'MULTI_ID is the persisted mode id; renaming it orphans every session');
eq(build.BUILD_TARGETS.multi, multiPrompt.MULTI_ID, 'the Build button and the mode id agree on "multi"');

ok(BASE.startsWith(OPENING), 'the multitask section opens with the heading that names its mode');
ok(BASE.length > 0, 'the multitask section is found in the constant, not empty');
ok(BASE.includes('绝不要在等待运行中的子代理完成时挂起或休眠'), 'the section forbids waiting on a running worker');
ok(BASE.includes('你自己不亲自动手，把所有的事情委派给子代理'), 'the section forbids doing the work in the foreground');
ok(BASE.includes('不需要工具的、或者记忆里已有答案的一句话问题，直接答'), 'the one exception is closed: no second way to work in the foreground');
ok(BASE.includes('派完就停'), 'the section ends the turn after dispatching');
// 2026-12-08: the dispatch-paperwork paragraph (acceptance criteria, the worker's
// own todo list, no self-review) left the section. Its absence is asserted so a
// later edit cannot quietly reintroduce a rule the section stopped making.
ok(!BASE.includes('验收条件写在派单里'), 'the retired dispatch-paperwork paragraph stays out');
ok(!BASE.includes('每个 worker 开工前先有自己的 todo 清单'), 'the retired worker-todo paragraph stays out');
ok(!BASE.includes('你不复核'), 'the retired no-self-review paragraph stays out');
ok(!BASE.includes('零次或一次调用'), 'the old "zero or one call" escape hatch is gone');
ok(!BASE.includes('[section:'), 'extractor section tags never reach the prompt');
ok(/\S$/.test(BASE), 'the section does not end mid-sentence');
// --- what the memory paragraph is for ---------------------------------------
ok(BASE.includes('对记忆的操作是你在 multitask 模式下唯一亲自负责的职责'),
	'the memory paragraph names the one duty this agent keeps for itself');
ok(!BASE.includes('子代理用完就散'), 'the retired "disbanded after use" sentence is gone');
for (const retired of ['**先看队伍，再派活。**', '**复用看的是活的性质，不是任务的相似度。**',
	'**队伍里的人各有各的用法。**', '**子代理的上下文是它自己的。**', '起名也按性质来']) {
	ok(!BASE.includes(retired), 'the retired reuse paragraph is gone: ' + retired);
}
// The three paragraphs that replaced them, and what each one has to say.
ok(BASE.includes('因此派活要用 ' + tick('subagent_fork')), 'the fork paragraph names subagent_fork as the dispatch');
ok(BASE.includes('这个工具派发的子代理具有你当前的全部上下文'), 'it says what the fork buys: the context is already there');
ok(BASE.includes('相当于另一个你自己'), 'and what that makes the child: another you');
	ok(BASE.includes('不要刻意追求并行。'), 'the parallelism paragraph keeps its opening');
ok(BASE.includes('该模式的核心是把前台的连贯任务先放到后台'), 'it says the point is moving the work backstage');
ok(BASE.includes('用 ' + tick('subagent_fork') + ' 把自己复制为一个 worker'), 'it names the fork as the way to do that');
ok(BASE.includes('并行不是目标，把整段活挪出前台才是。'), 'and closes on the goal, not on parallelism');
ok(BASE.includes('派之前看一眼现在有谁在跑'), 'the roster sentence survives as a before-you-dispatch step');

// --- the Agent Teams sentence is SPLICED per host, not baked in (v6) --------
// The constant carries no board sentence at all, so a host without
// `team_task_create` never reads a claim about a board; multi-prompt splices
// one sentence behind the roster paragraph when the host mounts the tool.
const ANCHOR_ROSTER = '而不是另起一个。';
const BOARD_SENTENCE = ' 装了 Agent Teams 的实例还挂着一块共享任务板：把要做的事写成 '
	+ tick('team_task_create') + ' 条目，派单时告诉子代理去板上认领。';
eq(count(BASE, BOARD_SENTENCE), 0, 'the constant carries NO board sentence: it is spliced per host');
eq(count(BASE, '共享任务板'), 0, 'and not even the phrase, in any wording');
eq(count(TEAM, BOARD_SENTENCE), 1, 'the spliced variant carries it exactly once');
eq(count(TEAM, '共享任务板'), 1, 'exactly one board sentence in the team variant');
eq(multiPrompt.withTeamTails(BASE), TEAM, 'the exported splice is the one that produces the team variant');
const RULES_TEAM = multiPrompt.withTeamTails(RULES);
ok(RULES_TEAM !== RULES, 'applying it to the merged constant actually changes the text');
eq(Buffer.byteLength(RULES_TEAM, 'utf8') - Buffer.byteLength(RULES, 'utf8'), Buffer.byteLength(BOARD_SENTENCE, 'utf8'), 'the variant is exactly the board sentence longer');
eq(count(RULES_TEAM, BOARD_SENTENCE), 1, 'the merged team variant carries it exactly once');
eq(RULES_TEAM.split(BOARD_SENTENCE).join(''), RULES, 'stripping the tail reconstructs MODE_RULES byte for byte');
const at = (text, anchor) => text.indexOf(anchor);
ok(at(TEAM, BOARD_SENTENCE) > at(TEAM, ANCHOR_ROSTER), 'it lands right after the roster sentence it belongs to');
	ok(at(TEAM, BOARD_SENTENCE) > at(TEAM, '派之前看一眼现在有谁在跑'), 'it lands inside the closing paragraph, right after the roster anchor');
eq(count(BASE, ANCHOR_ROSTER), 1, 'the splice anchor is a single occurrence in the constant');
eq(count(TEAM, ANCHOR_ROSTER), 1, 'and the splice did not duplicate it');

// Where the three long English tails used to go, the section now says what the
// board is for in one Chinese sentence, and nothing else.
for (const retired of ['not a waiting room', 'not over-decomposition', 'This holds for teammates too',
	'When the user explicitly asks for Agent Teams']) {
	eq(count(BASE, retired), 0, 'the retired English team tail is gone: ' + retired);
}
ok(!BASE.includes('spawn_teammate'), 'the section never names spawn_teammate');
// The whole source file, not just the constant: an old tail cannot come back in
// a comment-free literal either.
const promptsSource = readFileSync(new URL('./lib/prompts.js', import.meta.url), 'utf8');
eq(promptsSource.split('spawn_teammate').length - 1, 0, 'prompts.js never names spawn_teammate anywhere');

// --- the byte budget, both variants -------------------------------------------
// The literal as written in prompts.js (the ui-block placeholder left
// unexpanded) is what the plan's code block measures: 12,782 bytes without the
// board sentence; spliced, 12,936 (2026-12-03: +816 for the dispatched-plan rule;
// 2026-12-05: +276 for plan-mode stop-exploring, single-approach, and reuse hints;
// 2026-12-07: +175 for the dispatched-plan-is-out-of-the-card-choice premise).
// The multitask section is 5,763 / 5,917
// (2026-11-30: -2,463 of retire-work removed, +1,155 of fork-first text).
const literal = RULES.replace(prompts.UI_BLOCK_SENTENCE, '${UI_BLOCK_SENTENCE}');
const literalTeam = RULES_TEAM.replace(prompts.UI_BLOCK_SENTENCE, '${UI_BLOCK_SENTENCE}');
	eq(Buffer.byteLength(literal, 'utf8'), 10393, 'the constant is 10,393 bytes (0.7.2 Chinese prompt): no board sentence baked in');
	eq(Buffer.byteLength(literalTeam, 'utf8'), 10547, 'the spliced text is 10,547 bytes');
	eq(Buffer.byteLength(BASE + MULTI_END, 'utf8'), 3841, 'the multitask section is 3,841 bytes of the constant');
	eq(Buffer.byteLength(TEAM + MULTI_END, 'utf8'), 3995, 'and 3,995 bytes spliced');
eq(count(literal, '${UI_BLOCK_SENTENCE}'), 1, 'exactly one substitution point is left in the literal');

// ===========================================================================
// 6. the quota mechanism is gone from the model-facing text (2026-11-16)
// ===========================================================================
// The per-Agent call quota, the `request_more_edits` tool and the per-stretch
// budget receipt were removed on purpose: the constraint is the prompt now, not a
// counter that refuses calls. Nothing the model reads may still promise a budget
// or invite a request for more, so the words themselves are the assertion.
for (const word of ['request_more_edits', 'tool-call budget', 'budget', 'quota', 'spent', 'refreshed —']) {
	eq(count(RULES, word), 0, 'MODE_RULES never mentions the removed quota mechanism: ' + word);
}

// ===========================================================================
// 7. the two Build buttons (lib/build.js)
// ===========================================================================
const HANDOFF =
	'When you delegate, dispatch each worker with `subagent_fork`'
	+ ' — the child already carries this conversation, so its prompt holds this job and its acceptance criteria,'
	+ ' not the background it can already see.'
	+ ' Give it the plan file path, the part it owns, and its own slice of the checklist written into the prompt'
	+ ' — and have it read the plan file itself; never paste the plan body into a worker prompt.'
	+ ' Start every worker prompt with this order: before you touch anything, write those items as your own todo list,'
	+ ' then work through it in order and keep it current.'
	+ ' Keep the checklist in the workers\' hands: do not write your own todo list in this conversation'
	+ ' — the main thread assigns work and reports back.';
// 2026-11-30: the reuse note is GONE. Multi now ends on the handoff sentence,
// which is where the message should stop: reuse is not this mode's subject any
// more, the fork hands each worker the conversation itself.
const OLD_BASE = 'Implement the plan as specified.'
	+ ' The plan file is in your context history; the plan body is NOT.'
	+ ' Read it before you start, do NOT edit the plan file itself, and do NOT create a new plan'
	+ ' — the plan file stays for reference.';
// 2026-11-23: Default stopped being "the base and nothing else". The checklist
// it used to receive as a staged `todo/write` is now a section of the plan body,
// so the click carries ONE extra sentence asking the agent to build its own list.
const DEFAULT_TAIL = ' Start by turning the plan\'s execution-checklist section into your own todo list (`todo_write`), then execute it.';
const OLD_DEFAULT = 'The user clicked "Build in Default". ' + OLD_BASE + DEFAULT_TAIL;
const OLD_MULTI = 'The user clicked "Build in Multi". ' + OLD_BASE;
// Frozen on lib/build.js: any change to the Default message is a change to what
// every Default click says. The digest was re-frozen after the one intended edit
// (the checklist sentence above); a second edit must show up as a red line here.
const OLD_DEFAULT_SHA256 = 'f57b7e2aaa42d272b1d5970cda60584d433a022403f47486e7162d33e93c4d0c';
const OLD_MULTI_SHA256 = '54a4a8a2c498e361f4ca94bf82bb66368d4d6b9f6186416eaaab47b352c85179';

eq(build.BUILD_PATH, '/api/dsh-cursor-modes/build', 'the Build bridge path is the exact route the card posts to');
ok(Object.isFrozen(build.BUILD_TARGETS), 'BUILD_TARGETS is frozen: a route mapping is not runtime state');
ok(Object.isFrozen(build.BUILD_LABELS), 'BUILD_LABELS is frozen');
eq(JSON.stringify({ ...build.BUILD_TARGETS }), JSON.stringify({ multi: 'multi', default: 'default' }), 'BUILD_TARGETS maps each button to the mode switch stages');
eq(
	JSON.stringify({ ...build.BUILD_LABELS }),
	JSON.stringify({ multi: 'Build in Multi', default: 'Build in Default' }),
	'BUILD_LABELS are the two button labels the user actually pressed'
);
eq(Object.keys(build.BUILD_TARGETS).sort().join(','), 'default,multi', 'exactly two choices exist');

const defaultText = build.buildText('default');
const multiText = build.buildText('multi');

eq(defaultText, OLD_DEFAULT, 'Build in Default is the base plus the one checklist sentence, byte-for-byte');
eq(sha256(defaultText), OLD_DEFAULT_SHA256, 'Build in Default\'s sha256 matches the frozen digest');
eq(defaultText.length, 372, 'Build in Default has the length that digest implies');
ok(multiText.includes(HANDOFF), 'Build in Multi carries the handoff sentence in full');
eq(count(multiText, HANDOFF), 1, 'Build in Multi carries the handoff sentence exactly once');
ok(!defaultText.includes(HANDOFF), 'Build in Default does not carry the handoff sentence');
ok(!defaultText.includes('When you delegate'), 'Build in Default never mentions delegating');
// The two promises the handoff grew (2026-10-24): the worker is handed its own
// slice of the checklist through `todos`, and the main thread keeps none itself.
ok(
	multiText.includes('its own slice of the checklist written into the prompt'),
	'multi hands each worker its checklist slice in the prompt — there is no todos argument any more'
);
ok(multiText.includes('write those items as your own todo list'), 'multi orders the worker to build its own todo list before it starts');
ok(multiText.includes('keep it current'), 'and to keep that list current while it works');
eq(multiText.includes('as the subagent `todos` argument'), false, 'the deleted todos argument is gone from the tail');
ok(
	multiText.includes('do not write your own todo list in this conversation'),
	'multi forbids the main thread from keeping its own todo list'
);
ok(multiText.includes('the main thread assigns work and reports back'), 'multi names who does what: workers work, the main thread assigns');
ok(defaultText.includes('execution-checklist section into your own todo list'), 'Build in Default asks for its OWN todo list');
for (const forbidden of ['slice of the checklist', 'subagent `todos` argument', 'the workers\' hands']) {
	ok(!defaultText.includes(forbidden), 'Build in Default never mentions the handoff: ' + forbidden);
}
eq(multiText, OLD_MULTI + ' ' + HANDOFF, 'Build in Multi is the old text plus one space and the handoff');
ok(!multiText.includes('rewrite only its description'), 'the retired reuse note is gone from the Multi message');
ok(!multiText.includes('Its name stays as it is'), 'and so is the sentence that explained the rename rule');
ok(multiText.includes(OLD_MULTI + ' When you delegate'), 'exactly one space joins the instruction and the handoff — no welding into one command');
eq(multiText.replace(' ' + HANDOFF, ''), OLD_MULTI, 'stripping the tail leaves the old multi text');
// "Multi" is two characters shorter than "Default", so the delta is the tail
// plus one space minus that: anything else means a second edit slipped in.
const LABEL_DELTA = build.BUILD_LABELS.default.length - build.BUILD_LABELS.multi.length;
eq(LABEL_DELTA, 2, 'the label delta is measured, not assumed');
eq(
	multiText.length - defaultText.length,
	1 + HANDOFF.length - LABEL_DELTA - DEFAULT_TAIL.length,
	'the only differences are the label word, the handoff tail and the one Default sentence'
);
ok(sha256(multiText) !== OLD_MULTI_SHA256, 'the multi text is no longer the silent pre-change rendering');
eq(sha256(multiText), sha256(OLD_MULTI + ' ' + HANDOFF), 'multi hashes as old multi plus exactly the handoff tail');
ok(multiText.startsWith('The user clicked "Build in Multi".'), 'multi still opens with the clicked label line');
ok(defaultText.startsWith('The user clicked "Build in Default".'), 'default still opens with the clicked label line');
eq(
	multiText.slice(multiText.indexOf(OLD_BASE)),
	OLD_BASE + ' ' + HANDOFF,
	'the shared base is byte-identical in both messages; only the tail follows it'
);
ok(
	multiText.indexOf(OLD_BASE) < multiText.indexOf(HANDOFF),
	'the base comes before the handoff tail'
);

// --- every promise the base carries survives in BOTH buttons ----------------
for (const promise of [
	'The plan file is in your context history; the plan body is NOT.',
	'Read it before you start',
	'do NOT edit the plan file itself',
	'do NOT create a new plan'
]) {
	ok(defaultText.includes(promise), 'default keeps the promise: ' + promise);
	ok(multiText.includes(promise), 'multi keeps the promise: ' + promise);
}

// --- the message a click leaves behind --------------------------------------
const message = build.buildMessage('default');
eq(message.role, 'user', 'a Build click is a USER message: the switch only applies a staged mode to one');
ok(Array.isArray(message.content) && message.content.length === 1, 'the message is one content part');
eq(message.content[0].type, 'text', 'that part is text');
eq(message.content[0].text, defaultText, 'the message body is buildText(choice)');
eq(message.source.kind, 'cursor-plan', 'the message is stamped as this plugin\'s notice');
eq(message.source.form, 'notice', 'the form is notice, the shape the retired command path used');
eq(message.source.summary, 'The user clicked Build in Default.', 'the summary names the button in the projection');
ok(typeof message.id === 'string' && message.id.length > 0, 'the message carries an id');
const multiMessage = build.buildMessage('multi');
eq(multiMessage.content[0].text, multiText, 'the multi message body is the multi text');
eq(multiMessage.source.summary, 'The user clicked Build in Multi.', 'the multi summary names the multi button');
ok(multiMessage.id !== message.id, 'two clicks are two messages, not one replayed id');

// --- the bridge route -------------------------------------------------------
const routes = build.makeBuildRoutes({ get: () => undefined }, createState());
eq(
	routes.map((route) => route.path).join(','),
	[build.BUILD_PATH, build.PLAN_STATE_PATH].join(','),
	'the build half registers the build POST and the plan-state GET'
);
ok(routes.every((route) => route.kind === 'exact'), 'both build-half routes are exact paths');
eq(routes[0].kind, 'exact', 'the route is exact: a prefix match would swallow neighbours');
eq(routes[0].path, build.BUILD_PATH, 'the route is registered at BUILD_PATH');
eq(typeof routes[0].handler, 'function', 'the route has a handler');

/** The smallest request the handler reads: method, peer address, headers, body. */
function fakeRequest(options) {
	const opts = options || {};
	const body = opts.body === undefined ? Buffer.from('{}', 'utf8') : opts.body;
	return {
		method: opts.method || 'POST',
		socket: { remoteAddress: opts.remote === undefined ? '127.0.0.1' : opts.remote },
		headers: Object.assign({ host: '127.0.0.1:4000' }, opts.headers || {}),
		async * [Symbol.asyncIterator]() {
			yield body;
		}
	};
}
function fakeResponse() {
	const res = { status: 0, headers: undefined, body: '' };
	res.writeHead = (status, headers) => {
		res.status = status;
		res.headers = headers;
		return res;
	};
	res.end = (chunk) => {
		res.body = chunk === undefined ? '' : String(chunk);
		return res;
	};
	res.json = () => JSON.parse(res.body);
	return res;
}
async function callBuild(handler, options) {
	const res = fakeResponse();
	await handler(fakeRequest(options), res);
	return res;
}
const body = (value) => Buffer.from(JSON.stringify(value), 'utf8');

{
	const steered = [];
	const live = build.makeBuildRoutes({ get: (id) => (id === 'live' ? { steer: (m) => steered.push(m) } : undefined) }, createState())[0];
	const res = await callBuild(live.handler, { body: body({ sessionId: 'live', choice: 'multi' }) });
	eq(res.status, 200, 'a live session and a known choice answers 200');
	eq(
	JSON.stringify(res.json()),
	JSON.stringify({ ok: true, value: { sessionId: 'live', choice: 'multi', mode: 'multi', dispatched: false } }),
	'the success body reports the staged mode, and that no plan file was stamped (no planFile sent)'
);
	eq(steered.length, 1, 'the click steers exactly one message');
	eq(steered[0].content[0].text, multiText, 'the steered message is the multi Build text');
	eq(res.headers['content-type'], 'application/json; charset=utf-8', 'the bridge answers JSON, never a transport error');
	eq(res.headers['referrer-policy'], 'no-referrer', 'the bridge sets no-referrer like every other route');
}
{
	const res = await callBuild(build.makeBuildRoutes({ get: () => undefined }, createState())[0].handler, {
		body: body({ sessionId: 'gone', choice: 'default' })
	});
	eq(res.status, 409, 'a session with no live agent is refused');
	eq(res.json().code, 'session-not-live', 'and the refusal has its own code');
	eq(res.json().ok, false, 'a refusal is never reported as ok');
}
{
	const res = await callBuild(build.makeBuildRoutes({ get: () => undefined }, createState())[0].handler, {
		body: body({ sessionId: 'live', choice: 'sideways' })
	});
	eq(res.status, 400, 'an unknown choice is a malformed request');
	eq(res.json().code, 'unknown-choice', 'with the unknown-choice code');
	ok(res.json().message.includes('multi') && res.json().message.includes('default'), 'the refusal lists the valid choices');
}
{
	const handler = build.makeBuildRoutes({ get: () => undefined }, createState())[0].handler;
	eq((await callBuild(handler, { body: Buffer.from('not json', 'utf8') })).json().code, 'malformed-request', 'unparseable JSON is refused before anything else');
	eq((await callBuild(handler, { body: Buffer.from('[]', 'utf8') })).status, 400, 'a JSON array body is refused: a choice needs an object');
	eq((await callBuild(handler, { body: body({ choice: 'default' }) })).json().code, 'malformed-request', 'a missing sessionId is refused');
	eq((await callBuild(handler, { body: body({ sessionId: '', choice: 'default' }) })).status, 400, 'an empty sessionId is refused');
	eq((await callBuild(handler, { body: body({ sessionId: 42, choice: 'default' }) })).status, 400, 'a non-string sessionId is refused');
	// Oversized: the cap exists so a stray large body cannot pin the bridge.
	eq((await callBuild(handler, { body: Buffer.alloc(9000, 32) })).json().code, 'malformed-request', 'an oversized body is refused, not buffered');
}
{
	const handler = build.makeBuildRoutes({ get: () => undefined }, createState())[0].handler;
	const res = await callBuild(handler, { method: 'GET', body: Buffer.from('{}', 'utf8') });
	eq(res.status, 405, 'GET is refused: the bridge is POST only');
	eq(res.json().code, 'method-not-allowed', 'with the method-not-allowed code');
}
{
	// Loopback only: the harness binds loopback today, and this keeps the bridge
	// closed even if that ever changes.
	const handler = build.makeBuildRoutes({ get: () => undefined }, createState())[0].handler;
	const res = await callBuild(handler, { remote: '10.0.0.5', body: body({ sessionId: 'live', choice: 'multi' }) });
	eq(res.status, 403, 'a non-loopback peer is refused');
	eq(res.json().code, 'loopback-only', 'with the loopback-only code');
	const crossSite = await callBuild(handler, {
		body: body({ sessionId: 'live', choice: 'multi' }),
		headers: { 'sec-fetch-site': 'cross-site' }
	});
	eq(crossSite.status, 403, 'a cross-site request is refused even from loopback');
}
{
	const failing = build.makeBuildRoutes({ get: () => ({ steer: () => { throw new Error('boom'); } }) }, createState())[0].handler;
	const res = await callBuild(failing, { body: body({ sessionId: 'live', choice: 'default' }) });
	eq(res.status, 500, 'a failing steer is reported as a 500');
	eq(res.json().code, 'steer-failed', 'with the steer-failed code');
	eq(res.json().message, 'boom', 'the refusal carries the real reason');
}

// ===========================================================================
// 9. the plan-mode write gate (lib/plan.js planModeBlock)
// ===========================================================================
// Nothing in this file touched the gate until 2026-11-13: the exemption list and
// the one refusal path could have opened every non-markdown write and every check
// above would still pass. These drive the REAL planModeBlock in its own order —
// write-shaped tool, arguments object, str_replace_editor command, then the path —
// against a throwaway DSH_HOME, so the exemptions, the boundary escapes and the
// reason string fail here before they fail in a session.
{
	const home = mkdtempSync(join(tmpdir(), 'dsh-plan-gate-'));
	const uiDir = join(home, 'ui-blocks');
	const captures = join(home, 'ui-captures');
	mkdirSync(uiDir);
	mkdirSync(captures);
	const draft = join(uiDir, 'card.uiblock');
	writeFileSync(draft, '{}');
	const sourceFile = join(home, 'src', 'app.js');
	const previousHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home; // harnessHome() reads this per call
	const gate = (name, args) => plan.planModeBlock({ name, arguments: args });

	// 1. not write-shaped → never the gate's business (command line and run_code).
	ok(gate('pwsh', { command: 'Get-ChildItem' }) === undefined, 'pwsh is outside the markdown gate');
	ok(gate('run_code', { code: '1 + 1' }) === undefined, 'run_code is outside the markdown gate');
	ok(gate('read', { file_path: sourceFile }) === undefined, 'a read is not a write-shaped tool');
	ok(gate('create_ui_block', { name: 'x', dir: home }) === undefined, 'create_ui_block is not write-shaped here');
	ok(gate('apply_patch', {}) === undefined, 'apply_patch is outside the covered set by design');

	// 2. no arguments object → the executor decides.
	ok(gate('write', undefined) === undefined, 'a write with no arguments object falls through');
	ok(gate('edit', null) === undefined, 'an edit with null arguments falls through');

	// 3. str_replace_editor is gated per command: view is a read.
	ok(gate('str_replace_editor', { command: 'view', path: sourceFile }) === undefined, 'view passes: the command gate runs before the path');
	ok(gate('str_replace_editor', { command: 'create', path: join(home, 'notes.md') }) === undefined, 'a create landing on markdown passes');

	// 4. the plan document itself: every extension the gate recognises.
	for (const ext of ['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.mdx', '.MD']) {
		ok(gate('write', { file_path: join(home, 'plans', 'p' + ext) }) === undefined, 'the plan document is editable: ' + ext);
	}

	// 5. an EXISTING draft is the one in-place UI edit; a new one belongs to create_ui_block.
	ok(gate('edit', { file_path: draft }) === undefined, 'an existing .uiblock draft is editable');
	ok(gate('write', { file_path: join(uiDir, 'new.uiblock') }) !== undefined, 'a .uiblock that does not exist yet is refused');
	ok(gate('write', { file_path: join(uiDir, '..', 'escape.uiblock') }) !== undefined, 'a .. escape out of ui-blocks is refused');

	// 6. generated material under ui-captures; the lookalike sibling stays out.
	ok(gate('write', { file_path: join(captures, 'page', 'index.html') }) === undefined, 'generated material under ui-captures is writable');
	ok(gate('write', { file_path: join(home, 'ui-captures-x', 'a.html') }) !== undefined, 'ui-captures-x is not inside ui-captures');

	// 7. the refusal: both covered tools, and the reason names tool + path + range.
	for (const tool of ['write', 'edit']) {
		const reason = gate(tool, { file_path: sourceFile });
		ok(typeof reason === 'string', tool + ' on a source file is refused');
		ok(String(reason).includes(tool), tool + ': the reason names the tool');
		ok(String(reason).includes(sourceFile), tool + ': the reason names the path');
		ok(String(reason).includes('.md'), tool + ': the reason names the plan-document range');
		ok(String(reason).includes('ui-blocks'), tool + ': the reason names the ui-blocks range');
		ok(String(reason).includes('ui-captures'), tool + ': the reason names the ui-captures range');
		ok(String(reason).includes('Only the user can change the mode'), tool + ': the reason names who can end plan mode');
	}
	const blank = gate('write', {});
	ok(typeof blank === 'string' && blank.includes('that target'), 'a write with no path is refused as "that target"');

	// 8. str_replace_editor's write commands refuse the same target.
	ok(String(gate('str_replace_editor', { command: 'create', path: sourceFile })).includes('str_replace_editor'),
		'str_replace_editor create is refused and named');

	// 9b. a dispatched plan is closed in every mode. Only its stamp is consulted.
	const sealedGate = (name, args) => plan.dispatchedPlanBlock({ name, arguments: args });
	const sealed = join(home, 'sealed.plan.md');
	const sealedText = "---\nname: sealed\ndispatched: '2026-12-03T09:15:36.695Z'\n---\n\n# Sealed\n";
	writeFileSync(sealed, sealedText);
	for (const [tool, args] of [
		['write', { file_path: sealed, content: 'changed' }],
		['edit', { file_path: sealed, old_string: 'Sealed', new_string: 'Changed' }],
		['str_replace_editor', { command: 'create', path: sealed, file_text: 'changed' }]
	]) {
		const reason = sealedGate(tool, args);
		ok(typeof reason === 'string' && reason.includes(sealed) && reason.includes('dispatched'),
			tool + ' is refused for a dispatched plan, with its path and reason');
	}
	writeFileSync(sealed, sealedText.replace("dispatched: '2026-12-03T09:15:36.695Z'\n", ''));
	ok(sealedGate('write', { file_path: sealed, content: 'changed' }) === undefined,
		'removing the dispatched line reopens the plan');
	writeFileSync(sealed, sealedText.replace('2026-12-03T09:15:36.695Z', 'not-a-time'));
	ok(sealedGate('write', { file_path: sealed, content: 'changed' }) === undefined,
		'an invalid dispatched value is treated as undispatched');
	ok(sealedGate('write', { file_path: join(home, 'missing.plan.md'), content: 'new' }) === undefined,
		'a plan file that does not exist yet is writable');

	if (previousHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = previousHome;
	rmSync(home, { recursive: true, force: true });
	ok(!existsSync(home), 'the throwaway home is gone');
}

// ===========================================================================
// summary
// ===========================================================================
for (const failure of failures) console.error('FAIL: ' + failure);
console.log('self-check-policy: ' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length > 0) process.exit(1);
