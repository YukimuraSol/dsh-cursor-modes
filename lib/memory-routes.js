/**
 * 设置页「会话记忆」一栏的三个只读路由（2026-12-09，0.7.6）。
 *
 * 页面读的和模型注入的记忆是同一批文件：这里只做「列目录 + 解析」，不写、
 * 不缓存、不重排。三个路由都是 loopback-only 的 GET，非 loopback 一律 403，
 * 非 GET 一律 405——一条只读路由没有任何理由接受写方法。
 *
 * 会话标题不存在 header 里——它是一条 `session/title` 事件（直播中读
 * `sessionTitle` 服务，落盘的要开一次只读 handle 翻日志取最后一条）。两路都
 * 拿不到时标题为 null，页面退到会话 id，不编造。
 *
 * 为什么会话目录要绕到 workspaceRegistry：记忆是按「会话树的根」存的，
 * 而一个会话树的根会话和它派出的子代理共用一份记忆，所以列表只列根会话
 * （即侧边栏里能看到的那些行），不是每一个子代理。判定不是靠标题或 id 长相，
 * 而是读会话头自己记的两个字段：`origin === 'subagent'` 或带 `parentSession`
 * 的都是子代理（子代理与 fork 出来的会话都如此），两样都没有才是根会话。
 * 详情路由共用同一个判定，所以拿子代理 id 也打不开，答复与「不存在」一致。
 *
 * 取不到的东西一律跳过或返回空，不猜：读不到 header 的会话不出现在列表里，
 * 读不到记忆目录的会话照样出现，只是 cardCount 为 0。
 *
 * @module dsh-cursor-modes/memory-routes
 */

import { PROJECT_FILE, isCardSlug, memoryDirFor, memorySummaryFor, readMemoryView, readMemoryCard } from './memory.js';
import { isLoopbackRequest } from './gate-settings.js';

/** 会话列表：按工作区分组列出未归档的会话树。 */
export const MEMORY_SESSIONS_PATH = '/api/dsh-cursor-modes/memory/sessions';
/** 一个会话的记忆视图：project.md + 全部卡片摘要。 */
export const MEMORY_CARDS_PATH = '/api/dsh-cursor-modes/memory/cards';
/** 单张卡片的完整正文，展开时才取。 */
export const MEMORY_CARD_PATH = '/api/dsh-cursor-modes/memory/card';

/**
 * Whether a stored session header belongs to a main-agent (root) session.
 *
 * A subagent session — one `subagent` spawned, or one `subagent_fork` copied out
 * of its parent — is still a session in the workspace registry, so the registry
 * alone cannot tell a tree apart from a node in it. Its own header can: the
 * SessionHeader type carries `origin?: 'subagent'` and `parentSession?: SessionId`,
 * and a root session has neither. Checked, not guessed: 4000's stored logs carry
 * both fields on every child (`origin: "subagent"`, `parentSession`,
 * `delegationDepth: 1`) and neither on a root.
 *
 * @param {object} header A session header, or anything read from one.
 * @returns {boolean} true only when the header names a root session.
 */
export function isRootSessionHeader(header) {
	if (header === undefined || header === null) return false;
	return header.origin !== 'subagent' && header.parentSession === undefined;
}

/** One JSON response; a refusal is a body with a `code`, never a transport error. */
function writeJson(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' });
	res.end(JSON.stringify(body));
}

/** The shared gate every route below opens with. `true` means the response is already written. */
function refuseIfNotReadable(req, res) {
	if (!isLoopbackRequest(req)) {
		writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
		return true;
	}
	if (req.method !== 'GET') {
		writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed: ' + String(req.method ?? '') });
		return true;
	}
	return false;
}

/** The parsed request url, or `undefined` for an unreadable one. */
function urlOf(req) {
	try {
		return new URL(req.url ?? '/', 'http://127.0.0.1');
	} catch {
		return undefined;
	}
}

/**
 * Build the three memory routes.
 *
 * @param {object} registry The host's `workspaceRegistry` service.
 * @param {(host: object) => object} hostOf Reads the host bag a session needs to resolve its tree root.
 * @returns {Array<{ kind: string, path: string, handler: Function }>}
 */
async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const i = next;
			next += 1;
			if (i >= items.length) return;
			results[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return results;
}

