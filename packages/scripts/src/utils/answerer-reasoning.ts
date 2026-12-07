import type { AnswererProvider } from './answerer-config';

/**
 * 推理强度能力解析。
 *
 * 没有跨厂商统一接口，因此按优先级探测：
 * 1. 上游实时模型列表（OpenRouter / OpenCode / Gemini）；
 * 2. models.dev 公开目录（运行时拉取并缓存 7 天，只保留与推理相关的字段）；
 * 3. 按协议与模型名的保守默认值；用户仍可在面板里手动选择，非法参数由 core 在报错时自动去掉重试。
 */

export type ReasoningSource = 'live' | 'models.dev' | 'protocol';

export interface ReasoningEffortOption {
	kind: 'effort';
	values: string[];
	default?: string;
}

export interface ReasoningBudgetOption {
	kind: 'budget';
	min?: number;
	max?: number;
	default?: number;
}

export interface ReasoningToggleOption {
	kind: 'toggle';
	default?: boolean;
}

export type ReasoningOption = ReasoningEffortOption | ReasoningBudgetOption | ReasoningToggleOption;

export interface ReasoningCapability {
	source: ReasoningSource;
	options: ReasoningOption[];
}

export type RequestJson = (url: string, headers: Record<string, string>) => Promise<any>;

const CACHE_KEY = 'ocs.answerer.reasoning.v1';
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const MODELS_DEV_URL = 'https://models.dev/api.json';

interface ModelsDevCache {
	fetchedAt: number;
	providers: Record<string, Record<string, ReasoningOption[]>>;
}

function readCache(): ModelsDevCache | null {
	try {
		if (typeof localStorage === 'undefined') return null;
		const raw = localStorage.getItem(CACHE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed.fetchedAt !== 'number' || typeof parsed.providers !== 'object') return null;
		return parsed as ModelsDevCache;
	} catch {
		return null;
	}
}

function writeCache(cache: ModelsDevCache) {
	try {
		if (typeof localStorage === 'undefined') return;
		localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
	} catch {
		// 配额不足时放弃缓存，下次重新拉取
	}
}

