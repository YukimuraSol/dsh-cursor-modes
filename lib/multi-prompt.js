/**
 * 纯常量模块：MULTI_ID。
 * 供 multi.js / switch.js / plan.js / state.js 共用；不 import 任何模块。
 *
 * 2026-12-19：移除 Agent Teams 提示词异化（`TEAM_TAILS` / `withTeamTails`）。
 * 无论实例是否开启 Agent Teams，都统一使用同一版 `MODE_RULES`。
 */

/** The one mode this plugin manages. Persisted in `mode/selected` — do not rename. */
export const MULTI_ID = 'multi';
