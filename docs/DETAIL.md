# DSH 移动端远程访问

把电脑上的 DSH 实例通过 Tailscale 私有网络发布给同一 tailnet 的手机浏览器和 Android App。插件负责分配端口、写 Tailscale Serve 规则、生成永久入口和二维码；helper 独立运行，负责永久入口跳转、状态和事件；App 负责配对、打开实例和接收通知。

## 仓库与下载

| 内容 | 地址 |
| --- | --- |
| 主仓库（文档、脚本、集成） | <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web> |
| 插件仓库（DSH 插件与 helper） | <https://github.com/TDC-TangChaoBanLi/dsh_mobile_plugin> |
| Android App 源码 | <https://github.com/TDC-TangChaoBanLi/dsh_mobile_app> |
| Android App 下载 | <https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/releases> |

插件安装地址固定使用插件仓库：

```text
github:TDC-TangChaoBanLi/dsh_mobile_plugin
```

不要把主仓库地址当成插件地址，主仓库根目录不是插件包。

## 原理

可以记成：**4 个端口 + 1 个 helper + 1 个 DSH**；整条链路是 **DSH + 本插件 + Tailscale + App**。一台电脑上通常是 1 个 DSH 实例和 1 个 helper，插件运行在 DSH 进程内；电脑上还需要 Tailscale；手机安装 Tailscale 和 DSH Mobile App。

### 四个端口

| 端口 | 默认值 | 监听位置 | 手机能否直接访问 | 作用 |
| --- | --- | --- | --- | --- |
| DSH 本地端口 | 3080 | 电脑回环地址 | 否 | DSH Web 实际监听的端口 |
| helper 本地端口 | 39765 | 电脑回环地址 | 否 | helper 实际监听的端口；被占用时自动改用空闲端口 |
| 实例 HTTPS 端口（映射后） | 8443 | Tailscale Serve | 是 | 手机访问 DSH 的映射后端口 |
| helper HTTPS 端口（映射后） | 443 | Tailscale Serve | 是 | 手机访问 helper 的映射后端口 |

本地端口只在本机回环地址上监听，手机不能直接访问；HTTPS 端口由 Tailscale Serve 映射后暴露给 tailnet。手机看到的地址始终是 `https://<tailnet 主机名>:<HTTPS 端口>/`。

两个 HTTPS 端口是**映射后**的端口，不是本地端口，必须不同。插件自动模式下按 helper `443`、实例 `8443` 的顺序分配；端口被占用时会换到下一个空闲端口，页面会显示实际值。

### 数据流

```text
手机 App / 手机浏览器
        │  同一 Tailscale 账号的加密隧道
        ▼
电脑上的 Tailscale Serve
        ├─ https://<tailnet 主机名>:8443  ->  http://127.0.0.1:<DSH 本地端口>
        └─ https://<tailnet 主机名>:443   ->  http://127.0.0.1:<helper 本地端口>
```

各部分职责：

- **DSH**：提供 Web 界面，默认只监听回环地址。
- **插件**：运行在 DSH 内，探测 Tailscale、分配端口、写入 Serve 规则、记录当前 token、生成永久入口和二维码、采集会话事件。
- **helper**：独立的 Node 进程，脱离 DSH 存活；提供状态、token、事件流和永久入口 302，没有远程写接口。
- **Tailscale**：提供加密隧道和 Tailscale Serve，把 tailnet 的 HTTPS 端口转发到电脑本地端口。
- **App**：扫码配对，向 helper 读取当前 token，用内置 WebView 打开 DSH，并在后台接收通知。

同一台电脑运行多个 DSH 实例时，helper 仍然只有一个；每个 DSH 实例各有自己的实例 HTTPS 端口，helper HTTPS 端口由这些实例共享。

## 功能

