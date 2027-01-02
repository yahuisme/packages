# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (c) 2027 yahuisme

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-easymesh
PKG_VERSION:=20270102
PKG_RELEASE:=10

LUCI_PKGNAME:=luci-app-easymesh
LUCI_TITLE:=LuCI support for EasyMesh
LUCI_DESCRIPTION:=Configure prplMesh controllers and agents, monitor backhaul and verify changes.
LUCI_DEPENDS:=+luci-base +prplmesh-easymesh +ucode +ucode-mod-fs +ucode-mod-uci +ucode-mod-digest +iw +hostapd-utils +coreutils-timeout
LUCI_PKGARCH:=all
LUCI_MAINTAINER:=yahuisme <40222380+yahuisme@users.noreply.github.com>
PKG_LICENSE:=GPL-2.0-or-later
PKG_LICENSE_FILES:=LICENSE

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
