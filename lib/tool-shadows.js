/**
 * Scoped tool-description overrides for `dsh-cursor-modes` derived presets
 * (`cordis`, `ptc`, `standard`).
 *
 * Strategy (hybrid, compact, PTC-aware):
 * - `pwsh` / `bash`: additive merge onto DSH's native description so sandbox,
 *   `$env:DSH_*`, and escalation contracts stay intact while adding no-sleep,
 *   no-polling, specialized-tool preference, and PTC `Promise.all` guidance.
 * - `read`, `write`, `edit`, `todo_write`, `ask_user_question`, `web_fetch`,
 *   `web_search`: concise improved replacement descriptions.
 * - `glob` / `grep`: intentionally NOT shadowed so `dsh-tool-fs-search` keeps
 *   exact `ToolDefinition` object identity for overflow spill files.
 * - `subagent` / `subagent_fork`: intentionally NOT shadowed so `MODE_RULES`
 *   multitask rules stay the single authority.
 *
 * @module dsh-cursor-modes/tool-shadows
 */

import { PRESETS } from './preset-derive.js';

const TARGET_PRESETS = new Set(PRESETS);

const READ_DESCRIPTION = `Reads a UTF-8 text file from the local filesystem.
- \`file_path\` may be absolute or relative to the session workspace.
- Use \`offset\` (1-based line) and \`limit\` to read targeted ranges of large files instead of dumping whole files.
- Returns line-numbered content; long lines and total output are bounded automatically.
- For images (PNG, JPEG, WebP, GIF), use \`read_image\`. For directories, use \`glob\` or the shell tool.`;

const WRITE_DESCRIPTION = `Writes a UTF-8 text file to the local filesystem, overwriting if one exists.
- Prefer \`edit\` for modifying existing files (it only sends the diff). Use \`write\` for new files or complete rewrites after reading the existing file.
- Provide \`file_path\` before \`content\`.
- NEVER create documentation files (*.md) or README files unless explicitly requested by the User.`;

const EDIT_DESCRIPTION = `Performs exact string replacements in an existing UTF-8 text file.
- Read the file in this conversation before editing unless you just created or edited it.
- Provide \`file_path\` before \`old_string\` and \`new_string\`. \`old_string\` must match literally (tabs/spaces) and be unique unless \`replace_all: true\` is set. Strip any line-number prefix from \`read\` output.
- Prefer editing existing files over creating new ones.`;

const TODO_WRITE_DESCRIPTION = `Creates and updates a structured task list for tracking multi-step implementation progress.
- Mark each task \`completed\` immediately when finished — do not batch completions. Keep at most one or genuinely parallel tasks \`in_progress\`.
- Do NOT use \`todo_write\` during \`plan\` mode (planning belongs in \`create_plan\`).`;

const ASK_USER_QUESTION_DESCRIPTION = `Asks the user structured multiple-choice or short-answer questions when genuinely blocked on user-owned decisions or ambiguity that code inspection cannot resolve.
- Never ask whether to start, or where code lives / how current behavior works (look those up first).
- Put your recommended option first and keep questions concise (1-2 questions max).`;

const WEB_FETCH_DESCRIPTION = `Fetches an HTTP(S) URL and returns its decoded text content.
- Use for reading a specific known URL; do not guess or invent URLs.
- Prefer local files or \`web_search\` when looking up unknown URLs.`;

const WEB_SEARCH_DESCRIPTION = `Searches the web with 1-N concise queries and returns a summary plus source URLs.
- Use targeted keywords; batch independent queries in one call rather than running one query per turn.`;

const BASH_FALLBACK_INTRO = `Executes a given bash command (\`bash -c\`) and returns its stdout/stderr. Each call runs in a fresh shell; pass \`workdir\` instead of \`cd\`.`;

const BASH_APPEND_GUIDANCE = `Efficiency & tool-preference rules:
- Provide \`description\` before \`command\`.
- Use dedicated tools instead of shell commands for file operations: \`glob\` (not \`find\`/\`ls\`), \`grep\` (not \`grep\`/\`rg\`), \`read\` (not \`cat\`/\`head\`/\`tail\`), \`edit\`/\`write\` (not \`sed\`/\`awk\`/\`echo >\`).
- No blind sleeps or polling: NEVER sleep 10s-45s between commands or poll \`run_in_background\` jobs (wait for completion notifications, or poll readiness at 1-2s intervals and exit immediately once ready).
- Batch independent read-only checks into a single call (or \`Promise.all\` inside PTC \`run_code\`) instead of one command per turn.
- Always double-quote paths with spaces; never use interactive git flags (\`-i\`).`;

const PWSH_FALLBACK_INTRO = `Executes a given PowerShell command (\`pwsh -Command\`) and returns its stdout/stderr. Each call runs in a fresh pwsh process; pass \`workdir\` instead of \`cd\`.`;

