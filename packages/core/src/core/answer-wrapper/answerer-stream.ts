import type { SearchDiagnostics } from './interface';

/** 流式答题事件：UI 只依赖这些归一化事件，不关心具体厂商协议 */
export interface AnswererStreamEvent {
	type:
		| 'start'
		| 'thinking'
		| 'thinking_done'
		| 'answer'
		| 'search_start'
		| 'search_query'
		| 'search_done'
		| 'done'
		| 'error';
	/** 文本增量（thinking / answer） */
	delta?: string;
	title?: string;
	questionType?: string;
	/** 上游显示名，例如 “[AI] DeepSeek” */
	provider?: string;
	/** 第几轮搜索，从 1 开始 */
	round?: number;
	query?: string;
	sources?: number;
	/** done 时的完整回答文本 */
	text?: string;
	message?: string;
	diagnostics?: SearchDiagnostics;
}

export type AnswererStreamProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

export interface AnswererStreamResult {
	response: any;
	text: string;
	reasoning: string;
}

interface StreamState {
	text: string;
	reasoning: string;
	queries: string[];
	sources: number;
	rounds: number;
	stopReason?: string;
	completedResponse?: any;
	anthropicBlocks: any[];
	toolInputs: Record<number, string>;
	groundingMetadata?: any;
	answerStarted: boolean;
	thinkingStarted: boolean;
	error?: string;
}

function createState(): StreamState {
	return {
		text: '',
		reasoning: '',
		queries: [],
		sources: 0,
		rounds: 0,
		anthropicBlocks: [],
		toolInputs: {},
		answerStarted: false,
		thinkingStarted: false
	};
}

/** 极简 SSE 解析器：按空行切分事件，忽略注释与非 JSON 数据 */
export class SSEParser {
	private buffer = '';
	private dataLines: string[] = [];
	private eventName: string | undefined;

	// eslint-disable-next-line no-useless-constructor
	constructor(private readonly onEvent: (event: string | undefined, data: any) => void) {}

	push(chunk: string) {
		this.buffer += chunk;
		let index = this.buffer.indexOf('\n');
		while (index >= 0) {
			let line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			if (line.endsWith('\r')) line = line.slice(0, -1);
			this.consumeLine(line);
			index = this.buffer.indexOf('\n');
		}
	}

	end() {
		if (this.buffer) {
			this.consumeLine(this.buffer);
			this.buffer = '';
		}
		this.dispatch();
	}

	private consumeLine(line: string) {
		if (line === '') {
			this.dispatch();
			return;
		}
		if (line.startsWith(':')) return;
		const colon = line.indexOf(':');
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? '' : line.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'event') {
			this.eventName = value;
		} else if (field === 'data') {
			this.dataLines.push(value);
		}
	}

	private dispatch() {
		const name = this.eventName;
		const raw = this.dataLines.join('\n');
		this.eventName = undefined;
		this.dataLines = [];
		if (!raw || raw === '[DONE]') return;
		let data: any;
		try {
			data = JSON.parse(raw);
		} catch {
			return;
		}
		this.onEvent(name, data);
	}
}

export function detectAnswererStreamProtocol(url: string): AnswererStreamProtocol | null {
	if (/\/v1\/messages(?:\?|$)/i.test(url)) return 'anthropic';
	if (/:streamGenerateContent|:generateContent/i.test(url)) return 'gemini';
	if (/\/responses(?:\?|$)/i.test(url)) return 'responses';
	if (/\/chat\/completions(?:\?|$)/i.test(url)) return 'chat';
	return null;
}

function toGeminiStreamUrl(url: string) {
	if (/:streamGenerateContent/i.test(url)) return url;
	const streamed = url.replace(':generateContent', ':streamGenerateContent');
	return streamed.includes('?') ? `${streamed}&alt=sse` : `${streamed}?alt=sse`;
}

