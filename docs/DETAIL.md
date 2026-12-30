# DSH 移动端远程访问

把电脑上的 DSH 实例通过本地内置网关发布给手机浏览器和 Android App。默认走 Tailscale 内网，也可以让网关对接 Tailscale Funnel、Cloudflare Tunnel、TryCloudflare 或 frp。插件负责分配实例路径、生成 gateway.json、写 Tailscale 规则、生成永久入口和二维码；helper 内置在网关进程里，负责永久入口跳转、状态和事件；App 负责配对、多入口切换和通知。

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

可以记成：**1 个内置网关（内含 helper）+ N 个 DSH**。DSH 和网关只监听回环地址，手机通过 Tailscale 或公网入口先到网关，再由网关按 `/dsh/vN` 路径转发；helper 不再单独监听端口。

### 端口与路径

| 名称 | 默认值 | 监听位置 | 手机能否直接访问 | 作用 |
| --- | --- | --- | --- | --- |
| `p_dsh` | 3080 | 电脑回环地址 | 否 | DSH Web 实际监听端口 |
| `p_gateway` | 39770 | 电脑回环地址 | 否 | Basic Auth、`/dsh/vN` 转发和 `/dsh/p` helper |
| `p_public` | 由入口决定 | Tailscale/Cloudflare/frp | 是 | 指向网关的 HTTPS 入口 |

完整名称、公式和修改影响见总仓库 [端口与地址名称](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/ports-and-urls.md)。

```text
https://<入口>/dsh/v1/        -> DSH 实例 1
https://<入口>/dsh/p/...   -> helper
https://<入口>/dsh/v2/        -> DSH 实例 2
```

### 数据流

```text
手机 App / 手机浏览器
        │ HTTPS
        ▼
Tailscale Serve/Funnel 或 Cloudflare/frp/TryCloudflare
        │ 只指向一个本地端口
        ▼
内置网关（Basic Auth，进程内 helper）
        ├─ /dsh/p/*  ->  helper 处理器（无额外端口）
        └─ /dsh/v1/*    ->  http://127.0.0.1:<DSH 本地端口>
```

各部分职责：

- **DSH**：提供 Web 界面，默认只监听回环地址。
- **插件**：探测环境、分配实例路径、生成 gateway.json、写 Tailscale 网关规则、记录 token、生成永久入口和二维码、采集会话事件。
- **内置 helper**：运行在网关进程内；在 `dsh web` 下脱离 DSH 存活，在 DSH Desktop 下随 DSH 进程退出；提供状态、token、事件流和永久入口 302，没有远程写接口。
- **内置网关**：唯一入口，执行 Basic Auth，按路径转发，处理 WebSocket/SSE，并承载 helper。
- **Tailscale / 隧道**：提供传输层；Cloudflare/frp/TryCloudflare 只指向网关。
- **App**：扫码配对，首次输入网关密码，向 helper 读取 token，用 WebView 打开 DSH，并在后台接收通知；可保存多个入口并切换。

同一台电脑运行多个 DSH 实例时，网关和 helper 仍然只有一个；实例使用 `/dsh/v1`、`/dsh/v2` 等路径，不再各占一个公网端口。

## 功能

- 自动探测平台、容器/WSL、Tailscale 安装与登录状态。
- 为每个 DSH 实例分配 `/dsh/vN` 路径，生成 gateway.json；内置网关未运行或认证未配置时公共入口默认禁用。
- 每个实例展示永久入口和带当前 token 的直达链接，附二维码与复制按钮；机器卡片只显示名称和 tailnet 主机名。
- 实例支持固定/取消固定：第一个实例自动固定；未固定实例不在 App/外部入口展示，停止后自动清理；固定实例停止后保留离线记录。
- 机器级永久入口 `/dsh/p/<secret>/` 由 helper 302 到当前有效 token；DSH 重启后链接仍可用。
- helper 与网关同进程，只提供状态、token、事件流和重定向，没有远程写接口；`dsh web` 下网关独立于 DSH 存活，DSH Desktop 下网关随 DSH 进程退出，以便桌面自动更新替换程序文件。
- 网关未运行或健康检查失败时，顶部“接入状态”不会显示“全部就绪”，而是列出具体原因并提示重启网关。
- 实例访问链接生成失败时，顶部“接入状态”和实例卡片都会显示具体原因，不会显示“全部就绪”。
- 采集会话完成/异常、等待用户处理（提问、计划审阅、授权）与实例上下线事件，供 Android App 通知。
- 可选 Linux systemd 用户单元自启；其他平台给出手动配置说明。
- Tailscale 缺失、权限不足、HTTPS 未启用、容器无法操作宿主机时明确降级，不假装成功。