const PWSH_APPEND_GUIDANCE = `Efficiency & PowerShell rules:
- Provide \`description\` before \`command\`.
- Use dedicated tools for file operations: \`glob\` (not \`Get-ChildItem -Recurse\`), \`grep\` (not \`Select-String\`), \`read\` (not \`Get-Content\`), \`edit\`/\`write\` (not \`Set-Content\`/\`Out-File\`).
- No blind sleeps or polling: NEVER use \`sleep\` / long \`setTimeout\` (10s-45s) or poll \`run_in_background\` jobs (wait for completion notifications, or probe readiness every 1-2s and return as soon as ready).
- Batch independent read-only checks into one script (or \`Promise.all\` inside PTC \`run_code\`) instead of spending one LLM turn per command.
- PowerShell syntax: double-quote paths with spaces; pass multiline scripts to native executables via single-quoted here-string \`@' ... '@\` (closing \`'@\` at column 0); never run interactive commands (\`Read-Host\`, \`pause\`, \`git -i\`).`;

function appendDescription(baseDef, fallbackIntro, guidance) {
	const base = typeof baseDef?.description === 'string' ? baseDef.description.trim() : '';
	return `${base.length > 0 ? base : fallbackIntro}\n\n${guidance}`;
}

export const TOOL_DESCRIPTION_BUILDERS = {
	read: () => READ_DESCRIPTION,
	write: () => WRITE_DESCRIPTION,
	edit: () => EDIT_DESCRIPTION,
	todo_write: () => TODO_WRITE_DESCRIPTION,
	ask_user_question: () => ASK_USER_QUESTION_DESCRIPTION,
	web_fetch: () => WEB_FETCH_DESCRIPTION,
	web_search: () => WEB_SEARCH_DESCRIPTION,
	bash: (baseDef) => appendDescription(baseDef, BASH_FALLBACK_INTRO, BASH_APPEND_GUIDANCE),
	pwsh: (baseDef) => appendDescription(baseDef, PWSH_FALLBACK_INTRO, PWSH_APPEND_GUIDANCE)
};

function safeDispose(dispose) {
	if (typeof dispose !== 'function') return;
	try {
		dispose();
	} catch {
		// Scope may already be disposed during agent teardown or plugin reload.
	}
}

/**
 * Attach scoped tool-description shadows onto agents running under derived
 * presets (`cordis`, `ptc`, `standard`).
 *
 * @param {object} ctx plugin context
 */
