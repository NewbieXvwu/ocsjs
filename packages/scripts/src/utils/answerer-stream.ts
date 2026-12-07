import type { AnswererStreamEvent } from '@ocsjs/core';

/** 全局流式开关：开启后答题过程会实时回传，关闭时只显示正在搜题 */
const STREAMING_STORAGE_KEY = 'ocs.answerer.streaming.v1';
/** 历史索引与每条轨迹分开存，避免一次写入过大 */
const TRACE_INDEX_STORAGE_KEY = 'ocs.answerer.traceIndex.v1';
const TRACE_ITEM_PREFIX = 'ocs.answerer.trace.v1.';
const MAX_TRACES = 100;
const MAX_TEXT_CHARS = 12000;

export interface AnswererTraceSearchRound {
	queries: string[];
	sources: number;
}

export interface AnswererTraceRecord {
	id: string;
	startedAt: number;
	endedAt?: number;
	question?: string;
	provider?: string;
	reasoning: string;
	answer: string;
	rounds: AnswererTraceSearchRound[];
	status: 'running' | 'done' | 'error';
	error?: string;
}

type AnswererTraceListener = (record: AnswererTraceRecord | undefined, event?: AnswererStreamEvent) => void;

const listeners = new Set<AnswererTraceListener>();
let runningTrace: AnswererTraceRecord | undefined;

function readStorage<T>(key: string, fallback: T): T {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function writeStorage(key: string, value: unknown) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// localStorage 已满或被禁用时，历史功能降级为仅当前会话可用
	}
}

/** 是否开启流式传输 */
export function isAnswererStreamingEnabled() {
	try {
		return localStorage.getItem(STREAMING_STORAGE_KEY) === '1';
	} catch {
		return false;
	}
}

export function setAnswererStreamingEnabled(enabled: boolean) {
	try {
		localStorage.setItem(STREAMING_STORAGE_KEY, enabled ? '1' : '0');
	} catch {
		// ignore
	}
}

/** 截断过长的思维链/回答，避免占满 localStorage */
function appendText(current: string, delta: string) {
	const next = current + delta;
	return next.length > MAX_TEXT_CHARS ? next.slice(next.length - MAX_TEXT_CHARS) : next;
}

function readTraceIndex(): string[] {
	const value = readStorage<string[]>(TRACE_INDEX_STORAGE_KEY, []);
	return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
}

/** 按时间倒序读取全部历史轨迹 */
export function listAnswererTraces(): AnswererTraceRecord[] {
	const records: AnswererTraceRecord[] = [];
	for (const id of readTraceIndex()) {
		const record = readStorage<AnswererTraceRecord | null>(TRACE_ITEM_PREFIX + id, null);
		if (record && record.id) records.push(record);
	}
	return records.sort((a, b) => b.startedAt - a.startedAt);
}

/** 当前正在运行的轨迹（没有则返回最近一条历史） */
export function currentAnswererTrace(): AnswererTraceRecord | undefined {
	return runningTrace ?? listAnswererTraces()[0];
}

export function clearAnswererTraces() {
	for (const id of readTraceIndex()) {
		try {
			localStorage.removeItem(TRACE_ITEM_PREFIX + id);
		} catch {
			// ignore
		}
	}
	try {
		localStorage.removeItem(TRACE_INDEX_STORAGE_KEY);
	} catch {
		// ignore
	}
}

function persistTrace(record: AnswererTraceRecord) {
	writeStorage(TRACE_ITEM_PREFIX + record.id, record);
	const index = [record.id, ...readTraceIndex().filter((id) => id !== record.id)];
	const kept = index.slice(0, MAX_TRACES);
	for (const dropped of index.slice(MAX_TRACES)) {
		try {
			localStorage.removeItem(TRACE_ITEM_PREFIX + dropped);
		} catch {
			// ignore
		}
	}
	writeStorage(TRACE_INDEX_STORAGE_KEY, kept);
}

function createTrace(event: AnswererStreamEvent): AnswererTraceRecord {
	return {
		id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		startedAt: Date.now(),
		question: event.title,
		provider: event.provider,
		reasoning: '',
		answer: '',
		rounds: [],
		status: 'running'
	};
}

function ensureRound(record: AnswererTraceRecord, round: number) {
	const index = Math.max(0, round - 1);
	if (!record.rounds[index]) record.rounds[index] = { queries: [], sources: 0 };
	return record.rounds[index];
}

function notify(event?: AnswererStreamEvent) {
	const record = runningTrace ?? currentAnswererTrace();
	for (const listener of listeners) {
		try {
			listener(record, event);
		} catch (error) {
			console.error(error);
		}
	}
}

/**
 * 接收 core 回传的流式事件。
 * 同一道题可能有多个题库并发请求，这里按题目文本合并到一条轨迹。
 */
export function emitAnswererStreamEvent(event: AnswererStreamEvent) {
	let record = runningTrace;
	if (!record || (event.type === 'start' && event.title && record.question && record.question !== event.title)) {
		record = createTrace(event);
		runningTrace = record;
	}
	if (event.provider) record.provider = event.provider;
	if (event.title && !record.question) record.question = event.title;

	switch (event.type) {
		case 'thinking':
			if (event.delta) record.reasoning = appendText(record.reasoning, event.delta);
			break;
		case 'answer':
			if (event.delta) record.answer = appendText(record.answer, event.delta);
			break;
		case 'search_start':
			if (event.round) ensureRound(record, event.round);
			break;
		case 'search_query': {
			if (!event.round || !event.query) break;
			const round = ensureRound(record, event.round);
			if (!round.queries.includes(event.query)) round.queries.push(event.query);
			break;
		}
		case 'search_done':
			if (!event.round) break;
			ensureRound(record, event.round).sources = event.sources ?? 0;
			break;
		case 'done': {
			record.status = 'done';
			record.endedAt = Date.now();
			if (event.text) record.answer = event.text;
			if (event.diagnostics && record.rounds.length === 0 && event.diagnostics.queries.length) {
				record.rounds.push({
					queries: event.diagnostics.queries,
					sources: event.diagnostics.sources
				});
			}
			persistTrace(record);
			runningTrace = undefined;
			break;
		}
		case 'error':
			record.status = 'error';
			record.endedAt = Date.now();
			record.error = event.message || '题库请求失败';
			persistTrace(record);
			runningTrace = undefined;
			break;
		default:
			break;
	}

	notify(event);
}

/** 订阅轨迹更新，返回取消订阅函数 */
export function subscribeAnswererTrace(listener: AnswererTraceListener) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** 清空内存中的运行态（换题或关闭面板时调用） */
export function resetRunningAnswererTrace() {
	runningTrace = undefined;
}
