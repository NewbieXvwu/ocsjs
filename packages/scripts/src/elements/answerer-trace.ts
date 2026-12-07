/* eslint-disable max-len */
import type { AnswererStreamEvent } from '@ocsjs/core';
import {
	clearAnswererTraces,
	isAnswererStreamingEnabled,
	listAnswererTraces,
	subscribeAnswererTrace,
	type AnswererTraceRecord
} from '../utils/answerer-stream';

const STYLE_ID = 'ocs-answerer-trace-style';
const PANEL_ID = 'ocs-answerer-trace';
const ACCENT = '#2b67ff';
const MUTED = '#808080';
const BORDER = '#e3e6ea';

let root: HTMLElement | undefined;
let bodyEl: HTMLElement | undefined;
let timerEl: HTMLElement | undefined;
let statusDotEl: HTMLElement | undefined;
let visible = false;
let busy = false;
let collapsed = false;
let historyOpen = false;
let viewing: AnswererTraceRecord | undefined;
let record: AnswererTraceRecord | undefined;
let pendingQuestion: string | undefined;
let expandedThinking = false;
let expandedRounds = new Set<number>();
let timer: number | undefined;
let mounted = false;

function el(tag: string, className?: string, text?: string) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function injectStyle() {
	if (document.getElementById(STYLE_ID)) return;
	const style = document.createElement('style');
	style.id = STYLE_ID;
	style.textContent = `
#${PANEL_ID} {
	position: fixed; right: 22px; bottom: 22px; z-index: 2147483000;
	width: 380px; max-height: 72vh; display: flex; flex-direction: column;
	background: #ffffff; border: 1px solid ${BORDER}; border-radius: 12px;
	box-shadow: 0 18px 50px -18px rgba(15, 23, 42, .45), 0 2px 8px rgba(15, 23, 42, .06);
	font: 12px/1.6 Menlo, Monaco, Consolas, "Microsoft YaHei", sans-serif; color: #1f2937;
	overflow: hidden;
}
#${PANEL_ID}[hidden] { display: none; }
#${PANEL_ID} .t-header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid ${BORDER}; }
#${PANEL_ID} .t-dot { width: 8px; height: 8px; border-radius: 50%; background: ${ACCENT}; flex: none; }
#${PANEL_ID} .t-dot.busy { animation: ocs-trace-pulse 1.2s ease-in-out infinite; }
@keyframes ocs-trace-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .35; transform: scale(.8); } }
#${PANEL_ID} .t-title { font-weight: 600; font-size: 12px; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${PANEL_ID} .t-time { color: ${MUTED}; font-size: 11px; font-variant-numeric: tabular-nums; }
#${PANEL_ID} .t-btn { border: 0; background: transparent; color: ${MUTED}; cursor: pointer; font: inherit; padding: 2px 4px; border-radius: 4px; }
#${PANEL_ID} .t-btn:hover { background: #f1f5f9; color: #111827; }
#${PANEL_ID} .t-body { overflow: auto; padding: 4px 12px 10px; }
#${PANEL_ID} .t-body::-webkit-scrollbar { width: 6px; }
#${PANEL_ID} .t-body::-webkit-scrollbar-thumb { background: #d7dde5; border-radius: 3px; }
#${PANEL_ID} .t-question { color: ${MUTED}; padding: 8px 0 6px; border-bottom: 1px dashed ${BORDER}; word-break: break-all; }
#${PANEL_ID} .t-row { padding: 7px 0; border-bottom: 1px solid #f1f3f6; }
#${PANEL_ID} .t-row:last-child { border-bottom: 0; }
#${PANEL_ID} .t-row-head { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; }
#${PANEL_ID} .t-row-title { font-weight: 600; color: #111827; }
#${PANEL_ID} .t-meta { color: ${MUTED}; font-size: 11px; }
#${PANEL_ID} .t-chevron { margin-left: auto; color: ${MUTED}; font-size: 10px; }
#${PANEL_ID} .t-reasoning { margin: 6px 0 0 14px; color: #475569; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
#${PANEL_ID} .t-summary { margin-top: 3px; color: ${MUTED}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${PANEL_ID} .t-queries { margin: 5px 0 0 14px; display: flex; flex-direction: column; gap: 3px; }
#${PANEL_ID} .t-query { color: #334155; word-break: break-all; }
#${PANEL_ID} .t-query::before { content: "↳ "; color: ${ACCENT}; }
#${PANEL_ID} .t-answer { margin: 6px 0 0 14px; white-space: pre-wrap; word-break: break-word; color: #0f172a; }
#${PANEL_ID} .t-error { margin: 6px 0 0 14px; color: #b42318; white-space: pre-wrap; word-break: break-word; }
#${PANEL_ID} .t-empty { color: ${MUTED}; padding: 14px 0; text-align: center; }
#${PANEL_ID} .t-footer { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid ${BORDER}; color: ${MUTED}; font-size: 11px; }
#${PANEL_ID} .t-footer .t-spacer { flex: 1; }
#${PANEL_ID} .t-history-item { width: 100%; text-align: left; border: 1px solid ${BORDER}; background: #fff; border-radius: 8px; padding: 8px 10px; margin-bottom: 6px; cursor: pointer; font: inherit; color: inherit; }
#${PANEL_ID} .t-history-item:hover { border-color: ${ACCENT}; background: #f7f9ff; }
#${PANEL_ID} .t-history-item .t-h-time { color: ${MUTED}; font-size: 11px; }
#${PANEL_ID} .t-history-item .t-h-q { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
	document.head.appendChild(style);
}

function recordTime(record: AnswererTraceRecord | undefined) {
	if (!record) return '00:00';
	const end = record.endedAt ?? Date.now();
	const seconds = Math.max(0, Math.round((end - record.startedAt) / 1000));
	return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function latestLine(text: string) {
	const lines = text
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
	return lines[lines.length - 1] || '';
}

function toggleRound(round: number) {
	if (expandedRounds.has(round)) expandedRounds.delete(round);
	else expandedRounds.add(round);
	render();
}

function rowHead(title: string, meta: string, expanded?: boolean, onToggle?: () => void) {
	const head = el('div', 't-row-head');
	head.appendChild(el('span', 't-row-title', title));
	if (meta) head.appendChild(el('span', 't-meta', meta));
	if (onToggle) {
		head.appendChild(el('span', 't-chevron', expanded ? '▾' : '▸'));
		head.addEventListener('click', onToggle);
	}
	return head;
}

function renderTrace(parent: HTMLElement, trace: AnswererTraceRecord) {
	if (trace.question) parent.appendChild(el('div', 't-question', trace.question));

	if (trace.reasoning) {
		const row = el('div', 't-row');
		row.appendChild(
			rowHead('思考', trace.status === 'running' && !trace.answer ? '进行中' : '完成', expandedThinking, () => {
				expandedThinking = !expandedThinking;
				render();
			})
		);
		if (expandedThinking) {
			row.appendChild(el('div', 't-reasoning', trace.reasoning));
		} else {
			row.appendChild(el('div', 't-summary', latestLine(trace.reasoning)));
		}
		parent.appendChild(row);
	}

	for (let index = 0; index < trace.rounds.length; index++) {
		const round = trace.rounds[index];
		const number = index + 1;
		const expanded = expandedRounds.has(number);
		const row = el('div', 't-row');
		const meta = `${round.queries.length} 次查询${round.sources ? ` · ${round.sources} 条来源` : ''}`;
		row.appendChild(rowHead(`第 ${number} 轮搜索`, meta, expanded, () => toggleRound(number)));
		if (expanded) {
			const list = el('div', 't-queries');
			if (round.queries.length === 0) list.appendChild(el('div', 't-query', '正在搜索…'));
			for (const query of round.queries) list.appendChild(el('div', 't-query', query));
			row.appendChild(list);
		}
		parent.appendChild(row);
	}

	if (trace.answer || trace.status === 'running') {
		const row = el('div', 't-row');
		row.appendChild(rowHead('回答', trace.answer ? '' : '等待生成'));
		if (trace.answer) row.appendChild(el('div', 't-answer', trace.answer));
		parent.appendChild(row);
	}

	if (trace.error) {
		const row = el('div', 't-row');
		row.appendChild(rowHead('出错', ''));
		row.appendChild(el('div', 't-error', trace.error));
		parent.appendChild(row);
	}
}

function renderHistory(parent: HTMLElement) {
	const traces = listAnswererTraces();
	const head = el('div', 't-row');
	const headRow = el('div', 't-row-head');
	headRow.appendChild(el('span', 't-row-title', '历史记录'));
	const back = el('button', 't-btn', '返回');
	back.style.marginLeft = 'auto';
	back.addEventListener('click', () => {
		historyOpen = false;
		viewing = undefined;
		render();
	});
	headRow.appendChild(back);
	head.appendChild(headRow);
	parent.appendChild(head);

	if (traces.length === 0) {
		parent.appendChild(el('div', 't-empty', '还没有历史记录'));
		return;
	}
	for (const trace of traces) {
		const item = el('button', 't-history-item');
		const time = new Date(trace.startedAt).toLocaleString();
		item.appendChild(el('div', 't-h-time', time));
		item.appendChild(el('div', 't-h-q', trace.question || '（未记录题目）'));
		item.addEventListener('click', () => {
			historyOpen = false;
			viewing = trace;
			render();
		});
		parent.appendChild(item);
	}
	const clear = el('button', 't-btn', '清空历史');
	clear.style.marginTop = '4px';
	clear.addEventListener('click', () => {
		clearAnswererTraces();
		render();
	});
	parent.appendChild(clear);
}

function renderFooter(parent: HTMLElement, trace: AnswererTraceRecord | undefined) {
	const footer = el('div', 't-footer');
	if (trace) {
		const queries = trace.rounds.reduce((sum, round) => sum + round.queries.length, 0);
		const sources = trace.rounds.reduce((sum, round) => sum + round.sources, 0);
		footer.appendChild(
			el('span', '', `${trace.rounds.length} 轮搜索 · ${queries} 次查询${sources ? ` · ${sources} 条来源` : ''}`)
		);
		footer.appendChild(el('span', 't-spacer'));
		footer.appendChild(el('span', '', trace.provider || ''));
	} else {
		footer.appendChild(el('span', '', isAnswererStreamingEnabled() ? '等待上游响应…' : '流式传输未开启'));
		footer.appendChild(el('span', 't-spacer'));
		footer.appendChild(el('span', '', '可在题库配置中开启流式'));
	}
	parent.appendChild(footer);
}

function render() {
	if (!mounted) return;
	if (!root || !bodyEl || !timerEl) return;
	root.hidden = !visible;
	if (!visible) return;
	if (statusDotEl) statusDotEl.className = busy ? 't-dot busy' : 't-dot';
	timerEl.textContent = recordTime(record);
	if (collapsed) {
		bodyEl.hidden = true;
		return;
	}
	bodyEl.hidden = false;
	bodyEl.textContent = '';

	if (historyOpen) {
		renderHistory(bodyEl);
		renderFooter(bodyEl, record);
		return;
	}

	if (viewing) {
		const back = el('button', 't-btn', '← 返回当前');
		back.addEventListener('click', () => {
			viewing = undefined;
			render();
		});
		bodyEl.appendChild(back);
		renderTrace(bodyEl, viewing);
		renderFooter(bodyEl, viewing);
		return;
	}

	if (!record) {
		if (pendingQuestion) bodyEl.appendChild(el('div', 't-question', pendingQuestion));
		bodyEl.appendChild(
			el('div', 't-empty', busy ? (isAnswererStreamingEnabled() ? '正在连接上游…' : '正在搜题…') : '暂无答题过程')
		);
		renderFooter(bodyEl, undefined);
		return;
	}

	renderTrace(bodyEl, record);
	renderFooter(bodyEl, record);
}

function ensureMounted() {
	if (mounted) return;
	injectStyle();

	root = el('div');
	root.id = PANEL_ID;
	root.hidden = true;

	const header = el('div', 't-header');
	statusDotEl = el('span', 't-dot');
	const title = el('span', 't-title', '答题过程');
	timerEl = el('span', 't-time', '00:00');
	const historyBtn = el('button', 't-btn', '历史');
	historyBtn.addEventListener('click', () => {
		historyOpen = !historyOpen;
		viewing = undefined;
		render();
	});
	const collapseBtn = el('button', 't-btn', '收起');
	collapseBtn.addEventListener('click', () => {
		collapsed = !collapsed;
		collapseBtn.textContent = collapsed ? '展开' : '收起';
		render();
	});
	const closeBtn = el('button', 't-btn', '×');
	closeBtn.addEventListener('click', () => {
		visible = false;
		render();
	});
	header.append(statusDotEl, title, timerEl, historyBtn, collapseBtn, closeBtn);

	bodyEl = el('div', 't-body');
	root.append(header, bodyEl);
	document.body.appendChild(root);
	mounted = true;

	timer = window.setInterval(() => {
		if (visible && timerEl) timerEl.textContent = recordTime(record);
	}, 1000);
	render();
}

/** 开始一道题的搜题过程（流式关闭时只显示“正在搜题”） */
export function showAnswererTrace(question?: string) {
	ensureMounted();
	visible = true;
	busy = true;
	historyOpen = false;
	viewing = undefined;
	pendingQuestion = question;
	record = undefined;
	expandedThinking = false;
	expandedRounds = new Set();
	render();
}

export function updateAnswererTraceQuestion(question?: string) {
	pendingQuestion = question;
	render();
}

/** 本题结束；流式关闭且没有轨迹时自动收起 */
export function idleAnswererTrace() {
	busy = false;
	render();
	if (!isAnswererStreamingEnabled() && !record) {
		window.setTimeout(() => {
			if (!busy) {
				visible = false;
				render();
			}
		}, 1500);
	}
}

function handleStreamEvent(trace: AnswererTraceRecord | undefined, event?: AnswererStreamEvent) {
	if (viewing) return;
	if (event && ['start', 'thinking', 'answer', 'search_start', 'search_query', 'search_done'].includes(event.type)) {
		visible = true;
		busy = !record || record.status === 'running';
	} else if (event && (event.type === 'done' || event.type === 'error')) {
		busy = false;
	}
	record = trace;
	render();
}

subscribeAnswererTrace(handleStreamEvent);

/** 供测试或热更新时销毁面板 */
export function destroyAnswererTrace() {
	if (timer) window.clearInterval(timer);
	root?.remove();
	root = undefined;
	bodyEl = undefined;
	timerEl = undefined;
	statusDotEl = undefined;
	mounted = false;
}
