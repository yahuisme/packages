# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2022-2023 ImmortalWrt.org

include $(TOPDIR)/rules.mk

LUCI_TITLE:=OpenWrt proxy platform based on sing-box
LUCI_PKGARCH:=all
LUCI_DEPENDS:= \
	+luci-base \
	+luci-app-firewall \
	+sing-box \
	+dnsmasq \
	+firewall4 \
	+kmod-tun \
	+kmod-nft-queue \
	+curl \
	+flock \
	+unzip \
	+ucode-mod-digest
LUCI_EXTRA_DEPENDS:=sing-box (>=1.14.0)

PKG_NAME:=luci-app-homeproxy
PKG_VERSION:=20270102
PKG_RELEASE:=6
PKG_PO_VERSION:=$(PKG_VERSION)-r$(PKG_RELEASE)
LUCI_MAINTAINER:=yahuisme <40222380+yahuisme@users.noreply.github.com>

define Package/luci-app-homeproxy/conffiles
/etc/config/homeproxy
/etc/homeproxy/cache/
/etc/homeproxy/certs/
/etc/homeproxy/dashboard/
/etc/homeproxy/ruleset/
/etc/homeproxy/tailscale/
/etc/homeproxy/resources/
/etc/homeproxy/diversion/
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