## 前提

- 电脑已安装 DSH，版本在 `>=0.2.2-rc.5 <0.5.0` 范围内。
- 插件会自动启动内置网关；不需要额外安装 Caddy、nginx 或其他反向代理。
- 使用 Tailscale 内网时，电脑和手机使用同一个 Tailscale 账号，并在控制台开启 MagicDNS 和 HTTPS 证书。
- 手机是 Android 8.0 或更高版本。
- Linux 和 WSL 安装插件需要 Node.js 22 或更高，以及 pnpm 10；Windows 桌面版通过插件界面安装时不需要单独安装 pnpm。

## 快速开始

1. 启动内置网关，并准备好 systemd/Windows 服务配置。
2. 电脑安装 Tailscale 并登录；打开 <https://login.tailscale.com/admin/dns>，开启 **MagicDNS** 和 **HTTPS Certificates**。
3. 给 DSH 安装插件，重启 DSH。
4. 打开 DSH 的 **Settings → DSH 移动端**，在“内置网关”设置用户名和密码，保存并重载。
5. 手机安装 DSH Mobile，扫描“接入方式”卡片里的二维码；首次连接输入一次网关密码。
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
   - 记下插件页面显示的内置网关端口和 gateway.json 路径；
   - 关闭 DSH Desktop；
   - 右键 PowerShell，选择“以管理员身份运行”；
   - 按记下的实际网关端口执行下面这一条命令（端口不要照抄示例）；
   - 再以普通用户启动 DSH Desktop，点“重新检测”，插件会复用目标匹配的规则。

```powershell
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=443 http://127.0.0.1:39770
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

重启后打开 **Settings → DSH 移动端**。插件会自动探测 tailnet、分配实例路径、生成 gateway.json 并写一条指向网关的 Tailscale 规则。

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
- 或者把内置网关 和 Tailscale 都放在宿主机，gateway.json 指向容器可达的地址。

完整示例见主仓库的 [开发与高级部署](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/development.md#不使用-host-网络时)。

## WSL

插件在 **DSH 所在的环境**执行 `tailscale`。DSH 在 WSL 时有两种方式：在 WSL 里安装 Tailscale，或让 Windows 宿主机上的 Tailscale 只转发到 WSL 的内置网关。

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

### 方案 B：Tailscale 只在 Windows

插件在 WSL 里看不到 Windows 的 Tailscale，因此不会自动写规则；但不需要为 helper 和 DSH 各写一条规则，只需要在 Windows 上写一条指向 WSL 内置网关的规则。网关仍由 WSL 里的插件启动和守护。

先在 Windows PowerShell 验证 Windows 能访问 WSL 的网关：

```powershell
curl.exe -i http://127.0.0.1:39770/__dsh_gateway/healthz
```

返回 401 才说明通了；不通时先启用 WSL 镜像网络或做本机转发。然后添加规则：

```powershell
$ts = 'C:\Program Files\Tailscale\tailscale.exe'
& $ts serve --bg --https=443 http://127.0.0.1:39770
```

使用 Funnel 时把 `serve` 换成 `funnel --bg --yes`，端口只能是 443、8443 或 10000。手机的入口地址填 Windows 节点的 tailnet 主机名；插件里添加一条 Manual 接入方式，名称任意，公网地址填同一个 Windows 公网地址（例如 `https://<Windows 节点域名>:39761`）。已添加的 Manual 入口可以直接点“编辑”修改名称或地址，不需要删除重建。插件默认的“Tailscale 内网”和“Tailscale Funnel”在 WSL 里看不到 Windows 的 Tailscale，会显示 `tailscale-missing`；使用 Manual 时可以禁用这两条内置接入方式。Manual 作为主入口时，Tailscale 专属错误不会阻塞“接入状态”。

## 网关与公网入口

