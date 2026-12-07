import assert from 'node:assert';
import {
	SSEParser,
	detectAnswererStreamProtocol,
	streamAnswererResponse
} from '../packages/core/src/core/answer-wrapper/answerer-stream';

function sseResponse(chunks: string[]) {
	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		}
	});
	return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function main() {
	console.log('answerer-stream');

	// 跨 chunk 的 SSE 事件应完整拼回
	const events: Array<[string | undefined, any]> = [];
	const parser = new SSEParser((name, data) => events.push([name, data]));
	parser.push('event: delta\ndata: {"a":');
	parser.push('1}\n\n');
	assert.equal(events.length, 1);
	assert.equal(events[0][0], 'delta');
	assert.deepEqual(events[0][1], { a: 1 });
	console.log('  ✓ SSEParser 处理跨 chunk 事件');

	assert.equal(detectAnswererStreamProtocol('https://api.openai.com/v1/responses'), 'responses');
	assert.equal(detectAnswererStreamProtocol('https://api.openai.com/v1/chat/completions'), 'chat');
	assert.equal(detectAnswererStreamProtocol('https://api.anthropic.com/v1/messages'), 'anthropic');
	assert.equal(
		detectAnswererStreamProtocol(
			'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
		),
		'gemini'
	);
	console.log('  ✓ 识别四种流式协议');

	const originalFetch = globalThis.fetch;

	// OpenAI Chat：reasoning_content 先出思考，content 再出答案
	const chatEvents: string[] = [];
	globalThis.fetch = async () =>
		sseResponse([
			'data: {"choices":[{"delta":{"reasoning_content":"先想一想"}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"答案是 B"}}]}\n\n',
			'data: [DONE]\n\n'
		]);
	const chat = await streamAnswererResponse({
		url: 'https://api.openai.com/v1/chat/completions',
		headers: {},
		data: { model: 'test' },
		onEvent: (event) => {
			if (event.type === 'thinking' || event.type === 'answer') chatEvents.push(event.type);
		}
	});
	assert.equal(chat.response.choices[0].message.content, '答案是 B');
	assert.equal(chat.response.choices[0].message.reasoning_content, '先想一想');
	assert.deepEqual(chatEvents, ['thinking', 'answer']);
	console.log('  ✓ Chat Completions 流式解析思考与回答');

	// Anthropic：服务端搜索 + 文本
	const anthropicEvents: string[] = [];
	globalThis.fetch = async () =>
		sseResponse([
			'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"web_search"}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"上海天气\\"}"}}\n\n',
			'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
			'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","content":[{"url":"https://a.example"},{"url":"https://b.example"}]}}\n\n',
			'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"晴天"}}\n\n',
			'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
		]);
	const anthropic = await streamAnswererResponse({
		url: 'https://api.anthropic.com/v1/messages',
		headers: {},
		data: { model: 'claude' },
		onEvent: (event) => {
			if (event.type.startsWith('search') || event.type === 'answer') {
				anthropicEvents.push(event.type + (event.query ? ':' + event.query : ''));
			}
		}
	});
	assert.equal(anthropic.text, '晴天');
	assert.ok(anthropicEvents.includes('search_start'));
	assert.ok(anthropicEvents.includes('search_query:上海天气'));
	assert.equal(anthropic.response.stop_reason, 'end_turn');
	console.log('  ✓ Anthropic 流式解析服务端搜索与文本');

	// Gemini：thinking part 与回答分开
	globalThis.fetch = async () =>
		sseResponse([
			'data: {"candidates":[{"content":{"parts":[{"text":"思考中","thought":true}]}}]}\n\n',
			'data: {"candidates":[{"content":{"parts":[{"text":"最终答案"}]}}]}\n\n'
		]);
	const gemini = await streamAnswererResponse({
		url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
		headers: {},
		data: { contents: [] }
	});
	assert.equal(gemini.text, '最终答案');
	assert.equal(gemini.reasoning, '思考中');
	console.log('  ✓ Gemini 流式区分思考与回答');

	globalThis.fetch = originalFetch;
	console.log('4 passed');
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
