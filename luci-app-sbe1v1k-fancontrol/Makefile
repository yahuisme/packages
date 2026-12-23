include $(TOPDIR)/rules.mk

PKG_VERSION:=20261223
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-or-later

LUCI_TITLE:=LuCI SBE1V1K Fan Control
LUCI_PKGNAME:=luci-app-sbe1v1k-fancontrol
LUCI_PKGARCH:=all
LUCI_DEPENDS:=@TARGET_qualcommbe +luci-base +rpcd +ucode +ucode-mod-fs +ucode-mod-uci +kmod-hwmon-pwmfan
LUCI_MAINTAINER:=yahuisme <40222380+yahuisme@users.noreply.github.com>

define Package/$(LUCI_PKGNAME)/conffiles
/etc/config/sbe1v1kfan
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
