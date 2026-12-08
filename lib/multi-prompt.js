/**
 * 纯提示词切片：MULTI_ID、TEAM_TAILS（私有）与派生它的 withTeamTails。
 * 供 multi.js / switch.js / plan.js / state.js 共用；不 import 任何模块。
 *
 * 2026-11-06（消重复真源）：这里原本还有 MULTI_SECTION 与 MULTI_SECTION_TEAM。
 * `mode:policy`（multi.js，order 501）自 2026-10-29 起固定渲染 ''，那段文案
 * 永远到不了模型，模型真正读的是 prompts.js 的 MODE_RULES；留着它就是第二个真源，
 * 改一处漏一处已经出过事。整段已删除。
 *
 * 2026-11-16（删额度）：budgetBrief / quotaDescription / BUDGET_RECEIPT 与两份委派
 * 工具名单随工具调用额度机制一起删除。
 *
 * 2026-11-23（团队板句回到按需拼接）：MODE_RULES 换成 v5 全文时，任务板那句曾被
 * 直接写进常量，于是没挂 `team_task_create` 的实例也会读到「装了 Agent Teams 的实例
 * 还挂着一块共享任务板…」—— 对它来说是句假话，计划 §六 的自适应也失效。现在那句
 * 回到这里：常量里没有它（2026-12-08 中文版 10,393 字节，带板 10,547），带板的实例由
 * withTeamTails() 拼上。三条长篇英文尾巴（wait_agent / 并行上限 / 显式要 teammates）
 * 确实退休了，不恢复。锚点句「而不是另起一个。」必须在 MODE_RULES 里逐字保留一次——
 * 常量换版时最容易丢的就是它，丢了不报错，只是静默拼不上。
 */

/** The one mode this plugin manages. Persisted in `mode/selected` — do not rename. */
export const MULTI_ID = 'multi';

/**
 * Sentences spliced into MODE_RULES (prompts.js — the only multitask text the
 * model reads) when the Agent Teams tools are mounted. Each entry anchors on a
 * sentence that constant already carries verbatim and splices its tail right
 * after it, so MODE_RULES stays one untouched literal and the team variant is
 * derived from it.
 *
 * The anchor is the sentence that ends the dispatch step in the roster paragraph:
 * a missing anchor makes withTeamTails() silently splice nothing, so
 * self-check-policy pins exactly one occurrence of it.
 *
 * 2026-11-30: the anchor used to be "set to `true`." in the dispatch paragraph.
 * That paragraph was rewritten to say what the fork does instead of naming a tool
 * parameter, so the anchor moved with the text it belongs to.
 */
const TEAM_TAILS = [[
	'而不是另起一个。',
	' 装了 Agent Teams 的实例还挂着一块共享任务板：把要做的事写成 ' + String.fromCharCode(96) + 'team_task_create' + String.fromCharCode(96)
		+ ' 条目，派单时告诉子代理去板上认领。'
]];

/**
 * Splice every team tail onto `text`, using the anchors that text already
 * carries. Exported because the merged prompt needs the SAME transform, not a
 * second copy of it: `MODE_RULES` is the one place the multitask rules live, so a
 * deployment with `team_task_create` mounted splices the board sentence into that
 * constant through this function. Re-typing the anchor position there is exactly
 * how the two definitions would drift apart.
 *
 * @param {string} text the base prompt text.
 * @returns {string} the same text with the team tail spliced in.
 */
export function withTeamTails(text) {
	return TEAM_TAILS.reduce((acc, [anchor, tail]) => acc.replace(anchor, anchor + tail), text);
}
