# 隔离验证

从仓库根运行：

```sh
/opt/test-tools/bin/run-bounded-test /opt/test-tools/run-in-repo /root/repos/packages python3 luci-app-sbe1v1k-fancontrol/tests/test_fan.py
/opt/test-tools/bin/run-bounded-test /opt/test-tools/run-in-repo /root/repos/packages node luci-app-sbe1v1k-fancontrol/tests/test_view.js
```

- 真实 ucode、libuci、BusyBox，私有 fake sysfs：4、9、16 档的四种模式、异常回差和 PWM 读回、只写模式节点、默认无写、停止清除、失败/读回、未支持接口、板型与温区、只读 RPC、procd 注册。
- 原生 LuCI 加载器、表单、UCI 客户端与模拟传输：从 1 开始显示档位、四种模式、缺接口仅自动、只读、暂存/应用、失败复位、状态刷新及原生 LMO 中文查找。

不运行内核 C 或实机服务；fake sysfs 不模拟实际散热。固定源链重放和实机温控验收分别进行。
