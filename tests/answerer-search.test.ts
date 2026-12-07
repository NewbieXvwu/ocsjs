/**
 * 内置搜索注入与响应解析测试。
 * 用法：pnpm exec tsx --import ./tests/setup-browser-env.ts tests/answerer-search.test.ts
 */
import assert from 'node:assert/strict';
import {
	applyBuiltinSearch,
	detectSearchToolProtocol,
	isOfficialAnthropicEndpoint,
	isOpenRouterChatEndpoint,
	isOpenRouterResponsesEndpoint,
	readNativeSearchDiagnostics
} from '../packages/core/src/core/answer-wrapper/answerer-search';
import { readAnswererResponseText } from '../packages/core/src/core/answer-wrapper/answer.wrapper.handler';

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log('  ✓ ' + name);
}

console.log('answerer-search');

test('Anthropic 注入 web_search_20250305（5 次上限）', () => {
	const endpoint = 'https://api.anthropic.com/v1/messages';
	assert.equal(isOfficialAnthropicEndpoint(endpoint), true);
	const body = { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: '题目' }] };
	const result: any = applyBuiltinSearch(endpoint, body);
	const tool = result.tools.find((item: any) => item.type === 'web_search_20250305');
	assert.ok(tool);
	assert.equal(tool.name, 'web_search');
	assert.equal(tool.max_uses, 5);
	assert.match(String(result.system), /搜索策略/);

	const again: any = applyBuiltinSearch(endpoint, result);
	assert.equal(again.tools.filter((item: any) => item.type === 'web_search_20250305').length, 1);
});

test('OpenRouter Responses 注入 server tool', () => {
	const endpoint = 'https://openrouter.ai/api/v1/responses';
	assert.equal(isOpenRouterResponsesEndpoint(endpoint), true);
	const result: any = applyBuiltinSearch(endpoint, { model: 'openai/gpt-4.1', input: [] });
	const tool = result.tools.find((item: any) => item.type === 'openrouter:web_search');
	assert.ok(tool);
	assert.equal(tool.parameters.engine, 'native');
	assert.match(String(result.instructions), /搜索策略/);
});

test('OpenRouter Chat 注入 web plugin', () => {
	const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
	assert.equal(isOpenRouterChatEndpoint(endpoint), true);
	const result: any = applyBuiltinSearch(endpoint, { model: 'x', messages: [] });
	assert.deepEqual(result.plugins, [{ id: 'web', engine: 'native' }]);
	const again: any = applyBuiltinSearch(endpoint, result);
	assert.equal(again.plugins.length, 1);
});

test('官方 OpenAI / Gemini 行为保持不变', () => {
	const openai: any = applyBuiltinSearch('https://api.openai.com/v1/responses', { input: [] });
	assert.ok(openai.tools.some((item: any) => item.type === 'web_search'));
	const gemini: any = applyBuiltinSearch(
		'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
		{
			contents: []
		}
	);
	assert.ok(gemini.tools.some((item: any) => item.google_search));
});

test('Anthropic 不参与函数工具协议', () => {
	assert.equal(detectSearchToolProtocol('https://api.anthropic.com/v1/messages'), null);
});

test('readAnswererResponseText 解析 Anthropic content[]', () => {
	const text = readAnswererResponseText('https://api.anthropic.com/v1/messages', {
		content: [
			{ type: 'text', text: '第一段' },
			{ type: 'server_tool_use', name: 'web_search' },
			{ type: 'text', text: '答案 B' }
		]
	});
	assert.equal(text, '第一段\n答案 B');
});

test('readNativeSearchDiagnostics 识别各厂商的搜索轮次与来源', () => {
	const openai = readNativeSearchDiagnostics('https://api.openai.com/v1/responses', {
		output: [
			{ type: 'web_search_call', action: { query: '上海天气' } },
			{
				type: 'message',
				content: [
					{
						type: 'output_text',
						text: '晴',
						annotations: [{ type: 'url_citation', url: 'https://example.com/a' }]
					}
				]
			}
		]
	});
	assert.deepEqual(openai.queries, ['上海天气']);
	assert.equal(openai.sources, 1);

	const anthropic = readNativeSearchDiagnostics('https://api.anthropic.com/v1/messages', {
		content: [
			{ type: 'server_tool_use', name: 'web_search', input: { query: '实验室安全规程' } },
			{ type: 'web_search_tool_result', tool_use_id: 't1', content: [{ url: 'a' }, { url: 'b' }] },
			{ type: 'text', text: '答案 A' }
		]
	});
	assert.deepEqual(anthropic.queries, ['实验室安全规程']);
	assert.equal(anthropic.sources, 2);

	const gemini = readNativeSearchDiagnostics(
		'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
		{
			candidates: [
				{
					groundingMetadata: {
						webSearchQueries: ['量子计算'],
						groundingChunks: [{ web: { uri: 'https://example.com/1' } }, { web: { uri: 'https://example.com/2' } }]
					}
				}
			]
		}
	);
	assert.deepEqual(gemini.queries, ['量子计算']);
	assert.equal(gemini.sources, 2);

	const openrouterChat = readNativeSearchDiagnostics('https://openrouter.ai/api/v1/chat/completions', {
		choices: [
			{
				message: {
					annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com' } }]
				}
			}
		]
	});
	assert.deepEqual(openrouterChat.queries, []);
	assert.equal(openrouterChat.sources, 1);
});

console.log('\n' + passed + ' passed');
