# DSH 移动端远程访问

把本机 DSH 实例通过 Tailscale Serve 暴露给同一 tailnet 的手机浏览器和 Android App。插件负责配置与守护，App 只读取状态和访问实例。

## 功能

- 自动探测平台、容器/WSL、Tailscale 安装与登录状态。
- 为 helper 和每个 DSH 实例分配独立 HTTPS 端口，写入 Tailscale Serve 映射；端口冲突自动后移，绝不使用 `tailscale serve reset`。
- 每个实例展示永久入口和带当前 token 的直达链接，附二维码与复制按钮。
- 机器级永久入口 `/p/<secret>/` 由 helper 302 到当前有效 token；DSH 重启后链接仍可用。
- helper 独立于 DSH 运行，只提供状态、token、事件流和重定向；没有远程写接口。
- 采集会话完成/异常与实例上下线事件，供 Android App 通知。
- 可选 Linux systemd 用户单元自启；其他平台给出手动配置说明。
- Tailscale 缺失、权限不足、HTTPS 未启用、容器无法操作宿主机时明确降级，不假装成功。

## 一次性前提：trusted-host 与操作员权限

Tailscale Serve 会保留原始 `Host`。DSH 0.2.2 的 Host/Origin 信任墙只接受 loopback、bind IP 或 `connection.trustedHosts` 中声明的 authority。

插件会在首次启动时检测当前 tailnet 域名并**自动写入**：通过 DSH 的 `configEditor` 把域名写入当前 profile 的 `connection.trustedHosts`。写入后**每次启动都不需要再加** `--trusted-host`；`connection` 会短暂重连。页面也提供“自动写入 trusted-host”按钮重试，并保留手动命令作为降级。设置插件行 `autoTrustHost: false` 可关闭自动写入。

```bash
--trusted-host <你的机器名>.<tailnet>.ts.net
```

不带端口的 entry 对任意端口生效，所以 Serve 端口变化不需要再改。自启单元也会自动带上该参数。

Tailscale Serve 还需要**一次性**把当前用户设为操作员：

```bash
sudo tailscale set --operator=$USER
```

没有这一步时插件会在接入卡片显示 `tailscale-permission`，不会写任何 Serve 规则。

## 使用

1. 安装 Tailscale，登录与手机相同的 tailnet，启用 MagicDNS 与 HTTPS 证书。
2. 安装本 bundle，重启 DSH；插件会自动写入 trusted-host，页面按钮可用于重试。
3. 打开 **Settings → DSH 移动端**：
   - 环境卡片确认 Tailscale 正常；
   - 接入卡片完成剩余步骤；
   - 在实例卡片复制永久入口或扫码。
4. 手机连接 Tailscale 后打开永久入口，保存为书签/主屏幕。
5. Android App 扫描机器级二维码配对；之后从仪表盘进入实例。

## 安全模型

- 只通过 tailnet 暴露；不使用 Funnel、不开放公网。
- 每台机器一个 32 字节配对密钥，只存在于状态目录的 `config.json`（0600）；可在页面一键轮换，旧链接立即失效。
- 永久链接把密钥放在路径中（自包含），依赖 tailnet 信任边界；页面与 App 都不在日志中输出密钥。
- helper 仅监听 `127.0.0.1`，经 Tailscale Serve 暴露；除 `/healthz` 外全部要求 Bearer 密钥。重定向响应带 `Referrer-Policy: no-referrer`，避免密钥经 referrer 泄漏给 DSH。
- App 端密钥用 Android Keystore AES-GCM 加密存放在 `noBackupFilesDir`，卸载即清除。

## 配置与状态

状态目录默认 `~/.dsh-mobile-remote`，可用 `DSH_MOBILE_STATE_DIR` 覆盖：

```
config.json        机器 id、密钥、名称、端口、默认实例
instances/<id>.json 每个 DSH 进程的心跳记录
serve.json         本插件拥有的 Serve 映射
events.jsonl       会话/实例事件
helper.json         helper 进程信息
autostart.json     自启记录
```

## 已知限制

- 真实远程访问依赖 Tailscale 已安装且登录；插件不会替你安装或登录。
- 自启一键启用目前只在 Linux systemd 用户会话中实现；Windows/macOS 需要手动创建启动项。
- 若 DSH 以 systemd 服务运行且使用默认 `KillMode=control-group`，插件 `spawn` 的 helper 会随服务停止；请启用 helper 自启单元，或把 DSH 服务改为 `KillMode=process`。
- 永久链接的 helper 端口一旦变化，旧二维码需要重新配对；实例端口变化不影响永久链接。
- 插件卸载不会自动清理 Serve/helper；请在页面点“清理”或按文档手动移除。
- 仅面向单用户 tailnet；不提供多用户权限体系。