export function makeMemoryRoutes(registry, hostOf, titleOf, prefetchTitles) {
	if (registry === undefined || registry === null || typeof registry.list !== 'function') {
		throw new Error('workspace registry is not mounted in this host');
	}
	const host = () => (typeof hostOf === 'function' ? hostOf() : undefined);
	/** The stored title of one session, or null. Never guesses from a message body. */
	const title = async (sessionId) => {
		if (typeof titleOf !== 'function') return null;
		try {
			const found = await titleOf(sessionId);
			return typeof found === 'string' && found !== '' ? found : null;
		} catch {
			return null;
		}
	};

	/** Everything the registry knows about one session, or `undefined` when its header cannot be read. */
	async function describe(sessionId, workspace) {
		if (typeof sessionId !== 'string' || sessionId === '') return undefined;
		let header;
		try {
			header = await registry.readSessionHeader(sessionId);
		} catch {
			return undefined;
		}
		if (header === undefined || header === null) return undefined;
		// A child session is not a memory row: the tree's memory lives on its root,
		// and a child reads it without owning a copy. Returning undefined here also
		// closes the two detail routes, because `locate` reuses this function.
		if (!isRootSessionHeader(header)) return undefined;
		const cwd = typeof header.cwd === 'string' ? header.cwd : '';
		if (cwd === '') return undefined;
		const summary = memorySummaryFor(cwd, { id: sessionId }, host());
		return {
			sessionId,
			title: await title(sessionId),
			workspaceId: workspace.id,
			workspaceName: workspace.title,
			createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
			cwd,
			...summary
		};
	}

	return [{
		kind: 'exact',
		path: MEMORY_SESSIONS_PATH,
		handler: async (req, res) => {
			if (refuseIfNotReadable(req, res)) return;
			let archived;
			let workspaces;
			try {
				archived = new Set(registry.archivedSessionIds ?? []);
				workspaces = registry.list();
			} catch (error) {
				writeJson(res, 500, { ok: false, code: 'registry-unavailable', message: error instanceof Error ? error.message : String(error) });
				return;
			}
			const candidates = [];
			for (const workspace of workspaces) {
				let ids;
				try {
					ids = workspace.sessionIds;
				} catch {
					continue;
				}
				for (const id of ids) {
					// The archived set is registry-global: an archived session is never listed here.
					if (archived.has(id)) continue;
					candidates.push({ id, workspace });
				}
			}
			const withHeaders = await mapLimit(candidates, 16, async ({ id, workspace }) => {
				if (typeof id !== 'string' || id === '') return null;
				let header;
				try {
					header = await registry.readSessionHeader(id);
				} catch {
					return null;
				}
				if (!isRootSessionHeader(header)) return null;
				const cwd = typeof header.cwd === 'string' ? header.cwd : '';
				if (cwd === '') return null;
				return { id, workspace, header, cwd };
			});
			const roots = withHeaders.filter((item) => item !== null);
			if (typeof prefetchTitles === 'function' && roots.length > 0) {
				try {
					await prefetchTitles(roots.map((r) => r.id));
				} catch {}
			}
			const rows = await mapLimit(roots, 16, async ({ id, workspace, header, cwd }) => {
				const summary = memorySummaryFor(cwd, { id }, host());
				return {
					sessionId: id,
					title: await title(id),
					workspaceId: workspace.id,
					workspaceName: workspace.title,
					createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
					cwd,
					...summary
				};
			});
			writeJson(res, 200, { ok: true, value: { sessions: rows } });
		}
	}, {
		kind: 'exact',
		path: MEMORY_CARDS_PATH,
		handler: async (req, res) => {
			if (refuseIfNotReadable(req, res)) return;
			const url = urlOf(req);
			const sessionId = url?.searchParams.get('session') ?? '';
			const row = await locate(sessionId);
			if (row === undefined) {
				writeJson(res, 400, { ok: false, code: 'unknown-session', message: 'session must name a readable stored session' });
				return;
			}
			writeJson(res, 200, { ok: true, value: { ...readMemoryView(row.memoryDir), sessionId, title: row.title, cwd: row.cwd } });
		}
	}, {
		kind: 'exact',
		path: MEMORY_CARD_PATH,
		handler: async (req, res) => {
			if (refuseIfNotReadable(req, res)) return;
			const url = urlOf(req);
			const sessionId = url?.searchParams.get('session') ?? '';
			const slug = url?.searchParams.get('slug') ?? '';
			// The slug whitelist is the whole path-traversal defence: a slug is one
			// file name inside the memory directory, never a path.
			if (!isCardSlug(slug)) {
				writeJson(res, 400, { ok: false, code: 'invalid-slug', message: 'slug must match /^[a-z0-9][a-z0-9-]*$/' });
				return;
			}
			const row = await locate(sessionId);
			if (row === undefined) {
				writeJson(res, 400, { ok: false, code: 'unknown-session', message: 'session must name a readable stored session' });
				return;
			}
			const body = readMemoryCard(row.memoryDir, slug);
			if (body === undefined) {
				writeJson(res, 404, { ok: false, code: 'unknown-card', message: 'no card ' + slug + ' in ' + row.memoryDir });
				return;
			}
			writeJson(res, 200, { ok: true, value: { slug, body, bytes: Buffer.byteLength(body, 'utf8') } });
		}
	}];

	/** One session's row, found through the same listing the first route returns. */
	async function locate(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return undefined;
		let workspaces;
		try {
			workspaces = registry.list();
		} catch {
			return undefined;
		}
		for (const workspace of workspaces) {
			let ids;
			try {
				ids = workspace.sessionIds;
			} catch {
				continue;
			}
			if (!ids.includes(sessionId)) continue;
			return describe(sessionId, workspace);
		}
		return undefined;
	}
}

export { PROJECT_FILE, memoryDirFor };
