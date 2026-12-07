import type { AnswererWrapper } from '@ocsjs/core';

/**
 * 题库配置中心的数据层。
 *
 * 设计约定：
 * - 用户只需要维护「上游提供商」列表，同一时间只有一个 provider 生效（activeProviderId）。
 * - 生效的 provider 在运行时被编译成一个普通的 AnswererWrapper，写入 cfg.answererWrappers，
 *   因此 core 的答题链路不需要认识 provider 概念。
 * - 手动 JSON 题库与 AI 上游可以并存：编译时 AI wrapper 排在前面，其余手动项原样保留。
 * - 密钥按 provider 单独存放（localStorage），不会写进可导出的题库配置。
 */

export type AnswererProviderProtocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'gemini';

export interface AnswererProviderModel {
	id: string;
	name?: string;
}

/** 推理强度：effort 用于新模型，budgetTokens 用于只支持思考预算的旧模型 */
export interface AnswererReasoningSetting {
	effort?: string;
	budgetTokens?: number;
}

export interface AnswererProvider {
	id: string;
	name: string;
	protocol: AnswererProviderProtocol;
	baseUrl: string;
	model: string;
	models: AnswererProviderModel[];
	reasoning?: AnswererReasoningSetting;
}

export interface AnswererConfig {
	version: 1;
	activeProviderId: string | null;
	providers: AnswererProvider[];
}

export const ANSWERER_CONFIG_STORAGE_KEY = 'ocs.answerer.config.v1';
export const ANSWERER_PROVIDER_KEYS_STORAGE_KEY = 'ocs.answerer.providerKeys.v1';

/** AI 生成的 wrapper 用 homepage 打标记，重新编译时据此替换，避免重复堆叠。 */
const AI_WRAPPER_HOMEPAGE_PREFIX = 'ocs://answerer-ai/';

export const ANSWERER_PROTOCOL_LABELS: Record<AnswererProviderProtocol, string> = {
	'openai-chat': 'OpenAI Chat Completions',
	'openai-responses': 'OpenAI Responses',
	'anthropic-messages': 'Anthropic Messages',
	gemini: 'Gemini'
};

export interface AnswererProviderPreset {
	key: string;
	name: string;
	protocol: AnswererProviderProtocol;
	baseUrl: string;
	defaultModel: string;
}

export const ANSWERER_PROVIDER_PRESETS: AnswererProviderPreset[] = [
	{
		key: 'openai',
		name: 'OpenAI',
		protocol: 'openai-responses',
		baseUrl: 'https://api.openai.com/v1',
		defaultModel: 'gpt-4.1-mini'
	},
	{
		key: 'deepseek',
		name: 'DeepSeek',
		protocol: 'openai-responses',
		baseUrl: 'https://api.deepseek.com/v1',
		defaultModel: 'deepseek-chat'
	},
	{
		key: 'openrouter',
		name: 'OpenRouter',
		protocol: 'openai-responses',
		baseUrl: 'https://openrouter.ai/api/v1',
		defaultModel: 'openai/gpt-4.1-mini'
	},
	{
		key: 'anthropic',
		name: 'Anthropic',
		protocol: 'anthropic-messages',
		baseUrl: 'https://api.anthropic.com',
		defaultModel: 'claude-sonnet-4-5'
	},
	{
		key: 'gemini',
		name: 'Gemini',
		protocol: 'gemini',
		baseUrl: 'https://generativelanguage.googleapis.com',
		defaultModel: 'gemini-2.5-flash'
	},
	{
		key: 'opencode',
		name: 'OpenCode Go',
		protocol: 'openai-chat',
		baseUrl: 'https://opencode.ai/zen/go/v1',
		defaultModel: 'deepseek-v4.1-flash'
	}
];

export function createEmptyAnswererConfig(): AnswererConfig {
	return { version: 1, activeProviderId: null, providers: [] };
}

