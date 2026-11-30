/**
 * The instance's LLM catalog: which providers and models this installation
 * actually has, plus the one check every pinned route goes through.
 *
 * ## Why this exists at all
 *
 * `switch_subagent_model_state` takes `{ provider, model }` as two free strings.
 * Before this module the only requirement was "non-empty", so a typo wrote a
 * DURABLE pin that could never resolve: the child then fails to get a model on
 * every wake, while the call that wrote it reported success. And nothing in the
 * plugin answered "what am I supposed to type here" - `cordis.patch.yml` is not
 * a model list, and the UI's model picker selects the MAIN session's route.
 *
 * ## Why not the official `list_subagent_models`
 *
 * That tool reads `subagentModelSelectionPolicy(session)` and keeps only the
 * routes the calling Session is authorized to hand a child. Measured on this
 * install: no arguments answered `server-relay` alone, one provider, one model.
 * It answers "what may this Session delegate with", which is a different
 * question from "what does this instance have". This module reads the `llm`
 * service with no policy filter, and that difference is the reason it exists.
 *
 * ## What is checked, and what is deliberately not
 *
 * Structural only: is the provider registered, does the exact route resolve,
 * is the requested reasoning effort one this model advertises. NOT checked:
 * auth, quota, reachability, timeouts, context capacity for the job, whether the
 * provider is up. "Usable" here means the name is right and the instance knows
 * it - nothing about a call succeeding.
 *
 * ## One detail that must not be got wrong
 *
 * A model id MAY CONTAIN SLASHES: this install has provider `server-relay` with
 * model `wbcn/deepseek-v4.1-flash`. Any code that splits a route on `/` to
 * recover the provider is wrong; provider and model stay two separate strings.
 *
 * @module dsh-cursor-modes/models
 */
/** Loaded on demand: the self-check imports this module with no node_modules beside it. */
let toolsModule;
async function toolsDefineTool() {
	toolsModule ??= await import('@deepseek-ai/dsh-tools');
	return toolsModule.defineTool;
}

/** How many candidates an error message may name before truncating. */
export const CANDIDATE_LIMIT = 12;

/**
 * The `llm` service, from the caller's scope first.
 * @param host - the inject-group host.
 * @param caller - the agent making the call, when there is one.
 * @returns the service, or undefined when this host has none.
 */
export function llmAt(host, caller) {
	try {
		const scoped = caller?.ctx?.get?.('llm');
		if (scoped !== undefined) return scoped;
	} catch {
		/* the caller's scope does not expose it; fall through to the plugin host */
	}
	return host.get?.('llm');
}

/**
 * Every registered provider. SYNCHRONOUS by design: the application points that
 * drop an unusable pin run inside `agent/created` and `agent/pre-step`, which
 * cannot await a catalog read before a child's first turn.
 * @param host - the inject-group host.
 * @param caller - the agent making the call, when there is one.
 * @returns `[{ id, name }]`, or undefined when the catalog is unreachable.
 */
