/**
 * 题库配置中心数据层测试。
 * 用法：pnpm exec tsx tests/answerer-config.test.ts
 */
import assert from 'node:assert/strict';
import {
	ANSWERER_PROVIDER_PRESETS,
	buildAnswererWrappers,
	buildProviderEndpoint,
	compileProvider,
	createEmptyAnswererConfig,
	createProviderFromPreset,
	isAIWrapper,
	migrateLegacyProviders,
	normalizeBaseUrl,
	readAnswererConfig,
	readProviderKey,
	saveAnswererConfig,
	saveProviderKey,
	supportsNativeSearch,
	validateProvider
} from '../packages/scripts/src/utils/answerer-config';
import type { AnswererProvider } from '../packages/scripts/src/utils/answerer-config';
import type { AnswererWrapper } from '../packages/core/src/core/answer-wrapper/interface';

// Node 下没有 localStorage，用最小实现替代
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => void store.set(key, value),
	removeItem: (key: string) => void store.delete(key),
	clear: () => store.clear(),
	key: () => null,
	get length() {
		return store.size;
	}
} as Storage;

function provider(overrides: Partial<AnswererProvider> = {}): AnswererProvider {
	return {
		id: 'p-test',
		name: '测试上游',
		protocol: 'openai-responses',
		baseUrl: 'https://api.openai.com/v1',
		model: 'gpt-4.1-mini',
		models: [],
		...overrides
	};
}

function runHandler(wrapper: AnswererWrapper, response: unknown) {
	// eslint-disable-next-line no-new-func
	const handler = Function(wrapper.handler)();
	return handler(response);
}

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed += 1;
	console.log('  ✓ ' + name);
}

console.log('answerer-config');