function createProtocolHandler(
	protocol: AnswererStreamProtocol,
	state: StreamState,
	emit: (event: AnswererStreamEvent) => void
) {
	const beginAnswer = () => {
		if (state.answerStarted) return;
		state.answerStarted = true;
		if (state.thinkingStarted) emit({ type: 'thinking_done' });
	};

	const appendThinking = (text: string) => {
		if (!text) return;
		if (!state.thinkingStarted) {
			state.thinkingStarted = true;
		}
		state.reasoning += text;
		emit({ type: 'thinking', delta: text });
	};

	const appendAnswer = (text: string) => {
		if (!text) return;
		beginAnswer();
		state.text += text;
		emit({ type: 'answer', delta: text });
	};

	const startSearch = () => {
		state.rounds += 1;
		emit({ type: 'search_start', round: state.rounds });
	};

	const finishSearch = (query: string | undefined, sources: number) => {
		if (query && !state.queries.includes(query)) state.queries.push(query);
		if (query) emit({ type: 'search_query', round: state.rounds, query });
		state.sources += sources;
		emit({ type: 'search_done', round: state.rounds, sources });
	};

	return (eventName: string | undefined, data: any) => {
		if (!data || typeof data !== 'object') return;
		if (protocol === 'chat') {
			const choice = data.choices && data.choices[0];
			const delta = (choice && choice.delta) || {};
			const reasoning = delta.reasoning_content || delta.reasoning;
			if (typeof reasoning === 'string') appendThinking(reasoning);
			if (typeof delta.content === 'string') appendAnswer(delta.content);
			if (choice && choice.finish_reason) state.stopReason = choice.finish_reason;
			if (data.error) state.error = data.error.message || JSON.stringify(data.error);
			return;
		}

		if (protocol === 'responses') {
			switch (data.type) {
				case 'response.reasoning_summary_text.delta':
				case 'response.reasoning_text.delta':
					appendThinking(data.delta || '');
					break;
				case 'response.output_text.delta':
					appendAnswer(data.delta || '');
					break;
				case 'response.output_item.added':
					if (data.item && data.item.type === 'web_search_call') {
						startSearch();
					}
					break;
				case 'response.output_item.done':
					if (data.item && data.item.type === 'web_search_call') {
						const action = data.item.action || {};
						const query =
							typeof action.query === 'string'
								? action.query
								: Array.isArray(action.queries)
								? action.queries[0]
								: undefined;
						const sources = Array.isArray(action.sources)
							? action.sources.length
							: Array.isArray(action.results)
							? action.results.length
							: 0;
						finishSearch(query, sources);
					}
					break;
				case 'response.completed':
					if (data.response) state.completedResponse = data.response;
					break;
				case 'response.failed':
					state.error = (data.response && data.response.error && data.response.error.message) || '模型请求失败';
					break;
				case 'error':
					state.error = (data.error && data.error.message) || data.message || '流式请求失败';
					break;
			}
			return;
		}

		if (protocol === 'anthropic') {
			switch (data.type) {
				case 'message_start':
					if (data.message && data.message.stop_reason) state.stopReason = data.message.stop_reason;
					break;
				case 'content_block_start': {
					const block = { ...(data.content_block || {}) };
					state.anthropicBlocks[data.index] = block;
					if (block.type === 'thinking' && block.thinking) appendThinking(block.thinking);
					if (block.type === 'text' && block.text) {
						state.anthropicBlocks[data.index] = { ...block, text: '' };
						appendAnswer(block.text);
					}
					if (block.type === 'server_tool_use' && block.name === 'web_search') {
						state.toolInputs[data.index] = '';
						startSearch();
					}
					if (block.type === 'web_search_tool_result') {
						const count = Array.isArray(block.content) ? block.content.length : 0;
						state.sources += count;
						emit({ type: 'search_done', round: state.rounds, sources: count });
					}
					break;
				}
				case 'content_block_delta': {
					const delta = data.delta || {};
					const block = state.anthropicBlocks[data.index];
					if (delta.type === 'text_delta') {
						if (block) block.text = (block.text || '') + (delta.text || '');
						appendAnswer(delta.text || '');
					} else if (delta.type === 'thinking_delta') {
						if (block) block.thinking = (block.thinking || '') + (delta.thinking || '');
						appendThinking(delta.thinking || '');
					} else if (delta.type === 'input_json_delta') {
						state.toolInputs[data.index] = (state.toolInputs[data.index] || '') + (delta.partial_json || '');
					}
					break;
				}
				case 'content_block_stop': {
					const block = state.anthropicBlocks[data.index];
					if (block && block.type === 'server_tool_use' && block.name === 'web_search') {
						const input = state.toolInputs[data.index];
						let query: string | undefined;
						if (input) {
							try {
								const parsed = JSON.parse(input);
								query = typeof parsed.query === 'string' ? parsed.query : undefined;
							} catch {
								query = undefined;
							}
						}
						finishSearch(query, 0);
					}
					break;
				}
				case 'message_delta':
					if (data.delta && data.delta.stop_reason) state.stopReason = data.delta.stop_reason;
					break;
				case 'error':
					state.error = (data.error && data.error.message) || '流式请求失败';
					break;
			}
			return;
		}

		if (protocol === 'gemini') {
			const candidate = data.candidates && data.candidates[0];
			if (candidate && candidate.content && Array.isArray(candidate.content.parts)) {
				for (const part of candidate.content.parts) {
					if (part && part.thought && typeof part.text === 'string') {
						appendThinking(part.text);
					} else if (part && typeof part.text === 'string') {
						appendAnswer(part.text);
					}
				}
			}
			if (candidate && candidate.groundingMetadata) {
				state.groundingMetadata = candidate.groundingMetadata;
			}
		}
	};
}