所有入口都先到本机内置网关。插件生成 gateway.json，Tailscale/Cloudflare/frp 只需要把本地目标指向 `u_gateway_local`（默认 `http://127.0.0.1:39770`）。

```text
https://<入口>/dsh/v1/        -> DSH 实例 1
https://<入口>/dsh/p/...   -> helper
https://<入口>/dsh/v2/        -> DSH 实例 2
```

### 设置网关

1. 打开插件页面的“内置网关”卡片。
2. 填写监听地址、用户名和密码。网关由插件自动启动，不需要安装 Caddy 或其他反向代理。密码只能在服务器本机通过回环地址修改；公网入口和 App 只读。
3. 点“保存”。插件用 scrypt 生成密码哈希，写 `gateway.json`，启动或重启网关进程，并探测 `/__dsh_gateway/healthz` 是否返回 401。
4. 网关未运行或密码未设置时，公共入口默认禁用；日志在 `gateway.log`。

### 启动失败提示

网关进程退出后，插件会读取本次启动新增的日志，把失败原因分类后显示在“接入状态”和“内置网关”卡片里，并附带最近 40 行 `gateway.log`。常见原因：

- `gateway-port-in-use`：监听端口被占用或被系统保留；提示里会带实际地址，换一个空闲端口即可。
- `gateway-port-permission`：没有权限监听；换端口，或检查系统保留的端口段。
- `gateway-listen-failed`：监听地址不可用；只允许回环地址。
- `gateway-process-exited`：进程启动后立即退出；日志为空时优先检查 Electron 的 `ELECTRON_RUN_AS_NODE`。
- `gateway-not-listening`：进程在 8 秒内没有监听端口。
- `gateway-lock-timeout`：等待其它 DSH 实例完成网关启动超时。
- `gateway-module-failed`：网关程序加载失败，通常需要重新安装插件。

Windows 启用 WSL 镜像网络时，WSL 的临时端口段会被 Windows 保留；默认 `39770` 如果落在其中，绑定会得到 `EADDRINUSE`，但看不到监听进程。换一个区间外的端口（例如 `127.0.0.1:41000`）即可。插件启动时会结束版本号不同的旧网关并启动新版本；`dsh web` 下网关独立于 DSH 存活，DSH Desktop 下网关随 DSH 退出。

### Tailscale

```bash
tailscale serve --bg --https=443 http://127.0.0.1:39770
# 或；Funnel 只允许 443、8443、10000
tailscale funnel --bg --yes --https=8443 http://127.0.0.1:39770
```

Serve 和 Funnel 的公网端口都可以在插件“接入方式”里修改。Funnel 默认 8443，插件占用三个 Funnel 端口中的一个，另外两个可以留给其他服务；同一个端口的根路径不能和其他服务共用。

### Cloudflare / TryCloudflare / frp

- Cloudflare 命名隧道：一个 hostname 指向 `http://127.0.0.1:39770`。插件里的“名称”只用于显示，公网地址填 Cloudflare 的 `hostname` 加 `https://`。
- TryCloudflare：`cloudflared tunnel --url http://127.0.0.1:39770`；不支持 SSE。插件里的公网地址填它启动后打印的随机 HTTPS 地址。
- frp：一个 `https2http` 代理，`localAddr = "127.0.0.1:39770"`；不要写 `hostHeaderRewrite = "127.0.0.1"`。插件里的公网地址填 `customDomains` 对应的 HTTPS 地址，名称与 frpc 的 `name` 无关。

完整示例见总仓库 [公网接入](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/blob/main/docs/public-access.md)。

### 密码与设备

- 网关密码只在首次添加设备时输入一次；App 加密保存，不需要每次复制。
- 重置密码后旧设备需要重新输入；轮换配对密钥后需要重新扫码。
- 设置页的“立即更换永久入口”会改变 `/dsh/p/<配对密钥>/` 中的密钥段，旧链接和旧二维码立即失效；它不改变域名、网关密码或已有 DSH 会话。

## 手机扫码连接

### 准备手机