function providerFamily(baseUrl: string) {
	let host = '';
	try {
		host = new URL(/^[a-z]+:\/\//i.test(baseUrl) ? baseUrl : 'https://' + baseUrl).hostname;
	} catch {
		return null;
	}
	if (host === 'api.openai.com') return 'openai';
	if (host === 'api.anthropic.com') return 'anthropic';
	if (host === 'generativelanguage.googleapis.com') return 'google';
	if (host === 'api.deepseek.com') return 'deepseek';
	if (host === 'opencode.ai') return 'opencode';
	if (host === 'openrouter.ai') return 'openrouter';
	return null;
}

function normalizeModelId(value: string) {
	return String(value || '')
		.toLowerCase()
		.replace(/^models\//, '')
		.trim();
}

function pickModel(cache: ModelsDevCache, family: string, modelId: string) {
	const models = cache.providers[family];
	if (!models) return null;
	const target = normalizeModelId(modelId);
	if (models[target]) return models[target];
	const short = target.includes('/') ? target.split('/').pop() || target : target;
	if (models[short]) return models[short];
	const entry = Object.keys(models).find((key) => normalizeModelId(key) === short);
	return entry ? models[entry] : null;
}

/** models.dev 的 reasoning_options 归一化成面板可直接渲染的选项 */
function normalizeModelsDevOptions(raw: any): ReasoningOption[] {
	const options = Array.isArray(raw?.reasoning_options) ? raw.reasoning_options : [];
	const result: ReasoningOption[] = [];
	let hasEffort = false;
	let hasBudget = false;
	let hasToggle = false;
	options.forEach((option: any) => {
		if (option?.type === 'effort') {
			const values = Array.isArray(option.values) ? option.values.filter((item: any) => typeof item === 'string') : [];
			if (values.length) {
				result.push({ kind: 'effort', values, default: option.default });
				hasEffort = true;
			}
		}
		if (option?.type === 'budget_tokens') {
			result.push({ kind: 'budget', min: option.min, max: option.max, default: option.default });
			hasBudget = true;
		}
		if (option?.type === 'toggle') {
			result.push({ kind: 'toggle', default: option.default });
			hasToggle = true;
		}
	});
	if (!hasEffort && !hasBudget && !hasToggle && raw?.reasoning === true) {
		result.push({ kind: 'toggle' });
	}
	return result;
}

async function fetchModelsDevCache(): Promise<ModelsDevCache | null> {
	try {
		if (typeof fetch !== 'function') return null;
		const controller = typeof AbortController === 'function' ? new AbortController() : null;
		const timer = controller ? setTimeout(() => controller.abort(), 20_000) : null;
		const response = await fetch(MODELS_DEV_URL, controller ? { signal: controller.signal } : undefined);
		if (timer) clearTimeout(timer);
		if (!response.ok) return null;
		const json = await response.json();
		const providers: ModelsDevCache['providers'] = {};
		for (const family of ['openai', 'anthropic', 'google', 'deepseek', 'opencode', 'openrouter']) {
			const provider = json?.[family];
			const models = provider?.models;
			if (!models || typeof models !== 'object') continue;
			const picked: Record<string, ReasoningOption[]> = {};
			Object.keys(models).forEach((id) => {
				const options = normalizeModelsDevOptions(models[id]);
				if (options.length) picked[normalizeModelId(id)] = options;
			});
			providers[family] = picked;
		}
		const cache: ModelsDevCache = { fetchedAt: Date.now(), providers };
		writeCache(cache);
		return cache;
	} catch {
		return null;
	}
}

async function getModelsDevCapability(provider: AnswererProvider): Promise<ReasoningCapability | null> {
	const family = providerFamily(provider.baseUrl);
	if (!family) return null;
	let cache = readCache();
	if (!cache || Date.now() - cache.fetchedAt > CACHE_TTL) {
		cache = (await fetchModelsDevCache()) || cache;
	}
	if (!cache) return null;
	const options = pickModel(cache, family, provider.model);
	if (!options || !options.length) return null;
	return { source: 'models.dev', options };
}

function effortOption(values: string[], defaultValue?: string): ReasoningCapability {
	return { source: 'protocol', options: [{ kind: 'effort', values, default: defaultValue }] };
}

/** 没有实时/目录数据时的保守默认值 */
export function defaultReasoningCapability(provider: AnswererProvider): ReasoningCapability {
	const host = providerFamily(provider.baseUrl);
	const model = provider.model.toLowerCase();
	if (host === 'openai') return effortOption(['none', 'low', 'medium', 'high', 'xhigh'], 'medium');
	if (host === 'opencode') return effortOption(['low', 'high', 'max'], 'high');
	if (host === 'openrouter') return effortOption(['none', 'low', 'medium', 'high', 'xhigh'], 'medium');
	if (host === 'anthropic') {
		const modern = /(?:sonnet|opus|haiku)[- ]?(?:4[.-]6|5(?:[.-]\d+)?)/i.test(model);
		if (modern) return effortOption(['low', 'medium', 'high', 'xhigh', 'max'], 'high');
		return { source: 'protocol', options: [{ kind: 'budget', min: 1024 }] };
	}
	if (host === 'google') {
		if (/gemini-3/i.test(model)) {
			return effortOption(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'], 'HIGH');
		}
		return { source: 'protocol', options: [{ kind: 'budget', min: 1024 }] };
	}
	return { source: 'protocol', options: [] };
}

function pickLiveReasoning(models: any[], modelId: string) {
	const target = normalizeModelId(modelId);
	const short = target.includes('/') ? target.split('/').pop() || target : target;
	return (
		models.find((model) => normalizeModelId(model?.id) === target) ||
		models.find((model) => normalizeModelId(model?.id) === short) ||
		null
	);
}

async function fetchOpenRouterCapability(provider: AnswererProvider, apiKey: string, requestJson: RequestJson) {
	const data = await requestJson('https://openrouter.ai/api/v1/models', {
		Authorization: 'Bearer ' + apiKey
	});
	const models = Array.isArray(data?.data) ? data.data : [];
	const model = pickLiveReasoning(models, provider.model);
	const reasoning = model?.reasoning;
	if (!reasoning || typeof reasoning !== 'object') return null;
	const efforts = Array.isArray(reasoning.supported_efforts)
		? reasoning.supported_efforts.filter((item: any) => typeof item === 'string')
		: [];
	if (efforts.length) {
		return {
			source: 'live',
			options: [{ kind: 'effort', values: efforts, default: reasoning.default_effort }]
		} as ReasoningCapability;
	}
	return { source: 'live', options: [{ kind: 'toggle', default: reasoning.default_enabled }] } as ReasoningCapability;
}

async function fetchOpenCodeCapability(provider: AnswererProvider, apiKey: string, requestJson: RequestJson) {
	const base = provider.baseUrl.replace(/\/+$/, '');
	const data = await requestJson(base + '/models', {
		Authorization: 'Bearer ' + apiKey,
		'x-opencode-client': 'ocs'
	});
	const models = Array.isArray(data?.data) ? data.data : [];
	const model = pickLiveReasoning(models, provider.model);
	const reasoning = model?.capabilities?.reasoning;
	if (!reasoning || typeof reasoning !== 'object') return null;
	const efforts = Array.isArray(reasoning.effort)
		? reasoning.effort.filter((item: any) => typeof item === 'string')
		: [];
	if (efforts.length) return { source: 'live', options: [{ kind: 'effort', values: efforts }] } as ReasoningCapability;
	if (reasoning.supported) return { source: 'live', options: [{ kind: 'toggle' }] } as ReasoningCapability;
	return null;
}

async function fetchGeminiCapability(provider: AnswererProvider, apiKey: string, requestJson: RequestJson) {
	const data = await requestJson(
		'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey),
		{}
	);
	const models = Array.isArray(data?.models) ? data.models : [];
	const model = pickLiveReasoning(models, provider.model);
	if (!model || !model.thinking) return null;
	if (/gemini-3/i.test(provider.model)) {
		return effortOption(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'], 'HIGH');
	}
	return { source: 'live', options: [{ kind: 'budget', min: 1024 }] } as ReasoningCapability;
}

/**
 * 解析某个 provider + 模型可用的推理强度选项。
 * 结果会写入 localStorage 缓存；失败时退回默认值，不阻断面板使用。
 */
export async function resolveReasoningCapability(
	provider: AnswererProvider,
	apiKey: string,
	requestJson: RequestJson
): Promise<ReasoningCapability> {
	const host = providerFamily(provider.baseUrl);
	// DeepSeek 官方接口没有 effort 参数，能力表里的 reasoning 只影响模型内部思考，
	// 因此不向用户提供会写入请求体的推理强度选项。
	if (host === 'deepseek') return { source: 'protocol', options: [] };
	try {
		if (apiKey) {
			if (host === 'openrouter') {
				const live = await fetchOpenRouterCapability(provider, apiKey, requestJson);
				if (live) return live;
			}
			if (host === 'opencode') {
				const live = await fetchOpenCodeCapability(provider, apiKey, requestJson);
				if (live) return live;
			}
			if (host === 'google') {
				const live = await fetchGeminiCapability(provider, apiKey, requestJson);
				if (live) return live;
			}
		}
		const fromCatalog = await getModelsDevCapability(provider);
		if (fromCatalog) return fromCatalog;
	} catch {
		// 实时接口失败不影响手动选择
	}
	return defaultReasoningCapability(provider);
}