- 自动探测平台、容器/WSL、Tailscale 安装与登录状态。
- 为 helper 和每个 DSH 实例分配独立 HTTPS 端口，写入 Tailscale Serve 映射；端口冲突自动后移，绝不使用 `tailscale serve reset`。
- 每个实例展示永久入口和带当前 token 的直达链接，附二维码与复制按钮。
- 机器级永久入口 `/p/<secret>/` 由 helper 302 到当前有效 token；DSH 重启后链接仍可用。
- helper 独立于 DSH 运行，只提供状态、token、事件流和重定向；没有远程写接口。
- helper 未运行或健康检查失败时，顶部“接入状态”不会显示“全部就绪”，而是列出具体原因并提示重启 helper。
- 采集会话完成/异常、等待用户处理（提问、计划审阅、授权）与实例上下线事件，供 Android App 通知。
- 可选 Linux systemd 用户单元自启；其他平台给出手动配置说明。
- Tailscale 缺失、权限不足、HTTPS 未启用、容器无法操作宿主机时明确降级，不假装成功。

## 前提

- 电脑已安装 DSH，版本在 `>=0.2.2-rc.5 <0.3.0` 范围内。
- 电脑和手机使用同一个 Tailscale 账号。
- Tailscale 控制台已开启 MagicDNS 和 HTTPS 证书。
- 手机是 Android 8.0 或更高版本。
- Linux 和 WSL 安装插件需要 Node.js 22 或更高，以及 pnpm 10；Windows 桌面版通过插件界面安装时不需要单独安装 pnpm。

## 快速开始

1. 电脑安装 Tailscale 并登录。
2. 打开 <https://login.tailscale.com/admin/dns>，开启 **MagicDNS** 和 **HTTPS Certificates**。
3. 给 DSH 安装插件，重启 DSH。
4. 打开 DSH 的 **Settings → DSH 移动端**，确认“接入状态”没有红色错误。
5. 手机安装 Tailscale 和 DSH Mobile，扫描页面上的永久入口二维码。
6. 设置手机和 App 的电池优化、通知权限。

## Windows 桌面版

面向不熟悉命令行的用户，按顺序操作即可。只有页面提示权限不足时，才需要打开一次管理员 PowerShell。

1. 打开 <https://tailscale.com/download/windows>，下载并安装 Tailscale。
2. 在系统托盘打开 Tailscale，点登录，用与手机相同的账号登录；托盘显示 **Connected** 即可。
3. 打开 <https://login.tailscale.com/admin/dns>：
   - 在 **MagicDNS** 区域打开开关并保存；
   - 在 **HTTPS Certificates** 区域点 **Enable HTTPS**，按提示确认。
4. 打开 <https://login.tailscale.com/admin/machines>，找到运行 DSH 的电脑，确认状态为 **Connected**，记下 **DNS name**，形如 `desktop.tailxxxx.ts.net`。
5. 打开 DSH Desktop，进入 **插件（Plugins）→ 添加插件（Add plugin）→ Git 仓库**。
6. 粘贴 `github:TDC-TangChaoBanLi/dsh_mobile_plugin`，确认添加，然后重启 DSH Desktop。
7. 打开 **Settings → DSH 移动端**：
   - “接入状态”应显示“全部就绪”；
   - “Helper 守护进程”应显示“运行中”；
   - 实例卡片应出现“永久入口”和二维码。
8. 如果页面提示找不到 Tailscale：
   - 先确认 Tailscale 托盘显示 **Connected**；
   - 在 **环境** 卡片的“Tailscale 路径”填写 `C:\Program Files\Tailscale\tailscale.exe` 并保存；
   - 仍然找不到时，完全退出 DSH Desktop 再重新打开。
9. 如果页面提示权限不足：
   - 先记下插件页面显示的 helper HTTPS 端口、实例 HTTPS 端口、helper 本地端口和 DSH 本地端口；
   - 关闭 DSH Desktop；
   - 右键 PowerShell，选择“以管理员身份运行”；
   - 按记下的实际端口执行下面两条命令（端口不要照抄示例）；
   - 再以普通用户启动 DSH Desktop，点“重新检测”，插件会复用目标匹配的规则。

```powershell
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=<helper HTTPS 端口> http://127.0.0.1:<helper 本地端口>
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=<实例 HTTPS 端口> http://127.0.0.1:<DSH 本地端口>
```

10. 继续看本文的“手机扫码连接”。

Windows 上 `tailscale serve` 的写权限取决于 Tailscale 版本和安装方式。多数版本普通用户可以写入；只有报权限错误时才用管理员 PowerShell。不要默认让整个 DSH Desktop 以管理员身份运行。

