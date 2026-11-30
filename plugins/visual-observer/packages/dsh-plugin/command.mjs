import { resolve } from 'node:path'

/** Explicit scene commands use the configured scene connection, independent of chat cwd. */
export async function executeLayoutCommand({ agent, rawInput, signal }, options) {
  try {
    signal.throwIfAborted()
    const task = typeof rawInput === 'string' ? rawInput.trim() : ''
    if (!task) return { kind: 'error', text: '请在 /layout 后填写观察任务，例如：/layout 检查当前场景的通道。' }

    if (options.restrictWorkspace) {
      const cwd = await options.ensureDirectory(agent, signal)
      if (resolve(cwd).toLowerCase() !== resolve(options.workspaceRoot).toLowerCase()) {
        return { kind: 'error', text: `此连接启用了目录限制。当前目录：${cwd}；允许目录：${options.workspaceRoot}。` }
      }
    }

    await options.attach(agent, task)
    return { kind: 'success', text: '已连接专属主镜头，鸟瞰或当前镜头画面已随任务交付。' }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    let detail = error instanceof Error ? error.message : String(error)
    if (detail === 'fetch failed') detail = `无法连接场景服务 ${options.sceneUrl}，请确认 3D-Layout 已启动。`
    if (code === 'RENDERER_OFFLINE') detail += `。请打开 ${options.sceneUrl}，并保持场景页面开启；浏览器地址须与插件连接地址一致。`
    if (code === 'RENDER_TIMEOUT') detail += '。请等待场景资源加载完成后重试。'
    return { kind: 'error', text: `场景调查启动失败${code ? ` [${code}]` : ''}：${detail}` }
  }
}
