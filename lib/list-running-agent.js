/**
 * `list_running_agent`: the identity-only view of the subagent tree.
 *
 * 0.2.1 shipped this tool by patching it straight into the vendored official
 * `@deepseek-ai/dsh-tool-subagent-control` (lib/types/list-agents.js). That is
 * the wrong owner: the file is not ours, an upgrade silently drops it, and a
 * bug in it cannot be attributed. The official file is restored byte-for-byte to
 * its upstream shape and the tool lives here instead — same name, same schema,
 * same copy, so the model cannot tell the difference.
 *
 * Why a separate tool at all, when `list_agents` already reports status: a
 * coordinator with sixteen children only ever asks "which are still working?",
 * and `list_agents` answers with the full tree it then has to filter. This one
 * filters in the plugin.
 *
 * THE DATA SOURCE IS THE LIVE AGENT REGISTRY, NOT THE SUBAGENT CATALOG
 * (2026-11-20). The catalog path answered "which children exist" by walking
 * every parent's durable `subagentCatalog` projection out of the session store:
 * a 740-child tree became 740 serial `observeSession` calls, each one a cold
 * zstd read plus 34 projection hydrations (510.6 MB compressed in total),
 * measured at 61-83 s. An EMPTY answer was just as slow, because the running
 * filter ran after the traversal had already read the whole tree.
 *
 * `agents.list()` is a synchronous in-memory read of exactly the loaded agents,
 * so the cost follows the number of LIVE agents and is independent of how much
 * history the tree has. The lineage facts already ride the session header
 * (`parentSession` is the direct creator, `delegationDepth` the absolute
 * depth), so parent and depth are rebuilt from headers that are in memory
 * already — the same walk the kernel's own archive admission does. Nothing in
 * this module reads the session store.
 *
 * The old `kind === 'diagnostic'` filter has no equivalent here and needs none:
 * a diagnostic row is a catalog read failure for a child that could not be
 * read, so it never had a live Agent, and a live Agent is all this tool reports.
 *
 * Registration is a plain `defineTool` on the host's registry, mounted from the
 * same inject group the modes use (see lib/index.js). The live Agent registry is
 * read per call through `host.get('agents')` rather than added to the inject
 * list: needing it must not stop the modes from mounting on a host that exposes
 * no agent registry.
 *
 * @module dsh-cursor-modes/list-running-agent
 */

import { defineTool } from '@deepseek-ai/dsh-tools';

/** The only status this tool reports: it never returns an idle child. */
const RUNNING = 'running';

/** What a child with neither a creation label nor a session title reports. */
const NO_LABEL = '(no label)';

/** The live Agent for one session id, or undefined when it is not loaded here. */
const liveAgent = (agents, id) => agents?.get?.(id);

/**
 * Whether this live agent is a subagent child rather than a top-level session.
 *
 * `parentSession` alone is fork lineage — a fork records the session it was
 * seeded from in the same field — so the durable `origin` marker decides, and a
 * positive `delegationDepth` covers delegations recorded before that marker
 * existed. Same predicate as dsh-subagent-wake's.
 * @param header - the session header, when there is one.
 */
function isSubagent(header) {
	if (header === undefined || header === null) return false;
	if (header.origin === 'subagent') return true;
	return typeof header.delegationDepth === 'number' && header.delegationDepth > 0;
}

/**
 * The ids from this agent's direct creator upwards, in order.
 *
 * Walks the live registry only: the chain stops at an ancestor that is not
 * loaded (reading its header would need the session store, which is the cost
 * this tool just stopped paying) and at a cycle. A short chain is the safe
 * answer — an agent it cannot tie back to the caller is not reported at all.
 * @param agents - the live Agent registry.
 * @param agent - candidate child or descendant.
 * @returns creator ids, nearest first; empty for a non-subagent.
 */
function ancestorsOf(agents, agent) {
	const chain = [];
	const seen = new Set([agent.id]);
	let header = agent?.session?.header;
	while (isSubagent(header) && header.parentSession !== undefined && !seen.has(header.parentSession)) {
		chain.push(header.parentSession);
		seen.add(header.parentSession);
		header = liveAgent(agents, header.parentSession)?.session?.header;
	}
	return chain;
}

/**
 * The child's own creation label, else its session title, else the fallback.
 *
 * Both come from the projection cut every live Session already carries; a key
 * whose unit is not mounted on this host simply reads as absent. The creation
 * label is the same durable descriptor label the catalog version reported.
 * @param host - the inject-group host, for `sessionProjections`.
 * @param agent - the live child.
 */
function labelOf(host, agent) {
	const values = host.sessionProjections?.snapshot?.(agent.session, ['subagent', 'title'])?.values ?? {};
	const identity = values.subagent;
	const label = identity !== null && typeof identity === 'object' ? identity.label : undefined;
	if (typeof label === 'string' && label !== '') return label;
	const title = values.title;
	return typeof title === 'string' && title !== '' ? title : NO_LABEL;
}

/**
 * Register `list_running_agent`.
 * @param host - the inject-group host: `tools`, `sessionProjections`, and (read
 *   per call) the live `agents` registry.
 */
export function registerListRunningAgent(host) {
	host.tools.register(defineTool({
		name: 'list_running_agent',
		description: 'List only the subagents that are running right now, with their ids and labels. Use it instead of list_agents when many children have accumulated: finished children and every non-identity field are omitted, so the answer stays small. '
			+ 'A running child is also announced to you when it finishes, so treat this as a cheap progress glance rather than a polling loop. '
			+ 'Use list_agents when you need inactive children or the full tree.',
		parameters: {
			include_descendants: {
				type: 'boolean',
				description: 'false (default) lists only your direct running children. true lists every running descendant and adds their parent id and depth.'
			}
		},
		output: {
			schema: {
				type: 'array',
				items: {
					type: 'object',
					additionalProperties: false,
					properties: {
						id: { type: 'string', required: true },
						label: { type: 'string', required: true },
						status: { type: 'string', required: true, enum: ['running'] },
						parent: { type: 'string' },
						depth: { type: 'number' }
					}
				}
			},
			render: (args, entries) => [{
				type: 'text',
				text: entries.length === 0
					? '(no running subagents)'
					: entries.map((entry) => args.include_descendants === true
						? `${entry.id} — ${entry.label} parent=${String(entry.parent)} depth=${String(entry.depth)}`
						: `${entry.id} — ${entry.label}`).join('\n')
			}]
		},
		execute: async (args, exec) => {
			const caller = exec.agent;
			if (!caller) {
				throw new Error('list_running_agent requires a calling agent (exec.agent was undefined)');
			}
			const agents = host.get?.('agents');
			if (agents === undefined) {
				throw new Error('list_running_agent requires the live Agent registry');
			}
			// One pass over the loaded agents: the registry already answers the
			// status question, and the header already answers the lineage question.
			const includeDescendants = args.include_descendants === true;
			const entries = [];
			for (const agent of agents.list() ?? []) {
				if (agent.id === caller.id) continue;
				if (agent.status !== RUNNING) continue;
				const chain = ancestorsOf(agents, agent);
				const at = chain.indexOf(caller.id);
				// Not below the caller at all; or below it but not a DIRECT child.
				if (at === -1 || (!includeDescendants && at !== 0)) continue;
				entries.push({
					id: agent.id,
					label: labelOf(host, agent),
					status: RUNNING,
					// Depth is edge distance from the caller, so a direct child is 1 —
					// the unit the catalog version reported.
					...includeDescendants ? { parent: chain[0], depth: at + 1 } : {}
				});
			}
			return entries;
		}
	}));
}
