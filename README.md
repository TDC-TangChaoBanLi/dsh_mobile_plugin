# dsh-mobile-remote

DSH bundle：把本机 DSH 实例发布到 Tailscale tailnet，提供永久入口、二维码、只读 helper 和事件流，供手机浏览器与 Android App 使用。

## 安装（本地目录）

```bash
# 在 profile 所在机器上，需要 pnpm
dsh plugin --profile web add /path/to/dsh-mobile-remote
```

安装后重启 DSH 生效；页面位于 **Settings → DSH 移动端**。

首次启动会自动写入 profile 的 `connection.trustedHosts`（设置 `autoTrustHost: false` 可关闭），之后每次启动无需再加 `--trusted-host`；页面按钮可重试，也可手动执行生成的命令。tailscale serve 还需要一次性 `sudo tailscale set --operator=$USER`。原因见 [docs/DETAIL.md](docs/DETAIL.md#一次性前提trusted-host-与操作员权限)。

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