function finalize(protocol: AnswererStreamProtocol, state: StreamState): AnswererStreamResult {
	if (state.error) {
		throw new Error(state.error);
	}

	// Gemini 的搜索信息只在最后一个 chunk 的 groundingMetadata 里，
	// 这里补一条搜索事件，避免执行了搜索但界面完全看不到。
	if (protocol === 'gemini' && state.groundingMetadata) {
		const queries: string[] = Array.isArray(state.groundingMetadata.webSearchQueries)
			? state.groundingMetadata.webSearchQueries
			: [];
		const chunks: any[] = Array.isArray(state.groundingMetadata.groundingChunks)
			? state.groundingMetadata.groundingChunks
			: [];
		if (queries.length) {
			state.queries = queries;
			state.rounds = Math.max(state.rounds, 1);
			state.sources = Math.max(state.sources, chunks.length);
		}
	}

	if (protocol === 'chat') {
		return {
			response: {
				choices: [
					{
						message: { content: state.text, reasoning_content: state.reasoning },
						finish_reason: state.stopReason
					}
				]
			},
			text: state.text,
			reasoning: state.reasoning
		};
	}

	if (protocol === 'responses') {
		const response =
			state.completedResponse ||
			({
				output_text: state.text,
				output: state.text ? [{ type: 'message', content: [{ type: 'output_text', text: state.text }] }] : []
			} as any);
		return { response, text: state.text, reasoning: state.reasoning };
	}

	if (protocol === 'anthropic') {
		const blocks = state.anthropicBlocks.filter(Boolean);
		if (!blocks.some((block) => block.type === 'text')) {
			blocks.push({ type: 'text', text: state.text });
		}
		return {
			response: { content: blocks, stop_reason: state.stopReason || 'end_turn' },
			text: state.text,
			reasoning: state.reasoning
		};
	}

	return {
		response: {
			candidates: [
				{
					content: { parts: state.text ? [{ text: state.text }] : [] },
					groundingMetadata: state.groundingMetadata
				}
			]
		},
		text: state.text,
		reasoning: state.reasoning
	};
}