## Linux

在 DSH 所在的 Linux 系统中执行。

### 安装 Tailscale

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale set --operator=$USER
tailscale status
```

`tailscale up` 会输出登录链接，用与手机相同的账号登录；`tailscale status` 显示 `Running` 或 `Connected` 即可。`tailscale set --operator=$USER` 只需执行一次，用来允许当前用户写 Serve 规则。

### 安装插件

先确认 Node.js 是 22 或更高，并安装 pnpm 10：

```bash
node --version
npm install -g pnpm@10
pnpm --version
```

没有 npm 时也可以用 Node 自带的 corepack：

```bash
corepack enable
corepack prepare pnpm@10 --activate
```

安装插件并重启 DSH：

```bash
dsh plugin --profile web add "github:TDC-TangChaoBanLi/dsh_mobile_plugin"
```

重启后打开 **Settings → DSH 移动端**。插件会自动探测 tailnet、分配端口并写 Serve 规则。

### 端口和检查

DSH 默认监听 3080。如果 3080 已被占用，DSH 不会自动换端口，可以用：

```bash
dsh --profile web --port 0
```

`--port 0` 让操作系统选择空闲端口；插件会自动读取实际端口。检查 Serve 规则：

```bash
tailscale serve status
```

页面出现 `tailscale-permission` 时，重新执行一次 `sudo tailscale set --operator=$USER`，然后点“重新检测”。

## Linux 容器

容器里运行 DSH 时，先决定 Tailscale 放在哪里。推荐 **使用宿主机的 Tailscale**，这样手机仍然访问宿主机这个 tailnet 节点，插件也能正常写 Serve 规则。

### 方案 A：使用宿主机的 Tailscale（推荐）

宿主机上先确认：

```bash
tailscale status
ls -l /var/run/tailscale/tailscaled.sock
```

用 rootful Podman 或 Docker 启动容器，关键是**共享宿主机网络**，并把 Tailscale 的控制 socket 和命令行工具挂进容器：

```bash
sudo podman run -d --name dsh-ubuntu \
  --network host \
  --security-opt label=disable \
  -v /var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock \
  -v /usr/bin/tailscale:/usr/local/bin/tailscale:ro \
  -v dsh-ubuntu-home:/root \
  ubuntu:24.04
```

Docker 把 `podman` 换成 `docker` 即可。各参数的作用：

- `--network host`：容器和宿主机共用回环地址，Tailscale Serve 的 `http://127.0.0.1:<端口>` 才能到达容器里的 DSH 和 helper。
- `--security-opt label=disable`：Fedora 等启用 SELinux 的系统需要它来访问挂载的 Tailscale socket；只对可信镜像使用。
- `-v .../tailscaled.sock`：让容器里的 `tailscale` 命令操作宿主机的 Tailscale。
- `-v /usr/bin/tailscale:...:ro`：直接使用宿主机的 Tailscale 命令行工具，不需要在容器内重装；宿主机先用 `command -v tailscale` 确认路径。
- 使用宿主机 socket 时，**不要在容器里执行 `tailscale up`**；容器只是借用宿主机的 Tailscale。
- 容器以 root 运行最简单；rootless 容器需要额外处理 UID 映射和 socket 权限。

进入容器：

```bash
sudo podman exec -it dsh-ubuntu bash
```

Docker 把 `podman exec` 换成 `docker exec`。进入容器后验证：

```bash
tailscale status
tailscale serve status
```

能看到宿主机的 tailnet 和现有 Serve 规则，说明配置成功。之后在容器内安装 DSH、Node.js、pnpm 和插件，安装方式与 Linux 相同。

注意：

- 宿主机和容器共用端口，不能都使用 3080。宿主机用 3080 时，容器里的 DSH 用 3081 等端口。
- helper 本地端口被占用时会自动换成空闲端口，不需要手动指定。
- 两个 DSH 各自使用自己的 `HOME` 和 profile；不要把宿主机的 `~/.dsh` 或 `~/.dsh-mobile-remote` 挂进容器，否则实例状态和配对密钥会互相覆盖。
- 两个插件都写同一个 Tailscale Serve 列表，会自动避开已占用的 HTTPS 端口。

