# HomeProxy 上游跟踪

来源：[VIKINGYFY/packages](https://github.com/VIKINGYFY/packages)。从上游 `3535ade`（本地 `a2f2057`）起独立维护，只移植有用的变更，不同步整树、版本号或规则数据。

## 最新核对 · 2026-12-10

- [核对范围](https://github.com/VIKINGYFY/packages/compare/fd1b02531e40f2e0401aed532a53be7512db3a93...63395caf2846957dda3be5b27238ae1e4f8bd334)：26 条 HomeProxy 提交，含 13 条数据更新。下次从 `63395caf2846957dda3be5b27238ae1e4f8bd334` 续查。
- **已移植**：[Tailscale 出口分流](https://github.com/VIKINGYFY/packages/commit/03e97678e0a280ce8de0e27f50e5168fc55c385f)。公网走 HomeProxy 分流和 DNS；保留私网、已宣告子网与 MagicDNS。
- **不移植**：VMess 修复本地已有；HY2 整证书指纹和按出站筛选 AAAA 等稳定核心支持后再评估；异步诊断依赖较新的 rpcd，暂不提高兼容门槛。保留 URLTest 默认不中断连接。

更早的取舍和本地改动见 [Git 历史](https://github.com/yahuisme/packages/commits/main/luci-app-homeproxy)。
