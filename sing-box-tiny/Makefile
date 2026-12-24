# SPDX-License-Identifier: GPL-3.0-only
#
# Copyright (C) 2022-2023 ImmortalWrt.org

include $(TOPDIR)/rules.mk

PKG_NAME:=sing-box
PKG_UPSTREAM_VERSION:=1.14.11
PKG_VERSION:=$(PKG_UPSTREAM_VERSION)
PKG_RELEASE:=1

PKG_SOURCE:=$(PKG_NAME)-$(PKG_UPSTREAM_VERSION).tar.gz
PKG_SOURCE_URL:=https://codeload.github.com/SagerNet/sing-box/tar.gz/v$(PKG_UPSTREAM_VERSION)?
PKG_HASH:=908c737fe93e1c30c68ab3603cb0967db2b29f87027c072ca5fc26ca607336be
PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)-$(PKG_UPSTREAM_VERSION)

PKG_LICENSE:=GPL-3.0-or-later
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=Tianling Shen <cnsztl@immortalwrt.org>
PKG_CPE_ID:=cpe:/a:sagernet:sing-box

PKG_CONFIG_DEPENDS:= \
	CONFIG_SING_BOX_TINY_BUILD_ACME \
	CONFIG_SING_BOX_TINY_BUILD_CLASH_API \
	CONFIG_SING_BOX_TINY_BUILD_DHCP \
	CONFIG_SING_BOX_TINY_BUILD_GRPC \
	CONFIG_SING_BOX_TINY_BUILD_GVISOR \
	CONFIG_SING_BOX_TINY_BUILD_QUIC \
	CONFIG_SING_BOX_TINY_BUILD_TAILSCALE \
	CONFIG_SING_BOX_TINY_BUILD_UTLS \
	CONFIG_SING_BOX_TINY_BUILD_V2RAY_API \
	CONFIG_SING_BOX_TINY_BUILD_WIREGUARD

PKG_BUILD_DEPENDS:=golang/host
PKG_BUILD_PARALLEL:=1
PKG_BUILD_FLAGS:=no-mips16

GO_PKG:=github.com/sagernet/sing-box
GO_PKG_BUILD_PKG:=$(GO_PKG)/cmd/sing-box
GO_PKG_LDFLAGS_X:=$(GO_PKG)/constant.Version=$(PKG_UPSTREAM_VERSION)

include $(INCLUDE_DIR)/package.mk
include $(TOPDIR)/feeds/packages/lang/golang/golang-package.mk

define Package/sing-box-tiny
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=Web Servers/Proxies
  TITLE:=The universal proxy platform (tiny/custom version)
  URL:=https://sing-box.sagernet.org/
  DEPENDS:=$(GO_ARCH_DEPENDS) +ca-bundle +kmod-inet-diag +kmod-tun
  PROVIDES:=sing-box
  USERID:=sing-box=5566:sing-box=5566
endef

define Package/sing-box-tiny/description
  Sing-box is a universal proxy platform which supports hysteria, SOCKS, Shadowsocks,
  ShadowTLS, trojan, VLess, VMess, WireGuard and so on.
endef

define Package/sing-box-tiny/config
  if PACKAGE_sing-box-tiny
    config SING_BOX_TINY_BUILD_ACME
    bool "Build with ACME TLS certificate issuer support"

    config SING_BOX_TINY_BUILD_CLASH_API
    bool "Build with Clash API support"
    default y

    config SING_BOX_TINY_BUILD_DHCP
    bool "Build with DHCP support"

    config SING_BOX_TINY_BUILD_GRPC
    bool "Build with standard gRPC support"
    help
      Standard gRPC has good compatibility but poor performance.

    config SING_BOX_TINY_BUILD_GVISOR
    bool "Build with gVisor support"
    default y if aarch64||arm||i386||x86_64

    config SING_BOX_TINY_BUILD_QUIC
    bool "Build with QUIC support"
    default y
    help
      Required by HTTP3 DNS transports, Naive inbound,
      Hysteria inbound / outbound, and v2ray QUIC transport.

    config SING_BOX_TINY_BUILD_TAILSCALE
    bool "Build with Tailscale support"
    select SING_BOX_TINY_BUILD_GVISOR

    config SING_BOX_TINY_BUILD_UTLS
    bool "Build with uTLS support"
    default y

    config SING_BOX_TINY_BUILD_V2RAY_API
    bool "Build with V2Ray API support"

    config SING_BOX_TINY_BUILD_WIREGUARD
    bool "Build with WireGuard support"
    default y if aarch64||arm||i386||x86_64
  endif
endef

GO_PKG_TAGS:=$(subst $(space),$(comma),$(strip \
	http2legacy \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_ACME),with_acme) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_CLASH_API),with_clash_api) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_DHCP),with_dhcp) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_GRPC),with_grpc) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_GVISOR),with_gvisor) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_QUIC),with_quic) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_TAILSCALE),with_tailscale) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_UTLS),with_utls) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_V2RAY_API),with_v2ray_api) \
	$(if $(CONFIG_SING_BOX_TINY_BUILD_WIREGUARD),with_wireguard) \
))

define Package/sing-box-tiny/conffiles
/etc/config/sing-box
/etc/sing-box/
endef

define Package/sing-box-tiny/install
	$(call GoPackage/Package/Install/Bin,$(1))

	$(INSTALL_DIR) $(1)/etc/sing-box
	$(INSTALL_DATA) ./files/config.json $(1)/etc/sing-box/config.json

	$(INSTALL_DIR) $(1)/etc/config/
	$(INSTALL_CONF) ./files/sing-box.conf $(1)/etc/config/sing-box
	$(INSTALL_DIR) $(1)/etc/init.d/
	$(INSTALL_BIN) ./files/sing-box.init $(1)/etc/init.d/sing-box
endef

$(eval $(call BuildPackage,sing-box-tiny))
