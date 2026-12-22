# OpenWrt / ImmortalWrt 软件包

OpenWrt / ImmortalWrt 固件构建用源码 feed，不提供二进制软件源。

## 组件

| 软件包 | 版本 | 功能 |
| --- | --- | --- |
| `luci-app-airoha-npu` | `20261222-r1` | Airoha NPU 状态与 CPU 调频 |
| `luci-app-airoha-flowsense` | `20261222-r1` | Airoha 硬件加速设置与流量监控 |
| `luci-app-airoha-fancontrol` | `20261222-r1` | Airoha 温控与风扇调速 |
| `luci-app-sbe1v1k-fancontrol` | `20261222-r1` | SBE1V1K 风扇控制与温度监测 |
| `luci-app-wifi7` | `20261222-r1` | WiFi 7 射频、MLO 与客户端管理 |
| `luci-app-homeproxy` | `20261222-r1` | 基于 sing-box 的代理管理 |
| `sing-box-tiny` | `1.14.10-r1` | 跟随 SagerNet 官方稳定版 |

## 兼容性

- **HomeProxy** 可在满足依赖的固件上独立构建，需要 sing-box 1.14.0 或更新版本；本 feed 提供 `sing-box-tiny`。
- **Airoha**：FlowSense 和风扇控制限 Airoha 目标，风扇控制另需 NCT7802。FlowSense 的 VLAN、PPPoE 加速和桥接兼容模式需要 `kmod-br-netfilter` 提供相应接口；NPU 状态和 CPU 调频分别依赖 PPE 和 CPUFreq 接口。
- **`sing-box-tiny`**：源码构建所需 Go 版本以对应上游 `go.mod` 为准。例如 1.14.8 至少需要 Go 1.26，标准 24.10 软件包 feed 不满足此要求。
- **[WiFi 7](luci-app-wifi7/README.md)** 适配 W1700K 的 MT7996 和 SBE1V1K 的三路 QCN9274，功能取决于驱动和无线工具。
- **[SBE1V1K 风扇控制](luci-app-sbe1v1k-fancontrol/README.md)**：仅适用于 Askey SBE1V1K 的 PWM 风扇，不使用 Airoha 的 NCT7802 接口。

## 使用

在固件源码根目录的 `feeds.conf` 中添加（若文件不存在，先复制 `feeds.conf.default`）：

```text
src-git mypackages https://github.com/yahuisme/packages.git;main
```

更新 feeds、导入配方，再在 `menuconfig` 中选包。以 HomeProxy 为例：

```sh
./scripts/feeds update -a
./scripts/feeds install -p mypackages luci-app-homeproxy sing-box-tiny
make menuconfig
```

若已有同名配方，请核对来源；`-p mypackages` 不会替换已导入的配方。

单独使用 `sing-box-tiny` 时，先编辑 `/etc/sing-box/config.json` 再启用服务。默认配置不监听端口。

## 维护

每日检查 GeoIP、GeoSite 和 sing-box 稳定版更新。Dashboard 仅手动更新。

[本地测试说明](.github/scripts/TESTING.md)
