# dsh-mobile-remote

DSH bundle：把本机 DSH 实例通过本地内置网关发布到 Tailscale 或公网，提供 Basic Auth、`/dsh/vN` 路径、永久入口、二维码、内置只读 helper、实例固定和事件流。

## 安装

插件安装由 DSH 的插件管理器调用 pnpm 完成，需要 pnpm 10 或更高版本。没有 pnpm 时可以先执行 `npm install -g pnpm@10`，或使用 `corepack prepare pnpm@10 --activate`。

### 本地目录（需要克隆）

```bash
# 在 profile 所在机器上，需要 pnpm
dsh plugin --profile web add ~/project/dsh_mobile_plugin
```

### GitHub 仓库（不需要克隆）

```bash
dsh plugin --profile web add \
  "github:TDC-TangChaoBanLi/dsh_mobile_plugin"
```

也可以把同样的 spec 粘贴到 DSH 的 **Plugins → Add plugin**。DSH 会先检查 GitHub 是否可达，再交给 pnpm 安装。安装的是仓库源码；本包没有构建步骤，因此不需要额外的构建授权。

不写提交号时安装仓库默认分支的最新代码。需要可复现的版本时，可以自行在地址后追加提交号。这个包声明了 `"private": true`，它只阻止发布到 npm，不影响从 Git 安装。

### DSH Desktop

在 DSH Desktop 的 **Plugins → Add plugin** 中选择插件目录，或粘贴 GitHub spec。Desktop 使用自己的 profile，不要用 `--profile web` 安装。

DSH Desktop 退出或自动更新时，插件会结束自己启动的网关进程，避免桌面程序文件被占用导致更新无法安装；重新打开 Desktop 后网关会自动启动。普通 `dsh web` 下网关仍独立于 DSH 存活。

Windows 上 Tailscale 不在标准目录时，插件可能找不到 `tailscale.exe`。二选一：

- 设置用户环境变量 `DSH_MOBILE_TAILSCALE_BIN` 为 `tailscale.exe` 的完整路径，然后完全退出并重新启动 Desktop；
- 在 **Settings → DSH 移动端 → 环境** 卡片的“Tailscale 路径”输入框中填写并保存；
- 或在插件行配置 `tailscaleBin`。

Windows 上先按普通用户运行；如果页面报 `tailscale-permission`，再用管理员 PowerShell 手动添加 Serve 规则，或让 DSH 在管理员权限下运行。

安装后重启 DSH 生效；页面位于 **Settings → DSH 移动端**。

首次启动会自动写入 profile 的 `connection.trustedHosts`（设置 `autoTrustHost: false` 可关闭），之后每次启动无需再加 `--trusted-host`；页面按钮可重试，也可手动执行生成的命令。tailscale serve 还需要一次性 `sudo tailscale set --operator=$USER`。原因见 [docs/DETAIL.md](docs/DETAIL.md#一次性前提trusted-host-与操作员权限)。

## token 与永久链接

DSH 每次启动都会生成新的进程 token。插件不会把 token 固定下来：

- 直达链接包含当前 token，形如 `https://<入口>/dsh/v1/?token=<token>`，DSH 重启后失效。
- 永久入口形如 `https://<入口>/dsh/p/<配对密钥>/`，本身不包含 DSH token。
- 网关内置的 helper 收到永久入口请求时，读取 `instances/<id>.json` 中最新的 token URL，再返回 302。
- helper 的状态、token 和事件流要求 `X-DSH-Mobile-Secret`；网关 Basic Auth 不会替客户端注入配对密钥。
- 插件按 `settings.heartbeatMs`（默认 10 秒）刷新实例记录，因此 DSH 重启后永久入口会在下一次心跳后恢复。

永久入口里固定的是每台机器的配对密钥，不是 DSH token。它相当于一把 bearer 凭据，应当按密码对待；泄露后在页面点“立即更换永久入口”即可让所有旧链接和旧二维码失效。

端口和地址的固定名称见总仓库 [端口与地址名称](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/ports-and-urls.md)。Tailscale Funnel 只允许 443、8443、10000 三个端口，插件默认使用 8443，另外两个可以留给其他服务。

公网暴露的风险、隐藏安全配置、密码尝试锁定、限流熔断、安全告警和永久入口更换见总仓库 [公网暴露安全说明](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/public-exposure-security.md)。

完整的原理、单端口路径、内置网关、Windows/Linux/容器/WSL 教程和手机连接说明见 [docs/DETAIL.md](docs/DETAIL.md) 与总仓库 [公网接入](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/public-access.md)。总仓库文档：

- <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web>
- <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/install.md>
- <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/access-and-token.md>
- Android App 源码：<https://github.com/TDC-TangChaoBanLi/dsh_mobile_app>

## 实例固定

- 第一个登记的实例会自动固定；固定状态保存在 `config.json` 的 `pinnedInstanceIds`。
- 设置页可以固定/取消固定。未固定实例不会出现在 App 和外部入口；停止后记录会自动清理。
- 固定实例停止后保留为离线记录；永久入口仍可用，重新启动后自动恢复。

## 开发

```bash
scripts/verify.sh
node --check index.js
```

无构建步骤；Host 端为 ESM，浏览器端为 `window.__ModuleLoader__.load` 工厂。QR 编码器为 vendored MIT 代码（`vendor/qrcode.cjs`）。

## 结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 入口：状态、迁移、网关、事件、路由 |
| `src/` | 环境探测、状态、链接、QR、内置网关、隐藏安全策略、内置 helper、存活回收、迁移、路由、自启、发现 |
| `src/helper-app.js` | 网关进程内的只读 helper（状态、token、SSE、永久入口） |
| `gateway/gateway.mjs` | 内置单端口网关进程，同时提供 `/dsh/p` helper |
| `client.js` | Settings 页面的浏览器模块 |
| `locale/` | 插件标题/说明/详情元数据 |
| `docs/DETAIL.md` | 功能、安全、限制与排障 |

## 许可

插件代码未声明开源许可；vendored QR 编码器为 MIT，见 `vendor/QRCode-LICENSE.txt`。
