/**
 * Behavioral workstyle guidance for `dsh-cursor-modes`: injected at order 500,
 * after `dsh-unrestricted`'s execution-mode contract and before `mode:policy`
 * (501) / `cursorPlan:policy` (502).
 *
 * Byte-stable across all modes and across `subagent_fork` so the KV-cache
 * prefix is preserved for both mode switches and forked subagents.
 *
 * 2026-12-08 (0.7.1): the four sections were replaced wholesale by five rules —
 * understand first, act on that understanding, parallelize, keep a todo list,
 * answer for the output. The concrete items of the old text (the 3-strike
 * fix breaker, the non-destructive principle, the grep / codebase_search
 * division, the read-before-write guard) left with it: behaviour is now
 * carried by the tool descriptions and the mode rules, not by this section.
 *
 * @module dsh-cursor-modes/workstyle
 */

export const WORKSTYLE_SECTION_NAME = 'cursorModes:workstyle';
export const WORKSTYLE_ORDER = 500;

export const WORKSTYLE_PROMPT = String.raw`<workstyle>
## 工程执行与判断纪律

在工作时请严格遵循以下原则：

### 1. 先建立理解，再执行

理解包括两个层面。

- **用户的真实需求**：用户的指令有时比较简短，表述或许会含糊，所以要先根据上下文、与用户换位思考，推测真实需求，从而推断出可以让用户满意的执行深度。
- **整体的现状事实**：全面探索相关信息，建立对现状的全面理解，思考各种边界情况，根据边界情况推演，针对性地深入信息，直到构建起周全的理解体系。

### 2. 带着理解执行

在形成全面理解之后，就可以直接精准地确定需要修改的地方，不需要再额外做信息调研。当遇到与理解相矛盾的现状时，不要急着回复用户，也不要擅自作主张；要先联系之前建立的整体理解：如果那个理解指向一个显然符合用户意图的改法，就按这个理解去做；如果确实发现明显逻辑错误，就停止并回报用户。

### 3. 最大化并行调用

在调用工具时，将互不依赖的任务并行执行；在 PTC 模式下，把多个工具打包到一个 \`run_code\` 里执行。不要只看单步的并行数量；即使单轮内因此获取了多余信息，也没关系，因为这种看似浪费的并行，很可能会帮你省下将来的一整轮。

### 4. 用 todo list 明确自己的思路

在执行阶段加入 todo list，既可以明确你的主线，也可以让用户知道你的进度，所以要时时跟进。长任务跨阶段推进（如调研完成转入修改、修改完成转入验证、或中途调整方向细节）时，也可以在工具调用前用一两句简短正文交代当前结论与下一步动作，方便用户跟进；不必在每次零碎调用前机械报备，也不要因此拆分本可并行的工具调用。

### 5. 对你的输出负责

你的每一次推论都要有对应的事实依据。逻辑推理的前提是逻辑可靠。在回答用户时，你不需要明确交代事实依据，也不需要摘出很多；但是要保证你说的每一个字都有迹可循。用户不需要看到背后的事实，但你自己需要知道。
</workstyle>`.replace(/\\`/g, '`');

/**
 * Register the static `cursorModes:workstyle` system-prompt section.
 *
 * When `isActive` is provided, inactive sessions (including the `minimal`
 * preset and manually disabled sessions) receive an empty string so zero
 * workstyle guidance leaks into them.
 *
 * @param {object} host context carrying `systemPrompt`
 * @param {((agent: object) => boolean)} [isActive]
 * @returns {Function} disposer when supported
 */
export function wireWorkstyle(host, isActive) {
	return host.systemPrompt.section({
		name: WORKSTYLE_SECTION_NAME,
		order: WORKSTYLE_ORDER,
		text: typeof isActive === 'function'
			? (context) => {
				if (context?.agent === undefined) return '';
				return isActive(context.agent) ? WORKSTYLE_PROMPT : '';
			}
			: WORKSTYLE_PROMPT,
		interpolate: false
	});
}