export function wireToolShadows(ctx) {
	ctx.inject(['tools', 'agents', 'agentPresets'], (shadowCtx) => {
		/** Map<Agent, { presetId: string, tools: Map<string, { baseDef, dispose }>, cleanupRegistered: boolean }> */
		const tracked = new Map();
		let disposed = false;
		let syncing = 0;
		let changeScheduled = false;
		let queue = Promise.resolve();

		const enqueue = (task) => {
			const run = queue.then(() => {
				if (disposed) return undefined;
				return task();
			});
			queue = run.catch(() => undefined);
			return run;
		};

		const withPresetKey = async (presetId, fn) => {
			const lease = await shadowCtx.agentPresets.acquireScope(presetId);
			try {
				if (disposed) return undefined;
				return await fn(lease.key);
			} finally {
				await lease[Symbol.asyncDispose]();
			}
		};

		const getRegistrationOptions = (toolName) => {
			if (toolName === 'web_fetch') {
				return {
					when: ({ modelSelection }) => Boolean(shadowCtx.get('web')?.fetchReady(modelSelection.provider))
				};
			}
			if (toolName === 'web_search') {
				return {
					when: ({ modelSelection }) => Boolean(shadowCtx.get('web')?.searchReady(modelSelection.provider))
				};
			}
			return {};
		};

		const detachAgent = (agent) => {
			const entry = tracked.get(agent);
			if (entry === undefined) return;
			tracked.delete(agent);
			for (const record of entry.tools.values()) safeDispose(record.dispose);
			entry.tools.clear();
		};

		/** @type {Map<string, Map<string, object>>} */
		const baseCacheByPreset = new Map();

		const capturePresetBasesFromAgent = (agent, presetId) => {
			let baseMap = baseCacheByPreset.get(presetId);
			if (baseMap === undefined) {
				baseMap = new Map();
				for (const toolName of Object.keys(TOOL_DESCRIPTION_BUILDERS)) {
					const def = shadowCtx.tools.get(toolName, agent.ctx);
					if (def !== undefined) baseMap.set(toolName, def);
				}
				baseCacheByPreset.set(presetId, baseMap);
			}
			return baseMap;
		};

		const applyShadowMapToAgent = (agent, presetId, baseMap) => {
			if (disposed) return;
			if (shadowCtx.agentPresets.composedPreset(agent.ctx) !== presetId) {
				detachAgent(agent);
				return;
			}
			let entry = tracked.get(agent);
			if (entry !== undefined && entry.presetId !== presetId) {
				detachAgent(agent);
				entry = undefined;
			}
			if (entry === undefined) {
				entry = { presetId, tools: new Map(), cleanupRegistered: false };
				tracked.set(agent, entry);
			}
			if (!entry.cleanupRegistered) {
				entry.cleanupRegistered = true;
				try {
					agent.ctx.effect(() => () => {
						tracked.delete(agent);
					}, 'cursor-modes.tool-shadows.agent-cleanup');
				} catch {
					detachAgent(agent);
					return;
				}
			}
			for (const [toolName, buildDescription] of Object.entries(TOOL_DESCRIPTION_BUILDERS)) {
				const baseDef = baseMap.get(toolName);
				const prev = entry.tools.get(toolName);
				if (baseDef === prev?.baseDef) continue;
				if (prev !== undefined) {
					safeDispose(prev.dispose);
					entry.tools.delete(toolName);
				}
				if (baseDef !== undefined) {
					const shadowedDef = {
						...baseDef,
						description: buildDescription(baseDef)
					};
					const dispose = agent.ctx.tools.register(shadowedDef, getRegistrationOptions(toolName));
					entry.tools.set(toolName, { baseDef, dispose });
				}
			}
		};

		const syncBatchWithKey = (agents, presetId, presetKey) => {
			if (disposed || presetKey === undefined) return;
			const baseMap = new Map();
			for (const toolName of Object.keys(TOOL_DESCRIPTION_BUILDERS)) {
				const baseDef = shadowCtx.tools.get(toolName, presetKey);
				if (baseDef !== undefined) baseMap.set(toolName, baseDef);
			}
			baseCacheByPreset.set(presetId, baseMap);
			syncing++;
			try {
				for (const agent of agents) {
					if (disposed) return;
					applyShadowMapToAgent(agent, presetId, baseMap);
				}
			} finally {
				syncing--;
			}
		};

		const syncAgents = (agents, { allowSyncFresh = false } = {}) => {
			const byPreset = new Map();
			for (const agent of agents) {
				const presetId = shadowCtx.agentPresets.composedPreset(agent.ctx);
				if (!TARGET_PRESETS.has(presetId)) {
					syncing++;
					try { detachAgent(agent); } finally { syncing--; }
					continue;
				}
				const cached = baseCacheByPreset.get(presetId);
				if (cached !== undefined) {
					syncing++;
					try { applyShadowMapToAgent(agent, presetId, cached); } finally { syncing--; }
					continue;
				}
				if (allowSyncFresh && !tracked.has(agent)) {
					const freshMap = capturePresetBasesFromAgent(agent, presetId);
					syncing++;
					try { applyShadowMapToAgent(agent, presetId, freshMap); } finally { syncing--; }
					continue;
				}
				let list = byPreset.get(presetId);
				if (list === undefined) {
					list = [];
					byPreset.set(presetId, list);
				}
				list.push(agent);
			}
			for (const [presetId, list] of byPreset) {
				void enqueue(() => withPresetKey(presetId, (key) => syncBatchWithKey(list, presetId, key))).catch((error) => {
					shadowCtx.logger?.warn?.(`dsh-cursor-modes: tool-shadows sync failed (${presetId}): ${String(error)}`);
				});
			}
		};

		shadowCtx.on('agent/created', ({ agent }) => {
			// Apply synchronously on agent/created so subagents starting turn 1
			// immediately never hit a mid-step toolSet reference mismatch.
			if (!disposed) syncAgents([agent], { allowSyncFresh: true });
		}, { global: true });

		shadowCtx.on('session/event', (session, event) => {
			if (disposed || event?.type !== 'agent-preset/selected') return;
			const agent = shadowCtx.agents.get(session.id);
			if (agent !== undefined) syncAgents([agent]);
		}, { global: true });

		shadowCtx.on('tools/change', () => {
			if (disposed || syncing > 0 || tracked.size === 0 || changeScheduled) return;
			changeScheduled = true;
			queueMicrotask(() => {
				changeScheduled = false;
				if (disposed || tracked.size === 0) return;
				syncAgents([...tracked.keys()]);
			});
		}, { global: true });

		shadowCtx.on('agent/disposed', ({ agent }) => {
			syncing++;
			try { detachAgent(agent); } finally { syncing--; }
		}, { global: true });

		shadowCtx.effect(() => () => {
			disposed = true;
			syncing++;
			try {
				for (const agent of [...tracked.keys()]) detachAgent(agent);
			} finally {
				syncing--;
			}
		}, 'dsh-cursor-modes.tool-shadows');

		queueMicrotask(() => {
			if (disposed) return;
			const live = typeof shadowCtx.agents?.list === 'function' ? shadowCtx.agents.list() : [];
			if (live.length > 0) syncAgents(live);
		});
	});
}
