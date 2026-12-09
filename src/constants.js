/**
 * 文件作用：集中定义单端口模型里固定使用的路径、端口和地址名称。
 *
 * 这些名称同时用于运行时计算、配置默认值和文档，避免同一个端口或路径在多处
 * 各写一份字面量后相互漂移。
 */

/** helper 的公开基础路径；helper 现在由网关进程内置，但仍使用同一路径。 */
export const HELPER_BASE_PATH = '/dsh/p'

/** 实例路径前缀；实例路径本身是 v1、v2 等。 */
export const INSTANCE_PATH_PREFIX = '/dsh'

/** 内置网关默认监听地址。 */
export const DEFAULT_GATEWAY_LISTEN = '127.0.0.1:39770'

/** 网关进程与内置 helper 的共享版本号；gateway.pid 用它识别旧进程。 */
export const GATEWAY_VERSION = '0.4.0'

/** gateway.json 的 schema 版本。 */
export const GATEWAY_CONFIG_VERSION = 2

/** DSH 的默认回环端口，仅用于展示和发现，不参与网关目标固定。 */
export const DEFAULT_DSH_PORT = 3080

/** Tailscale Serve 默认公网 HTTPS 端口。 */
export const DEFAULT_TAILSCALE_SERVE_PORT = 443

/** Tailscale Funnel 默认公网 HTTPS 端口。 */
export const DEFAULT_TAILSCALE_FUNNEL_PORT = 8443

/** Tailscale Funnel 只允许这三个公网 HTTPS 端口。 */
export const TAILSCALE_FUNNEL_PORTS = [443, 8443, 10000]
