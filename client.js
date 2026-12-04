window.__ModuleLoader__.load({
  id: 'dsh-mobile-remote',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const NS = 'dsh-mobile-remote';

    const zh = {
      nav: 'DSH 移动端',
      title: 'DSH 移动端远程访问',
      subtitle: '通过 Tailscale 把本机 DSH 实例暴露给手机。浏览器用永久入口，App 用同一套批量状态。',
      refresh: '刷新',
      refreshing: '刷新中…',
      loading: '正在读取本机状态…',
      retry: '重试',
      copy: '复制',
      copied: '已复制',
      copyFailed: '复制失败，请手动选择文本',
      setupTitle: '接入状态',
      gatewayTitle: '内置网关',
      gatewayDesc: '网关运行在插件里，不依赖 Caddy；它负责 Basic Auth、/dsh/vN 路径和实例转发。',
      gatewayStatus: '网关状态',
      gatewayListen: '监听地址',
      gatewayAuth: '访问密码',
      gatewayConfig: '网关配置',
      gatewayUser: '用户名',
      gatewayPassword: '新密码（留空则不修改）',
      gatewayPasswordHint: '密码只在首次添加设备时输入一次；App 会加密保存，不需要每次复制。',
      gatewaySave: '保存并重载',
      gatewayProbe: '重新探测',
      gatewayReady: '认证已生效',
      gatewayNotReady: '未就绪',
      gatewayNotConfigured: '尚未设置密码',
      gatewayListenHint: '只允许回环地址，例如 127.0.0.1:39770',
      routesTitle: '接入方式',
      routesDesc: '每种方式只指向网关的一个端口；页面只生成一套 /dsh/v1 路径。',
      routePrimary: '主入口',
      routeEnable: '启用',
      routeDisable: '禁用',
      routeSetPrimary: '设为主入口',
      routeAddTitle: '添加公网入口',
      routeProvider: '类型',
      routeLabel: '名称',
      routeOrigin: '公网地址',
      routeOriginPlaceholder: 'https://dsh.example.com',
      routeAdd: '添加',
      routeRemove: '删除',
      routeNoOrigin: '尚未填写公网地址',

      setupReady: '全部就绪',
      setupRequired: '还需要完成以下步骤',
      setupTrustMissing: '当前 DSH 未信任 tailnet 域名，浏览器会被 403 拒绝。可自动写入 profile，或复制下面的命令重启 DSH（只需一次）。',
      autoTrust: '自动写入 trusted-host',
      autoTrustHint: '写入当前 profile 的 connection.trustedHosts；连接会短暂重连，之后每次启动都无需再加 --trusted-host。',
      trustReady: '已信任 tailnet 域名，启动时无需再加 --trusted-host。',
      operatorHint: 'Tailscale Serve 需要操作员权限。执行一次：sudo tailscale set --operator=$USER，然后点“重新检测”。',
      httpsHint: '请按下方“Tailscale 控制台配置”开启 MagicDNS 和 HTTPS 证书。',
      consoleTitle: 'Tailscale 控制台配置',
      consoleDesc: 'MagicDNS 和 HTTPS 证书只能在 Tailscale 控制台启用；插件只检测状态并写 Serve 规则，不会修改控制台。控制台文字可能随版本变化，以 MagicDNS 和 HTTPS Certificates 区域为准。',
      consoleAdmin: 'Tailscale 控制台',
      consoleDns: 'DNS 页面（MagicDNS 与 HTTPS 证书）',
      consoleMachines: '设备列表（查看 DNS 名称和在线状态）',
      consoleAcl: '访问控制（可选）',
      consoleStep1: '打开 DNS 页面，确认 MagicDNS 已开启；没有就打开开关，页面有 Save 按钮时点保存。',
      consoleStep2: '在同一页面的 HTTPS Certificates 区域点 Enable HTTPS，并按提示确认；按钮不可用时先完成 MagicDNS。',
      consoleStep3: '打开设备列表，找到运行 DSH 的机器，确认状态为 Connected；点开机器可以看到 DNS 名称，形如 <机器名>.<tailnet>.ts.net。',
      consoleStep4: '如果修改过访问控制，确认手机设备可以访问这台机器和实际使用的 Serve 端口；默认 allow all 不需要修改。',
      consoleStep5: '回到本页点“重新检测”或“重建 Serve 映射”。',
      consoleHintHttps: '检测到 tailnet 未启用 HTTPS 证书：请按第 1–2 步开启 MagicDNS 和 HTTPS。',
      consoleHintDns: '没有读到 tailnet DNS 名称：确认 MagicDNS 已开启，并确认主机上的 Tailscale 已登录。',
      consoleHintLogin: '主机上的 Tailscale 未登录：先在主机执行 tailscale up，登录与手机相同的账号。',
      consoleHintOffline: '设备列表里这台机器不在线：先在主机启动 Tailscale，确认状态为 Connected。',
      consoleHintMissing: '当前环境找不到 tailscale 命令：先在主机安装 Tailscale；容器或 WSL 看不到宿主机 Tailscale 时改用手动模式。',
      consoleHintPermission: 'Serve 写入需要操作员权限，这不是控制台设置：在 Linux 主机执行 sudo tailscale set --operator=$USER。',
      consoleHintContainer: '容器里看不到宿主机的 Tailscale：改用手动模式，或在容器内安装并登录 Tailscale。',
      setupCommand: '启动命令',
      setupRetry: '重新检测',
      setupServe: '重建 Serve 映射',
      setupHelperHint: '在下方“Helper 守护进程”卡片点“重启”；仍失败时查看 helper 日志。helper 未运行时，永久入口和 App 配对都无法使用。',
      setupNoTailscale: '未检测到 Tailscale。请先安装并登录与手机相同的 tailnet。',
      manualTitle: '手动配置访问地址',
      manualDesc: '当前环境看不到 Tailscale 时，在这里填写外部已经配置好的公网主机和端口。这里的两个 HTTPS 端口是 Tailscale Serve 映射到公网后的端口，不是本地端口；插件不会调用 Tailscale，也不会修改你手动写的 Serve 规则。',
      manualEnable: '手动模式',
      manualDisable: '关闭手动模式',
      manualHost: '公网主机名',
      manualHostPlaceholder: '例如 desktop.tailxxxx.ts.net',
      manualHelperPort: 'helper HTTPS 端口（映射后）',
      manualInstancePort: '当前实例 HTTPS 端口（映射后）',
      manualPortHint: '两个 HTTPS 端口是 Tailscale Serve 的 --https 端口：插件自动模式下 helper 默认映射到 443，实例默认映射到 8443；手动模式请填写实际使用的映射端口，二者不能相同。',
      manualHelperHttp: 'helper 本地端口（Serve 目标，自动选择）',
      manualDshPort: 'DSH 本地端口（Serve 目标）',
      manualLocalHint: '两个本地端口无需填写：helper 本地端口会自动选择空闲端口（变化后需同步更新 Serve 规则），DSH 本地端口自动识别为当前实例实际监听的端口。',
      manualSave: '保存手动配置',
      manualHint: '需要在有 Tailscale 的机器上为实例和 helper 各写一条 Serve 规则，并确保那台机器能访问这里的两个本地端口。只转发实例端口时，二维码会生成但配对会失败。',
      manualReady: '手动配置完整，已生成访问链接和二维码。',
      manualIncomplete: '手动配置还不完整，请补全主机名和两个 HTTPS 端口。',
      manualCommands: '需要手动执行的 Serve 规则',
      manualTargetHint: '把 <target-address> 替换成 Tailscale 所在机器能访问到的地址，一般为 127.0.0.1。只有 DSH 运行在 WSL 或容器里、Tailscale 运行在宿主机时，才需要改成宿主机地址或先做端口转发。',
      envTitle: '环境',
      envPlatform: '平台',
      envShape: '运行形态',
      envTailscale: 'Tailscale',
      envTailscaleBin: 'Tailscale 路径',
      tailscaleBinPlaceholder: '例如 C:\\Program Files\\Tailscale\\tailscale.exe',
      tailscaleBinHint: '留空时按插件配置、DSH_MOBILE_TAILSCALE_BIN、PATH 和标准目录自动探测。',
      clearPath: '清除',
      envHost: 'tailnet 域名',
      envStateDir: '状态目录',
      envHelperVersion: 'helper 版本',
      envDsh: 'DSH 实例',
      envDegraded: '降级运行',
      envNormal: '正常',
      yes: '是',
      no: '否',
      machineTitle: '本机',
      machineLabel: '名称',
      machineNamePlaceholder: '给这台机器起个名字',
      save: '保存',
      cancel: '取消',
      helperTitle: 'Helper 守护进程',
      helperRunning: '运行中',
      helperStopped: '未运行',
      helperUnreachable: '无响应',
      helperRestart: '重启',
      helperStop: '停止',
      helperLocalPort: 'helper 本地端口',
      helperLog: '最近日志',
      helperNoLog: '暂无日志',
      helperIndependent: 'Helper 独立于 DSH 运行，DSH 重启后永久入口仍然可用。',
      instancesTitle: '实例与访问链接',
      current: '当前',
      online: '在线',
      offline: '离线',
      unknown: '未知',
      activeSessions: '活跃会话',
      liveSessions: '存活会话',
      lastActivity: '最近活动',
      dshPort: 'DSH 端口',
      httpsPort: 'HTTPS 端口',
      serveReady: '已映射',
      servePending: '未映射',
      serveError: '映射异常',
      permanentLink: '永久入口（推荐收藏）',
      directLink: '直达链接（当前 token）',
      permanentNote: '地址固定，DSH 重启后仍有效。',
      directNote: '含当前 token，DSH 重启后失效。',
      defaultInstance: '设为默认',
      defaultBadge: '默认',
      rename: '改名',
      noInstances: '尚未登记任何 DSH 实例。',
      browserHelp: '浏览器使用说明',
      browserHelpBody: '1. 手机安装 Tailscale 并登录同一账号。\n2. 扫码或用 IM 打开永久入口。\n3. 在手机浏览器里把永久入口添加到主屏幕或书签。\n4. DSH 重启后仍用永久入口；helper 未运行时可用直达链接临时顶替。',
      copyAll: '复制说明与链接',
      foreignTitle: '检测到未接入的 DSH',
      foreignBody: '这些进程没有加载本插件，因此无法生成 token 链接。请为对应 profile 安装插件并重启。',
      autostartTitle: '开机自启',
      autostartHelper: 'Helper 自启',
      autostartInstance: '当前实例自启',
      autostartEnable: '启用',
      autostartDisable: '停用',
      autostartUnsupported: '当前平台未实现一键自启。Linux 使用 systemd 用户单元；Windows/macOS 请手动配置。',
      securityTitle: '配对与凭证',
      regenerate: '重新生成配对密钥',
      regenerateConfirm: '确认重新生成',
      regenerateNote: '旧链接与二维码会立即失效，App 需要重新配对。',
      dangerTitle: '清理',
      removeServe: '移除本插件创建的 Serve 映射',
      cleanup: '清理 helper、自启与状态目录',
      cleanupConfirm: '确认清理全部数据',
      cleanupNote: '不会删除 DSH 本身；清理后本页面需要重新安装插件才能恢复。',
      busy: '处理中…',
      errorPrefix: '操作失败：',
      stateError: '无法读取插件状态。',
      'reason.tailscale-missing': '未检测到 Tailscale CLI',
      'reason.container-without-tailscale': '当前在容器内，且没有可用的 Tailscale',
      'reason.tailscale-not-running': 'Tailscale 未运行或未登录',
      'reason.tailscale-login-required': 'Tailscale 需要登录',
      'reason.tailscale-permission': 'Tailscale Serve 权限不足（可能需要 --operator 或 sudo）',
      'reason.tailscale-https-disabled': 'tailnet 未启用 HTTPS 证书',
      'reason.tailscale-offline': 'Tailscale 处于离线状态',
      'reason.tailnet-dns-missing': '无法取得 tailnet 域名（请启用 MagicDNS）',
      'reason.gateway-auth-missing': '网关尚未设置访问密码',
      'reason.gateway-missing': '内置网关未启动',
      'reason.gateway-not-running': '内置网关未运行',
      'reason.gateway-auth-bypass': '网关没有执行 Basic Auth',
      'reason.gateway-config-invalid': '网关配置无效',
      'reason.gateway-reload-failed': '网关重启失败',
      'reason.gateway-upstream-error': '网关无法连接 DSH/helper',
      'reason.gateway-disabled': '网关已禁用',

      'reason.trusted-host-missing': 'DSH 缺少 --trusted-host',
      'reason.trust-unknown': '无法确认 DSH 的可信域名配置',
      'reason.serve-unavailable': '无法读取 Serve 状态',
      'reason.serve-port-in-use': 'Serve 端口被占用',
      'reason.manual-host-missing': '手动模式缺少公网主机名',
      'reason.manual-helper-port-missing': '手动模式缺少 helper HTTPS 端口',
      'reason.manual-instance-port-missing': '手动模式缺少当前实例 HTTPS 端口',
      'reason.manual-port-conflict': '手动模式中 helper 和实例使用了同一个 HTTPS 端口',
      'reason.helper-not-running': 'helper 未运行',
      'reason.helper-unreachable': 'helper 无响应',
      'reason.container': '运行在容器中',
      'reason.wsl': '运行在 WSL 中',
      noDefault: '未设置',
    };

    const en = {
      nav: 'DSH Mobile',
      title: 'DSH Mobile remote access',
      subtitle: 'Publish this machine’s DSH instances to your tailnet. Browsers use a permanent link; the Android app reads the same status.',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      loading: 'Reading local state…',
      retry: 'Retry',
      copy: 'Copy',
      copied: 'Copied',
      copyFailed: 'Copy failed; select the text manually',
      setupTitle: 'Setup',
      gatewayTitle: 'Built-in gateway',
      gatewayDesc: 'The gateway runs inside the plugin (no Caddy). It enforces Basic Auth, /dsh/vN paths, and instance routing.',
      gatewayStatus: 'Gateway status',
      gatewayListen: 'Listen address',
      gatewayAuth: 'Access password',
      gatewayConfig: 'Gateway config',
      gatewayUser: 'Username',
      gatewayPassword: 'New password (leave blank to keep)',
      gatewayPasswordHint: 'Enter the password once when adding a device; the app stores it encrypted and reuses it.',
      gatewaySave: 'Save and reload',
      gatewayProbe: 'Probe again',
      gatewayReady: 'Auth enforced',
      gatewayNotReady: 'Not ready',
      gatewayNotConfigured: 'Password not set',
      gatewayListenHint: 'Loopback only, for example 127.0.0.1:39770',
      routesTitle: 'Access routes',
      routesDesc: 'Every route points at one gateway port; the public path is always /dsh/v1.',
      routePrimary: 'Primary',
      routeEnable: 'Enable',
      routeDisable: 'Disable',
      routeSetPrimary: 'Set primary',
      routeAddTitle: 'Add public entry',
      routeProvider: 'Type',
      routeLabel: 'Label',
      routeOrigin: 'Public origin',
      routeOriginPlaceholder: 'https://dsh.example.com',
      routeAdd: 'Add',
      routeRemove: 'Delete',
      routeNoOrigin: 'No public origin yet',

      setupReady: 'Everything is ready',
      setupRequired: 'A few steps remain',
      setupTrustMissing: 'This DSH process does not trust the tailnet hostname, so browsers receive 403. Write the profile setting automatically, or restart DSH once with the command below.',
      autoTrust: 'Write trusted-host automatically',
      autoTrustHint: 'Adds the hostname to this profile’s connection.trustedHosts. The connection reconnects briefly; later starts need no --trusted-host.',
      trustReady: 'The tailnet hostname is trusted; no --trusted-host is needed at startup.',
      operatorHint: 'Tailscale Serve needs operator permission. Run once: sudo tailscale set --operator=$USER, then press Check again.',
      httpsHint: 'Use the Tailscale console steps below to enable MagicDNS and HTTPS certificates.',
      consoleTitle: 'Tailscale console setup',
      consoleDesc: 'MagicDNS and HTTPS certificates are enabled only in the Tailscale console. The plugin only reads status and writes Serve rules; it never changes the console. Labels may vary by console version; look for MagicDNS and HTTPS Certificates.',
      consoleAdmin: 'Tailscale console',
      consoleDns: 'DNS page (MagicDNS and HTTPS certificates)',
      consoleMachines: 'Machines (DNS name and online state)',
      consoleAcl: 'Access controls (optional)',
      consoleStep1: 'Open the DNS page and confirm MagicDNS is enabled. Turn it on if needed, then save if the page shows a Save button.',
      consoleStep2: 'In the HTTPS Certificates section on the same page, select Enable HTTPS and confirm. If the button is unavailable, finish MagicDNS first.',
      consoleStep3: 'Open Machines, find the machine running DSH, and confirm it is Connected. Open the machine to see its DNS name, such as <machine>.<tailnet>.ts.net.',
      consoleStep4: 'If you customized access controls, confirm the phone can reach this machine and the Serve ports in use. The default allow-all policy needs no change.',
      consoleStep5: 'Return here and select Check again or Rebuild Serve mapping.',
      consoleHintHttps: 'HTTPS certificates are not enabled on this tailnet. Follow steps 1-2 to enable MagicDNS and HTTPS.',
      consoleHintDns: 'No tailnet DNS name was read. Confirm MagicDNS is enabled and the host is signed in to Tailscale.',
      consoleHintLogin: 'Tailscale on the host is not signed in. Run tailscale up on the host and use the same account as the phone.',
      consoleHintOffline: 'This machine is not online in Machines. Start Tailscale on the host and confirm it is Connected.',
      consoleHintMissing: 'The tailscale command was not found. Install Tailscale on the host; in a container or WSL without host Tailscale, use manual mode.',
      consoleHintPermission: 'Writing Serve rules needs operator permission; this is not a console setting. On Linux run sudo tailscale set --operator=$USER.',
      consoleHintContainer: 'This container cannot see the host tailnet. Use manual mode, or install and sign in to Tailscale inside the container.',
      setupCommand: 'Launch command',
      setupRetry: 'Check again',
      setupServe: 'Rebuild Serve mapping',
      setupHelperHint: 'Use Restart in the Helper daemon card below; if it still fails, check the helper log. While the helper is down, permanent links and app pairing cannot work.',
      setupNoTailscale: 'Tailscale was not found. Install it and sign in to the same tailnet as your phone.',
      manualTitle: 'Manual access configuration',
      manualDesc: 'When this environment cannot see Tailscale, enter the public host and ports configured outside. The two HTTPS ports are the ports Tailscale Serve exposes to the tailnet, not local ports. The plugin will not call Tailscale or change your Serve rules.',
      manualEnable: 'Manual mode',
      manualDisable: 'Disable manual mode',
      manualHost: 'Public host',
      manualHostPlaceholder: 'e.g. desktop.tailxxxx.ts.net',
      manualHelperPort: 'Helper HTTPS port (mapped)',
      manualInstancePort: 'Current instance HTTPS port (mapped)',
      manualPortHint: 'The two HTTPS ports are the --https ports used by Tailscale Serve: in automatic mode the helper defaults to 443 and the instance to 8443. In manual mode fill in the ports actually exposed; they must differ.',
      manualHelperHttp: 'Helper local port (Serve target, chosen automatically)',
      manualDshPort: 'DSH local port (Serve target)',
      manualLocalHint: 'The two local ports need no input: the helper picks a free local port automatically (update the helper Serve rule if it changes), and the DSH local port is the port the current instance actually listens on.',
      manualSave: 'Save manual configuration',
      manualHint: 'Create one Serve rule for the instance and one for the helper on the machine that runs Tailscale, and make sure that machine can reach both local ports here. Forwarding only the instance port produces a QR code that cannot pair.',
      manualReady: 'Manual configuration is complete; access links and QR codes are available.',
      manualIncomplete: 'Manual configuration is incomplete; fill in the host and both HTTPS ports.',
      manualCommands: 'Serve rules to create manually',
      manualTargetHint: 'Replace <target-address> with an address reachable from the machine running Tailscale; it is usually 127.0.0.1. Only when DSH runs in WSL or a container and Tailscale runs on the host do you need the host address or a port forward.',
      envTitle: 'Environment',
      envPlatform: 'Platform',
      envShape: 'Shape',
      envTailscale: 'Tailscale',
      envTailscaleBin: 'Tailscale binary',
      tailscaleBinPlaceholder: 'e.g. C:\\Program Files\\Tailscale\\tailscale.exe',
      tailscaleBinHint: 'Leave empty to auto-detect from plugin config, DSH_MOBILE_TAILSCALE_BIN, PATH, and standard install locations.',
      clearPath: 'Clear',
      envHost: 'Tailnet host',
      envStateDir: 'State directory',
      envHelperVersion: 'Helper version',
      envDsh: 'DSH instance',
      envDegraded: 'Degraded',
      envNormal: 'Normal',
      yes: 'Yes',
      no: 'No',
      machineTitle: 'This machine',
      machineLabel: 'Name',
      machineNamePlaceholder: 'Name this machine',
      save: 'Save',
      cancel: 'Cancel',
      helperTitle: 'Helper daemon',
      helperRunning: 'Running',
      helperStopped: 'Stopped',
      helperUnreachable: 'Not responding',
      helperRestart: 'Restart',
      helperStop: 'Stop',
      helperLocalPort: 'Helper local port',
      helperLog: 'Recent log',
      helperNoLog: 'No log yet',
      helperIndependent: 'The helper runs independently of DSH, so permanent links survive DSH restarts.',
      instancesTitle: 'Instances and access links',
      current: 'Current',
      online: 'Online',
      offline: 'Offline',
      unknown: 'Unknown',
      activeSessions: 'Active sessions',
      liveSessions: 'Live sessions',
      lastActivity: 'Last activity',
      dshPort: 'DSH port',
      httpsPort: 'HTTPS port',
      serveReady: 'Mapped',
      servePending: 'Not mapped',
      serveError: 'Mapping error',
      permanentLink: 'Permanent entry (recommended)',
      directLink: 'Direct link (current token)',
      permanentNote: 'Stable address; survives DSH restarts.',
      directNote: 'Contains the current token; expires when DSH restarts.',
      defaultInstance: 'Set default',
      defaultBadge: 'Default',
      rename: 'Rename',
      noInstances: 'No DSH instance registered yet.',
      browserHelp: 'Browser instructions',
      browserHelpBody: '1. Install Tailscale on your phone and sign in to the same account.\n2. Scan the code or open the permanent entry.\n3. Add the permanent entry to your home screen or bookmarks.\n4. Keep using the permanent entry after a DSH restart; use the direct link if the helper is down.',
      copyAll: 'Copy instructions and links',
      foreignTitle: 'Other DSH processes found',
      foreignBody: 'These processes do not load this plugin, so no token link can be produced. Install the plugin for that profile and restart.',
      autostartTitle: 'Start at login',
      autostartHelper: 'Helper',
      autostartInstance: 'Current instance',
      autostartEnable: 'Enable',
      autostartDisable: 'Disable',
      autostartUnsupported: 'One-click autostart is not implemented on this platform. Linux uses systemd user units; configure Windows/macOS manually.',
      securityTitle: 'Pairing and credentials',
      regenerate: 'Regenerate pairing secret',
      regenerateConfirm: 'Confirm regeneration',
      regenerateNote: 'Old links and QR codes stop working immediately; the app must pair again.',
      dangerTitle: 'Cleanup',
      removeServe: 'Remove Serve mappings created by this plugin',
      cleanup: 'Remove helper, autostart, and state',
      cleanupConfirm: 'Confirm full cleanup',
      cleanupNote: 'This does not remove DSH itself. After cleanup, reinstall the plugin to use this page again.',
      busy: 'Working…',
      errorPrefix: 'Action failed: ',
      stateError: 'Could not read plugin state.',
      'reason.tailscale-missing': 'Tailscale CLI not found',
      'reason.container-without-tailscale': 'Container without a usable Tailscale',
      'reason.tailscale-not-running': 'Tailscale is not running or signed in',
      'reason.tailscale-login-required': 'Tailscale sign-in required',
      'reason.tailscale-permission': 'Tailscale Serve permission denied (try --operator or sudo)',
      'reason.tailscale-https-disabled': 'HTTPS certificates are not enabled on the tailnet',
      'reason.tailscale-offline': 'Tailscale is offline',
      'reason.tailnet-dns-missing': 'Tailnet DNS name unavailable (enable MagicDNS)',
      'reason.gateway-auth-missing': 'Gateway password is not set',
      'reason.gateway-missing': 'Built-in gateway is not running',
      'reason.gateway-not-running': 'Built-in gateway is not running',
      'reason.gateway-auth-bypass': 'Gateway is not enforcing Basic Auth',
      'reason.gateway-config-invalid': 'Gateway config is invalid',
      'reason.gateway-reload-failed': 'Gateway restart failed',
      'reason.gateway-upstream-error': 'Gateway cannot reach DSH/helper',
      'reason.gateway-disabled': 'Gateway is disabled',

      'reason.trusted-host-missing': 'DSH is missing --trusted-host',
      'reason.trust-unknown': 'Cannot confirm DSH trusted-host configuration',
      'reason.serve-unavailable': 'Cannot read Serve status',
      'reason.serve-port-in-use': 'Serve port is in use',
      'reason.manual-host-missing': 'Manual mode is missing the public host',
      'reason.manual-helper-port-missing': 'Manual mode is missing the helper HTTPS port',
      'reason.manual-instance-port-missing': 'Manual mode is missing the current instance HTTPS port',
      'reason.manual-port-conflict': 'Manual mode uses the same HTTPS port for the helper and the instance',
      'reason.helper-not-running': 'Helper is not running',
      'reason.helper-unreachable': 'Helper is not responding',
      'reason.container': 'Running in a container',
      'reason.wsl': 'Running under WSL',
      noDefault: 'None',
    };

    const css = `
.dshmr-root{display:flex;flex-direction:column;gap:14px;padding:2px 0 24px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}
.dshmr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:4px 0 6px}
.dshmr-title{font-size:18px;line-height:26px;font-weight:600;margin:0}
.dshmr-sub{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;margin:6px 0 0;max-width:720px}
.dshmr-card{border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;padding:16px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dshmr-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.dshmr-card-title{font-size:14px;font-weight:600;margin:0}
.dshmr-card-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;margin:0 0 10px}
.dshmr-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.dshmr-row:last-child{border-bottom:none}
.dshmr-row-label{color:var(--dsw-alias-label-secondary);font-size:12px}
.dshmr-row-value{font-size:13px;overflow-wrap:anywhere;text-align:right}
.dshmr-badge{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:1px 8px;font-size:12px;line-height:18px;border:.5px solid var(--dsw-alias-border-l2)}
.dshmr-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.dshmr-dot.ok{background:var(--dsw-alias-state-success-primary,#2e9e6b)}
.dshmr-dot.bad{background:var(--dsw-alias-state-error-primary,#c4453c)}
.dshmr-dot.warn{background:#c98a1b}
.dshmr-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.dshmr-btn{appearance:none;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;height:30px;padding:0 12px;font:inherit;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.dshmr-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshmr-btn:disabled{opacity:.5;cursor:default}
.dshmr-btn.primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-2,#fff);border-color:transparent}
.dshmr-btn.danger{color:var(--dsw-alias-state-error-primary,#c4453c);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c4453c) 40%,transparent)}
.dshmr-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px;overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:8px 0}
.dshmr-linkbox{display:flex;flex-direction:column;gap:8px;padding:10px 0;border-bottom:.5px dashed var(--dsw-alias-border-l2)}
.dshmr-linkbox:last-child{border-bottom:none}
.dshmr-link-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshmr-link-row{display:flex;gap:8px;align-items:center}
.dshmr-link{flex:1;min-width:0;font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:12px;line-height:18px;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;padding:7px 10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshmr-qr{width:148px;height:148px;background:#fff;border-radius:8px;padding:6px;box-sizing:border-box}
.dshmr-qr img{width:100%;height:100%;display:block}
.dshmr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 16px}
.dshmr-metrics{display:flex;flex-wrap:wrap;gap:14px;color:var(--dsw-alias-label-secondary);font-size:12px;margin:6px 0}
.dshmr-metrics b{color:var(--dsw-alias-label-primary);font-weight:600}
.dshmr-input{height:30px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);padding:0 10px;font:inherit;font-size:13px;min-width:0;flex:1}
.dshmr-alert{border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#c4453c) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c4453c) 8%,transparent);border-radius:10px;padding:10px 12px;color:var(--dsw-alias-label-primary);font-size:13px}
.dshmr-ok{border:.5px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#2e9e6b) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2e9e6b) 8%,transparent);border-radius:10px;padding:10px 12px;font-size:13px}
.dshmr-hint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dshmr-details{border-top:.5px solid var(--dsw-alias-border-l2);margin-top:8px;padding-top:8px}
.dshmr-details summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshmr-log{font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11px;line-height:16px;max-height:180px;overflow:auto;background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:8px;white-space:pre-wrap}
.dshmr-mono{font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:12px}
.dshmr-empty{color:var(--dsw-alias-label-secondary);font-size:13px;padding:8px 0}
@media (max-width:640px){.dshmr-qr{width:128px;height:128px}.dshmr-row{align-items:flex-start;flex-direction:column;gap:2px}.dshmr-row-value{text-align:left}}
`;

    function createController() {
      let snapshot = {
        data: null,
        error: null,
        loading: false,
        busy: null,
        notice: null,
        lastAt: 0,
      };
      const listeners = new Set();
      let timer = null;
      let active = 0;
      let inFlight = null;

      const emit = () => {
        for (const listener of listeners) listener();
      };
      const set = (patch) => {
        snapshot = { ...snapshot, ...patch };
        emit();
      };
      const getSnapshot = () => snapshot;
      const subscribe = (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };

      const refresh = async () => {
        if (inFlight) return inFlight;
        inFlight = (async () => {
          set({ loading: true });
          try {
            const response = await fetch('dsh-mobile/api/state', {
              credentials: 'same-origin',
              cache: 'no-store',
            });
            const json = await response.json().catch(() => null);
            if (!response.ok || !json || json.ok !== true) {
              throw new Error(json?.error?.message || `HTTP ${response.status}`);
            }
            set({ data: json.state, error: null, loading: false, lastAt: Date.now() });
          } catch (error) {
            set({ error: String(error?.message ?? error), loading: false });
          } finally {
            inFlight = null;
          }
        })();
        return inFlight;
      };

      const act = async (action, payload = {}) => {
        set({ busy: action, notice: null });
        try {
          const response = await fetch('dsh-mobile/api/action', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...payload }),
          });
          const json = await response.json().catch(() => null);
          if (!response.ok || !json || json.ok !== true) {
            throw new Error(json?.error?.message || `HTTP ${response.status}`);
          }
          if (json.deleted) {
            set({ data: null, busy: null, notice: 'deleted' });
            return json;
          }
          set({ data: json.state, busy: null, error: null, notice: action });
          return json;
        } catch (error) {
          set({ busy: null, error: String(error?.message ?? error) });
          return null;
        }
      };

      const start = () => {
        active += 1;
        if (active === 1) {
          void refresh();
          timer = setInterval(() => {
            void refresh();
          }, 5000);
          timer.unref?.();
        }
      };
      const stop = () => {
        active = Math.max(0, active - 1);
        if (active === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };

      return { getSnapshot, subscribe, refresh, act, start, stop };
    }

    function formatTime(iso, t) {
      if (!iso) return '—';
      const at = Date.parse(iso);
      if (!Number.isFinite(at)) return '—';
      const delta = Math.max(0, Date.now() - at);
      if (delta < 60000) return `${Math.floor(delta / 1000)}s`;
      if (delta < 3600000) return `${Math.floor(delta / 60000)}m`;
      if (delta < 86400000) return `${Math.floor(delta / 3600000)}h`;
      try {
        return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(at));
      } catch {
        return new Date(at).toLocaleString();
      }
    }

    function Badge({ tone, children }) {
      return h('span', { className: 'dshmr-badge' }, h('span', { className: `dshmr-dot ${tone}` }), children);
    }

    function Button({ children, onClick, variant, disabled, type }) {
      return h('button', {
        type: type || 'button',
        className: `dshmr-btn${variant ? ` ${variant}` : ''}`,
        onClick,
        disabled,
      }, children);
    }

    function CopyButton({ text, t }) {
      const [state, setState] = useState('idle');
      const copy = useCallback(async () => {
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
          } else {
            const area = document.createElement('textarea');
            area.value = text;
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand('copy');
            area.remove();
            if (!ok) throw new Error('copy failed');
          }
          setState('copied');
          window.setTimeout(() => setState('idle'), 1600);
        } catch {
          setState('failed');
          window.setTimeout(() => setState('idle'), 2400);
        }
      }, [text]);
      return h(Button, { onClick: copy }, state === 'copied' ? t('copied') : state === 'failed' ? t('copyFailed') : t('copy'));
    }

    function Row({ label, children }) {
      return h('div', { className: 'dshmr-row' },
        h('span', { className: 'dshmr-row-label' }, label),
        h('span', { className: 'dshmr-row-value' }, children));
    }

    function Card({ title, description, actions, children }) {
      return h('section', { className: 'dshmr-card' },
        h('div', { className: 'dshmr-card-head' },
          h('div', null,
            h('h3', { className: 'dshmr-card-title' }, title),
            description ? h('p', { className: 'dshmr-card-desc' }, description) : null),
          actions ? h('div', { className: 'dshmr-actions', style: { marginTop: 0 } }, actions) : null),
        children);
    }

    function LinkBox({ label, url, note, qr, t }) {
      if (!url) {
        return h('div', { className: 'dshmr-linkbox' },
          h('div', { className: 'dshmr-link-label' }, label),
          h('div', { className: 'dshmr-hint' }, t('servePending')));
      }
      return h('div', { className: 'dshmr-linkbox' },
        h('div', { className: 'dshmr-link-label' }, label),
        h('div', { className: 'dshmr-link-row' },
          h('div', { className: 'dshmr-link', title: url }, url),
          h(CopyButton, { text: url, t })),
        note ? h('div', { className: 'dshmr-hint' }, note) : null,
        qr && qr.dataUri ? h('div', { className: 'dshmr-qr' }, h('img', { src: qr.dataUri, alt: `${label} QR` })) : null);
    }

    function InstanceCard({ instance, isDefault, busy, act, t }) {
      const [editing, setEditing] = useState(false);
      const [name, setName] = useState(instance.name || '');
      const [confirm, setConfirm] = useState(false);
      useEffect(() => {
        setName(instance.name || '');
      }, [instance.name]);
      const saveName = async () => {
        const value = name.trim();
        if (!value) return;
        await act('rename-instance', { instanceId: instance.id, name: value });
        setEditing(false);
      };
      const serveTone = instance.serve?.configured ? 'ok' : instance.serve?.error ? 'bad' : 'warn';
      const serveText = instance.serve?.configured ? t('serveReady') : instance.serve?.error ? t('serveError') : t('servePending');
      return h('section', { className: 'dshmr-card' },
        h('div', { className: 'dshmr-card-head' },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('h3', { className: 'dshmr-card-title' }, instance.name),
              instance.current ? h(Badge, { tone: 'ok' }, t('current')) : null,
              isDefault ? h(Badge, { tone: 'ok' }, t('defaultBadge')) : null),
            h('div', { className: 'dshmr-metrics' },
              h('span', null, h(Badge, { tone: instance.online ? 'ok' : 'bad' }, instance.online ? t('online') : t('offline'))),
              h('span', null, `${t('activeSessions')} `, h('b', null, String(instance.activeSessions))),
              h('span', null, `${t('liveSessions')} `, h('b', null, String(instance.liveSessions))),
              h('span', null, `${t('lastActivity')} `, h('b', null, formatTime(instance.lastActivityAt, t)))),
            h('div', { className: 'dshmr-hint' },
              `DSH :${instance.dshPort ?? '—'} · 路径 ${instance.path ? `/dsh/${instance.path}` : '—'} · `,
              h(Badge, { tone: serveTone }, serveText))),
          h('div', { className: 'dshmr-actions', style: { marginTop: 0 } },
            isDefault ? null : h(Button, {
              onClick: () => act('set-default-instance', { instanceId: instance.id }),
              disabled: Boolean(busy),
            }, t('defaultInstance')),
            h(Button, { onClick: () => setEditing((value) => !value) }, t('rename')))),
        editing ? h('div', { className: 'dshmr-link-row', style: { marginTop: 8 } },
          h('input', {
            className: 'dshmr-input',
            value: name,
            maxLength: 80,
            onChange: (event) => setName(event.target.value),
            placeholder: instance.name,
          }),
          h(Button, { variant: 'primary', onClick: saveName, disabled: Boolean(busy) }, t('save')),
          h(Button, { onClick: () => setEditing(false) }, t('cancel'))) : null,
        h(LinkBox, {
          label: t('permanentLink'),
          url: instance.permanentUrl,
          note: t('permanentNote'),
          qr: instance.qr?.permanent,
          t,
        }),
        h(LinkBox, {
          label: t('directLink'),
          url: instance.accessUrl,
          note: instance.accessError || t('directNote'),
          qr: instance.qr?.direct,
          t,
        }),
        h('details', { className: 'dshmr-details' },
          h('summary', null, t('browserHelp')),
          h('p', { className: 'dshmr-hint', style: { whiteSpace: 'pre-wrap' } }, t('browserHelpBody')),
          h('div', { className: 'dshmr-actions' },
            h(CopyButton, {
              text: [
                `${instance.name}`,
                `${t('permanentLink')}: ${instance.permanentUrl ?? '—'}`,
                `${t('directLink')}: ${instance.accessUrl ?? '—'}`,
                t('browserHelpBody'),
              ].join('\n'),
              t,
            }))));
    }

    function ConfirmAction({ label, confirmLabel, onConfirm, disabled, variant, t }) {
      const [armed, setArmed] = useState(false);
      useEffect(() => {
        if (!armed) return undefined;
        const timer = window.setTimeout(() => setArmed(false), 5000);
        return () => window.clearTimeout(timer);
      }, [armed]);
      return h(Button, {
        variant: armed ? 'danger' : variant,
        disabled,
        onClick: () => {
          if (!armed) {
            setArmed(true);
            return;
          }
          setArmed(false);
          onConfirm();
        },
      }, armed ? confirmLabel : label);
    }

    function SetupCard({ state, busy, act, t }) {
      const setup = state.setup || {};
      const reasons = Array.isArray(setup.reasons) ? setup.reasons : [];
      const ready = !setup.required && reasons.length === 0;
      return h(Card, { title: t('setupTitle') },
        ready
          ? h('div', { className: 'dshmr-ok' }, t('setupReady'))
          : h('div', null,
            h('div', { className: 'dshmr-alert' }, t('setupRequired')),
            h('ul', { style: { margin: '8px 0 0', paddingLeft: 20 } },
              reasons.map((reason) => h('li', { key: reason }, t(`reason.${reason}`) || reason))),
            reasons.includes('helper-not-running') || reasons.includes('helper-unreachable')
              ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('setupHelperHint'))
              : null,
            setup.reasons?.includes('trusted-host-missing')
              ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('setupTrustMissing'))
              : null,
            setup.trust !== true && setup.canAutoTrust
              ? h('div', { className: 'dshmr-actions' },
                h(Button, { onClick: () => act('trust-host'), disabled: Boolean(busy) }, t('autoTrust')))
              : null,
            reasons.includes('tailscale-permission')
              ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('operatorHint'))
              : null,
            reasons.includes('tailscale-https-disabled')
              ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('httpsHint'))
              : null,
            setup.trust === false
              ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('autoTrustHint'))
              : setup.trust === true
                ? h('p', { className: 'dshmr-hint', style: { marginTop: 8 } }, t('trustReady'))
                : null,
            setup.launchCommand ? h('div', null,
              h('div', { className: 'dshmr-link-label', style: { marginTop: 10 } }, t('setupCommand')),
              h('pre', { className: 'dshmr-code' }, setup.launchCommand),
              h('div', { className: 'dshmr-actions' }, h(CopyButton, { text: setup.launchCommand, t }))) : null),
        h('div', { className: 'dshmr-actions' },
          h(Button, { onClick: () => act('refresh'), disabled: Boolean(busy) }, busy ? t('busy') : t('setupRetry')),
          setup.manual?.enabled
            ? null
            : h(Button, { onClick: () => act('install-serve'), disabled: Boolean(busy) }, t('setupServe'))));
    }

    function TailscaleConsoleCard({ state, t }) {
      const reasons = Array.isArray(state.setup?.reasons) ? state.setup.reasons : [];
      const hintKey = reasons.includes('tailscale-login-required') ? 'consoleHintLogin'
        : reasons.includes('tailscale-not-running') || reasons.includes('tailscale-offline')
          ? 'consoleHintOffline'
          : reasons.includes('tailscale-missing') ? 'consoleHintMissing'
            : reasons.includes('tailscale-https-disabled') ? 'consoleHintHttps'
              : reasons.includes('tailnet-dns-missing') ? 'consoleHintDns'
                : reasons.includes('tailscale-permission') ? 'consoleHintPermission'
                  : reasons.includes('container-without-tailscale') ? 'consoleHintContainer'
                    : null;
      const link = (label, href) => h('div', { className: 'dshmr-linkbox', key: href },
        h('div', { className: 'dshmr-link-label' }, label),
        h('div', { className: 'dshmr-link-row' },
          h('a', {
            className: 'dshmr-link',
            href,
            target: '_blank',
            rel: 'noreferrer noopener',
            style: { color: 'inherit', textDecoration: 'none', whiteSpace: 'normal', overflowWrap: 'anywhere' },
          }, href),
          h(CopyButton, { text: href, t })));
      return h(Card, { title: t('consoleTitle'), description: t('consoleDesc') },
        hintKey ? h('div', { className: 'dshmr-alert', style: { marginBottom: 10 } }, t(hintKey)) : null,
        h('ol', { style: { margin: '4px 0 0', paddingLeft: 20 } },
          [1, 2, 3, 4, 5].map((step) => h('li', { key: step }, t(`consoleStep${step}`)))),
        link(t('consoleAdmin'), 'https://login.tailscale.com/admin'),
        link(t('consoleDns'), 'https://login.tailscale.com/admin/dns'),
        link(t('consoleMachines'), 'https://login.tailscale.com/admin/machines'),
        link(t('consoleAcl'), 'https://login.tailscale.com/admin/acls'));
    }

    function GatewayCard({ state, busy, act, t }) {
      const gateway = state.gateway || {};
      const [user, setUser] = useState(gateway.user || 'dsh');
      const [password, setPassword] = useState('');
      const [listen, setListen] = useState(gateway.listen || '127.0.0.1:39770');
      useEffect(() => {
        setUser(gateway.user || 'dsh');
        setListen(gateway.listen || '127.0.0.1:39770');
      }, [gateway.user, gateway.listen]);
      const save = () => act('save-gateway', { user, password, listen });
      return h(Card, { title: t('gatewayTitle'), description: t('gatewayDesc') },
        h(Row, { label: t('gatewayStatus') },
          h(Badge, { tone: gateway.ok ? 'ok' : gateway.authConfigured ? 'warn' : 'bad' },
            gateway.ok ? t('gatewayReady') : gateway.authConfigured ? t('gatewayNotReady') : t('gatewayNotConfigured'))),
        h(Row, { label: t('gatewayListen') }, h('span', { className: 'dshmr-mono' }, gateway.listen || '—')),
        h(Row, { label: t('gatewayConfig') }, h('span', { className: 'dshmr-mono' }, gateway.configPath || '—')),
        gateway.error ? h('div', { className: 'dshmr-alert', style: { marginTop: 8 } }, gateway.error) : null,
        h('div', { className: 'dshmr-link-row', style: { marginTop: 10 } },
          h('input', {
            className: 'dshmr-input',
            value: listen,
            onChange: (event) => setListen(event.target.value),
            placeholder: '127.0.0.1:39770',
          })),
        h('p', { className: 'dshmr-hint', style: { marginTop: 6 } }, t('gatewayListenHint')),
        h('div', { className: 'dshmr-link-row', style: { marginTop: 8 } },
          h('input', {
            className: 'dshmr-input',
            value: user,
            onChange: (event) => setUser(event.target.value),
            placeholder: t('gatewayUser'),
          }),
          h('input', {
            className: 'dshmr-input',
            type: 'password',
            value: password,
            onChange: (event) => setPassword(event.target.value),
            placeholder: t('gatewayPassword'),
          })),
        h('p', { className: 'dshmr-hint', style: { marginTop: 6 } }, t('gatewayPasswordHint')),
        h('div', { className: 'dshmr-actions' },
          h(Button, { variant: 'primary', onClick: save, disabled: Boolean(busy) }, t('gatewaySave')),
          h(Button, { onClick: () => act('probe-gateway'), disabled: Boolean(busy) }, t('gatewayProbe'))));
    }

    function RoutesCard({ state, busy, act, t }) {
      const routes = Array.isArray(state.routes) ? state.routes : [];
      const [provider, setProvider] = useState('cloudflare-tunnel');
      const [label, setLabel] = useState('');
      const [origin, setOrigin] = useState('');
      const add = () => {
        const id = `public-${Date.now().toString(36)}`;
        act('save-route', {
          route: {
            id,
            kind: 'external',
            provider,
            label: label.trim() || provider,
            enabled: true,
            publicOrigin: origin.trim(),
          },
        });
      };
      return h(Card, { title: t('routesTitle'), description: t('routesDesc') },
        routes.map((route) => h('div', { key: route.id, className: 'dshmr-linkbox', style: { marginBottom: 10 } },
          h('div', { className: 'dshmr-link-row' },
            h('div', { className: 'dshmr-link-label' }, `${route.label} · ${route.provider}`),
            route.primary ? h(Badge, { tone: 'ok' }, t('routePrimary')) : null,
            h(Badge, { tone: route.enabled ? 'ok' : 'warn' }, route.enabled ? t('routeEnable') : t('routeDisable'))),
          h('div', { className: 'dshmr-hint' }, route.origin || t('routeNoOrigin')),
          route.error ? h('div', { className: 'dshmr-alert', style: { marginTop: 6 } }, route.error) : null,
          route.permanentUrl ? h('div', { className: 'dshmr-link-row', style: { marginTop: 6 } },
            h('div', { className: 'dshmr-link', title: route.permanentUrl }, route.permanentUrl),
            h(CopyButton, { text: route.permanentUrl, t })) : null,
          route.qr?.dataUri ? h('div', { className: 'dshmr-qr' }, h('img', { src: route.qr.dataUri, alt: `${route.label} QR` })) : null,
          route.snippet ? h('pre', { className: 'dshmr-code' }, route.snippet) : null,
          h('div', { className: 'dshmr-actions' },
            h(Button, {
              onClick: () => act('set-route-enabled', { id: route.id, enabled: !route.enabled }),
              disabled: Boolean(busy),
            }, route.enabled ? t('routeDisable') : t('routeEnable')),
            route.enabled && !route.primary ? h(Button, {
              onClick: () => act('set-primary-route', { id: route.id }),
              disabled: Boolean(busy),
            }, t('routeSetPrimary')) : null,
            route.kind === 'external' ? h(Button, {
              variant: 'danger',
              onClick: () => act('delete-route', { id: route.id }),
              disabled: Boolean(busy),
            }, t('routeRemove')) : null))),
        h('div', { style: { marginTop: 12 } },
          h('div', { className: 'dshmr-link-label' }, t('routeAddTitle')),
          h('div', { className: 'dshmr-link-row', style: { marginTop: 4 } },
            h('select', {
              className: 'dshmr-input',
              value: provider,
              onChange: (event) => setProvider(event.target.value),
            },
            h('option', { value: 'cloudflare-tunnel' }, 'Cloudflare Tunnel'),
            h('option', { value: 'trycloudflare' }, 'TryCloudflare'),
            h('option', { value: 'frp' }, 'frp'),
            h('option', { value: 'manual' }, 'Manual')),
            h('input', {
              className: 'dshmr-input',
              value: label,
              onChange: (event) => setLabel(event.target.value),
              placeholder: t('routeLabel'),
            })),
          h('div', { className: 'dshmr-link-row', style: { marginTop: 4 } },
            h('input', {
              className: 'dshmr-input',
              value: origin,
              onChange: (event) => setOrigin(event.target.value),
              placeholder: t('routeOriginPlaceholder'),
            }),
            h(Button, { variant: 'primary', onClick: add, disabled: Boolean(busy) || !origin.trim() }, t('routeAdd')))));
    }

    function EnvironmentCard({ state, busy, act, t }) {
      const env = state.environment || {};
      const tailscale = env.tailscale || {};
      const [tailscalePath, setTailscalePath] = useState(tailscale.bin || '');
      useEffect(() => {
        setTailscalePath(tailscale.bin || '');
      }, [tailscale.bin]);
      const savePath = () => act('set-tailscale-bin', { path: tailscalePath });
      const clearPath = () => {
        setTailscalePath('');
        act('set-tailscale-bin', { path: '' });
      };
      return h(Card, { title: t('envTitle') },
        h('div', { className: 'dshmr-grid' },
          h(Row, { label: t('envPlatform') }, env.platform || '—'),
          h(Row, { label: t('envShape') }, [env.container ? 'container' : null, env.wsl ? 'WSL' : null].filter(Boolean).join(' · ') || 'host'),
          h(Row, { label: t('envTailscale') }, tailscale.installed
            ? `${tailscale.running ? (tailscale.online ? t('online') : t('offline')) : t('helperStopped')}${tailscale.version ? ` · ${tailscale.version}` : ''}`
            : t('reason.tailscale-missing')),
          h(Row, { label: t('envTailscaleBin') }, h('span', { className: 'dshmr-mono' }, tailscale.bin || '—')),
          h(Row, { label: t('envHost') }, tailscale.dnsName || '—'),
          h(Row, { label: t('envStateDir') }, h('span', { className: 'dshmr-mono' }, state.machine?.stateDir || '—')),
          h(Row, { label: t('envHelperVersion') }, state.helper?.version || '—'),
          h(Row, { label: t('envDsh') }, `${state.machine?.label || '—'} · pid ${state.instances?.find((item) => item.id === state.currentInstanceId)?.pid ?? '—'}`),
          h(Row, { label: t('envDegraded') }, env.degraded ? t('yes') : t('no'))),
        h('div', { className: 'dshmr-link-row', style: { marginTop: 10 } },
          h('input', {
            className: 'dshmr-input',
            value: tailscalePath,
            onChange: (event) => setTailscalePath(event.target.value),
            placeholder: t('tailscaleBinPlaceholder'),
          }),
          h(Button, { variant: 'primary', onClick: savePath, disabled: Boolean(busy) }, t('save')),
          h(Button, { onClick: clearPath, disabled: Boolean(busy) }, t('clearPath'))),
        h('p', { className: 'dshmr-hint', style: { marginTop: 6 } }, t('tailscaleBinHint')));
    }

    function MachineCard({ state, busy, act, t }) {
      const [label, setLabel] = useState(state.machine?.label || '');
      useEffect(() => {
        setLabel(state.machine?.label || '');
      }, [state.machine?.label]);
      const dirty = label.trim() && label.trim() !== state.machine?.label;
      return h(Card, { title: t('machineTitle') },
        h('div', { className: 'dshmr-link-row' },
          h('input', {
            className: 'dshmr-input',
            value: label,
            maxLength: 80,
            placeholder: t('machineNamePlaceholder'),
            onChange: (event) => setLabel(event.target.value),
          }),
          h(Button, {
            variant: 'primary',
            disabled: !dirty || Boolean(busy),
            onClick: () => act('rename-machine', { label: label.trim() }),
          }, t('save'))),
        h('div', { style: { marginTop: 10 } },
          h(Row, { label: t('machineLabel') }, state.machine?.label || '—'),
          h(Row, { label: t('envHost') }, state.machine?.tailnetHost || '—'),
          h(Row, { label: t('permanentLink') }, state.machine?.permanentUrl
            ? h('span', { className: 'dshmr-mono' }, state.machine.permanentUrl)
            : '—')),
        state.machine?.qr ? h('div', { className: 'dshmr-qr', style: { marginTop: 10 } },
          h('img', { src: state.machine.qr.dataUri, alt: 'Pairing QR' })) : null);
    }

    function HelperCard({ state, busy, act, t }) {
      const helper = state.helper || {};
      const [showLog, setShowLog] = useState(false);
      return h(Card, {
        title: t('helperTitle'),
        description: t('helperIndependent'),
        actions: [
          h(Button, { key: 'restart', onClick: () => act('restart-helper'), disabled: Boolean(busy) }, t('helperRestart')),
          h(Button, { key: 'stop', onClick: () => act('stop-helper'), disabled: Boolean(busy) }, t('helperStop')),
        ],
      },
      h(Row, { label: 'Status' }, h(Badge, {
        tone: (helper.healthy ?? helper.running) ? 'ok' : 'bad',
      }, (helper.healthy ?? helper.running)
        ? t('helperRunning')
        : helper.running ? t('helperUnreachable') : t('helperStopped'))),
      h(Row, { label: 'PID' }, helper.pid ?? '—'),
      h(Row, { label: t('helperLocalPort') }, helper.port ?? '—'),
      h(Row, { label: t('httpsPort') }, helper.httpsPort ?? '—'),
      helper.error ? h('div', { className: 'dshmr-alert', style: { marginTop: 8 } }, helper.error) : null,
      h('details', {
        className: 'dshmr-details',
        onToggle: (event) => setShowLog(event.currentTarget.open),
      },
      h('summary', null, t('helperLog')),
      showLog
        ? h('pre', { className: 'dshmr-log' }, (helper.logTail || []).length ? helper.logTail.join('\n') : t('helperNoLog'))
        : null));
    }

    function AutostartCard({ state, busy, act, t }) {
      const autostart = state.autostart || {};
      if (autostart.supported === false) {
        return h(Card, { title: t('autostartTitle') }, h('p', { className: 'dshmr-hint' }, autostart.note || t('autostartUnsupported')));
      }
      const helper = autostart.helper || {};
      const instance = autostart.instances?.[state.currentInstanceId] || {};
      const toggle = (target, enabled) => act(enabled ? 'disable-autostart' : 'enable-autostart', { target });
      return h(Card, { title: t('autostartTitle') },
        h(Row, { label: t('autostartHelper') },
          h('span', { style: { display: 'inline-flex', gap: 8, alignItems: 'center' } },
            h(Badge, { tone: helper.enabled ? 'ok' : 'warn' }, helper.enabled ? t('yes') : t('no')),
            h(Button, { onClick: () => toggle('helper', helper.enabled), disabled: Boolean(busy) }, helper.enabled ? t('autostartDisable') : t('autostartEnable')))),
        h(Row, { label: t('autostartInstance') },
          h('span', { style: { display: 'inline-flex', gap: 8, alignItems: 'center' } },
            h(Badge, { tone: instance.enabled ? 'ok' : 'warn' }, instance.enabled ? t('yes') : t('no')),
            h(Button, { onClick: () => toggle('instance', instance.enabled), disabled: Boolean(busy) }, instance.enabled ? t('autostartDisable') : t('autostartEnable')))));
    }

    function SecurityCard({ state, busy, act, t }) {
      return h(Card, { title: t('securityTitle') },
        h('p', { className: 'dshmr-hint' }, t('regenerateNote')),
        h('div', { className: 'dshmr-actions' },
          h(ConfirmAction, {
            label: t('regenerate'),
            confirmLabel: t('regenerateConfirm'),
            onConfirm: () => act('regenerate-secret'),
            disabled: Boolean(busy),
            t,
          })),
        state.machine?.secretRotatedAt
          ? h('div', { className: 'dshmr-hint', style: { marginTop: 8 } }, `rotated: ${state.machine.secretRotatedAt}`)
          : null);
    }

    function DangerCard({ state, busy, act, t }) {
      return h(Card, { title: t('dangerTitle') },
        h('p', { className: 'dshmr-hint' }, t('cleanupNote')),
        h('div', { className: 'dshmr-actions' },
          h(Button, { onClick: () => act('remove-serve'), disabled: Boolean(busy) }, t('removeServe')),
          h(ConfirmAction, {
            label: t('cleanup'),
            confirmLabel: t('cleanupConfirm'),
            onConfirm: () => act('cleanup', { confirm: true }),
            disabled: Boolean(busy),
            variant: 'danger',
            t,
          })));
    }

    function LoadingOrError({ state, refresh, t }) {
      if (state.data) return null;
      return h('div', { className: 'dshmr-card' },
        state.error
          ? h('div', null,
            h('div', { className: 'dshmr-alert' }, `${t('stateError')} ${state.error}`),
            h('div', { className: 'dshmr-actions' }, h(Button, { onClick: refresh }, t('retry'))))
          : h('div', { className: 'dshmr-empty' }, t('loading')));
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      render() {
        if (this.state.failed) {
          return h('div', { className: 'dshmr-alert' }, 'DSH Mobile UI crashed. Reload the page and check the Host log.');
        }
        return this.props.children;
      }
    }

    function Page({ useRemote, controller, refresh, act, t }) {
      const remote = useRemote((snapshot) => snapshot);
      useEffect(() => {
        if (!controller) return undefined;
        controller.start();
        return () => controller.stop();
      }, [controller]);
      const state = remote || { data: null };
      if (!state.data) {
        return h('div', { className: 'dshmr-root' },
          h('div', { className: 'dshmr-head' },
            h('div', null,
              h('h2', { className: 'dshmr-title' }, t('title')),
              h('p', { className: 'dshmr-sub' }, t('subtitle')))),
          h(LoadingOrError, { state, refresh, t }));
      }
      const data = state.data;
      const busy = Boolean(state.busy);
      const defaultId = data.machine?.defaultInstanceId ?? null;
      return h('div', { className: 'dshmr-root' },
        h('div', { className: 'dshmr-head' },
          h('div', null,
            h('h2', { className: 'dshmr-title' }, t('title')),
            h('p', { className: 'dshmr-sub' }, t('subtitle'))),
          h(Button, { onClick: refresh, disabled: state.loading }, state.loading ? t('refreshing') : t('refresh'))),
        state.error ? h('div', { className: 'dshmr-alert' }, `${t('errorPrefix')}${state.error}`) : null,
        state.busy ? h('div', { className: 'dshmr-hint' }, `${t('busy')} (${state.busy})`) : null,
        h(SetupCard, { state: data, busy, act, t }),
        h(GatewayCard, { state: data, busy, act, t }),
        h(RoutesCard, { state: data, busy, act, t }),
        !data.setup?.manual?.enabled ? h(TailscaleConsoleCard, { state: data, t }) : null,
        h(EnvironmentCard, { state: data, busy, act, t }),
        h(MachineCard, { state: data, busy, act, t }),
        h(HelperCard, { state: data, busy, act, t }),
        h('section', { className: 'dshmr-card' },
          h('div', { className: 'dshmr-card-head' }, h('h3', { className: 'dshmr-card-title' }, t('instancesTitle'))),
          data.instances?.length
            ? data.instances.map((instance) => h(InstanceCard, {
              key: instance.id,
              instance,
              isDefault: instance.id === defaultId,
              busy,
              act,
              t,
            }))
            : h('div', { className: 'dshmr-empty' }, t('noInstances'))),
        Array.isArray(data.foreignInstances) && data.foreignInstances.length
          ? h(Card, { title: t('foreignTitle') },
            h('p', { className: 'dshmr-hint' }, t('foreignBody')),
            data.foreignInstances.map((item) => h(Row, {
              key: `${item.pid}-${item.port}`,
              label: `PID ${item.pid}`,
            }, `${item.command || 'dsh'}${item.port ? ` · :${item.port}` : ''}`)))
          : null,
        h(AutostartCard, { state: data, busy, act, t }),
        h(SecurityCard, { state: data, busy, act, t }),
        h(DangerCard, { state: data, busy, act, t }));
    }

    function SettingsIcon({ size }) {
      const px = size || 16;
      return h('svg', { width: px, height: px, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('rect', { x: 7, y: 2.5, width: 10, height: 19, rx: 2.2 }),
        h('path', { d: 'M9.6 8.5 12 11l-2.4 2.5' }),
        h('path', { d: 'M13 13.5h2.4' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.plugin = 'dsh-mobile-remote';
          style.textContent = css;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'dsh-mobile-remote: styles');

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-mobile-remote: locales');
        const t = ctx.locale.bind(NS);
        const controller = createController();

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-mobile-remote',
          order: 900,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({
            hooks: { remote: controller },
            controller,
            refresh: () => controller.refresh(),
            act: (action, payload) => controller.act(action, payload),
          }),
        }, (props) => h(Boundary, null, h(Page, props))));

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'dsh-mobile-remote',
          locale: NS,
        }, SettingsIcon));
      },
    };
  },
});
