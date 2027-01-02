#!/usr/bin/env python3
"""Isolated BusyBox ash regression tests; private native UCI, no host sysfs/services."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]

def private_script(relative, root):
  # Keep production ucode/libuci. Only redirect the config and sysfs roots.
  helper=Path('/usr/libexec/airoha-fan-settings.uc')
  (root/helper.name).write_text((ROOT/'root'/helper.relative_to('/')).read_text().replace('/etc/config',str(root/'config')))
  return (ROOT/relative).read_text().replace('/sys/',str(root)+'/sys/').replace(str(helper),str(root/helper.name))

class FanTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
  self.d=Path(self.tmp.name); self.hw=self.d/'sys/class/hwmon/hwmon8'; self.hw.mkdir(parents=True)
  self.state=self.d/'config/fan'; self.log=self.d/'writes'; self.log.touch()
  self.env=dict(os.environ,PATH=str(self.d)+':'+os.environ['PATH'])
  (self.d/'config').mkdir()
  self.state.write_bytes((ROOT/'root/etc/config/fan').read_bytes())
  for name,value in {'name':'nct7802','pwm1':'80','pwm1_enable':'2','temp1_input':'42000','fan1_input':'1500'}.items(): (self.hw/name).write_text(value+'\n')
  for i in range(1,6):
   (self.hw/f'pwm1_auto_point{i}_temp').write_text('0\n')
   if i<5: (self.hw/f'pwm1_auto_point{i}_pwm').write_text('0\n')
 def config(self, **values):
  sections={}
  for line in self.state.read_text().splitlines():
   parts=shlex.split(line)
   if not parts: continue
   if parts[0]=='config':
    section=parts[2]; sections[section]=(parts[1],{})
   elif parts[0]=='option': sections[section][1][parts[1]]=parts[2]
  for key,value in values.items():
   _,section,name=key.split('.')
   sections[section][1][name]=value
  with self.state.open('w') as out:
   for name,(kind,options) in sections.items():
    print('config',kind,name,file=out)
    for key,value in options.items():
     if value is not None: print(' option',key,shlex.quote(value),file=out)
 def script(self,relative):
  text=private_script(relative,self.d)
  text=text.replace('/etc/init.d/fan reload', 'false')
  p=self.d/Path(relative).name; p.write_text(text); return p
 def run_init(self,fail=''):
  p=self.script('root/etc/init.d/fan')
  # Override only the I/O boundary. Production validation and apply logic run unchanged.
  wrapper=f''' . {shlex.quote(str(p))}
logger() {{ :; }}
write_hwmon() {{
 printf '%s %s\\n' "${{2##*/}}" "$1" >> {shlex.quote(str(self.log))}
 [ "${{2##*/}}:$1" != {shlex.quote(fail or 'NONE')} ] || return 1
 case "${{2##*/}}:$1" in pwm1_enable:0|pwm1_enable:3) return 1;; esac
 [ -f "$2" ] || return 1
 printf '%s\\n' "$1" > "$2"
}}
apply_settings
'''
  return subprocess.run(['busybox','ash','-c',wrapper],env=self.env,text=True,capture_output=True)
 def rpc(self,method,payload=None):
  p=self.script('root/usr/libexec/rpcd/luci.fan')
  return subprocess.run(['busybox','ash',str(p),'call',method],input=json.dumps(payload or {})+'\n',env=self.env,text=True,capture_output=True)
 def test_rpc_is_read_only(self):
  script=self.script('root/usr/libexec/rpcd/luci.fan')
  result=subprocess.run(['busybox','ash',str(script),'list'],text=True,capture_output=True)
  self.assertEqual(json.loads(result.stdout), {'getStatus':{}})

 def test_factory_curves_program_hwmon(self):
  status=json.loads(self.rpc('getStatus').stdout)
  self.assertEqual((status['uci_mode'],status['uci_preset']),('auto','balanced'))
  balanced=[(40,40),(50,65),(60,110),(70,175),(80,255)]
  curves={
   'quiet':[(40,30),(50,50),(60,95),(70,165),(80,255)],
   'balanced':balanced,
   'performance':[(35,60),(45,90),(55,135),(65,195),(75,255)],
   'custom':balanced,
  }
  for preset,points in curves.items():
   with self.subTest(preset=preset):
    self.config(**{'fan.settings.curve_preset':preset})
    result=self.run_init()
    self.assertEqual(result.returncode,0,result.stderr)
    self.assertEqual((self.hw/'pwm1_enable').read_text(),'2\n')
    for i,(temp,pwm) in enumerate(points,1):
     self.assertEqual(int((self.hw/f'pwm1_auto_point{i}_temp').read_text()),temp*1000)
     if i<5:
      self.assertEqual(int((self.hw/f'pwm1_auto_point{i}_pwm').read_text()),pwm)
    self.assertNotIn('point5_pwm',self.log.read_text())
 def test_invalid_last_point_never_writes(self):
  self.config(**{'fan.settings.curve_preset':'custom','fan.custom.point5_pwm':'254'})
  r=self.run_init(); self.assertNotEqual(r.returncode,0); self.assertEqual(self.log.read_text(),'')

 def test_status_uci_snapshot_failure(self):
  source=(ROOT/'root/usr/libexec/rpcd/luci.fan').read_text()
  self.assertNotIn('$(uci_value ',source,'capture UCI directly, with fallback in the parent shell')
  for output in ('', 'manual\\n', 'balanced\\n', '127\\n', 'auto', "fan.settings.mode='manual'\\nfan.settings.manual_pwm='127'\\n"):
   stub=self.d/'ucode'; stub.write_text('#!/bin/sh\nprintf '+shlex.quote(output)+'\nexit 1\n'); stub.chmod(0o755)
   data=json.loads(self.rpc('getStatus').stdout)
   self.assertEqual([data[k] for k in ('uci_mode','uci_preset','uci_manual_pwm')],['unknown','unknown',None])

 def test_status_available_without_substitution(self):
  source=(ROOT/'root/usr/libexec/rpcd/luci.fan').read_text()
  self.assertNotRegex(source, r'\$\(\s*\[', 'availability needs no command-substitution shell')
  self.assertTrue(json.loads(self.rpc('getStatus').stdout)['available'])
  (self.hw/'pwm1').unlink()
  self.assertFalse(json.loads(self.rpc('getStatus').stdout)['available'])

 def test_status_short_reads_without_substitutions(self):
  source=(ROOT/'root/usr/libexec/rpcd/luci.fan').read_text()
  self.assertNotRegex(source, r'\$\(read_(?:integer|temp|value)\b', 'short sensor reads must not spawn command-substitution shells')
  for value,expected in [('42000\n',42),(' 42000 \n',42),('-12999\n',-12.999),('-1\n',-0.001),('65001\n',65.001),('75001\n',75.001),('-128000\n',-128),('150000\n',150),('150001\n',None),('-128001\n',None),('',None),('42000',None),('42000\n999\n',42),('42 000\n',None),('-0\n',0),('null\n',None)]:
   with self.subTest(value=value):
    (self.hw/'temp1_input').write_text(value)
    result=self.rpc('getStatus')
    self.assertEqual(result.returncode,0,result.stderr); self.assertEqual(result.stderr,'')
    self.assertEqual(json.loads(result.stdout)['temp_board'],expected)
  (self.hw/'temp1_input').unlink()
  self.assertIsNone(json.loads(self.rpc('getStatus').stdout)['temp_board'])
  (self.hw/'fan1_input').write_text('broken\n')
  self.assertIsNone(json.loads(self.rpc('getStatus').stdout)['fan_rpm'])
  (self.hw/'name').unlink()
  data=json.loads(self.rpc('getStatus').stdout)
  self.assertFalse(data['available']); self.assertIsNone(data['fan_pwm'])

 def test_status_rejects_malformed_integer(self):
  for value in ('--1','1-2','-','08','012','9999999999999999999999999'):
   with self.subTest(value=value):
    (self.hw/'temp1_input').write_text(value+'\n')
    r=self.rpc('getStatus'); data=json.loads(r.stdout)
    self.assertIsNone(data['temp_board']); self.assertEqual(r.stderr,'')
 def test_cpu_matches_type_not_probe_order(self):
  for index,kind,temp in [(0,'unrelated','99000'),(7,'cpu-thermal','51000')]:
   zone=self.d/f'sys/class/thermal/thermal_zone{index}'
   zone.mkdir(parents=True)
   (zone/'type').write_text(kind+'\n'); (zone/'temp').write_text(temp+'\n')
  self.assertEqual(json.loads(self.rpc('getStatus').stdout)['temp_cpu'],51)
  (self.d/'sys/class/thermal/thermal_zone7/type').write_text('unrelated\n')
  self.assertIsNone(json.loads(self.rpc('getStatus').stdout)['temp_cpu'])

 def test_w1700k_sensor_names_are_preserved(self):
  for index,name,temp in [(1,'mdio:05',41000),(2,'mdio:08',42000),
                           (3,'mt7996_phy0.0',43000),(4,'mt7996_phy0_1',44000),
                           (5,'mt7996_phy0.2',45000),(6,'mt7996_phy1.0',99000)]:
   sensor=self.d/f'sys/class/hwmon/hwmon{index}'
   sensor.mkdir(parents=True)
   (sensor/'name').write_text(name+'\n')
   (sensor/'temp1_input').write_text(str(temp)+'\n')
  data=json.loads(self.rpc('getStatus').stdout)
  self.assertEqual([data[k] for k in ('temp_phy1','temp_phy2','wifi_24g','wifi_5g','wifi_6g')],
                   [41,42,43,44,45])

 def test_status_missing_is_null(self):
  (self.hw/'fan1_input').unlink()
  data=json.loads(self.rpc('getStatus').stdout)
  for key in ('fan_rpm','temp_cpu','temp_phy1','temp_phy2','wifi_24g','wifi_5g','wifi_6g'):
   self.assertIsNone(data[key],key)
 def test_status_complete_and_negative(self):
  (self.hw/'temp1_input').write_text('-12000\n')
  data=json.loads(self.rpc('getStatus').stdout)
  self.assertEqual(data['temp_board'],-12); self.assertEqual(data['fan_rpm'],1500)
  self.assertEqual(data['fan_pwm'],80); self.assertEqual(data['fan_mode'],2)
  self.assertEqual(data['fan_percentage'],31); self.assertTrue(data['available'])
  self.assertEqual([data[k] for k in ('uci_mode','uci_preset','uci_manual_pwm')],['auto','balanced',127])
  self.assertNotIn('fan_mode_desc',data)
 def test_removed_methods_cannot_modify_configuration(self):
  before=self.state.read_text()
  stub=self.d/'ucode'; stub.write_text('#!/bin/sh\ntouch "$0.log"\nexit 1\n'); stub.chmod(0o755)
  for method in ('getCurve','getAllCurves','setMode','setManualPwm','setPreset','setCustomCurve'):
   with self.subTest(method=method):
    result=self.rpc(method, {'mode':'manual','pwm':0})
    self.assertNotEqual(result.returncode,0)
    self.assertEqual(json.loads(result.stdout),{'error':'Invalid method'})
    self.assertEqual(self.state.read_text(),before)
    self.assertFalse((self.d/'ucode.log').exists())

 def test_all_invalid_config_has_no_io(self):
  self.config(**{'fan.settings.curve_preset':'custom'})
  original=self.state.read_text()
  for key,value in [('fan.settings.mode','bad'),('fan.settings.curve_preset','../x'),('fan.custom.point1_temp','1-2'),('fan.custom.point1_temp','000'),('fan.custom.point3_temp','44'),('fan.custom.point3_pwm','1'),('fan.custom.point2_temp','999999999999999999999')]:
   with self.subTest(key=key,value=value):
    self.state.write_text(original); self.config(**{key:value}); self.log.write_text('')
    r=self.run_init(); self.assertNotEqual(r.returncode,0); self.assertEqual(self.log.read_text(),'')
 def test_inactive_config_does_not_block_rescue(self):
  self.config(**{'fan.settings.mode':'manual','fan.settings.manual_pwm':'255','fan.settings.curve_preset':None,'fan.custom.point5_pwm':'broken'})
  self.assertEqual(self.run_init().returncode,0)
  self.config(**{'fan.settings.mode':'auto','fan.settings.curve_preset':'quiet','fan.settings.manual_pwm':None})
  self.assertEqual(self.run_init().returncode,0)
 def test_auto_and_manual_apply(self):
  r=self.run_init(); self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual((self.hw/'pwm1_enable').read_text(),'2\n')
  self.assertEqual((self.hw/'pwm1_auto_point5_temp').read_text(),'80000\n')
  self.assertNotIn('point5_pwm',self.log.read_text())
  self.config(**{'fan.settings.mode':'manual','fan.settings.manual_pwm':'0'})
  r=self.run_init(); self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual((self.hw/'pwm1').read_text(),'0\n')
 def test_io_failure_attempts_full_speed(self):
  for fail in ('pwm1_auto_point3_temp:60000','pwm1_enable:2','pwm1_enable:1','pwm1:255'):
   with self.subTest(fail=fail):
    self.log.write_text(''); r=self.run_init(fail)
    self.assertNotEqual(r.returncode,0)
    if fail == 'pwm1:255':
     self.assertNotIn('pwm1_enable',self.log.read_text())
    else:
     self.assertTrue(self.log.read_text().endswith('pwm1 255\npwm1_enable 1\n'))
    self.assertNotIn('pwm1_enable 0',self.log.read_text())
 def test_real_write_boundary(self):
  p=self.script('root/etc/init.d/fan'); missing=self.d/'missing'
  r=subprocess.run(['busybox','ash','-c',f'. {p}; write_hwmon 255 {missing}'],capture_output=True)
  self.assertNotEqual(r.returncode,0); self.assertFalse(missing.exists())
 def test_rc_common_propagates_apply_failure_and_keeps_reload_trigger(self):
  source=Path(os.environ['OPENWRT_SOURCE'])
  rc=source/'package/base-files/files/etc/rc.common'
  procd=source/'package/system/procd/files/procd.sh'
  jshn=Path(os.environ['OPENWRT_TOOLS'])/'share/libubox/jshn.sh'
  for path in ('lib/functions','usr/share/libubox','var/lock'):
   (self.d/path).mkdir(parents=True)
  (self.d/'lib/functions.sh').write_text(r'''
list_contains() { eval "local list=\${$1}"; case " $list " in *" $2 "*) return 0;; *) return 1;; esac; }
uci_get() { printf '%s\n' "$4"; }
ubus() { [ "$1:$2:$3" = call:service:set ] && printf '%s\n' "$4"; }
''')
  (self.d/'lib/functions/service.sh').touch()
  (self.d/'lib/functions/procd.sh').symlink_to(procd)
  (self.d/'usr/share/libubox/jshn.sh').symlink_to(jshn)
  init=self.script('root/etc/init.d/fan')
  env=dict(self.env,IPKG_INSTROOT=str(self.d))
  def run(action):
   return subprocess.run(['busybox','ash',str(rc),str(init),action],env=env,text=True,capture_output=True,timeout=10)
  trigger=['config.change',['if',['eq','package','fan'],['run_script','/etc/init.d/fan','reload']],1000]
  result=run('start')
  self.assertEqual(result.returncode,0,result.stderr)
  self.assertEqual(json.loads(result.stdout)['triggers'],[trigger])
  self.assertEqual((self.hw/'pwm1_auto_point5_temp').read_text(),'80000\n')
  self.config(**{'fan.settings.curve_preset':'custom','fan.custom.point5_pwm':'254'})
  for action in ('start','reload'):
   with self.subTest(action=action):
    result=run(action)
    self.assertNotEqual(result.returncode,0,result.stdout+result.stderr)
    if action == 'start':
     self.assertEqual(json.loads(result.stdout)['triggers'],[trigger], 'register reload even when initial hardware apply fails')
  self.config(**{'fan.settings.mode':'manual','fan.settings.manual_pwm':'0'})
  self.assertEqual(run('start').returncode,0)
  self.assertEqual((self.hw/'pwm1').read_text(),'0\n')
  self.assertEqual(run('stop').returncode,0)
  self.assertEqual((self.hw/'pwm1_enable').read_text(),'2\n')
  self.assertEqual((self.hw/'pwm1_auto_point1_pwm').read_text(),'40\n')
 def test_frontend_and_package_contracts(self):
  js=(ROOT/'htdocs/luci-static/resources/view/fan/settings.js').read_text()
  self.assertIn('validateCurve',js)
  mk=(ROOT/'Makefile').read_text()
  self.assertIn('PKG_LICENSE:=GPL-2.0-or-later',mk)
  self.assertLess(mk.index('/conffiles'),mk.index('include $(TOPDIR)/feeds/luci/luci.mk'))

if __name__=='__main__': unittest.main(verbosity=2)
