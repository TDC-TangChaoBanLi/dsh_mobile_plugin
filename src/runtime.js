/**
 * 文件作用：识别当前 DSH 进程的运行形态，供网关生命周期和测试使用。
 */

/**
 * 判断当前 Host 是否运行在 Electron 桌面端。
 *
 * DSH Desktop 以 ELECTRON_RUN_AS_NODE 模式把 Host 作为子进程运行，此时
 * `process.versions.electron` 和 `process.resourcesPath` 仍然存在；普通
 * `dsh web` 使用 Node 可执行文件，两者都不存在。
 *
 * @param {object} runtime 运行环境对象，默认使用当前进程；测试可传入模拟值。
 * @returns {boolean} 运行在 Electron 桌面端时为 true。
 */
export function isDesktopRuntime(runtime = process) {
  return Boolean(runtime?.versions?.electron || runtime?.resourcesPath)
}