test('endpoint 拼接不重复 /v1', () => {
	assert.equal(
		buildProviderEndpoint(provider({ protocol: 'openai-chat' })),
		'https://api.openai.com/v1/chat/completions'
	);
	assert.equal(
		buildProviderEndpoint(provider({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1/' })),
		'https://api.anthropic.com/v1/messages'
	);
	assert.equal(
		buildProviderEndpoint(
			provider({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' })
		),
		'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
	);
	assert.equal(normalizeBaseUrl('api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
});

test('compileProvider 生成 chat 请求并解析普通文本', () => {
	const wrapper = compileProvider(provider({ protocol: 'openai-chat' }));
	assert.equal(wrapper.url, 'https://api.openai.com/v1/chat/completions');
	assert.equal(wrapper.headers.Authorization, 'Bearer ${openaiApiKey}');
	assert.equal((wrapper.data as Record<string, unknown>).model, 'gpt-4.1-mini');
	assert.equal(isAIWrapper(wrapper), true);
	assert.deepEqual(runHandler(wrapper, { choices: [{ message: { content: ' B ' } }] }), ['', 'B']);
	assert.throws(() => runHandler(wrapper, { choices: [{ message: {} }] }), /未返回答案/);
});

test('compileProvider 解析 Responses 与 Anthropic 与 Gemini', () => {
	const responses = compileProvider(provider());
	assert.deepEqual(runHandler(responses, { output_text: 'A' }), ['', 'A']);
	assert.deepEqual(
		runHandler(responses, { output: [{ type: 'message', content: [{ type: 'output_text', text: 'C' }] }] }),
		['', 'C']
	);

	const anthropic = compileProvider(provider({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' }));
	assert.equal(anthropic.headers['x-api-key'], '${anthropicApiKey}');
	assert.equal(anthropic.headers['anthropic-version'], '2023-06-01');
	assert.deepEqual(runHandler(anthropic, { content: [{ type: 'text', text: '答案 B' }] }), ['', '答案 B']);

	const gemini = compileProvider(
		provider({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' })
	);
	assert.deepEqual(runHandler(gemini, { candidates: [{ content: { parts: [{ text: 'D' }] } }] }), ['', 'D']);
});

test('OpenCode 使用 GM_xmlhttpRequest 与直连密钥', () => {
	const preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'opencode')!;
	const opencode = compileProvider(createProviderFromPreset(preset));
	assert.equal(opencode.type, 'GM_xmlhttpRequest');
	assert.equal(opencode.headers.Authorization, 'Bearer ${opencodeGoApiKey}');
	assert.equal(opencode.headers['x-opencode-client'], 'ocs');
	assert.equal(opencode.url, 'https://opencode.ai/zen/go/v1/chat/completions');
});

test('OpenAI Responses 与 Gemini 的请求体按 env 组装并携带图片', () => {
	const env = {
		type: 'single',
		title: '这图是什么？',
		options: 'A.猫\nB.狗',
		images: ['data:image/png;base64,AAA']
	};
	const responses = compileProvider(provider());
	const input = Function((responses.data as any).input.handler)()(env);
	assert.equal(input[0].content[0].type, 'input_text');
	assert.match(input[0].content[0].text, /这图是什么/);
	assert.deepEqual(input[0].content[1], { type: 'input_image', image_url: 'data:image/png;base64,AAA' });

	const gemini = compileProvider(
		provider({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' })
	);
	const contents = Function((gemini.data as any).contents.handler)()(env);
	assert.deepEqual(contents[0].parts[1], { inlineData: { mimeType: 'image/png', data: 'AAA' } });
});

test('官方端点走 GM_xmlhttpRequest，自定义中转走 fetch', () => {
	const anthropic = compileProvider(provider({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' }));
	assert.equal(anthropic.type, 'GM_xmlhttpRequest');
	const relay = compileProvider(provider({ protocol: 'openai-chat', baseUrl: 'https://relay.example.com/v1' }));
	assert.equal(relay.type, 'fetch');
});

test('supportsNativeSearch 只认官方端点', () => {
	assert.equal(supportsNativeSearch(provider()), true);
	assert.equal(supportsNativeSearch(provider({ baseUrl: 'https://api.deepseek.com/v1' })), true);
	assert.equal(supportsNativeSearch(provider({ baseUrl: 'https://openrouter.ai/api/v1' })), true);
	assert.equal(
		supportsNativeSearch(provider({ protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1' })),
		true
	);
	assert.equal(
		supportsNativeSearch(provider({ protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1' })),
		false
	);
	assert.equal(
		supportsNativeSearch(provider({ protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' })),
		true
	);
	assert.equal(
		supportsNativeSearch(provider({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' })),
		true
	);
	assert.equal(
		supportsNativeSearch(provider({ protocol: 'openai-chat', baseUrl: 'https://opencode.ai/zen/go/v1' })),
		false
	);
	assert.equal(supportsNativeSearch(provider({ baseUrl: 'https://proxy.example.com/v1' })), false);
});

test('单上游编译：AI 第一、手动保留、重复编译不堆叠', () => {
	const manual: AnswererWrapper = {
		name: '手动题库',
		url: 'https://example.com/api',
		method: 'post',
		type: 'fetch',
		headers: {},
		handler: 'return (res) => [res.q, res.a]'
	} as AnswererWrapper;
	const config = {
		version: 1 as const,
		activeProviderId: 'p-test',
		providers: [provider()]
	};
	saveProviderKey('p-test', 'sk-test');
	const first = buildAnswererWrappers(config, [manual]);
	assert.equal(first.length, 2);
	assert.equal(first[0].name, '[AI] 测试上游');
	assert.equal(first[1].name, '手动题库');
	const second = buildAnswererWrappers({ ...config, providers: [provider()] }, first);
	assert.equal(second.length, 2);
	assert.equal(second.filter(isAIWrapper).length, 1);
});

test('配置读写与失效 active 回退', () => {
	saveAnswererConfig({ version: 1, activeProviderId: 'missing', providers: [provider()] });
	const loaded = readAnswererConfig();
	assert.equal(loaded.activeProviderId, 'p-test');
	assert.equal(loaded.providers.length, 1);

	saveAnswererConfig(createEmptyAnswererConfig());
	assert.deepEqual(readAnswererConfig(), createEmptyAnswererConfig());
});

test('校验与密钥存取', () => {
	assert.equal(validateProvider(provider()), null);
	assert.match(validateProvider(provider({ name: ' ' })) || '', /名称/);
	assert.match(validateProvider(provider({ model: '' })) || '', /模型/);
	saveProviderKey('p-test', ' sk-1 ');
	assert.equal(readProviderKey('p-test'), 'sk-1');
	saveProviderKey('p-test', '');
	assert.equal(readProviderKey('p-test'), '');
});

test('旧 wrapper 迁移识别官方端点', () => {
	const legacy = [
		{
			name: 'deepseek',
			url: 'https://api.deepseek.com/v1/responses',
			data: { model: 'deepseek-chat' },
			method: 'post',
			type: 'fetch',
			headers: {},
			handler: ''
		}
	] as AnswererWrapper[];
	const migrated = migrateLegacyProviders(legacy, { deepseek: 'dk' });
	assert.equal(migrated.providers.length, 1);
	assert.equal(migrated.providers[0].protocol, 'openai-responses');
	assert.equal(migrated.activeProviderId, migrated.providers[0].id);
	assert.equal(readProviderKey(migrated.providers[0].id), 'dk');
});

test('推理强度按协议注入，未知端点与旧模型安全降级', () => {
	const chat = compileProvider(provider({ protocol: 'openai-chat', model: 'gpt-4.1', reasoning: { effort: 'high' } }));
	assert.equal((chat.data as Record<string, unknown>).reasoning_effort, 'high');
	const responses = compileProvider(provider({ reasoning: { effort: 'low' } }));
	assert.deepEqual((responses.data as Record<string, unknown>).reasoning, { effort: 'low' });

	const anthropic = compileProvider(
		provider({
			protocol: 'anthropic-messages',
			baseUrl: 'https://api.anthropic.com',
			model: 'claude-sonnet-4-6',
			reasoning: { effort: 'xhigh' }
		})
	);
	assert.deepEqual((anthropic.data as Record<string, unknown>).output_config, { effort: 'xhigh' });

	const legacyAnthropic = compileProvider(
		provider({
			protocol: 'anthropic-messages',
			baseUrl: 'https://api.anthropic.com',
			model: 'claude-sonnet-4-5',
			reasoning: { effort: 'high' }
		})
	);
	const legacyData = legacyAnthropic.data as Record<string, any>;
	assert.equal(legacyData.thinking.budget_tokens, 8192);
	assert.ok(legacyData.max_tokens >= 8192 + 2048);

	const gemini3 = compileProvider(
		provider({
			protocol: 'gemini',
			baseUrl: 'https://generativelanguage.googleapis.com',
			model: 'gemini-3-pro-preview',
			reasoning: { effort: 'HIGH' }
		})
	);
	const gemini3Data = gemini3.data as Record<string, any>;
	assert.deepEqual(gemini3Data.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

	const gemini25 = compileProvider(
		provider({
			protocol: 'gemini',
			baseUrl: 'https://generativelanguage.googleapis.com',
			model: 'gemini-2.5-flash',
			reasoning: { budgetTokens: 4096 }
		})
	);
	const gemini25Data = gemini25.data as Record<string, any>;
	assert.deepEqual(gemini25Data.generationConfig.thinkingConfig, { thinkingBudget: 4096 });

	const custom = compileProvider(provider({ baseUrl: 'https://proxy.example.com/v1', reasoning: { effort: 'high' } }));
	const customData = custom.data as Record<string, unknown>;
	assert.equal(customData.reasoning, undefined);
	assert.equal(customData.reasoning_effort, undefined);
});

test('提示词只在没把握时鼓励搜索，确定时直接作答', () => {
	const wrapper = compileProvider(provider({ protocol: 'openai-chat' }));
	const prompt = (wrapper.data as Record<string, any>).messages[0].content as string;
	assert.match(prompt, /没有把握/);
	assert.match(prompt, /确定答案时直接作答/);
});

test('推理强度随配置读写保留', () => {
	saveAnswererConfig({
		version: 1,
		activeProviderId: 'p1',
		providers: [provider({ id: 'p1', reasoning: { effort: 'high' } })]
	});
	assert.deepEqual(readAnswererConfig().providers[0].reasoning, { effort: 'high' });

	saveAnswererConfig({
		version: 1,
		activeProviderId: 'p2',
		providers: [provider({ id: 'p2', reasoning: { budgetTokens: 4096 } })]
	});
	assert.deepEqual(readAnswererConfig().providers[0].reasoning, { budgetTokens: 4096 });
});

console.log('\n' + passed + ' passed');