export function createProviderId(): string {
	return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function createProviderFromPreset(preset: AnswererProviderPreset): AnswererProvider {
	return {
		id: createProviderId(),
		name: preset.name,
		protocol: preset.protocol,
		baseUrl: preset.baseUrl,
		model: preset.defaultModel,
		models: []
	};
}

function readJson<T>(key: string): T | null {
	try {
		if (typeof localStorage === 'undefined') return null;
		const raw = localStorage.getItem(key);
		return raw ? (JSON.parse(raw) as T) : null;
	} catch {
		return null;
	}
}

function writeJson(key: string, value: unknown) {
	try {
		if (typeof localStorage === 'undefined') return;
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// 隐私模式下 localStorage 不可写：配置改动会随页面关闭丢失，但不影响本次运行
	}
}

const PROTOCOLS: AnswererProviderProtocol[] = ['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini'];

function normalizeReasoning(value: unknown): AnswererReasoningSetting | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const raw = value as Record<string, unknown>;
	const effort = typeof raw.effort === 'string' ? raw.effort.trim() : '';
	const budget = Number(raw.budgetTokens);
	if (effort) return { effort };
	if (Number.isFinite(budget) && budget > 0) return { budgetTokens: Math.floor(budget) };
	return undefined;
}

function normalizeProtocol(value: unknown): AnswererProviderProtocol | null {
	return PROTOCOLS.includes(value as AnswererProviderProtocol) ? (value as AnswererProviderProtocol) : null;
}

function normalizeProvider(raw: unknown): AnswererProvider | null {
	if (!raw || typeof raw !== 'object') return null;
	const value = raw as Record<string, unknown>;
	const protocol = normalizeProtocol(value.protocol);
	const baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl.trim() : '';
	const model = typeof value.model === 'string' ? value.model.trim() : '';
	if (!protocol || !baseUrl || !model) return null;
	const models: AnswererProviderModel[] = Array.isArray(value.models)
		? value.models
				.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
				.map((item) => ({
					id: typeof item.id === 'string' ? item.id.trim() : '',
					name: typeof item.name === 'string' ? item.name.trim() : undefined
				}))
				.filter((item) => item.id)
		: [];
	const reasoning = normalizeReasoning(value.reasoning);
	return {
		id: typeof value.id === 'string' && value.id ? value.id : createProviderId(),
		name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : '自定义上游',
		protocol,
		baseUrl,
		model,
		models,
		...(reasoning ? { reasoning } : {})
	};
}

export function readAnswererConfig(): AnswererConfig {
	const raw = readJson<Partial<AnswererConfig>>(ANSWERER_CONFIG_STORAGE_KEY);
	if (!raw || !Array.isArray(raw.providers)) return createEmptyAnswererConfig();
	const providers = raw.providers.map(normalizeProvider).filter((item): item is AnswererProvider => Boolean(item));
	const activeProviderId =
		typeof raw.activeProviderId === 'string' && providers.some((item) => item.id === raw.activeProviderId)
			? raw.activeProviderId
			: providers.length
			? providers[0].id
			: null;
	return { version: 1, activeProviderId, providers };
}

export function saveAnswererConfig(config: AnswererConfig) {
	writeJson(ANSWERER_CONFIG_STORAGE_KEY, config);
}

export function readProviderKeys(): Record<string, string> {
	const raw = readJson<Record<string, unknown>>(ANSWERER_PROVIDER_KEYS_STORAGE_KEY);
	const result: Record<string, string> = {};
	if (!raw) return result;
	Object.keys(raw).forEach((id) => {
		const value = raw[id];
		if (typeof value === 'string' && value) result[id] = value;
	});
	return result;
}

export function readProviderKey(providerId: string): string {
	return readProviderKeys()[providerId] || '';
}

export function saveProviderKey(providerId: string, key: string) {
	const keys = readProviderKeys();
	const value = String(key || '').trim();
	if (value) keys[providerId] = value;
	else delete keys[providerId];
	writeJson(ANSWERER_PROVIDER_KEYS_STORAGE_KEY, keys);
}

/** 删除上游时同步删除它的密钥，避免残留。 */
export function deleteProviderKey(providerId: string) {
	saveProviderKey(providerId, '');
}

export function normalizeBaseUrl(baseUrl: string): string {
	const trimmed = String(baseUrl || '').trim();
	if (!trimmed) return '';
	if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
	return ('https://' + trimmed).replace(/\/+$/, '');
}

/** 拼接协议路径，并去掉 base 与 path 中重复的 /v1、/v1beta 段。 */
export function joinEndpoint(baseUrl: string, path: string): string {
	const base = normalizeBaseUrl(baseUrl);
	if (!base) return '';
	const segments = path.split('/').filter(Boolean);
	let url = base;
	segments.forEach((segment) => {
		if (url.toLowerCase().endsWith('/' + segment.toLowerCase())) return;
		url += '/' + segment;
	});
	return url;
}

