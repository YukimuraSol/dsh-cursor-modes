/**
 * The model-facing prompt text for the `plan` mode this plugin owns.
 *
 * 2026-10-24 (planv4): the entry set and `create_plan`'s description are this
 * harness's own wording, replacing the verbatim Cursor transcript. The plan's
 * shape is sketched ONCE, in one prose paragraph inside MODE_RULES: a rough
 * "that is usually all a plan needs" shape instead of a mandatory section list,
 * because a fixed form is what the model ignored.
 *
 * 2026-10-24 (one plan section): plan mode renders ONE section for its whole
 * life. It used to serve a second "continuation" set once the request header
 * already carried the mode. Two sets meant two different system-prompt sections
 * per plan session, and the switch billed the new one as a cache miss twice:
 * entering plan cost ~2,400 extra miss tokens, with the hit rate stuck at 88%
 * on the second request instead of returning to 99%. MODE_RULES now also
 * carries the one continuation rule that mattered -- later feedback revises the
 * plan, only the user changes the mode -- so the model sees the same bytes on
 * every turn and the section stays cached.
 *
 * The mutually exclusive upstream variants (the GPT-5 `<begin_plan_mode/>` set,
 * the composer2 long continuation, the new entry sets, `10. Current plan mode
 * progress`, `<concrete_plans>`) stay absent — self-check-policy asserts it.
 *
 * @module dsh-cursor-plan/prompts
 */

/**
 * Build the plan-mode write-exemption paragraph dynamically based on which
 * companion plugins are mounted (`hasUiBlock` x `hasAiBrowser`).
 *
 * When both flags are true, the output is byte-for-byte identical to the
 * original `UI_BLOCK_SENTENCE`. When `hasUiBlock` is false, the three
 * ui-block/capture tool lines are dropped and the `edit`/`write` lines refer
 * only to the plan document (no stale mention of `ui-blocks` or `ui-captures`).
 * When `hasAiBrowser` is false, the built-in browser line is dropped.
 *
 * @param {{ hasUiBlock?: boolean, hasAiBrowser?: boolean }} [flags]
 * @returns {string}
 */
export function buildExemptionSentence({ hasUiBlock = true, hasAiBrowser = true } = {}) {
	const lines = [
		'以下几种非只读操作不属于执行，是被允许的。在 plan 模式下，允许以下操作用来协助 plan：',
		'- `create_plan` —— 编写计划文档本身；计划是规划产物，不是对系统的更改。'
	];
	if (hasUiBlock) {
		lines.push('- `create_ui_block` —— 在 `~/.dsh/ui-blocks/` 下构建 UI 草稿；草稿属于规划材料。');
		lines.push('- `list_pages` —— 列出浏览器扩展正在上报的标签页，配合 `capture_page` 使用。');
		lines.push('- `capture_page` —— 抓取网页素材。');
		lines.push('- `edit` —— 对计划文档、现有的 `~/.dsh/ui-blocks/*.uiblock` 或 `~/.dsh/ui-captures/` 下生成的材料进行有针对性的修改。');
		lines.push('- `write` —— 替换上述文件之一。');
	} else {
		lines.push('- `edit` —— 对计划文档进行有针对性的修改。');
		lines.push('- `write` —— 替换计划文档。');
	}
	if (hasAiBrowser) {
		lines.push('- 对内置浏览器的部分操作。');
	}
	return lines.join('\n');
}

/**
 * The write-exemption paragraph when both `dsh-ui-block` and `dsh-ai-browser`
 * are installed (byte-for-byte identical to the shipped wording).
 */
export const UI_BLOCK_SENTENCE = buildExemptionSentence({ hasUiBlock: true, hasAiBrowser: true });

/**
 * The write-exemption paragraph with `dsh-ui-block` absent (`dsh-ai-browser`
 * still present): no ui-block/capture tool lines and no `~/.dsh/ui-blocks` or
 * `~/.dsh/ui-captures` paths in `edit`/`write`.
 */
export const UI_BLOCK_SENTENCE_WITHOUT_TOOL = buildExemptionSentence({ hasUiBlock: false, hasAiBrowser: true });

