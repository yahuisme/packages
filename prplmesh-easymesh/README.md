# prplMesh for EasyMesh

`prplmesh-easymesh` 为 [LuCI EasyMesh](../luci-app-easymesh/README.md) 提供 IEEE 1905.1 传输、Controller、Agent 和 BML 查询。默认关闭。与占用相同配置和进程的 `prplmesh`、`prplmesh-stock` 冲突。

## 源码与移植

- [prplMesh 6.3.0](https://gitlab.com/prpl-foundation/prplmesh/prplMesh/-/tree/6060d88d8c73f25f9c6283cb93d1c5ee027f8ae6) 使用 GitLab 发布归档。SHA-256 固定在 [Makefile](Makefile)。后端采用 `stock` 平台、nl80211、UCI 和内置 WPA 控制客户端。构建主机需要 Python 3 与 PyYAML。未启用 WHM 或 NBAPI。
- [OpenWrt 适配补丁](patches/100-stock-openwrt.patch) 基于 [Fall 的移植](https://github.com/fxfall/zmesh-prplmesh/tree/92a5dc6c9a2e74c0931e6f6874920c49213b20ea/prplmesh)，沿用 [Andrei Ovcharenko 的 stock 平台工作](https://github.com/krotname/openwrt-prplmesh-easymesh/tree/999511f077961d74803513262938b2499d69588f)。将移植补丁按文件名顺序正向应用到 6.3.0，排除已在上游的接口映射、UCC 工厂与关联帧位域改动，合并其余变更及新增源文件。升级时从干净归档逐个检查差异，不要反向套用上游已有改动。
- [回程与状态补丁](patches/200-luci-backhaul.patch) 将 `br-lan` 与有线候选端口分开。子节点使用 `StaticList` 或 `WirelessOnly`。后者清空候选端口，前者按是否配置 STA 区分仅有线和有线优先。Agent 每两秒更新 `/var/run/easymesh.state`，包含进程号、控制器连接、自动配置、回程类型、控制器 MAC 和实际接口。LuCI 丢弃过期或进程不匹配的记录。
- [无线回程补丁](patches/300-nl80211-station.patch) 监听所选有线端口的链路变化。仅有线模式等待端口恢复。有线优先模式允许转入无线选路，重新插线后沿用上游的控制器探测。无线侧先等待已有连接，再通过 wpa_supplicant 扫描并选择 netifd 创建的 Multi-AP 网络。入桥前检查内核四地址状态，入桥后复核实际网桥。
- [日志补丁](patches/400-private-credentials.patch) 从 Agent 自动配置、连接恢复和 nl80211 接入点的日志中移除无线密钥及认证调试数据。
- [资源管理补丁](patches/500-runtime-resources.patch) 由回程定时器分步连接 wpa_supplicant，避免在初始化等待期空转。读取接口列表后释放 UCI 上下文，并清理错误信息缓冲区。
- [6 GHz 补丁](patches/600-6ghz.patch) 按运行频率和工作类别区分 5 GHz 与 6 GHz，处理 6 GHz 的 SAE 配置、回程扫描和同名网络选路。6 GHz 接入点禁用 WPS，回程复用 netifd 的 Multi-AP STA。安装包提供 `/usr/share/prplmesh/easymesh-6g` 标记，避免新版 LuCI 在旧后端上开放 6 GHz。标记仅表示后端已适配，硬件及法规条件见[频段设置](../luci-app-easymesh/README.md#频段设置)。

## 运行边界

[服务脚本](files/prplmesh.init) 通过 procd 按角色启动进程。Agent 启动前等待所选 AP 的 hostapd 控制套接字。配置了无线回程时，还需等待 `wlan0-sta` 接口创建。仅无线模式须等 wpa_supplicant 控制套接字就绪；有线优先模式可先使用有线连接。`wlan0` 是主射频上的 AP，`wlan1`、`wlan2` 为可选 AP。无线 STA 不预先加入 LAN，交由 Agent 处理。配置生成、确认与恢复由 [本地 RPC](../luci-app-easymesh/root/usr/libexec/rpcd/luci.easymesh) 负责。

仅名称、密码和加密方式一致时合并 `bss_profile`。三频同名时，2.4 GHz 与 5 GHz 共用 WPA2 配置，6 GHz 单独使用 SAE、H2E 和强制 PMF。不同名时关闭跨频段引导。全局回程凭据和 `wlan0-sta` 对应主频段，各接入点使用所属频段的名称和密码。沿用本机 Wi-Fi 时由 RPC 读取密码，页面只接收频段、名称和可用状态等信息。准备子路由使用 LuCI 原生网络应用流程，独立于 EasyMesh 的无线恢复记录。

仅无线和有线优先将子路由主射频设为 `channel=auto`，由 netifd、wpa_supplicant 与 hostapd 协调信道。自定义扫描或信道列表不会被清除。就绪检查要求接入点及当前上联的网桥端口均处于转发状态。无线回程还需 `iw dev wlan0-sta link` 报告的频率与所选主频段一致。STP 通过当前 LuCI 会话单独确认，仅在 `br-lan` 的运行状态已启用时允许使用有线优先。

配方和服务脚本沿用 GPL-2.0-only，协议栈和移植源文件保留上游许可证及署名。已核对归档，验证补丁无模糊应用并解析改动文件的 C++ 语法。还需通过目标构建、动态库与启动检查，以及 [双机验收](../luci-app-easymesh/README.md#验证范围)。
