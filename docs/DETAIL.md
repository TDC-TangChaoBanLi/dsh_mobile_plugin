# DSH 移动端远程访问

把本机 DSH 实例通过 Tailscale Serve 暴露给同一 tailnet 的手机浏览器和 Android App。插件负责配置与守护，App 只读取状态和访问实例。

## 功能

- 自动探测平台、容器/WSL、Tailscale 安装与登录状态。
- 为 helper 和每个 DSH 实例分配独立 HTTPS 端口，写入 Tailscale Serve 映射；端口冲突自动后移，绝不使用 `tailscale serve reset`。
- 每个实例展示永久入口和带当前 token 的直达链接，附二维码与复制按钮。
- 机器级永久入口 `/p/<secret>/` 由 helper 302 到当前有效 token；DSH 重启后链接仍可用。
- helper 独立于 DSH 运行，只提供状态、token、事件流和重定向；没有远程写接口。
- 采集会话完成/异常、等待用户处理（提问、计划审阅、授权）与实例上下线事件，供 Android App 通知。
- 可选 Linux systemd 用户单元自启；其他平台给出手动配置说明。
- Tailscale 缺失、权限不足、HTTPS 未启用、容器无法操作宿主机时明确降级，不假装成功。

## 永久链接与 token

DSH 每个进程启动时生成新的 launch token。插件不固定 token，也不把旧 token 当成永久凭证：

- 直达链接 `https://<主机>:<端口>/?token=<token>` 使用当前进程的 token，DSH 重启后失效。
- 永久入口 `https://<主机>/p/<配对密钥>/` 只包含每台机器的配对密钥，不包含 DSH token。
- 插件按 `settings.heartbeatMs`（默认 10 秒）把当前 token URL 写入 `instances/<id>.json`。
- helper 收到 `/p/<secret>/` 请求时读取该记录，返回 302，`Location` 指向最新的 token URL。
- 因此永久入口在 DSH 重启后仍可用，但依赖 helper 持续运行、配对密钥不变、helper 的 HTTPS 端口不变。

配对密钥是 32 字节随机值的 URL 安全 Base64 编码，等价于一把 bearer 凭据。任何拿到完整永久链接的人，只要在 tailnet 内，就能换到当前 token。泄露后应在页面轮换密钥；轮换会让所有旧链接和旧二维码立即失效。

helper 还提供按需读取的 token 接口：

```text
GET /v1/instances/<id>/token
Authorization: Bearer <配对密钥>
```

App 在打开实例前调用该接口取得最新 token，不把 token 写入持久化存储。helper 不会主动把 token 推送到手机；按需拉取更简单，也减少凭据暴露面。


## 一次性前提：trusted-host 与操作员权限

Tailscale Serve 会保留原始 `Host`。DSH 0.2.2 的 Host/Origin 信任墙只接受 loopback、bind IP 或 `connection.trustedHosts` 中声明的 authority。

插件会在首次启动时检测当前 tailnet 域名并**自动写入**：通过 DSH 的 `configEditor` 把域名写入当前 profile 的 `connection.trustedHosts`。写入后**每次启动都不需要再加** `--trusted-host`；`connection` 会短暂重连。页面也提供“自动写入 trusted-host”按钮重试，并保留手动命令作为降级。设置插件行 `autoTrustHost: false` 可关闭自动写入。

```bash
--trusted-host <你的机器名>.<tailnet>.ts.net
```

不带端口的 entry 对任意端口生效，所以 Serve 端口变化不需要再改。自启单元也会自动带上该参数。

Tailscale Serve 的权限准备按系统区分：

- **Linux**：执行一次 `sudo tailscale set --operator=$USER`，之后当前用户可以直接运行 `tailscale serve`。没有这一步时插件会在接入卡片显示 `tailscale-permission`，不会写任何 Serve 规则。
- **Windows**：不需要 `tailscale set --operator`。先按普通用户运行；`tailscale serve` 的写权限取决于 Tailscale 版本和安装方式，1.104.7 的普通用户可以直接写入。如果页面报 `tailscale-permission`，再用管理员 PowerShell 手动添加 Serve 规则，或让 DSH 在管理员权限下运行。DSH Desktop 从开始菜单或托盘正常启动即可，不要默认整个 Desktop 以管理员身份运行。
- **Windows 的 Tailscale 路径**：插件按页面“环境”卡片中的路径、`tailscaleBin`、`DSH_MOBILE_TAILSCALE_BIN`、`PATH`、`C:\Program Files\Tailscale\tailscale.exe` 的顺序查找。非标准安装目录可在页面填写，或设置前两项之一，并完全重启 DSH Desktop。
- **WSL**：插件在 DSH 所在环境执行 `tailscale`。如果 Tailscale 只装在 Windows，WSL 里没有 `tailscale` 命令，插件会报告 `tailscale-missing`；请在 WSL 内安装 Linux 版 Tailscale 并登录，或者把 DSH 放到 Windows 上运行。Windows 上的 Serve 规则不会自动由 WSL 插件管理。

## 使用

1. 安装 Tailscale，登录与手机相同的 tailnet，启用 MagicDNS 与 HTTPS 证书。
2. 安装本 bundle，重启 DSH；插件会自动写入 trusted-host，页面按钮可用于重试。
3. 打开 **Settings → DSH 移动端**：
   - 环境卡片确认 Tailscale 正常；
   - 接入卡片完成剩余步骤；
   - 在实例卡片复制永久入口或扫码。
4. 手机连接 Tailscale 后打开永久入口，保存为书签/主屏幕。
5. Android App 扫描机器级二维码配对；之后从仪表盘进入实例。

### Tailscale 控制台

