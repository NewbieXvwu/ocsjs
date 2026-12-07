/** 题目答案 */
export interface Result {
	question: string;
	answer: string;
	extra_data?: object;
}

/** 一次题库请求中的搜索执行情况，用于向用户说明“是否真的搜了、搜了几轮” */
export interface SearchDiagnostics {
	/** builtin：使用上游自带的搜索工具；custom：使用 Exa/Tavily/DeepSeek */
	mode: 'builtin' | 'custom';
	/** custom 模式下的搜索提供方 */
	provider?: string;
	/** 实际执行搜索的轮数 */
	rounds: number;
	/** 实际发出的搜索关键词 */
	queries: string[];
	/** 拿到来源链接的数量（内置搜索可能为 0，取决于厂商返回） */
	sources: number;
}

/** 题库查询信息 */
export interface SearchInformation {
	results: Result[];
	name: string;
	url?: string;
	/** 主页 */
	homepage?: string;
	/** 题目答案 */
	/** 请求响应内容 */
	response?: any;
	/** 请求发起内容 */
	data?: any;
	/** 搜索执行情况 */
	search?: SearchDiagnostics;
	/** 错误数据 */
	error?: string;
}

/**
 * 题库配置器
 */
export interface AnswererWrapper {
	/** 答题器请求路径 */
	url: string;
	/** 题库名字 */
	name: string;
	/** 题库网址 */
	homepage?: string;
	/** 请求数据 */
	data?: Record<string, any>;
	/** 请求方法 */
	method: 'post' | 'get';
	/**
	 * 定义 handler 中的参数类型
	 * @deprecated 该字段已废弃，使用 responseType 替代
	 */
	contentType?: 'json' | 'text';
	/** 定义 handler 中的参数类型 */
	responseType?: 'json' | 'text';
	/** 请求模式 */
	type: 'fetch' | 'GM_xmlhttpRequest';
	/** 附带请求头 */
	headers: Record<string, string>;
	/**
	 * 此选项是个字符串， 使用 [Function(string)](https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Reference/Global_Objects/Function) 构造方法进行解析生成方法
	 *
	 * 方法传入一个参数 : 请求获取到的文本 ，可以使用 contentType 定义文本类型
	 *
	 * 对返回的数据进行自定义解析
	 *
	 * 并且返回一个数组 : `[题目, 答案]`
	 *
	 * 或者二维数据 : `[[题目1, 答案1],[题目2, 答案2], ...`
	 *
	 * 如果搜不到则返回 undefined
	 *
	 * @example
	 *
	 * ```js
	 * {
	 *      handler: `return (res)=> res.code === 0 ? undefined : [res.question, undefined]`
	 * }
	 * ```
	 *
	 */
	handler: string;
}