export function readProviders(host, caller) {
	const llm = llmAt(host, caller);
	if (typeof llm?.listProviders !== 'function') return undefined;
	try {
		const rows = llm.listProviders();
		return Array.isArray(rows) ? rows : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The models one provider advertises, or undefined when the list cannot be read
 * (some adapters fetch it over the network - the list is a convenience here,
 * never the verdict).
 */
export async function readModels(host, caller, provider) {
	const llm = llmAt(host, caller);
	if (typeof llm?.listModels !== 'function') return undefined;
	try {
		const rows = await llm.listModels(provider);
		return Array.isArray(rows) ? rows : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve one exact route.
 * @returns `{ ok: true, info }` or `{ ok: false, error }`.
 */
export async function resolveRoute(host, caller, provider, model, signal) {
	const llm = llmAt(host, caller);
	if (typeof llm?.resolveModelInfo !== 'function') {
		return { ok: false, error: 'the instance model catalog is unavailable: no llm service on this host' };
	}
	try {
		const info = await llm.resolveModelInfo(provider, model, signal);
		if (info === undefined || info === null) {
			return { ok: false, error: 'model ' + JSON.stringify(model) + ' under provider ' + JSON.stringify(provider) + ' did not resolve in this instance' };
		}
		return { ok: true, info };
	} catch (error) {
		return { ok: false, error: 'model ' + JSON.stringify(model) + ' under provider ' + JSON.stringify(provider) + ' did not resolve in this instance: ' + messageOf(error) };
	}
}

/** `a, b, c` capped at CANDIDATE_LIMIT, or `(none)`. */
export function candidateList(values) {
	const all = values.filter((value) => typeof value === 'string' && value !== '');
	if (all.length === 0) return '(none)';
	const shown = all.slice(0, CANDIDATE_LIMIT).join(', ');
	return all.length > CANDIDATE_LIMIT ? shown + ', … (' + (all.length - CANDIDATE_LIMIT) + ' more)' : shown;
}

/**
 * The one verdict both the write path and the check path ask for: is this
 * route name real to this instance?
 *
 * Binary on purpose - usable or not, one reason string, no taxonomy. Two cases
 * that look alike are kept APART in the wording, because the caller's next move
 * differs: an unreadable catalog means "we could not look", a missing entry
 * means "we looked and it is not there".
 * @param host - the inject-group host.
 * @param caller - the agent making the call.
 * @param route - `{ provider, model, reasoningEffort? }`.
 * @param signal - the call's cancellation signal.
 * @returns `{ ok: true, info }` or `{ ok: false, error }`.
 */
export async function validateRoute(host, caller, route, signal) {
	const providers = readProviders(host, caller);
	if (providers === undefined) {
		return { ok: false, error: 'the instance model catalog is unavailable (no llm service on this host), so this route could not be checked; nothing was written' };
	}
	if (!providers.some((provider) => provider.id === route.provider)) {
		return { ok: false, error: 'provider ' + JSON.stringify(route.provider) + ' is not registered in this instance; registered providers: ' + candidateList(providers.map((provider) => provider.id)) };
	}
	const resolved = await resolveRoute(host, caller, route.provider, route.model, signal);
	if (resolved.ok !== true) {
		const rows = await readModels(host, caller, route.provider);
		const hint = rows === undefined
			? ' (this instance did not hand back a model list for that provider)'
			: '; models it advertises: ' + candidateList(rows.map((row) => row.id));
		return { ok: false, error: resolved.error.replace(/ in this instance:?.*$/, '') + hint };
	}
	if (route.reasoningEffort !== undefined) {
		const efforts = resolved.info?.reasoning?.efforts ?? [];
		if (!efforts.some((effort) => effort.id === route.reasoningEffort)) {
			return { ok: false, error: 'model ' + JSON.stringify(route.model) + ' has no reasoning effort ' + JSON.stringify(route.reasoningEffort) + '; it advertises: ' + candidateList(efforts.map((effort) => effort.id)) };
		}
	}
	return { ok: true, info: resolved.info };
}

/**
 * The synchronous half of the same question: is the provider still registered?
 *
 * Used by the application points, which cannot await. `undefined` means "cannot
 * tell" and MUST be read as "leave the pin alone" - see effectivePolicy in
 * model-policy.js.
 */
export function providerRegistered(host, caller, provider) {
	const providers = readProviders(host, caller);
	if (providers === undefined) return undefined;
	return providers.some((row) => row.id === provider);
}

function messageOf(error) {
	const text = error instanceof Error ? error.message : String(error);
	return text.replace(/\s+/g, ' ').slice(0, 300);
}

function modelLine(row) {
	return row.id + ' — ' + row.name + (typeof row.description === 'string' && row.description !== '' ? ': ' + row.description : '');
}

function routeLine(info) {
	const lines = [info.provider + '/' + info.id + ' — ' + info.name];
	if (info.description !== undefined) lines.push('  ' + info.description);
	if (typeof info.context?.maxInputTokens === 'number') lines.push('  context: ' + info.context.maxInputTokens + ' input tokens');
	if (typeof info.defaultMaxTokens === 'number') lines.push('  default max output: ' + info.defaultMaxTokens + ' tokens');
	const efforts = info.reasoning?.efforts ?? [];
	lines.push(efforts.length === 0
		? '  reasoning efforts: (none advertised)'
		: '  reasoning efforts: ' + efforts.map((effort) => effort.id + (info.reasoning?.defaultEffort === effort.id ? ' (default)' : '')).join(', '));
	return lines.join('\n');
}

function renderCatalog(args, value) {
	if (typeof value?.error === 'string') return [{ type: 'text', text: 'error: ' + value.error }];
	if (Array.isArray(value?.providers)) {
		return [{ type: 'text', text: value.providers.map((provider) => provider.id + ' — ' + provider.name).join('\n') || '(no LLM providers)' }];
	}
	if (Array.isArray(value?.models)) {
		const lines = [value.provider + ' — ' + value.models.length + ' model(s)'];
		for (const row of value.models) lines.push('  ' + modelLine(row));
		return [{ type: 'text', text: lines.join('\n') }];
	}
	if (value?.route !== undefined) return [{ type: 'text', text: routeLine(value.route) }];
	return [{ type: 'text', text: '(nothing to report)' }];
}

/**
 * Register `list_models`.
 * @param host - the inject-group host: tools, and llm read per call.
 */
export async function registerListModels(host) {
	const defineTool = await toolsDefineTool();
	host.tools.register(defineTool({
		name: 'list_models',
		description: 'List the LLM providers and models THIS INSTANCE has, so a provider/model pair can be typed correctly. '
			+ 'No arguments lists providers; provider lists that provider\'s models; provider + model resolves one exact route and shows its reasoning efforts (the values reasoningEffort accepts). '
			+ 'It reads THIS INSTANCE\'S catalog with no policy filter: what it lists is what the main agent can use, and with the official subagent model-selection switch off, also exactly what a subagent can be pinned to. '
			+ 'Use it before switch_subagent_model_state with type fixed: that tool refuses a route this instance cannot resolve.',
		parameters: {
			provider: {
				type: 'string',
				description: 'Provider id from the no-argument listing, e.g. the id in front of the slash. Omit to list providers.'
			},
			model: {
				type: 'string',
				description: 'Exact model id for that provider. Model ids MAY CONTAIN SLASHES (e.g. wbcn/deepseek-v4.1-flash): pass the id as this instance lists it, and provider separately. Requires provider.'
			}
		},
		output: {
			schema: {
				oneOf: [
					{
						type: 'object',
						additionalProperties: false,
						properties: {
							providers: {
								type: 'array',
								items: {
									type: 'object',
									additionalProperties: false,
									properties: {
										id: { type: 'string', required: true },
										name: { type: 'string', required: true }
									}
								}
							},
							provider: { type: 'string' },
							models: {
								type: 'array',
								items: {
									type: 'object',
									additionalProperties: false,
									properties: {
										id: { type: 'string', required: true },
										name: { type: 'string', required: true },
										description: { type: 'string' }
									}
								}
							},
							route: {
								type: 'object',
								additionalProperties: false,
								properties: {
									provider: { type: 'string', required: true },
									id: { type: 'string', required: true },
									name: { type: 'string', required: true },
									description: { type: 'string' },
									maxInputTokens: { type: 'number' },
									defaultMaxTokens: { type: 'number' },
									efforts: {
										type: 'array',
										items: {
											type: 'object',
											additionalProperties: false,
											properties: {
												id: { type: 'string', required: true },
												name: { type: 'string', required: true },
												isDefault: { type: 'boolean' }
											}
										}
									}
								}
							}
						}
					},
					{
						type: 'object',
						additionalProperties: false,
						properties: {
							error: { type: 'string', required: true }
						}
					}
				]
			},
			render: renderCatalog
		},
		execute: async (args, exec) => {
			const caller = exec.agent;
			if (caller === undefined) throw new Error('list_models requires a calling agent');
			const provider = args.provider;
			const model = args.model;
			if (model !== undefined && provider === undefined) {
				return { error: 'model requires provider: pass the provider id from the no-argument listing' };
			}
			const providers = readProviders(host, caller);
			if (providers === undefined) {
				return { error: 'the instance model catalog is unavailable (no llm service on this host)' };
			}
			if (provider === undefined) {
				return { providers: providers.map((row) => ({ id: row.id, name: row.name })) };
			}
			if (!providers.some((row) => row.id === provider)) {
				return { error: 'provider ' + JSON.stringify(provider) + ' is not registered in this instance; registered providers: ' + candidateList(providers.map((row) => row.id)) };
			}
			if (model === undefined) {
				const rows = await readModels(host, caller, provider);
				if (rows === undefined) {
					return { error: 'provider ' + JSON.stringify(provider) + ' is registered but this instance did not hand back its model list' };
				}
				return {
					provider,
					models: rows.map((row) => ({
						id: row.id,
						name: row.name,
						...(typeof row.description === 'string' ? { description: row.description } : {})
					}))
				};
			}
			const resolved = await resolveRoute(host, caller, provider, model, exec.signal);
			if (resolved.ok !== true) {
				const rows = await readModels(host, caller, provider);
				const hint = rows === undefined
					? ' (no model list for that provider this time)'
					: '; models it advertises: ' + candidateList(rows.map((row) => row.id));
				return { error: resolved.error.replace(/ in this instance:?.*$/, '') + hint };
			}
			const info = resolved.info;
			const efforts = info.reasoning?.efforts ?? [];
			return {
				route: {
					provider,
					id: info.id ?? model,
					name: info.name ?? model,
					...(typeof info.description === 'string' ? { description: info.description } : {}),
					...(typeof info.context?.maxInputTokens === 'number' ? { maxInputTokens: info.context.maxInputTokens } : {}),
					...(typeof info.defaultMaxTokens === 'number' ? { defaultMaxTokens: info.defaultMaxTokens } : {}),
					efforts: efforts.map((effort) => ({
						id: effort.id,
						name: effort.name,
						...(info.reasoning?.defaultEffort === effort.id ? { isDefault: true } : {})
					}))
				}
			};
		}
	}));
}