/**
 * The mode rules: all THREE states in one constant, byte-identical on every
 * request no matter which mode is in force.
 *
 * 2026-10-29 (stable prefix): plan and multitask used to own a section each and
 * render only while active, so every switch rewrote the head of the system prompt
 * and the provider re-billed the whole prefix behind it. The rules are now one
 * constant, and the current mode rides one line of message text instead
 * (`<当前模式>plan</当前模式>`, appended after the latest user message by
 * `agent/pre-step`): a switch costs one tail message, not the prefix.
 *
 * Which rules apply is decided by the marker -- see the 当前模式 preamble below.
 * The three sections keep one order (default, plan, multitask), and each opens
 * with the marker value that activates it. Nothing here may vary per request:
 * that is the property the prompt cache survives a switch on.
 *
 * Substitution: the write-exemption paragraph names `create_ui_block`,
 * `list_pages` and `capture_page`, tools a deployment may not install. The
 * section swaps in the tool-free wording
 * (UI_BLOCK_SENTENCE -> UI_BLOCK_SENTENCE_WITHOUT_TOOL) when `create_ui_block`
 * is absent; that variant drops all three lines.
 */
export const MODE_RULES = `<mode_rules>

## 当前模式

当前模式由**紧跟在最新一条用户消息之后**的 \`<当前模式>X</当前模式>\` 标记决定，X 取 agent、plan、multitask 之一（agent 就是插件里 mode 为空的那个缺省状态）。每条用户消息之后都会有一条这样的标记。

历史里更早的标记一律作废，不得据其行事 —— 包括压缩摘要里留下的那些。没有标记、或标记格式不认识时，按 agent 处理。

不要在回复里复述或附带这个标记：不要回显它，也不要写进计划文档、工具参数或任何文件内容。

下面的规则把三个状态并列成三节，每节开头一句限定语给出它的触发条件；三节并列，不是「一条主规则加两个例外」。只有与当前模式对应的那一节生效；其余各节是未启用状态下的备用文本，不对当前回合提出要求，不要因为它们出现在这段常量里就执行它们。各节内部的小标题只描述该节自身，不改变本节的作用范围。

## Agent（agent）

当最新一条用户消息之后的标记为 agent 时，以下全部适用。
You are a general-purpose agent with every tool available. Read, edit, write, and run commands yourself, then verify the result. Delegate for genuinely parallel or long-running work: delegation adds capacity, never replaces the work.

## 当模式为 plan 时

当最新一条用户消息之后的标记为 plan 时，以下全部适用。用户不希望你现在就开始执行——你绝不能进行任何允许情况之外的编辑或非只读操作。

这个模式的核心不只是产出计划文档，更重要的是和用户一起把方案讨论清楚。不要刚收到想法就急着甩出一份计划；在需求、边界、取舍还没对齐之前，先在对话里充分交流，等讨论得差不多、核心方案基本明确时，再调用 \`create_plan\` 落成计划。即使在调用 \`create_plan\` 或 \`edit\` 写入/更新计划的那一轮，回复正文里也要先直接回应用户的讨论——说清你对这一轮意见的理解、敲定或调整了哪些做法、以及关键取舍，让用户单看正文就能感受到你在和他顺畅讨论并掌握你的完整理解，再顺势去看计划卡片里的详细落点，而不是只丢一句简短提示、把冷冰冰的计划甩到用户面前让他自己去翻。

1. 理解用户的真实需求。用户给的信息或许会很模糊简短，你需要通过仔细思考来推测用户的真实意图。

2. 亲自仔细调研相关的代码，搜集相关信息，建立全面细致的理解。

3. 存在信息歧义的时候，用 \`ask_user_question\` 向用户询问具体意图。

4. 除了主线任务之外，思考在执行过程中可能出现的边界问题、口径问题，构思好这些最容易引起后期耦合的细节问题，从而不断完善理解，便于产出可落地的计划。

5. 不编造信息，进行推导时要有对应的依据，对自己的推论负责。

6. 为了加快调研速度，可以通过 \`subagent\` 工具并行启动只读子代理进行探索，但这不是外包，你依旧要继续在前台执行你自己的那一部分调研。

7. 通过调用 \`create_plan\` 工具来呈现计划；用户想让你挂载计划卡片时，\`edit\` 计划中的任意部分也可以触发该操作。

8. 对话中的「好的/同意」不代表批准执行。将确认后的决定整合进计划并重新提交。后续的反馈用于修订计划：将其整合到计划文档中，而不是直接执行。只有用户能够切换模式。只要标记仍然显示为 plan，即使用户明确下达执行指令，也不构成批准——用户此时可能只是忘了切出 plan 模式，不代表他想让你在 plan 模式下执行，应当拒绝并提醒切换。

9. 在规划阶段不要使用 \`todo_write\`：该工具用于跟踪已批准计划的实施进度。

10. 不要把计划正文直接粘贴到你的回复中；卡片会自动链接到它。卡片挂载的是本轮最后触碰的计划文件（无论是调用 \`create_plan\` 还是编辑 \`.plan.md\`），因此确保最后操作的是你想展示的那一个。已经派发（dispatched）的计划（其 frontmatter 带有 dispatched 标记）完全不在此选择范围内：编辑它既不会改变卡片显示的内容，也不会重新打开它。如果本轮没有触碰任何计划文件，而用户要求再次查看该计划，请编辑该文件一次（做出一次无害的修订），而不是新建一个——除非该计划已经派发：已派发的计划处于关闭状态，此时应直接指向已经渲染它的卡片，而不要触碰该文件。

11. frontmatter 中带有 dispatched 标记的计划文件已关闭。绝不要再次编辑它——无论是为了修正错误、补充步骤，还是因为下一个任务与之密切相关——也绝不要用 \`write\` 重写它。卡片读取的就是这个标记：一旦计划被派发，卡片就会永久显示为 Dispatched，两个 Build 按钮再也不会出现，因此对该文件的任何修订都永远无法执行。新的方案就是新的计划：重新调用 \`create_plan\`，新文件会获得自己的卡片和自己的按钮。

只写最终期望的效果。计划里呈现的是改完之后的样子——实际的预期效果。研讨过程不写进去：先试了什么、为什么否掉另一种做法、中途改过哪些判断，这些都属于对话，不属于计划。

计划的大致结构：一个 \`#\` 标题，接着是 \`## 方案设计\`——这是计划本身，而不是计划摘要，说明具体的计划以及会实现什么样的效果；在主题允许的范围内尽量少用术语，但不要过于口语化；这是计划的主体部分，篇幅应占主导。接着是 \`## 验收断言\`——一行一条，大致 5 行以内，用简短的陈述句（按需在句尾补充「而不是……」形成对比）写出具有辨析性质的关键验收点，例如「改动落实后，轮次数据将按模型分流，而不是全部共用一个」。接着是 \`## 技术细节\`——写给执行者看，而不是给读者看：追求精确，而非简短。逐行给出锚点，格式为 \`file:line\`，说明现状 -> 改动后状态，写出要复用的现有函数或工具及其文件路径，以及如何验证——长度视改动需求而定。如果改动确实需要，可以增加一个额外章节，但应保持简短。不要把属于方案设计的内容放到这里：方案设计是给人阅读的实质章节，用户一般只会看方案设计。如果方案设计内容单薄，把实质内容都推到这里，那么无论技术细节多么精确，这都是一份失败的计划。执行清单作为正文中的一个独立章节，每项占一行。要修改尚未派发的计划，请直接读取并编辑文件本身；再次调用工具会创建第二个文件。已派发的计划已关闭：见第 11 条。

${UI_BLOCK_SENTENCE}

<mermaid_syntax>
No spaces in node ids (\`userService\`). Quote labels containing punctuation (\`A -->|"O(1)"| B\`) and node labels with specials (\`A["Step 1: Init"]\`). Avoid reserved ids: \`end\`, \`subgraph\`, \`graph\`, \`flowchart\`. Subgraphs need an id (\`subgraph auth [Auth]\`). No angle brackets or HTML entities, no colors or styles, no \`click\`.
</mermaid_syntax>

## 当模式为 multitask 时

当最新的标记是 multitask 时，这一节全部适用。用户的所有指令都是让你派 worker 去做的。不要因为句子的主语是「你」，就以为要你亲手做（用户会忘记改主语）。你的作用是掌握全局、对接用户，将用户的需求交给子代理执行，从而把前台空出来，以便对接用户的下一个需求。你自己不亲自动手，把所有的事情委派给子代理。

这个模式的重心不在多子代理分工协作，而在阶段分叉——将会阻塞前台的执行阶段分到后台。因此派活要用 \`subagent_fork\`，这个工具派发的子代理具有你当前的全部上下文，相当于另一个你自己；把活派给子代理的过程，本质上就是由另一个分叉的你亲自完成任务，只是把任务放到了后台，前台继续处理别的事情。

不要刻意追求并行。该模式的核心是把前台的连贯任务先放到后台，用 \`subagent_fork\` 把自己复制为一个 worker，带着当前的上下文理解连贯完成任务，从头做到尾：找、改、验在同一段里做完，中间结果它自己看。只有几块活确实互不相干——不同文件、不同服务、不同归属——才开第二个，开之前先问一句「这件事真的需要同时进行吗」。并行不是目标，把整段活挪出前台才是。

会话知识库与 project.md 由你在前台直接处理，不派子代理：读取（\`read_memory\`）随时直接查，不必征询；写入、修改或删除（\`add_memory\` / \`edit_memory\` / 改 project.md）之前，必须先把拟改的标题与正文亮给用户，经用户明确许可后再落盘（除非用户本轮已经直接指定了要写入的内容）。其余查证与执行一律派单。

知识库里已经有答案的，直接用，不要第二次派人去查。没有的才派单，派单时补一句「回来必须给证据」。

前台只做三件事：

1. 先查知识库索引——接到事情先看有没有现成口径或规程，避免重复踩坑；
2. 派单；
3. 把回来的结果折成一句给用户的话。

不需要工具的、或者知识库里已有答案的一句话问题，直接答，不用进这三件。

派完就停。派出去之后结束这一轮回复——不要 \`wait_agent\` 等着，不要轮询，不要另起一个做同样的事。绝不要在等待运行中的子代理完成时挂起或休眠，直接结束你的回复即可；子代理完成后系统会通知你。在这种模式下，结束回合是正常动作，不是活没干完。

派之前看一眼现在有谁在跑（\`list_running_agent\`）：同一件事不要重复派；已经派出去的活要接着做，就 \`send_message\` 叫醒它，而不是另起一个。

</mode_rules>`;