### 方案 B：在容器内安装 Tailscale

也可以让容器成为 tailnet 里的另一个节点。容器内需要安装并登录 Tailscale，并具备 TUN 设备或使用 userspace 网络，通常需要：

```bash
--device /dev/net/tun --cap-add NET_ADMIN
```

在容器内启动 tailscaled、执行 `tailscale up` 并登录后，插件按正常 Linux 方式工作。手机访问的是容器节点的主机名，不是宿主机的主机名；配置更复杂，只在确实需要独立节点时使用。

### 不使用 host 网络

bridge 网络下，容器里的 `127.0.0.1` 不是宿主机回环地址，宿主机上的 Tailscale Serve 无法直接到达。常见做法：

- 在容器内用 `socat` 把容器网卡端口转发到 DSH 回环端口，再把容器端口发布到宿主机；
- 或者让 DSH 绑定容器网卡地址，Serve 目标写宿主机可达的容器地址；
- 或者使用插件手动模式，填写宿主机实际可达的地址和端口。

完整示例见主仓库的 [开发与高级部署](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/development.md#不使用-host-网络时)。

## WSL

插件在 **DSH 所在的环境**执行 `tailscale`。DSH 在 WSL，就要在 WSL 里安装 Tailscale；如果 Tailscale 只装在 Windows，就必须使用手动模式。

### 方案 A：在 WSL 内安装 Tailscale（推荐）

在 **WSL 终端**执行：

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale set --operator=$USER
tailscale status
```

如果 `tailscale up` 提示 tailscaled 没有运行，先按提示启动 tailscaled；WSL 没启用 systemd 时先启用 systemd 再重试。

确认 `tailscale status` 显示 `Running` 或 `Connected` 后，重启 WSL 里的 DSH。插件会把 WSL 这个节点发布到 tailnet，手机访问 **WSL 节点**的主机名。同一台电脑同时出现 Windows 和 WSL 两个 Tailscale 节点是正常的。

### 方案 B：只用 Windows 的 Tailscale（手动配置）

这样插件在 WSL 里看不到 Tailscale，需要手动在 Windows 上写两条 Serve 规则，并在插件页面启用手动模式。

1. 在 **WSL 终端**用固定端口启动 DSH，并把 Windows 节点的 tailnet 主机名加入 trusted-host：

```bash
dsh --profile web --port 3080 --trusted-host <windows-tailnet-host>
```

`<windows-tailnet-host>` 例如 `desktop.tailxxxx.ts.net`。插件在手动模式下也会自动写入 trusted-host，首次启动加这个参数更稳妥。如果 Windows 上已经有 DSH 占用 3080，WSL 改用 3081 等端口，后面的命令也要跟着改。

2. 在 **Windows PowerShell** 确认 Windows 能访问 WSL 的 DSH：

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:3080/
```

返回 `401` 说明可以访问。返回 `000` 时执行 `wsl hostname -I` 取得 WSL 地址，后面把 `127.0.0.1` 换成该地址；Windows 防火墙需要允许访问。

3. 在 DSH 的 **Settings → DSH 移动端**手动模式卡片中填写并保存：
   - 公网主机名：Windows 节点的 tailnet 主机名；
   - helper HTTPS 端口：例如 `443`；
   - 当前实例 HTTPS 端口：例如 `8443`。

4. 插件页面会显示 helper 本地端口和 DSH 本地端口，并生成两条命令。在 **Windows PowerShell**（普通用户失败时用管理员）执行：

```powershell
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=<helper HTTPS 端口> http://127.0.0.1:<helper 本地端口>
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=<实例 HTTPS 端口> http://127.0.0.1:<DSH 本地端口>
```

如果第 2 步只能用 WSL 地址访问，把命令里的 `127.0.0.1` 换成 WSL 地址。

5. 回到插件页面点“重新检测”，确认二维码和永久入口出现。手机访问的是 **Windows 节点**的 tailnet 主机名。

6. 不再使用时，在 Windows PowerShell 删除规则：

```powershell
& "C:\Program Files\Tailscale\tailscale.exe" serve --https=<helper HTTPS 端口> off
& "C:\Program Files\Tailscale\tailscale.exe" serve --https=<实例 HTTPS 端口> off
```

手动模式只把 Serve 规则交给人工维护；helper、永久入口、App 配对和通知仍然可用。helper 本地端口变化后，要同步修改第一条规则。

## 手动配置（详细）

手动模式用于 DSH 看不到 Tailscale 的环境，例如 Windows 跑 Tailscale、WSL 或容器里跑 DSH。插件不会调用 Tailscale，也不会修改你写的 Serve 规则。

### 需要填写

| 字段 | 含义 | 示例默认值 |
| --- | --- | --- |
| 公网主机名 | tailnet 中运行 Tailscale 那台机器的主机名，不带协议和端口 | `desktop.tailxxxx.ts.net` |
| helper HTTPS 端口（映射后） | helper 映射到公网后的 `--https` 端口 | `443` |
| 当前实例 HTTPS 端口（映射后） | 当前 DSH 实例映射到公网后的 `--https` 端口 | `8443` |

两个 HTTPS 端口必须不同。它们不是 helper 本地端口和 DSH 本地端口。同一台机器有多个 DSH 实例时，每个实例填写自己的实例 HTTPS 端口；helper HTTPS 端口由整台机器共享。

### 不用填写、由插件显示

- **helper 本地端口**：helper 实际监听的端口。插件优先复用上次的端口，被占用时自动换成空闲端口。
- **DSH 本地端口**：当前 DSH 实例实际监听的端口，插件自动识别，不需要手工填写。
- 两条可复制的 Serve 命令。

### 操作步骤

1. 在运行 Tailscale 的机器上确认它的 tailnet 主机名。
2. 决定两个映射后的 HTTPS 端口，例如 `443` 和 `8443`；不要和已有的 Serve 规则冲突。
3. 在插件页面的手动模式卡片填写主机名和两个 HTTPS 端口，保存。
4. 记下页面显示的 helper 本地端口和 DSH 本地端口。
5. 在运行 Tailscale 的机器上执行两条命令：

```text
tailscale serve --bg --https=<helper HTTPS 端口> http://<target-address>:<helper 本地端口>
tailscale serve --bg --https=<实例 HTTPS 端口> http://<target-address>:<DSH 本地端口>
```

`<target-address>` 一般为 `127.0.0.1`。只有 Tailscale 在宿主机、DSH 在 WSL 或容器里时，才需要改成宿主机可达的地址，或者先做端口转发。

6. 回到插件页面点“重新检测”，确认“接入状态”就绪，并保存或重新复制二维码。
7. 手机扫码配对，打开永久入口验证。

只配置实例端口时，实例链接可以打开，但 App 无法通过 helper 完成配对和读取 token，所以两条规则都要有。

### 端口变化和维护

- helper 本地端口变化后，第一条 Serve 规则要同步修改。
- 实例 HTTPS 端口变化后，旧直达链接会失效；永久入口和二维码仍然可用，helper 会跳转到新的实例地址。
- 插件不会自动删除手动写的 Serve 规则；不再使用时请自行执行 `tailscale serve --https=<端口> off`。
- 关闭手动模式后，插件恢复自动探测和 Serve 对账。
- 手动配置保存在状态目录的 `config.json`：

```json
{
  "enabled": true,
  "host": "desktop.tailxxxx.ts.net",
  "helperHttpsPort": 443,
  "instanceHttpsPorts": { "<实例 id>": 8443 }
}
```

## 手机扫码连接

### 准备手机

1. 安装 Tailscale：<https://tailscale.com/download/android>，登录与电脑相同的账号，打开 VPN。
2. 从 [主仓库 Releases](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/releases) 下载最新 APK 并安装 DSH Mobile。系统提示未知来源时，允许当前浏览器或文件管理器安装。
3. 如果手机 Tailscale 开启了“按应用代理”，确认 DSH Mobile 在允许列表里。

### 配对

1. 电脑打开 DSH 的 **Settings → DSH 移动端**。
2. 找到“本机”卡片或实例卡片里的“永久入口”二维码。两个二维码都能配对，推荐使用“本机”卡片的机器级二维码。
3. 手机打开 DSH Mobile，点“添加机器”，允许相机权限，扫描二维码。
4. 扫不到时点“从剪贴板粘贴”，把电脑上的永久入口复制到手机，再点“连接”。
5. 配对成功后回到仪表盘，点实例进入 DSH 页面；顶部浏览器按钮可以改用系统浏览器。

### 手机要求

- Android 8.0 或更高。
- 系统 WebView 建议 Chrome 125 或更高。低于 94 会白屏；低于 125 时下拉菜单可能不可用，App 会显示诊断提示。

### 收不到通知

- 手机和电脑的 Tailscale 都要保持连接；
- DSH 和 helper 要保持运行；
- 按主仓库 [安装与配置](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/install.md#七保证能收到通知) 设置电池优化和通知权限。

## 电脑打不开 tailnet 地址

如果运行 DSH 的电脑上，浏览器打不开 `https://<tailnet-host>:<端口>` 或永久入口，但 `tailscale status` 显示 `Running` 或 `Connected`，先检查 VPN/代理：

1. 临时退出或关闭系统 VPN/代理，刷新浏览器。能打开说明是代理分流问题。
2. 必须保留代理时，在代理软件里把 `*.ts.net` 或具体的 `<tailnet-host>` 设为直连（DIRECT）；支持按 IP 分流时，把 `100.64.0.0/10` 也设为直连。
3. 浏览器有独立代理设置时（例如 Firefox），在“不使用代理”列表中加入该地址；Chrome、Edge 一般跟随系统代理。
4. 代理如果启用了远程 DNS，确保 `.ts.net` 不走远程 DNS；否则本地解析不到 MagicDNS 名称。
5. 改完后重启浏览器。Windows 可以执行 `ipconfig /flushdns`，Linux 可以重启浏览器或清理 DNS 缓存。
6. 仍然打不开时，检查解析和证书：

```bash
# Windows
nslookup <tailnet-host>

# Linux
getent hosts <tailnet-host>

tailscale status
tailscale cert <tailnet-host>
```

应该能解析到 `100.x.x.x` 的 Tailscale 地址，并且 `tailscale cert` 能成功。更完整的排障步骤见主仓库的 [电脑打不开 tailnet 地址](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/troubleshooting.md#电脑打不开-tailnet-地址)。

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
- **WSL**：插件在 DSH 所在环境执行 `tailscale`。如果 Tailscale 只装在 Windows，WSL 里没有 `tailscale` 命令，插件会报告 `tailscale-missing`；请在 WSL 内安装 Linux 版 Tailscale 并登录，或者使用手动模式。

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

```text
config.json          机器 id、密钥、名称、端口、默认实例
instances/<id>.json  每个 DSH 进程的心跳记录
serve.json           本插件拥有的 Serve 映射
events.jsonl         会话/实例事件
helper.json          helper 进程信息
helper.log           helper 日志
autostart.json       自启记录
locks/               跨进程文件锁
```

`events.jsonl` 当前包含：

- `session.completed`：会话正常结束；
- `session.anomaly`：会话异常结束；
- `session.waiting`：会话等待用户处理，`reason` 为 `question`（回答问题）、`plan`（审阅计划）或 `approval`（授权确认）；
- `instance.online` / `instance.offline`：实例上下线；
- `helper.started`：helper 启动。

## 已知限制

- 真实远程访问依赖 Tailscale 已安装且登录；插件不会替你安装或登录。
- 自启一键启用目前只在 Linux systemd 用户会话中实现；Windows/macOS 需要手动创建启动项。
- 若 DSH 以 systemd 服务运行且使用默认 `KillMode=control-group`，插件 `spawn` 的 helper 会随服务停止；请启用 helper 自启单元，或把 DSH 服务改为 `KillMode=process`。
- 永久链接的 helper HTTPS 端口一旦变化，旧二维码需要重新配对；实例端口变化不影响永久链接。
- helper 本地端口变化时，手动模式的 Serve 规则需要同步更新。
- 插件卸载不会自动清理 Serve/helper；请在页面点“清理”或按文档手动移除。
- 仅面向单用户 tailnet；不提供多用户权限体系。
- Android App 只支持 Android；iOS 暂不支持。
