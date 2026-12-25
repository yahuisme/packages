# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (c) 2026 yahuisme

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-wifi7
PKG_VERSION:=20261225
PKG_RELEASE:=1

LUCI_PKGNAME:=luci-app-wifi7
LUCI_TITLE:=LuCI Support for WiFi 7 (MT7996 and QCN9274)
LUCI_DESCRIPTION:=LuCI WiFi 7 Manager with support for MLO, 6GHz, diagnostics and multi-band status.
LUCI_DEPENDS:=+luci-base +luci-mod-network +rpcd-mod-iwinfo +rpcd-mod-file +iw +hostapd-utils
LUCI_PKGARCH:=all
LUCI_MAINTAINER:=yahuisme <40222380+yahuisme@users.noreply.github.com>
PKG_LICENSE:=GPL-2.0-or-later
PKG_LICENSE_FILES:=LICENSE

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
