import { serviceAt } from './model-policy.js';

/**
 * Whether THIS agent's host actually carries a usable shared task board.
 *
 * The mistaken answer this replaces: "is `team_task_create` registered". The
 * official team tools are registered once and then GATED per root session —
 * `ctx.tools.register(tool, { when: ({ agent }) => agentTeams.isEnabled(agent) })` —
 * and `tools.get` does not evaluate `when`: it answers what is *registered*, in a
 * sync call that could not evaluate a condition that may resolve asynchronously
 * inside `resolve()`. So a session with Agent Teams switched OFF still reported a
 * board, and the Build tail / multitask rules told the model to call a tool it
 * could not get at that step. Ask the switch instead: `isEnabled` is the same
 * predicate the tool's `when` uses, and it is per root session, which is exactly
 * the scope the toggle governs (the root's choice covers its whole subtree).
 *
 * Read per call, never cached: the toggle can change between two clicks.
 *
 * @param host - the inject-group host (needs `get`).
 * @param agent - the agent the text is being written for; undefined means no step.
 * @returns whether that agent has a board to write the checklist onto.
 */
export function boardOf(host, agent) {
	if (agent === undefined) return false;
	const teams = serviceAt(host, agent, 'agentTeams');
	if (teams !== undefined && typeof teams.isEnabled === 'function') {
		try {
			return teams.isEnabled(agent) === true;
		} catch {
			// The stable tool's own predicate swallows UNAUTHORIZED the same way: a
			// child that cannot see the root reads as "no board", never as a crash.
			return false;
		}
	}
	// No Team service at all: nothing can gate a board, and a host that mounts the
	// tools WITHOUT a condition (the experimental package registers them
	// unconditionally) genuinely always has one. There the registry is the only
	// evidence left, so it is the right answer rather than a leftover.
	return host?.tools?.get?.('team_task_create', agent) !== undefined;
}

