// Shared across separately loaded extension instances, including /reload.
const STATUSLINE_FACTORY = Symbol.for("pi-frame/statusline/editor-factory");
const BOX_RENDER_ACTIVE = Symbol.for("pi-frame/statusline/box-render-active");

const globalRegistry = globalThis as unknown as Record<symbol, number | undefined>;

export interface StatuslineFactoryMeta {
	readonly active: () => boolean;
	readonly inner: unknown;
}

export function getStatuslineFactoryMeta(factory: unknown): StatuslineFactoryMeta | undefined {
	if (typeof factory !== "function") return undefined;
	const meta = Reflect.get(factory, STATUSLINE_FACTORY) as Partial<StatuslineFactoryMeta> | undefined;
	if (!meta || typeof meta.active !== "function") return undefined;
	return meta as StatuslineFactoryMeta;
}

export function markStatuslineFactory<T extends Function>(factory: T, meta: StatuslineFactoryMeta): T {
	Object.defineProperty(factory, STATUSLINE_FACTORY, { value: meta });
	return factory;
}

export function isInsideBoxRender(): boolean {
	return (globalRegistry[BOX_RENDER_ACTIVE] ?? 0) > 0;
}

export function withBoxRenderGuard<T>(fn: () => T): T {
	globalRegistry[BOX_RENDER_ACTIVE] = (globalRegistry[BOX_RENDER_ACTIVE] ?? 0) + 1;
	try {
		return fn();
	} finally {
		globalRegistry[BOX_RENDER_ACTIVE] = Math.max(0, (globalRegistry[BOX_RENDER_ACTIVE] ?? 1) - 1);
	}
}