const PROTOCOL_PATHS: Record<AnswererProviderProtocol, string> = {
	'openai-chat': 'chat/completions',
	'openai-responses': 'responses',
	'anthropic-messages': 'v1/messages',
	gemini: 'v1beta/models/{model}:generateContent'
};

export function buildProviderEndpoint(provider: AnswererProvider): string {
	const path = PROTOCOL_PATHS[provider.protocol].replace('{model}', encodeURIComponent(provider.model));
	return joinEndpoint(provider.baseUrl, path);
}

const OFFICIAL_PROVIDER_HOSTS = new Set([
	'api.openai.com',
	'api.deepseek.com',
	'api.anthropic.com',
	'openrouter.ai',
	'generativelanguage.googleapis.com',
	'opencode.ai'
]);

function hostOf(provider: AnswererProvider): string {
	try {
		return new URL(normalizeBaseUrl(provider.baseUrl)).hostname.toLowerCase();
	} catch {
		return '';
	}
}

/**
 * 该上游是否支持厂商原生的联网搜索（由厂商服务端执行，返回带引用的结果）。
 * 不支持的端点不应在 UI 里显示「内置搜索」选项。
 */
export function supportsNativeSearch(provider: AnswererProvider): boolean {
	const host = hostOf(provider);
	switch (provider.protocol) {
		case 'openai-responses':
			return host === 'api.openai.com' || host === 'api.deepseek.com' || host === 'openrouter.ai';
		case 'anthropic-messages':
			return host === 'api.anthropic.com';
		case 'gemini':
			return host === 'generativelanguage.googleapis.com';
		case 'openai-chat':
			// OpenRouter 的 Chat Completions 可以通过 web plugin 使用原生搜索
			return host === 'openrouter.ai';
		default:
			return false;
	}
}

const ANSWERER_INSTRUCTION =
	'你是一个答题助手。请直接给出答案：选择题只给选项代号（单选如 B，多选如 A,C），填空题按空给出文本，不要解释。' +
	'如果提供了搜索工具：只有当你对答案没有把握、或题目需要最新信息时才先搜索核实；确定答案时直接作答，不要为了确认而搜索。';

/** 占位符由 core 在发送前替换，不要在这里拼 env。 */
// eslint-disable-next-line no-template-curly-in-string
const PROMPT_TEXT = ANSWERER_INSTRUCTION + '\n题型：${type}\n题目：${title}\n选项：\n${options}';

const HANDLER_OPENAI_CHAT = `return (res) => {
	if (res && res.error) throw new Error(res.error.message || JSON.stringify(res.error));
	const message = res && Array.isArray(res.choices) && res.choices[0] ? res.choices[0].message : null;
	const text = message && typeof message.content === 'string' ? message.content : '';
	if (!text.trim()) throw new Error('模型未返回答案');
	return ['', text.trim()];
}`;

const HANDLER_OPENAI_RESPONSES = `return (res) => {
	if (res && res.error) throw new Error(res.error.message || JSON.stringify(res.error));
	let text = typeof res.output_text === 'string' ? res.output_text : '';
	if (!text && Array.isArray(res.output)) {
		text = res.output
			.filter((item) => item && item.type === 'message')
			.flatMap((item) => (Array.isArray(item.content) ? item.content : []))
			.filter((item) => item && item.type === 'output_text')
			.map((item) => item.text)
			.join('\\n');
	}
	if (!text.trim()) throw new Error('模型未返回答案');
	return ['', text.trim()];
}`;

const HANDLER_ANTHROPIC = `return (res) => {
	if (res && res.error) throw new Error(res.error.message || JSON.stringify(res.error));
	const content = Array.isArray(res.content) ? res.content : [];
	const text = content
		.filter((item) => item && item.type === 'text')
		.map((item) => item.text)
		.join('\\n');
	if (!text.trim()) throw new Error('模型未返回答案');
	return ['', text.trim()];
}`;

const HANDLER_GEMINI = `return (res) => {
	if (res && res.error) throw new Error(res.error.message || JSON.stringify(res.error));
	const candidate = Array.isArray(res.candidates) ? res.candidates[0] : null;
	const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
	const text = parts
		.filter((item) => item && typeof item.text === 'string')
		.map((item) => item.text)
		.join('\\n');
	if (!text.trim()) throw new Error('模型未返回答案');
	return ['', text.trim()];
}`;

