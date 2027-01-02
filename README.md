# OpenWrt / ImmortalWrt 软件包

本仓库提供用于构建 OpenWrt 和 ImmortalWrt 固件的源码 feed，不是可直接添加到路由器的二进制软件源。

## 组件

| 软件包 | 版本 | 功能 |
| --- | --- | --- |
| `luci-app-airoha-npu` | `20270102-r2` | Airoha NPU 状态与 CPU 调频 |
| `luci-app-airoha-flowsense` | `20270102-r3` | Airoha 硬件加速设置与流量监控 |
| `luci-app-airoha-fancontrol` | `20270102-r1` | Airoha 温控与风扇调速 |
| `luci-app-sbe1v1k-fancontrol` | `20270102-r2` | SBE1V1K 风扇控制与温度监测 |
| `luci-app-wifi7` | `20270102-r1` | WiFi 7 射频、MLO 与客户端管理 |
| `luci-app-easymesh` | `20270102-r10` | [EasyMesh 单频至三频组网、连接检查与恢复](luci-app-easymesh/README.md) |
| `prplmesh-easymesh` | `6.3.0-r7` | [prplMesh 控制器、代理和 IEEE 1905.1 传输服务](prplmesh-easymesh/README.md) |
| `luci-app-homeproxy` | `20270102-r7` | 基于 sing-box 的代理管理 |
| `sing-box-tiny` | `1.14.13-r3` | 跟随 SagerNet 官方稳定版 |

## 兼容性

- **[EasyMesh](luci-app-easymesh/README.md)** 需要 `br-lan`、mac80211、支持 Multi-AP 的 wpad 和配套后端。6 GHz 需支持 WPA3-SAE 和管理帧保护。无线回程还需驱动支持四地址转发。请先在隔离网络完成双机验证。
- **HomeProxy** 可在满足依赖的固件上独立构建，需要 sing-box 1.14.0 或更新版本。访问控制依赖 `luci-app-firewall` 提供的控件。本 feed 提供 `sing-box-tiny`。
- **Airoha**：FlowSense 和风扇控制限 Airoha 目标，风扇控制另需 NCT7802。FlowSense 的 VLAN、PPPoE 加速和桥接兼容模式需要 `kmod-br-netfilter` 提供相应接口；NPU 状态和 CPU 调频分别依赖 PPE 和 CPUFreq 接口。
- **`sing-box-tiny`**：源码构建所需 Go 版本以对应上游 `go.mod` 为准。构建前请核对目标分支的软件包 feed 是否提供所需工具链。
- **[WiFi 7](luci-app-wifi7/README.md)** 适配 W1700K 的 MT7996 和 SBE1V1K 的三路 QCN9274，功能取决于驱动和无线工具。
- **[SBE1V1K 风扇控制](luci-app-sbe1v1k-fancontrol/README.md)**：仅适用于 Askey SBE1V1K 的 PWM 风扇，不使用 Airoha 的 NCT7802 接口。

## 使用

在固件源码根目录的 `feeds.conf` 中添加（若文件不存在，先复制 `feeds.conf.default`）：

```text
src-git mypackages https://github.com/yahuisme/packages.git;main
```

**已有同名配方时先核对来源。** `-p mypackages` 不会替换已导入的配方。

更新 feeds 并导入所需配方，再在 `menuconfig` 中选包。以 HomeProxy 为例：

```sh
./scripts/feeds update -a
./scripts/feeds install -p mypackages luci-app-homeproxy sing-box-tiny
make menuconfig
```

在 `menuconfig` 中按 `/` 搜索 `luci-app-homeproxy`。若找不到该包，先检查 feed 更新、配方来源和目标依赖。

单独使用 `sing-box-tiny` 时，先编辑 `/etc/sing-box/config.json` 再启用服务。默认配置不监听端口。若 `conffile` 使用相对路径，服务会从 `workdir` 读取配置。重启前会先检查新配置，检查失败时保留原实例。

## 维护

[更新工作流](.github/workflows/update-packages.yaml) 每天香港时间 06:00 检查 GeoIP、GeoSite 和 sing-box 稳定版更新。Dashboard 仅手动更新。

[本地测试说明](.github/scripts/TESTING.md)