export interface StreamAnswererOptions {
	url: string;
	headers: Record<string, string>;
	data: any;
	timeoutMs?: number;
	onEvent?: (event: AnswererStreamEvent) => void;
}

async function streamViaFetch(
	protocol: AnswererStreamProtocol,
	options: StreamAnswererOptions
): Promise<AnswererStreamResult> {
	const state = createState();
	const emit = options.onEvent || (() => {});
	const handler = createProtocolHandler(protocol, state, emit);
	const parser = new SSEParser((name, data) => handler(name, data));
	const body = JSON.stringify({ ...(options.data || {}), stream: true });
	const url = protocol === 'gemini' ? toGeminiStreamUrl(options.url) : options.url;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60000);
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: options.headers,
			body,
			signal: controller.signal
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(text || `流式请求失败：HTTP ${response.status}`);
		}
		if (!response.body) {
			throw new Error('当前浏览器不支持读取流式响应');
		}
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			parser.push(decoder.decode(value, { stream: true }));
		}
		parser.end();
	} finally {
		clearTimeout(timer);
	}
	return finalize(protocol, state);
}

async function streamViaGM(
	protocol: AnswererStreamProtocol,
	options: StreamAnswererOptions
): Promise<AnswererStreamResult> {
	if (typeof GM_xmlhttpRequest !== 'function') {
		throw new Error('当前环境不支持 GM_xmlhttpRequest');
	}
	const state = createState();
	const emit = options.onEvent || (() => {});
	const handler = createProtocolHandler(protocol, state, emit);
	const parser = new SSEParser((name, data) => handler(name, data));
	const body = JSON.stringify({ ...(options.data || {}), stream: true });
	const url = protocol === 'gemini' ? toGeminiStreamUrl(options.url) : options.url;

	return new Promise<AnswererStreamResult>((resolve, reject) => {
		let consumed = 0;
		const feed = (text: string) => {
			if (!text) return;
			parser.push(text);
		};
		// eslint-disable-next-line no-undef
		GM_xmlhttpRequest({
			method: 'POST',
			url,
			headers: options.headers,
			data: body,
			timeout: options.timeoutMs ?? 60000,
			onprogress(response) {
				const text = typeof response.responseText === 'string' ? response.responseText : '';
				if (!text) return;
				// 大多数管理器在 onprogress 给出累计文本；少数给本次增量。
				if (text.length >= consumed) {
					feed(text.slice(consumed));
					consumed = text.length;
				} else {
					feed(text);
					consumed = text.length;
				}
			},
			onload(response) {
				try {
					const text = typeof response.responseText === 'string' ? response.responseText : '';
					if (text.length > consumed) feed(text.slice(consumed));
					parser.end();
					resolve(finalize(protocol, state));
				} catch (error) {
					reject(error);
				}
			},
			onerror(response) {
				reject(new Error(response.error || '流式请求网络错误'));
			},
			ontimeout() {
				reject(new Error('流式请求超时'));
			}
		});
	});
}

/**
 * 以流式方式请求模型，同时把增量归一化成 {@link AnswererStreamEvent}。
 *
 * 先尝试 fetch；官方域名若被 CORS 拦截，再回退到 GM_xmlhttpRequest 的
 * onprogress 累计文本。两条路都失败时抛错，由调用方回退到普通请求。
 */
export async function streamAnswererResponse(options: StreamAnswererOptions): Promise<AnswererStreamResult> {
	const protocol = detectAnswererStreamProtocol(options.url);
	if (!protocol) {
		throw new Error('当前接口不支持流式解析');
	}
	try {
		return await streamViaFetch(protocol, options);
	} catch (fetchError) {
		if (typeof GM_xmlhttpRequest === 'function') {
			try {
				return await streamViaGM(protocol, options);
			} catch {
				// 继续抛出 fetch 的原始错误，便于上层判断是否为推理参数问题
			}
		}
		throw fetchError;
	}
}
