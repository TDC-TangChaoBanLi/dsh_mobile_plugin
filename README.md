# dsh-mobile-remote

DSH bundle：把本机 DSH 实例发布到 Tailscale tailnet，提供永久入口、二维码、只读 helper 和事件流，供手机浏览器与 Android App 使用。

## 安装

### 本地目录

```bash
# 在 profile 所在机器上，需要 pnpm
dsh plugin --profile web add ~/project/dsh_mobile_plugin
```

### GitHub 仓库

```bash
dsh plugin --profile web add \
  "github:TDC-TangChaoBanLi/dsh_mobile_plugin#<40 位提交号>"
```

也可以把同样的 spec 粘贴到 DSH 的 **Plugins → Add plugin**。DSH 会先检查 GitHub 是否可达，再交给 pnpm 安装。安装的是仓库源码；本包没有构建步骤，因此不需要额外的构建授权。

建议固定完整的 40 位提交号。使用分支名或标签虽然也能安装，但后续推送会改变实际运行的代码，而且 DSH 不会把这种安装标记为可更新。这个包声明了 `"private": true`，它只阻止发布到 npm，不影响从 Git 安装。

### DSH Desktop

在 DSH Desktop 的 **Plugins → Add plugin** 中选择插件目录，或粘贴 GitHub spec。Desktop 使用自己的 profile，不要用 `--profile web` 安装。

Windows 上 Tailscale 不在标准目录时，插件可能找不到 `tailscale.exe`。二选一：

- 设置用户环境变量 `DSH_MOBILE_TAILSCALE_BIN` 为 `tailscale.exe` 的完整路径，然后完全退出并重新启动 Desktop；
- 在 **Settings → DSH 移动端 → 环境** 卡片的“Tailscale 路径”输入框中填写并保存；
- 或在插件行配置 `tailscaleBin`。

Windows 上先按普通用户运行；如果页面报 `tailscale-permission`，再用管理员 PowerShell 手动添加 Serve 规则，或让 DSH 在管理员权限下运行。

安装后重启 DSH 生效；页面位于 **Settings → DSH 移动端**。

首次启动会自动写入 profile 的 `connection.trustedHosts`（设置 `autoTrustHost: false` 可关闭），之后每次启动无需再加 `--trusted-host`；页面按钮可重试，也可手动执行生成的命令。tailscale serve 还需要一次性 `sudo tailscale set --operator=$USER`。原因见 [docs/DETAIL.md](docs/DETAIL.md#一次性前提trusted-host-与操作员权限)。

## token 与永久链接

DSH 每次启动都会生成新的进程 token。插件不会把 token 固定下来：

- 直达链接包含当前 token，形如 `https://<主机>:<端口>/?token=<token>`，DSH 重启后失效。
- 永久入口形如 `https://<主机>/p/<配对密钥>/`，本身不包含 DSH token。
- helper 收到永久入口请求时，读取 `instances/<id>.json` 中最新的 token URL，再返回 302。
- 插件按 `settings.heartbeatMs`（默认 10 秒）刷新实例记录，因此 DSH 重启后永久入口会在下一次心跳后恢复。

永久入口里固定的是每台机器的配对密钥，不是 DSH token。它相当于一把 bearer 凭据，应当按密码对待；泄露后在页面轮换密钥即可让所有旧链接失效。

更完整的说明见总仓库文档：

- <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/access-and-token.md>
- <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/install.md>

## 开发

```bash
scripts/verify.sh
node --check index.js
```

无构建步骤；Host 端为 ESM，浏览器端为 `window.__ModuleLoader__.load` 工厂。QR 编码器为 vendored MIT 代码（`vendor/qrcode.cjs`）。

## 结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 入口：状态、helper、Serve、事件、路由 |
| `src/` | 环境探测、状态、链接、QR、Serve、自启、发现 |
| `helper/helper.mjs` | 独立只读 helper 进程 |
| `client.js` | Settings 页面的浏览器模块 |
| `locale/` | 插件标题/说明/详情元数据 |
| `docs/DETAIL.md` | 功能、安全、限制与排障 |

## 许可

插件代码未声明开源许可；vendored QR 编码器为 MIT，见 `vendor/QRCode-LICENSE.txt`。
