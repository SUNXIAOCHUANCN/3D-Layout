/**
 * 测试环境垫片：zustand 的 persist 中间件默认读 `window.localStorage`
 * （见 zustand/esm/middleware.mjs 里 createJSONStorage(() => window.localStorage)）。
 * node 环境下既没有 window 也没有 localStorage，会每写一次状态就警告一次。
 * 这里给一个内存实现，让持久化 + migrate 路径也被真正走一遍。
 */
const memory = new Map<string, string>()

const storage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => { memory.set(key, value) },
  removeItem: (key: string) => { memory.delete(key) },
  clear: () => { memory.clear() },
  key: (index: number) => [...memory.keys()][index] ?? null,
  get length() { return memory.size },
} as Storage

Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
if (!('window' in globalThis)) {
  Object.defineProperty(globalThis, 'window', { value: { localStorage: storage }, configurable: true, writable: true })
} else {
  Object.defineProperty((globalThis as { window: { localStorage?: Storage } }).window, 'localStorage', { value: storage, configurable: true, writable: true })
}
