import assert from 'node:assert';

const store = new Map<string, string>();
const fakeLocalStorage = {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => void store.set(key, value),
	removeItem: (key: string) => void store.delete(key),
	key: (index: number) => [...store.keys()][index] ?? null,
	get length() {
		return store.size;
	}
};
// @ts-ignore - jsdom 的 localStorage 在 about:blank 下不可用，这里替换为内存实现
Object.defineProperty(globalThis, 'localStorage', { value: fakeLocalStorage, configurable: true });

async function main() {
	// 必须在设置 localStorage 之后导入，模块本身不读取存储，但保持顺序清晰
	const stream = await import('../packages/scripts/src/utils/answerer-stream');
	const trace = await import('../packages/scripts/src/elements/answerer-trace');

	trace.showAnswererTrace('测试题目：上海最低工资');
	stream.emitAnswererStreamEvent({ type: 'start', title: '测试题目：上海最低工资', provider: 'OpenAI' });
	stream.emitAnswererStreamEvent({ type: 'thinking', delta: '先判断题目问的是最低工资。' });
	stream.emitAnswererStreamEvent({ type: 'search_start', round: 1 });
	stream.emitAnswererStreamEvent({ type: 'search_query', round: 1, query: '上海 2025 最低工资' });
	stream.emitAnswererStreamEvent({ type: 'search_done', round: 1, sources: 3 });
	stream.emitAnswererStreamEvent({ type: 'answer', delta: '答案是 B' });
	stream.emitAnswererStreamEvent({
		type: 'done',
		text: '答案是 B',
		diagnostics: { mode: 'builtin', provider: 'OpenAI', rounds: 1, queries: ['上海 2025 最低工资'], sources: 3 }
	});

	const panel = document.querySelector('#ocs-answerer-trace');
	assert(panel, '面板应挂载到页面');
	assert.match(panel.textContent || '', /答案是 B/);
	assert.match(panel.textContent || '', /1 轮搜索/);
	assert.equal(stream.listAnswererTraces().length, 1);
	assert.equal(stream.listAnswererTraces()[0].status, 'done');
	console.log('  ✓ 轨迹面板接收流式事件并展示最终答案');
	trace.destroyAnswererTrace();
	console.log('1 passed');
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