/** 多模态输入：core 的 data 字段解析器会以 env 调用，图片随题目一起发送。 */
const INPUT_HANDLER_RESPONSES = `return (env) => {
	const typeMap = { single: '单选题', multiple: '多选题', judgement: '判断题', completion: '填空题' };
	const type = typeMap[env.type] || env.type || '';
	const title = env.suggestion_title || env.title || '';
	const options = env.options || '';
	const text = ${JSON.stringify(
		ANSWERER_INSTRUCTION
	)} + '\\n题型：' + type + '\\n题目：' + title + '\\n选项：\\n' + options;
	const images = Array.isArray(env.images) ? env.images : [];
	const content = [{ type: 'input_text', text: text }];
	images.forEach((url) => content.push({ type: 'input_image', image_url: url }));
	return [{ role: 'user', content: content }];
}`;

const INPUT_HANDLER_GEMINI = `return (env) => {
	const typeMap = { single: '单选题', multiple: '多选题', judgement: '判断题', completion: '填空题' };
	const type = typeMap[env.type] || env.type || '';
	const title = env.suggestion_title || env.title || '';
	const options = env.options || '';
	const text = ${JSON.stringify(
		ANSWERER_INSTRUCTION
	)} + '\\n题型：' + type + '\\n题目：' + title + '\\n选项：\\n' + options;
	const images = Array.isArray(env.images) ? env.images : [];
	const parts = [{ text: text }];
	images.forEach((url) => {
		const comma = url.indexOf(',');
		const mime = comma >= 0 ? url.slice(5, comma).split(';')[0] || 'image/png' : 'image/png';
		parts.push({ inlineData: { mimeType: mime, data: comma >= 0 ? url.slice(comma + 1) : url } });
	});
	return [{ role: 'user', parts: parts }];
}`;

interface CompiledRequest {
	data: Record<string, unknown>;
	headers: Record<string, string>;
	handler: string;
}

/**
 * 各上游使用的密钥占位符。真实密钥只保存在 localStorage 的密钥表里，
 * core 发送前会从 env 里替换，因此题库配置本身不含明文密钥。
 */
function providerKeyPlaceholder(provider: AnswererProvider): string {
	const host = hostOf(provider);
	if (host === 'api.deepseek.com') return 'deepseekApiKey';
	if (host === 'generativelanguage.googleapis.com') return 'geminiApiKey';
	if (host === 'api.anthropic.com') return 'anthropicApiKey';
	if (host === 'openrouter.ai') return 'openrouterApiKey';
	if (host === 'opencode.ai') return 'opencodeGoApiKey';
	return 'openaiApiKey';
}

/** 把 provider 映射到旧版密钥槽，保存时代码会同步写入，供占位符替换使用。 */
export function providerApiKeyKind(
	provider: AnswererProvider
): 'openai' | 'deepseek' | 'gemini' | 'anthropic' | 'openrouter' | 'opencodeGo' {
	const host = hostOf(provider);
	if (host === 'api.deepseek.com') return 'deepseek';
	if (host === 'generativelanguage.googleapis.com') return 'gemini';
	if (host === 'api.anthropic.com') return 'anthropic';
	if (host === 'openrouter.ai') return 'openrouter';
	if (host === 'opencode.ai') return 'opencodeGo';
	return 'openai';
}

/** Anthropic 4.6 / 5 代模型支持 output_config.effort；更早的模型只能用思考预算 */
function supportsAnthropicEffort(model: string) {
	return /(?:sonnet|opus|haiku)[- ]?(?:4[.-]6|5(?:[.-]\d+)?)/i.test(model);
}

function isGemini3Model(model: string) {
	return /gemini-3/i.test(model);
}

const ANTHROPIC_BUDGET_BY_EFFORT: Record<string, number> = {
	low: 1024,
	medium: 4096,
	high: 8192,
	xhigh: 16384,
	max: 32768
};

/** Gemini 2.5 用 thinkingBudget；3 代改用 thinkingLevel 枚举 */
const GEMINI_BUDGET_BY_EFFORT: Record<string, number> = {
	MINIMAL: 1024,
	LOW: 1024,
	MEDIUM: 4096,
	HIGH: 8192,
	XHIGH: 16384,
	MAX: 32768
};

/**
 * 把用户选择的推理强度编译进请求体。
 * 不同厂商字段不同，且只有官方端点能保证参数被识别；自定义中转保持原样。
 */
