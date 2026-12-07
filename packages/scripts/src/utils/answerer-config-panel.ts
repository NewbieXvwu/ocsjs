import { AnswerWrapperParser } from '@ocsjs/core';
import type { AnswererWrapper, AnswererSearchMode, AnswererSearchProvider } from '@ocsjs/core';
import { $modal, h } from 'easy-us';
import {
	ANSWERER_PROTOCOL_LABELS,
	ANSWERER_PROVIDER_PRESETS,
	buildAnswererWrappers,
	createProviderFromPreset,
	deleteProviderKey,
	isAIWrapper,
	migrateLegacyProviders,
	joinEndpoint,
	providerApiKeyKind,
	readAnswererConfig,
	readProviderKeys,
	saveAnswererConfig,
	saveProviderKey,
	supportsNativeSearch,
	validateProvider
} from './answerer-config';
import type {
	AnswererConfig,
	AnswererProvider,
	AnswererProviderModel,
	AnswererProviderProtocol,
	AnswererReasoningSetting
} from './answerer-config';
import { readAnswererApiKey, readAnswererApiKeys, saveAnswererApiKey } from './answerer-api-keys';
import { readAnswererSearchConfig, saveAnswererSearchConfig } from './answerer-search';
import { isAnswererStreamingEnabled, setAnswererStreamingEnabled } from './answerer-stream';
import { defaultReasoningCapability, resolveReasoningCapability } from './answerer-reasoning';
import type { ReasoningCapability, ReasoningOption } from './answerer-reasoning';

/**
 * 题库配置中心面板：AI 上游（单选生效）+ 手动 JSON（后备）+ 搜索增强。
 * 只负责界面与本地配置；实际写入 cfg.answererWrappers 由 onApply 完成。
 */

const PRIMARY = '#2b67ff';
const BORDER = '#dcdcdc';
const MUTED = '#808080';
const MONO = 'Menlo, Monaco, Consolas, monospace';

const inputStyle = {
	width: '100%',
	boxSizing: 'border-box',
	background: '#eef2f7',
	border: 'none',
	borderRadius: '8px',
	padding: '4px 8px',
	fontSize: '12px',
	color: '#333',
	outline: 'none'
} as const;

function field(label: string, control: HTMLElement) {
	return h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } }, [
		h('span', { style: { color: MUTED } }, label),
		control
	]);
}

function button(label: string, primary: boolean, onclick: () => void) {
	return h(
		'button',
		{
			type: 'button',
			style: {
				border: primary ? 'none' : '1px solid ' + BORDER,
				background: primary ? PRIMARY : '#fff',
				color: primary ? '#fff' : '#636363',
				borderRadius: '4px',
				padding: '4px 10px',
				fontSize: '12px',
				cursor: 'pointer'
			},
			onclick
		},
		label
	);
}

export interface AnswererConfigPanelOptions {
	/** 当前配置里的手动题库（不含旧的 AI wrapper） */
	manualWrappers: AnswererWrapper[];
	/** 保存时回调，返回是否成功写入 */
	onApply: (wrappers: AnswererWrapper[]) => Promise<boolean> | boolean;
}

export interface AnswererConfigPanel {
	element: HTMLElement;
	save: () => Promise<void>;
}

declare const GM_xmlhttpRequest: any;

function requestJson(url: string, headers: Record<string, string>): Promise<any> {
	return new Promise((resolve, reject) => {
		const gm =
			typeof GM_xmlhttpRequest === 'function'
				? GM_xmlhttpRequest
				: (globalThis as unknown as { GM_xmlhttpRequest?: any }).GM_xmlhttpRequest;
		if (typeof gm !== 'function') {
			reject(new Error('当前环境不支持跨域请求'));
			return;
		}
		gm({
			method: 'GET',
			url,
			headers,
			responseType: 'json',
			timeout: 20000,
			onload: (response: any) => {
				const status = Number(response.status || 0);
				let data = response.response;
				if (typeof data === 'string') {
					try {
						data = JSON.parse(data);
					} catch {
						data = null;
					}
				}
				if (status >= 200 && status < 300 && data) resolve(data);
				else reject(new Error('请求失败（HTTP ' + status + '）'));
			},
			onerror: () => reject(new Error('网络请求失败')),
			ontimeout: () => reject(new Error('请求超时'))
		});
	});
}

