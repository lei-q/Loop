/** 页面类型：由知识上下文标注在页面图节点上，安全治理据此收紧或放宽判定；null 表示未知。 */
export type PageKind = "checkout" | "payment" | "compose" | "chat" | "search" | null;

/**
 * 会放宽守卫判定的页面类型（例如搜索页上的回车按搜索放行）。
 * 这类类型只在页面指纹精确匹配时生效；相似匹配到的节点只能用来收紧判定。
 */
export const LOOSENING_KINDS: ReadonlySet<PageKind> = new Set<PageKind>(["search"]);