function applyReasoningSettings(provider: AnswererProvider, data: Record<string, unknown>) {
	const setting = provider.reasoning;
	if (!setting) return data;
	const host = hostOf(provider);
	const effort = typeof setting.effort === 'string' ? setting.effort.trim() : '';
	const budget = Number(setting.budgetTokens);
	const hasBudget = Number.isFinite(budget) && budget > 0;

	if (effort && (host === 'api.openai.com' || host === 'openrouter.ai')) {
		if (provider.protocol === 'openai-responses') return { ...data, reasoning: { effort } };
		if (provider.protocol === 'openai-chat') return { ...data, reasoning_effort: effort };
	}
	if (effort && host === 'opencode.ai' && provider.protocol === 'openai-chat') {
		return { ...data, reasoning_effort: effort };
	}
	if (host === 'api.anthropic.com') {
		if (effort && supportsAnthropicEffort(provider.model)) {
			const outputConfig =
				data.output_config && typeof data.output_config === 'object' ? { ...(data.output_config as object) } : {};
			return { ...data, output_config: { ...outputConfig, effort } };
		}
		const tokens = hasBudget ? budget : effort ? ANTHROPIC_BUDGET_BY_EFFORT[effort.toLowerCase()] : 0;
		if (tokens) {
			return {
				...data,
				thinking: { type: 'enabled', budget_tokens: tokens },
				max_tokens: Math.max(Number(data.max_tokens) || 4096, tokens + 2048)
			};
		}
	}
	if (host === 'generativelanguage.googleapis.com') {
		const generationConfig =
			data.generationConfig && typeof data.generationConfig === 'object'
				? { ...(data.generationConfig as object) }
				: {};
		if (effort && isGemini3Model(provider.model)) {
			return {
				...data,
				generationConfig: { ...generationConfig, thinkingConfig: { thinkingLevel: effort.toUpperCase() } }
			};
		}
		const tokens = hasBudget ? budget : effort ? GEMINI_BUDGET_BY_EFFORT[effort.toUpperCase()] : 0;
		if (tokens) {
			return { ...data, generationConfig: { ...generationConfig, thinkingConfig: { thinkingBudget: tokens } } };
		}
	}
	return data;
}

function compileRequest(provider: AnswererProvider): CompiledRequest {
	const key = '${' + providerKeyPlaceholder(provider) + '}';
	switch (provider.protocol) {
		case 'openai-responses':
			return {
				data: applyReasoningSettings(provider, {
					model: provider.model,
					input: { handler: INPUT_HANDLER_RESPONSES }
				}),
				headers: { Authorization: 'Bearer ' + key },
				handler: HANDLER_OPENAI_RESPONSES
			};
		case 'anthropic-messages':
			return {
				data: applyReasoningSettings(provider, {
					model: provider.model,
					max_tokens: 4096,
					messages: [{ role: 'user', content: PROMPT_TEXT }]
				}),
				headers: {
					'x-api-key': key,
					'anthropic-version': '2023-06-01',
					'anthropic-dangerous-direct-browser-access': 'true'
				},
				handler: HANDLER_ANTHROPIC
			};
		case 'gemini':
			return {
				data: applyReasoningSettings(provider, {
					contents: { handler: INPUT_HANDLER_GEMINI }
				}),
				headers: { 'x-goog-api-key': key },
				handler: HANDLER_GEMINI
			};
		case 'openai-chat':
		default:
			return {
				data: applyReasoningSettings(provider, {
					model: provider.model,
					temperature: 0,
					messages: [{ role: 'user', content: PROMPT_TEXT }]
				}),
				headers: { Authorization: 'Bearer ' + key },
				handler: HANDLER_OPENAI_CHAT
			};
	}
}

/**
 * 把单个 provider 编译成 AnswererWrapper。
 * 请求头里的占位符不需要：core 会原样发送 headers，密钥直接写在值里。
 */
export function compileProvider(provider: AnswererProvider): AnswererWrapper {
	const request = compileRequest(provider);
	const host = hostOf(provider);
	// 官方端点走 GM 请求以绕开浏览器 CORS；自定义中转保持 fetch，避免要求用户手动补 @connect
	const needsGM = OFFICIAL_PROVIDER_HOSTS.has(host);
	const headers: Record<string, string> = { ...request.headers, 'Content-Type': 'application/json' };
	if (host === 'opencode.ai') {
		headers['x-opencode-client'] = 'ocs';
		// core 会在识别到 opencode.ai 时补 x-opencode-session 并强制 GM_xmlhttpRequest
	}
	return {
		name: '[AI] ' + provider.name,
		homepage: AI_WRAPPER_HOMEPAGE_PREFIX + provider.id,
		url: buildProviderEndpoint(provider),
		method: 'post',
		type: needsGM ? 'GM_xmlhttpRequest' : 'fetch',
		responseType: 'json',
		headers,
		data: request.data,
		// eslint-disable-next-line no-new-func
		handler: request.handler
	} as AnswererWrapper;
}