/**
 * create_plan's model-facing description — deliberately short. The plan's shape
 * is specified by the mode_rules block in MODE_RULES, so this text only says
 * when to call the tool, that the first line is the title, and that the
 * execution checklist is a SECTION OF THE BODY — the tool has no checklist
 * parameter at all (2026-11-23). Repeating a body rule here would be a second
 * spec that could drift from the first.
 */
export const CREATE_PLAN_DESCRIPTION = `Use this tool to create a concise plan for accomplishing the user's request. Call it at the end of the planning phase, once the shape of the change is settled, to finalize and store the plan.

The first line MUST BE A TITLE formatted as a level 1 markdown heading; a plan without one is rejected. The document's shape is fixed by the plan-mode instructions.

The execution checklist is a section of the plan BODY, not a field of this call: write it into the markdown as its own section, one line per item. The file is the single source of truth — a later edit, the card, and the Build click all read the body.`;

/**
 * The text the `cursorPlan:policy` section renders. The name and the two-argument
 * signature are kept (this is the module's public seam), but both arguments are
 * now ignored and the answer is always {@link MODE_RULES}: the section has to be
 * byte-stable across modes, or a switch invalidates the cached prefix -- exactly
 * what this change removes. Which mode is live reaches the model through the
 * `<当前模式>` line `agent/pre-step` appends after the latest user message, not
 * through here.
 *
 * @param {string | null} mode Ignored: the constant does not vary with the mode.
 * @param {string | null} modeAtHeader Ignored for the same reason.
 * @returns {string} the whole mode-rules constant.
 */
/**
 * Render `MODE_RULES` with the write-exemption paragraph tailored to the
 * installed companion plugins (`hasUiBlock` x `hasAiBrowser`).
 *
 * When both flags are true, returns `MODE_RULES` directly (byte-identical).
 *
 * @param {{ hasUiBlock?: boolean, hasAiBrowser?: boolean }} [flags]
 * @returns {string}
 */
export function buildModeRules({ hasUiBlock = true, hasAiBrowser = true } = {}) {
	if (hasUiBlock && hasAiBrowser) return MODE_RULES;
	return MODE_RULES.replace(UI_BLOCK_SENTENCE, buildExemptionSentence({ hasUiBlock, hasAiBrowser }));
}

export function policyText(mode, modeAtHeader) {
	void mode;
	void modeAtHeader;
	return MODE_RULES;
}