1. 安装 Tailscale：<https://tailscale.com/download/android>，登录与电脑相同的账号，打开 VPN。
2. 从 [主仓库 Releases](https://github.com/TDC-TangChaoBanLi/dsh_mobile_web/releases) 下载最新 APK 并安装 DSH Mobile。系统提示未知来源时，允许当前浏览器或文件管理器安装。
3. 如果手机 Tailscale 开启了“按应用代理”，确认 DSH Mobile 在允许列表里。

### 配对

1. 电脑打开 DSH 的 **Settings → DSH 移动端**。
2. 找到“接入方式”卡片里的二维码；它用于 App 配对。实例卡片里的“永久入口”二维码用于固定打开某一个实例，也是配对链接，但当前 App 只会把它当作整台机器的入口。
3. 手机打开 DSH Mobile，点“添加机器”，允许相机权限，扫描二维码。
4. 扫不到时点“从剪贴板粘贴”，把电脑上的永久入口复制到手机，再点“连接”。
5. 配对成功后回到仪表盘，点实例进入 DSH 页面；顶部浏览器按钮可以改用系统浏览器。

### 手机要求

- Android 8.0 或更高。
- 系统 WebView 建议 Chrome 125 或更高。低于 94 会白屏；低于 125 时下拉菜单可能不可用，App 会显示诊断提示。

### 收不到通知

- 手机和电脑的 Tailscale 都要保持连接；
- DSH 和网关（含 helper）要保持运行；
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
- 永久入口 `https://<入口>/dsh/p/<配对密钥>/` 只包含每台机器的配对密钥，不包含 DSH token。
- 插件按 `settings.heartbeatMs`（默认 10 秒）把当前 token URL 写入 `instances/<id>.json`。
- helper 收到 `/dsh/p/<secret>/` 请求时读取该记录，返回 302，`Location` 指向最新的 token URL。
- 因此永久入口在 DSH 重启后仍可用，但依赖 helper 持续运行、配对密钥不变、入口域名不变；helper 路径固定为 `/dsh/p`。

配对密钥是 32 字节随机值的 URL 安全 Base64 编码，等价于一把 bearer 凭据。任何拿到完整永久链接的人，只要在 tailnet 内，就能换到当前 token。泄露后应在页面轮换密钥；轮换会让所有旧链接和旧二维码立即失效。

helper 还提供按需读取的 token 接口：

```text
GET /v1/instances/<id>/token
Authorization: Bearer <配对密钥>
```

App 在打开实例前调用该接口取得最新 token，不把 token 写入持久化存储。helper 不会主动把 token 推送到手机；按需拉取更简单，也减少凭据暴露面。

## 一次性前提：trusted-host 与操作员权限

Tailscale Serve 会保留原始 `Host`。DSH 的 Host/Origin 信任墙只接受 loopback、bind IP 或 `connection.trustedHosts` 中声明的 authority。

插件会在首次启动时检测当前 tailnet 域名并**自动写入**：通过 DSH 的 `configEditor` 把域名写入当前 profile 的 `connection.trustedHosts`。写入后**每次启动都不需要再加** `--trusted-host`；`connection` 会短暂重连。页面也提供“自动写入 trusted-host”按钮重试，并保留手动命令作为降级。设置插件行 `autoTrustHost: false` 可关闭自动写入。

```bash
--trusted-host <你的机器名>.<tailnet>.ts.net
```

不带端口的 entry 对任意端口生效，所以 Serve 端口变化不需要再改。自启单元也会自动带上该参数。

Tailscale Serve 的权限准备按系统区分：

- **Linux**：执行一次 `sudo tailscale set --operator=$USER`，之后当前用户可以直接运行 `tailscale serve`。没有这一步时插件会在接入卡片显示 `tailscale-permission`，不会写任何 Serve 规则。
- **Windows**：不需要 `tailscale set --operator`。先按普通用户运行；`tailscale serve` 的写权限取决于 Tailscale 版本和安装方式，1.104.7 的普通用户可以直接写入。如果页面报 `tailscale-permission`，再用管理员 PowerShell 手动添加 Serve 规则，或让 DSH 在管理员权限下运行。DSH Desktop 从开始菜单或托盘正常启动即可，不要默认整个 Desktop 以管理员身份运行。
- **Windows 的 Tailscale 路径**：插件按页面“环境”卡片中的路径、`tailscaleBin`、`DSH_MOBILE_TAILSCALE_BIN`、`PATH`、`C:\Program Files\Tailscale\tailscale.exe` 的顺序查找。非标准安装目录可在页面填写，或设置前两项之一，并完全重启 DSH Desktop。
- **WSL**：插件在 DSH 所在环境执行 `tailscale`。如果 Tailscale 只装在 Windows，WSL 里没有 `tailscale` 命令，插件会报告 `tailscale-missing`；此时在 Windows 上写一条指向 `http://127.0.0.1:39770` 的 Serve/Funnel 规则即可，不需要在 WSL 内再安装一份 Tailscale。

## 安全模型

- 默认通过 Tailscale 内网访问；也可以让同一个内置网关对接 Funnel、Cloudflare、frp 或 TryCloudflare。
- 每台机器一个 32 字节配对密钥，只存在于状态目录的 `config.json`（0600）；可在页面一键轮换，旧链接、旧二维码立即失效，helper 现有 SSE 订阅会关闭。
- 永久链接把密钥放在 `/dsh/p/` 路径中；所有入口先经过内置网关 Basic Auth，页面与 App 都不在日志中输出密钥。
- DSH 和网关仅监听 `127.0.0.1`；网关先做 Basic Auth，内置 helper API 再要求 `X-DSH-Mobile-Secret`（兼容 Bearer）。网关不会替客户端注入该头；网关转发给 DSH 时加上 `x-dsh-mobile-via-gateway`，用于禁止公网修改密码和清理。重定向响应带 `Referrer-Policy: no-referrer`。
- 用户名正确但密码错误达到阈值会临时锁定并写入 `security.auth_attack`；用户名错误只触发扫描告警，不触发全局锁定；限速或熔断会写入 `security.overload`/`security.rate_limited`；大量无关请求写入 `security.scan`。事件通过 helper SSE 广播到 App。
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
config.json          机器 id、密钥、名称、固定实例、默认实例、实例别名、路径、隐藏安全参数
gateway.json         网关读取的 Basic Auth、允许 Host 和实例路径
gateway-status.json  网关安全状态（锁定、熔断、并发、拒绝计数；不含凭据和 IP）
instances/<id>.json  每个 DSH endpoint 的心跳记录（profile + 实际端口）
serve.json           本插件拥有的 Serve 映射
events.jsonl         会话/实例/安全事件
autostart.json       自启记录
locks/               跨进程文件锁
```

`events.jsonl` 当前包含：

- `session.completed`：会话正常结束；
- `session.anomaly`：会话异常结束；
- `session.waiting`：会话等待用户处理，`reason` 为 `question`（回答问题）、`plan`（审阅计划）或 `approval`（授权确认）；
- `instance.online` / `instance.offline`：实例上下线；
- `gateway.started`：网关（含 helper）启动；
- `instance.removed`：未固定实例停止后被清理；
- `security.auth_attack`：密码尝试达到阈值；
- `security.overload` / `security.rate_limited`：限速或熔断；
- `security.scan`：大量无关请求或扫描；
- `security.secret_rotated` / `security.password_changed`：永久入口或密码变更。

## 已知限制

- 真实远程访问依赖 Tailscale 已安装且登录；插件不会替你安装或登录。
- 自启一键启用目前只在 Linux systemd 用户会话中实现；Windows/macOS 需要手动创建启动项。
- 若 DSH 以 systemd 服务运行且使用默认 `KillMode=control-group`，插件 `spawn` 的网关会随服务停止；请启用网关自启单元，或把 DSH 服务改为 `KillMode=process`。
- 永久链接依赖入口域名和配对密钥；任一变化都需要重新扫码。helper 路径固定为 `/dsh/p`，不会变化。
- 网关端口变化时，gateway.json 会重新生成；外部隧道仍指向新的网关端口。
- 插件卸载不会自动清理 Tailscale 规则和网关配置；请在页面点“清理”或按文档手动移除。
- 仅面向单用户；网关 Basic Auth 只提供一个共享账号，不提供多用户权限体系。
- 插件只能做应用层限速和熔断；带宽型 DDoS 需要 Tailscale/Cloudflare/VPS 或运营商处理。
- 安全阈值是隐藏配置，修改后需要重启 DSH；设置页不提供数值编辑。
- Android App 只支持 Android；iOS 暂不支持。