export function isAIWrapper(wrapper: AnswererWrapper): boolean {
	return typeof wrapper.homepage === 'string' && wrapper.homepage.startsWith(AI_WRAPPER_HOMEPAGE_PREFIX);
}

/**
 * 重新编译运行时题库列表：
 * 生效的 AI 上游排在最前，其余手动题库保持原顺序；没有可用上游时只保留手动项。
 */
export function buildAnswererWrappers(config: AnswererConfig, currentWrappers: AnswererWrapper[]): AnswererWrapper[] {
	const manual = currentWrappers.filter((wrapper) => !isAIWrapper(wrapper));
	const active = config.providers.find((provider) => provider.id === config.activeProviderId);
	if (!active) return manual;
	const apiKey = readProviderKey(active.id);
	if (!apiKey) return manual;
	return [compileProvider(active), ...manual];
}

export function validateProvider(provider: AnswererProvider): string | null {
	if (!provider.name.trim()) return '请填写名称';
	const baseUrl = normalizeBaseUrl(provider.baseUrl);
	if (!baseUrl) return '请填写接口地址';
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		return '接口地址格式不正确';
	}
	if (!parsed.hostname) return '接口地址格式不正确';
	if (!provider.model.trim()) return '请选择或填写模型';
	return null;
}

export interface LegacyApiKeys {
	openai?: string;
	deepseek?: string;
	opencodeGo?: string;
	gemini?: string;
}

/**
 * 从旧版 wrapper 列表迁移出 provider 配置（只读旧数据，不删除原配置）。
 * 只识别官方端点；识别不到时返回空配置，旧 wrapper 继续作为手动题库使用。
 */
export function migrateLegacyProviders(wrappers: AnswererWrapper[], legacyKeys: LegacyApiKeys = {}): AnswererConfig {
	const providers: AnswererProvider[] = [];
	wrappers.forEach((wrapper) => {
		const url = String(wrapper.url || '');
		const model = wrapper.data && typeof wrapper.data.model === 'string' ? wrapper.data.model : '';
		if (!url || !model) return;
		let protocol: AnswererProviderProtocol | null = null;
		let preset: AnswererProviderPreset | undefined;
		if (/opencode\.ai/i.test(url)) {
			protocol = /\/responses/i.test(url) ? 'openai-responses' : 'openai-chat';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'opencode');
		} else if (/api\.openai\.com/i.test(url)) {
			protocol = /\/responses/i.test(url) ? 'openai-responses' : 'openai-chat';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'openai');
		} else if (/api\.deepseek\.com/i.test(url)) {
			protocol = /\/responses/i.test(url) ? 'openai-responses' : 'openai-chat';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'deepseek');
		} else if (/api\.anthropic\.com/i.test(url)) {
			protocol = 'anthropic-messages';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'anthropic');
		} else if (/generativelanguage\.googleapis\.com/i.test(url)) {
			protocol = 'gemini';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'gemini');
		} else if (/openrouter\.ai/i.test(url)) {
			protocol = /\/responses/i.test(url) ? 'openai-responses' : 'openai-chat';
			preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === 'openrouter');
		}
		if (!protocol || !preset) return;
		const id = createProviderId();
		providers.push({
			id,
			name: preset.name,
			protocol,
			baseUrl: preset.baseUrl,
			model,
			models: [{ id: model }]
		});
	});
	if (!providers.length) return createEmptyAnswererConfig();
	// 旧密钥按协议回填，避免迁移后用户还要重填一遍
	const keys: Record<string, string> = {};
	providers.forEach((provider) => {
		const key =
			provider.protocol === 'gemini'
				? legacyKeys.gemini
				: provider.protocol === 'anthropic-messages'
				? legacyKeys.openai
				: /deepseek/i.test(provider.name)
				? legacyKeys.deepseek
				: /opencode/i.test(provider.name)
				? legacyKeys.opencodeGo
				: legacyKeys.openai;
		if (key) keys[provider.id] = key;
	});
	const existingKeys = readProviderKeys();
	writeJson(ANSWERER_PROVIDER_KEYS_STORAGE_KEY, { ...existingKeys, ...keys });
	return { version: 1, activeProviderId: providers[0].id, providers };
}