function modelsEndpoint(provider: AnswererProvider): string {
	if (provider.protocol === 'gemini') return joinEndpoint(provider.baseUrl, '/v1beta/models');
	if (provider.protocol === 'anthropic-messages') return joinEndpoint(provider.baseUrl, '/v1/models');
	return joinEndpoint(provider.baseUrl, '/models');
}

function authHeaders(provider: AnswererProvider, apiKey: string): Record<string, string> {
	if (provider.protocol === 'gemini') return { 'x-goog-api-key': apiKey };
	if (provider.protocol === 'anthropic-messages') {
		return {
			'x-api-key': apiKey,
			'anthropic-version': '2023-06-01',
			'anthropic-dangerous-direct-browser-access': 'true'
		};
	}
	return { Authorization: 'Bearer ' + apiKey };
}

async function fetchProviderModels(provider: AnswererProvider, apiKey: string): Promise<AnswererProviderModel[]> {
	const data = await requestJson(modelsEndpoint(provider), authHeaders(provider, apiKey));
	if (provider.protocol === 'gemini') {
		const models = Array.isArray(data.models) ? data.models : [];
		return models
			.map((item: any) => ({
				id: String(item.name || '').replace(/^models\//, ''),
				name: typeof item.displayName === 'string' ? item.displayName : undefined
			}))
			.filter((item: AnswererProviderModel) => item.id);
	}
	const models = Array.isArray(data.data) ? data.data : [];
	return models
		.map((item: any) => ({
			id: String(item.id || ''),
			name:
				typeof item.display_name === 'string'
					? item.display_name
					: typeof item.name === 'string'
					? item.name
					: undefined
		}))
		.filter((item: AnswererProviderModel) => item.id);
}

function tikuAdapterWrapper(url: string): AnswererWrapper {
	return {
		name: 'TikuAdapter题库',
		url,
		homepage: 'https://github.com/DokiDoki1103/tikuAdapter',
		method: 'post',
		type: 'GM_xmlhttpRequest',
		contentType: 'json',
		headers: {},
		data: {
			// eslint-disable-next-line no-template-curly-in-string
			question: '${title}',
			options: { handler: "return (env)=>env.options?.split('\\n')" },
			type: {
				handler:
					" return (env)=> env.type === 'single' ? 0 : env.type === 'multiple' ? 1 : env.type === 'completion' ? 3 : env.type === 'judgement' ? 4 : undefined"
			}
		},
		handler: "return (res)=>res.answer.allAnswer.map(i=>([res.question,i.join('#')]))"
	} as AnswererWrapper;
}

export function createAnswererConfigPanel(options: AnswererConfigPanelOptions): AnswererConfigPanel {
	const manualWrappers = options.manualWrappers.filter((wrapper) => !isAIWrapper(wrapper));
	let config: AnswererConfig = readAnswererConfig();

	// 首次打开且旧配置里有可识别的 AI 端点时自动迁移，旧配置仍然保留为手动题库
	if (!config.providers.length) {
		const migrated = migrateLegacyProviders(manualWrappers, readAnswererApiKeys());
		if (migrated.providers.length) {
			config = migrated;
			saveAnswererConfig(config);
		}
	}

	const keys = readProviderKeys();
	let expandedId: string | null = config.activeProviderId || (config.providers[0] && config.providers[0].id) || null;
	/** 当前展开编辑卡片的提交函数：点底部「保存配置」时先落盘未保存的编辑 */
	let commitExpanded: (() => void) | null = null;
	const status = h('div', { style: { minHeight: '16px', fontSize: '12px', color: '#e5484d' } });

	const providerList = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
	const searchBody = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
	/** 搜索增强的本地编辑状态：保存时统一写回 localStorage */
	const searchState = readAnswererSearchConfig();

	const presetSelect = h(
		'select',
		{ className: 'base-style-input', style: { ...inputStyle, width: 'auto', minWidth: '140px' } },
		[
			...ANSWERER_PROVIDER_PRESETS.map((preset) => h('option', { value: preset.key }, preset.name)),
			h('option', { value: 'custom' }, '自定义中转')
		]
	) as HTMLSelectElement;

	function activeProvider(): AnswererProvider | undefined {
		return config.providers.find((provider) => provider.id === config.activeProviderId);
	}

	function renderProviders() {
		providerList.innerHTML = '';
		commitExpanded = null;
		if (!config.providers.length) {
			providerList.appendChild(h('div', { style: { fontSize: '12px', color: MUTED } }, '还没有添加 AI 上游'));
		}
		config.providers.forEach((provider) => {
			providerList.appendChild(providerRow(provider));
			if (expandedId === provider.id) providerList.appendChild(providerEditor(provider));
		});
	}

	function providerRow(provider: AnswererProvider) {
		const radio = h('input', {
			type: 'radio',
			name: 'answerer-active-provider',
			checked: config.activeProviderId === provider.id,
			onchange: () => {
				config.activeProviderId = provider.id;
				saveAnswererConfig(config);
				renderProviders();
				renderSearch();
			}
		});
		const expanded = expandedId === provider.id;
		return h(
			'div',
			{
				style: {
					display: 'flex',
					alignItems: 'center',
					gap: '8px',
					padding: '6px 8px',
					borderRadius: '6px',
					background: config.activeProviderId === provider.id ? '#f4f7ff' : '#fafafa'
				}
			},
			[
				h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } }, [
					radio,
					h('span', { style: { fontWeight: 'bold', fontSize: '13px' } }, provider.name)
				]),
				h(
					'span',
					{ style: { fontSize: '12px', color: MUTED, flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' } },
					ANSWERER_PROTOCOL_LABELS[provider.protocol] + ' · ' + provider.model
				),
				button(expanded ? '收起' : '编辑', false, () => {
					expandedId = expandedId === provider.id ? null : provider.id;
					renderProviders();
				})
			]
		);
	}

	function providerEditor(provider: AnswererProvider) {
		const nameInput = h('input', {
			className: 'base-style-input',
			style: inputStyle,
			value: provider.name
		}) as HTMLInputElement;
		const protocolSelect = h(
			'select',
			{ className: 'base-style-input', style: inputStyle },
			(Object.keys(ANSWERER_PROTOCOL_LABELS) as AnswererProviderProtocol[]).map((protocol) =>
				h('option', { value: protocol, selected: provider.protocol === protocol }, ANSWERER_PROTOCOL_LABELS[protocol])
			)
		) as HTMLSelectElement;
		const baseUrlInput = h('input', {
			className: 'base-style-input',
			style: inputStyle,
			value: provider.baseUrl,
			spellcheck: false
		}) as HTMLInputElement;
		const modelInput = h('input', {
			className: 'base-style-input',
			style: inputStyle,
			value: provider.model
		}) as HTMLInputElement;
		const keyInput = h('input', {
			className: 'base-style-input',
			style: inputStyle,
			type: 'password',
			value: keys[provider.id] || '',
			placeholder: 'API 密钥'
		}) as HTMLInputElement;
		keyInput.addEventListener('input', () => {
			keys[provider.id] = keyInput.value;
		});
		const eye = h(
			'span',
			{
				style: { cursor: 'pointer', fontSize: '12px', color: MUTED, userSelect: 'none' },
				onclick: () => {
					keyInput.type = keyInput.type === 'password' ? 'text' : 'password';
					eye.textContent = keyInput.type === 'password' ? '显示' : '隐藏';
				}
			},
			'显示'
		);
		const editorStatus = h('div', { style: { fontSize: '12px', color: MUTED, minHeight: '16px' } });

		// 推理强度：能力来自实时接口 / models.dev 缓存 / 协议默认值，用户可覆盖。
		const reasoningBox = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
		const reasoningField = field('推理强度', reasoningBox);
		let reasoningCapability: ReasoningCapability = defaultReasoningCapability(provider);

		const renderReasoning = () => {
			reasoningBox.innerHTML = '';
			const option: ReasoningOption | undefined = reasoningCapability.options[0];
			// 开关型能力（只能开/关、没有档位）暂不提供设置入口，避免写出无效参数。
			reasoningField.style.display = option && option.kind !== 'toggle' ? '' : 'none';
			if (!option || option.kind === 'toggle') return;
			const current: AnswererReasoningSetting = provider.reasoning || {};
			if (option.kind === 'effort') {
				const select = h(
					'select',
					{ className: 'base-style-input', style: inputStyle },
					[h('option', { value: '' }, '默认')].concat(
						option.values.map((value) => h('option', { value, selected: current.effort === value }, value))
					)
				) as HTMLSelectElement;
				select.addEventListener('change', () => {
					provider.reasoning = select.value ? { effort: select.value } : {};
					saveAnswererConfig(config);
				});
				reasoningBox.appendChild(select);
				return;
			}
			if (option.kind === 'budget') {
				const input = h('input', {
					className: 'base-style-input',
					style: inputStyle,
					type: 'number',
					min: String(option.min || 1024),
					step: '1024',
					value: current.budgetTokens ? String(current.budgetTokens) : '',
					placeholder: '默认（关闭）'
				}) as HTMLInputElement;
				input.addEventListener('change', () => {
					const value = Number(input.value);
					provider.reasoning = Number.isFinite(value) && value > 0 ? { budgetTokens: Math.floor(value) } : {};
					saveAnswererConfig(config);
				});
				reasoningBox.appendChild(input);
			}
		};

		const refreshReasoning = () => {
			resolveReasoningCapability(provider, keys[provider.id] || '', requestJson)
				.then((capability) => {
					reasoningCapability = capability;
					renderReasoning();
				})
				.catch(() => {});
		};
		keyInput.addEventListener('change', refreshReasoning);
		modelInput.addEventListener('change', refreshReasoning);
		protocolSelect.addEventListener('change', refreshReasoning);
		baseUrlInput.addEventListener('change', refreshReasoning);
		renderReasoning();
		refreshReasoning();

		const modelsBox = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
		if (provider.models.length) {
			modelsBox.appendChild(h('div', { style: { fontSize: '12px', color: MUTED } }, '可用模型（选中即默认）'));
			provider.models.forEach((model) => {
				modelsBox.appendChild(
					h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } }, [
						h('input', {
							type: 'radio',
							name: 'answerer-model-' + provider.id,
							checked: provider.model === model.id,
							onchange: () => {
								provider.model = model.id;
								modelInput.value = model.id;
								saveAnswererConfig(config);
							}
						}),
						h('span', model.id),
						model.name && model.name !== model.id ? h('span', { style: { color: MUTED } }, '(' + model.name + ')') : ''
					])
				);
			});
		}

		commitExpanded = () => {
			const next = collect();
			if (validateProvider(next)) return;
			Object.assign(provider, next);
		};

		function collect(): AnswererProvider {
			const next: AnswererProvider = {
				...provider,
				name: nameInput.value.trim(),
				protocol: protocolSelect.value as AnswererProviderProtocol,
				baseUrl: baseUrlInput.value.trim(),
				model: modelInput.value.trim()
			};
			return next;
		}

		const fetchButton = button('获取模型', false, async () => {
			const draft = collect();
			const error = validateProvider(draft);
			if (error) {
				editorStatus.textContent = error;
				return;
			}
			if (!keys[provider.id]) {
				editorStatus.textContent = '请先填写 API 密钥';
				return;
			}
			editorStatus.textContent = '获取中…';
			try {
				const models = await fetchProviderModels(draft, keys[provider.id]);
				provider.models = models;
				if (models.length && !models.some((model) => model.id === draft.model)) {
					provider.model = models[0].id;
					modelInput.value = provider.model;
				}
				saveAnswererConfig(config);
				renderProviders();
			} catch (error) {
				editorStatus.textContent = (error as Error).message;
			}
		});

		const saveButton = button('保存此上游', true, () => {
			const next = collect();
			const error = validateProvider(next);
			if (error) {
				editorStatus.textContent = error;
				return;
			}
			Object.assign(provider, next);
			saveProviderKey(provider.id, keys[provider.id] || '');
			saveAnswererConfig(config);
			editorStatus.textContent = '已保存';
			renderProviders();
			renderSearch();
		});

		const deleteButton = button('删除', false, () => {
			$modal.confirm({
				content: '删除该上游及其密钥？',
				onConfirm: () => {
					config.providers = config.providers.filter((item) => item.id !== provider.id);
					if (config.activeProviderId === provider.id) {
						config.activeProviderId = config.providers[0] ? config.providers[0].id : null;
					}
					deleteProviderKey(provider.id);
					delete keys[provider.id];
					if (expandedId === provider.id) expandedId = null;
					saveAnswererConfig(config);
					renderProviders();
					renderSearch();
				}
			});
		});

		return h(
			'div',
			{
				style: {
					display: 'flex',
					flexDirection: 'column',
					gap: '10px',
					padding: '10px',
					border: '1px solid ' + BORDER,
					borderRadius: '8px',
					background: '#fff'
				}
			},
			[
				field('名称', nameInput),
				field('协议', protocolSelect),
				field('接口地址', baseUrlInput),
				h('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-end' } }, [
					h('div', { style: { flex: '1' } }, [field('模型', modelInput)]),
					fetchButton
				]),
				h('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-end' } }, [
					h('div', { style: { flex: '1' } }, [field('API 密钥', keyInput)]),
					h('div', { style: { paddingBottom: '6px' } }, [eye])
				]),
				reasoningField,
				modelsBox,
				editorStatus,
				h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } }, [deleteButton, saveButton])
			]
		);
	}

	function renderSearch() {
		searchBody.innerHTML = '';
		const active = activeProvider();
		const builtinSupported = active ? supportsNativeSearch(active) : false;
		if (searchState.mode === 'builtin' && !builtinSupported) searchState.mode = 'off';

		const radioRow = h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12px' } });
		const optionsList: Array<{ mode: AnswererSearchMode; label: string; visible: boolean }> = [
			{ mode: 'off', label: '关闭', visible: true },
			{ mode: 'builtin', label: '内置', visible: builtinSupported },
			{ mode: 'custom', label: '自定义', visible: true }
		];
		optionsList
			.filter((option) => option.visible)
			.forEach((option) => {
				radioRow.appendChild(
					h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } }, [
						h('input', {
							type: 'radio',
							name: 'answerer-search-mode',
							checked: searchState.mode === option.mode,
							onchange: () => {
								searchState.mode = option.mode;
								renderSearch();
							}
						}),
						h('span', option.label)
					])
				);
			});
		searchBody.appendChild(radioRow);

		if (searchState.mode === 'custom') {
			const providerSelect = h('select', { className: 'base-style-input', style: { ...inputStyle, width: 'auto' } }, [
				h('option', { value: 'exa', selected: searchState.provider === 'exa' }, 'Exa'),
				h('option', { value: 'tavily', selected: searchState.provider === 'tavily' }, 'Tavily'),
				h('option', { value: 'deepseek', selected: searchState.provider === 'deepseek' }, 'DeepSeek')
			]) as HTMLSelectElement;
			const keyInput = h('input', {
				className: 'base-style-input',
				style: { ...inputStyle, flex: '1' },
				value: readAnswererApiKey(searchState.provider as 'exa' | 'tavily' | 'deepseek'),
				placeholder: '搜索服务 API 密钥'
			}) as HTMLInputElement;
			providerSelect.addEventListener('change', () => {
				searchState.provider = providerSelect.value as AnswererSearchProvider;
				keyInput.value = readAnswererApiKey(searchState.provider as 'exa' | 'tavily' | 'deepseek');
			});
			searchBody.appendChild(
				h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [providerSelect, keyInput])
			);
		}
	}

	function addProvider() {
		const key = presetSelect.value;
		const preset = ANSWERER_PROVIDER_PRESETS.find((item) => item.key === key);
		const provider = preset
			? createProviderFromPreset(preset)
			: {
					id: 'p' + Date.now().toString(36),
					name: '自定义上游',
					protocol: 'openai-chat' as AnswererProviderProtocol,
					baseUrl: '',
					model: '',
					models: []
			  };
		config.providers.push(provider);
		if (!config.activeProviderId) config.activeProviderId = provider.id;
		expandedId = provider.id;
		saveAnswererConfig(config);
		renderProviders();
		renderSearch();
	}

	const addRow = h('div', { style: { display: 'flex', gap: '8px', marginTop: '4px' } }, [
		presetSelect,
		button('添加', false, addProvider)
	]);

	const manualTextarea = h('textarea', {
		className: 'base-style-input',
		style: { width: '100%', minHeight: '120px', boxSizing: 'border-box', fontFamily: MONO, fontSize: '12px' },
		spellcheck: false
	}) as HTMLTextAreaElement;
	manualTextarea.value = JSON.stringify(manualWrappers, null, 2);

	const parserSelect = h('select', { className: 'base-style-input', style: { ...inputStyle, width: 'auto' } }, [
		h('option', { value: 'default' }, '默认'),
		h('option', { value: 'tikuadapter' }, 'TikuAdapter')
	]) as HTMLSelectElement;

	const manualSection = h('details', { style: { marginTop: '4px' } }, [
		h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 'bold' } }, '手动题库（JSON）'),
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } }, [
			manualTextarea,
			h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: MUTED } }, [
				h('span', '解析器'),
				parserSelect
			]),
			h('div', { style: { fontSize: '12px', color: MUTED } }, '多个配置用 ### 分隔；TikuAdapter 只填接口地址。')
		])
	]);

	const streamToggle = h('input', {
		type: 'checkbox',
		checked: isAnswererStreamingEnabled(),
		style: { accentColor: PRIMARY, width: '16px', height: '16px', cursor: 'pointer', margin: '0' }
	}) as HTMLInputElement;
	streamToggle.addEventListener('change', () => setAnswererStreamingEnabled(streamToggle.checked));
	const streamSection = h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' } }, [
		h('span', { style: { fontWeight: 'bold' } }, '流式传输'),
		streamToggle,
		h('span', { style: { fontSize: '12px', color: MUTED } }, '实时显示思考与搜索过程，历史永久保留')
	]);

	const root = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '13px' } }, [
		h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' } }, [
			h('div', { style: { fontWeight: 'bold' } }, 'AI 题库'),
			h('div', { style: { fontSize: '12px', color: MUTED } }, '同一时间只启用一个上游')
		]),
		providerList,
		addRow,
		h('div', { style: { height: '1px', background: '#eee' } }),
		h('div', { style: { fontWeight: 'bold' } }, '搜索增强'),
		searchBody,
		h('div', { style: { height: '1px', background: '#eee' } }),
		manualSection,
		h('div', { style: { height: '1px', background: '#eee' } }),
		streamSection,
		status
	]);

	async function save() {
		status.style.color = '#e5484d';
		status.textContent = '';
		commitExpanded?.();
		const active = activeProvider();
		if (active) {
			const error = validateProvider(active);
			if (error) {
				status.textContent = error;
				return;
			}
			if (!keys[active.id]) {
				status.textContent = '请先填写当前上游的 API 密钥';
				return;
			}
			saveProviderKey(active.id, keys[active.id]);
			// 同步到 core 的密钥占位符槽，题库配置里只保留 ${openaiApiKey} 这类占位符
			saveAnswererApiKey(providerApiKeyKind(active), keys[active.id]);
		}
		saveAnswererConfig(config);
		saveAnswererSearchConfig({ mode: searchState.mode, provider: searchState.provider });
		if (searchState.mode === 'custom') {
			const input = searchBody.querySelector('input[placeholder="搜索服务 API 密钥"]') as HTMLInputElement | null;
			if (input) saveAnswererApiKey(searchState.provider as 'exa' | 'tavily' | 'deepseek', input.value.trim());
		}

		let parsed: AnswererWrapper[] = [];
		const raw = manualTextarea.value.trim();
		try {
			if (parserSelect.value === 'tikuadapter') {
				if (!/^https?:\/\//i.test(raw)) throw new Error('TikuAdapter 需要填写接口地址（以 http 开头）');
				parsed = [tikuAdapterWrapper(raw)];
				parserSelect.value = 'default';
			} else if (raw) {
				for (const content of raw
					.split('###')
					.map((item) => item.trim())
					.filter(Boolean)) {
					parsed.push(...(await AnswerWrapperParser.from(content)));
				}
			}
		} catch (error) {
			status.textContent = '解析失败：' + (error as Error).message;
			return;
		}

		let wrapped: AnswererWrapper[];
		try {
			wrapped = buildAnswererWrappers(config, parsed);
		} catch (error) {
			status.textContent = (error as Error).message;
			return;
		}
		if (!wrapped.length) {
			status.textContent = '请至少添加一个题库';
			return;
		}
		const saved = await options.onApply(wrapped);
		if (saved) {
			status.style.color = '#2b8a3e';
			status.textContent = '已保存';
		} else {
			status.textContent = '没有变化';
		}
	}

	renderProviders();
	renderSearch();

	return { element: root, save };
}