MagicDNS 和 HTTPS 证书只能在 Tailscale 控制台启用，插件只检测状态，不会修改控制台：

1. 打开 <https://login.tailscale.com/admin/dns>，在 **MagicDNS** 区域开启开关并保存。
2. 在同一页面的 **HTTPS Certificates** 区域点 **Enable HTTPS**，按提示确认；按钮不可用时先完成 MagicDNS。
3. 打开 <https://login.tailscale.com/admin/machines>，确认运行 DSH 的机器在线；点开机器可以看到 DNS 名称，形如 `<机器名>.<tailnet>.ts.net`。
4. 自定义过访问控制时，在 <https://login.tailscale.com/admin/acls> 确认手机可以访问这台机器和实际使用的 Serve 端口；默认 allow all 不需要修改。

非手动模式下，插件设置页的“Tailscale 控制台配置”卡片会显示同样的步骤、直达链接和当前检测到的缺失项。

## 安全模型

- 只通过 tailnet 暴露；不使用 Funnel、不开放公网。
- 每台机器一个 32 字节配对密钥，只存在于状态目录的 `config.json`（0600）；可在页面一键轮换，旧链接立即失效。
- 永久链接把密钥放在路径中（自包含），依赖 tailnet 信任边界；页面与 App 都不在日志中输出密钥。
- helper 仅监听 `127.0.0.1`，经 Tailscale Serve 暴露；除 `/healthz` 外全部要求 Bearer 密钥。重定向响应带 `Referrer-Policy: no-referrer`，避免密钥经 referrer 泄漏给 DSH。
- App 端密钥用 Android Keystore AES-GCM 加密存放在 `noBackupFilesDir`，卸载即清除。

## 配置与状态

插件行支持以下配置：

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 设为 `false` 时不启动插件 |
| `autoTrustHost` | `true` | 启动时自动写 `connection.trustedHosts` |
| `stateDirectory` | `~/.dsh-mobile-remote` | 状态目录；环境变量 `DSH_MOBILE_STATE_DIR` 优先 |
| `tailscaleBin` | 自动探测 | `tailscale.exe` 或 `tailscale` 的完整路径；用于 Desktop 或非标准安装目录。也可以在页面“环境”卡片中填写，页面值优先 |

状态目录默认 `~/.dsh-mobile-remote`，可用 `DSH_MOBILE_STATE_DIR` 覆盖：

```
config.json        机器 id、密钥、名称、端口、默认实例
instances/<id>.json 每个 DSH 进程的心跳记录
serve.json         本插件拥有的 Serve 映射
events.jsonl       会话/实例事件
helper.json         helper 进程信息
autostart.json     自启记录
```

`events.jsonl` 当前包含：

- `session.completed`：会话正常结束；
- `session.anomaly`：会话异常结束；
- `session.waiting`：会话等待用户处理，`reason` 为 `question`（回答问题）、`plan`（审阅计划）或 `approval`（授权确认）；
- `instance.online` / `instance.offline`：实例上下线；
- `helper.started`：helper 启动。

## 手动模式

有些环境里 DSH 看不到 Tailscale，例如 Windows 上运行 Tailscale、WSL 里运行 `dsh web`。
此时插件无法自动探测 tailnet 或写 Serve。手动模式用于这种情况：在插件页面填写外部已经
配置好的公网信息，插件用它生成永久入口、实例直达链接和二维码，但**不会调用 Tailscale**。

需要填写：

- 公网主机名，例如 `desktop.tailxxxx.ts.net`；
- helper 的 HTTPS 端口（外部 Serve 使用的端口）；
- 当前实例的 HTTPS 端口（外部 Serve 使用的端口）。

插件页面还会显示：

- helper 本地端口（helper 实际监听的端口，Serve 目标要指向它）；
- 当前 DSH 端口（实例 Serve 目标要指向它）；
- 需要在有 Tailscale 的机器上执行的两条 Serve 规则。

两条规则都必须存在：

```text
https://<公网主机>:<helper HTTPS 端口> -> http://<target-address>:<helper 本地端口>
https://<公网主机>:<实例 HTTPS 端口> -> http://<target-address>:<当前 DSH 端口>
```

只转发实例端口时，二维码会生成，但 App 无法通过 helper 完成配对。`target-address` 必须是
Tailscale 所在机器能够访问到的地址；如果目标机器访问不到 WSL/容器里的回环端口，需要先做
端口转发或使用 mirrored 网络。

手动模式下：

- 不会执行 `tailscale status` 或 `tailscale serve`；
- 不会自动删除外部 Serve 规则；
- 每个实例单独填写自己的实例 HTTPS 端口；helper 端口是整台机器共享的；
- 关闭手动模式后恢复自动探测和 Serve 对账。

手动配置保存在 `config.json` 的 `settings.manual`：

```json
{
  "enabled": true,
  "host": "desktop.tailxxxx.ts.net",
  "helperHttpsPort": 10001,
  "instanceHttpsPorts": { "<实例 id>": 10000 }
}
```

## 已知限制

- 真实远程访问依赖 Tailscale 已安装且登录；插件不会替你安装或登录。
- 自启一键启用目前只在 Linux systemd 用户会话中实现；Windows/macOS 需要手动创建启动项。
- 若 DSH 以 systemd 服务运行且使用默认 `KillMode=control-group`，插件 `spawn` 的 helper 会随服务停止；请启用 helper 自启单元，或把 DSH 服务改为 `KillMode=process`。
- 永久链接的 helper 端口一旦变化，旧二维码需要重新配对；实例端口变化不影响永久链接。
- 插件卸载不会自动清理 Serve/helper；请在页面点“清理”或按文档手动移除。
- 仅面向单用户 tailnet；不提供多用户权限体系。
