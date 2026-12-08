/**
 * 文件作用：把内置网关启动失败时的进程状态和本次新增日志归纳成可展示的原因。
 *
 * 网关进程退出后，Supervisor 会读取本次启动新增的日志，交给这里的规则识别
 * 端口被占用、权限不足、模块加载失败等常见问题，并生成中文提示。分类只依据
 * 日志文本，不访问网络，也不修改状态，便于单元测试。
 */

const FAILURE_PATTERNS = [
  {
    kind: 'gateway-port-in-use',
    pattern: /EADDRINUSE/,
    message: (listen) => `内置网关无法监听 ${listen}：端口已被占用或被系统保留。请换一个空闲端口，或结束占用该端口的进程。`,
  },
  {
    kind: 'gateway-port-permission',
    pattern: /EACCES|EPERM/,
    message: (listen) => `内置网关没有权限监听 ${listen}。请换一个端口；Windows 上还要检查系统保留的端口段。`,
  },
  {
    kind: 'gateway-listen-failed',
    pattern: /EADDRNOTAVAIL|EINVAL/,
    message: (listen) => `内置网关无法绑定 ${listen}：这个地址在本机不可用。请检查监听地址，或换一个端口。`,
  },
  {
    kind: 'gateway-module-failed',
    pattern: /ERR_MODULE_NOT_FOUND|Cannot find module|ERR_UNSUPPORTED_ESM_URL_SCHEME/,
    message: () => '内置网关程序加载失败，插件文件可能不完整，或 Node/Electron 版本不兼容。请重新安装插件后再试。',
  },
  {
    kind: 'gateway-run-as-node-failed',
    pattern: /ELECTRON_RUN_AS_NODE|RunAsNode/,
    message: () => 'DSH Desktop 的 Electron 没有以 Node 模式运行网关。请改用 dsh web，或检查 Electron 的 RunAsNode 设置。',
  },
  {
    kind: 'gateway-lock-timeout',
    pattern: /timed out waiting for lock/i,
    message: () => '等待其它 DSH 实例完成网关启动超时。请稍后重试；如果一直失败，检查状态目录下的 locks/gateway.lock。',
  },
]

/**
 * 根据本次启动新增的日志判断失败原因。
 * @param {object} options
 * @param {string[]|string} options.logLines - 本次启动新增的日志行，或整段日志文本。
 * @param {string} options.listen - 网关配置的监听地址，用于提示里显示端口。
 * @param {boolean} options.exited - 子进程是否已经退出；false 表示等待超时但进程仍在。
 * @returns {{kind: string, message: string}} 原因代码和可直接展示的中文提示。
 */
export function classifyGatewayFailure({ logLines = [], listen = '127.0.0.1:39770', exited = false } = {}) {
  const lines = Array.isArray(logLines) ? logLines : String(logLines ?? '').split('\n')
  const text = lines.filter(Boolean).join('\n')
  const target = String(listen || '127.0.0.1:39770')
  for (const entry of FAILURE_PATTERNS) {
    if (!entry.pattern.test(text)) continue
    return { kind: entry.kind, message: entry.message(target) }
  }
  if (text.trim()) {
    return {
      kind: 'gateway-process-exited',
      message: '内置网关进程启动失败并退出。请查看 gateway.log 中的错误信息。',
    }
  }
  if (exited) {
    return {
      kind: 'gateway-process-exited',
      message: '内置网关进程启动后立即退出，没有写出日志。可能是 DSH Desktop 的 Electron 不允许以 Node 模式运行（ELECTRON_RUN_AS_NODE），或被系统执行策略拦截。',
    }
  }
  return {
    kind: 'gateway-not-listening',
    message: `内置网关进程在 8 秒内没有监听 ${target}。请查看 gateway.log，确认端口和启动参数。`,
  }
}
