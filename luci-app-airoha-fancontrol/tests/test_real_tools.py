#!/usr/bin/env python3
"""Real UCI integration in temporary config, delta and sysfs directories."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from test_fan import ROOT, private_script

@unittest.skipUnless(os.environ.get('REAL_UCI'), 'set REAL_UCI to an isolated CLI binary')
class RealTools(unittest.TestCase):
 def setUp(self):
  self.assertTrue(Path(os.environ['REAL_UCI']).is_file())
  self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.d=Path(self.tmp.name)
  for name in ('config','delta','override','bin'): (self.d/name).mkdir()
  shutil.copy(ROOT/'root/etc/config/fan', self.d/'config/fan')
  wrapper='''#!/bin/sh
printf '%s\\n' "$*" >> "$TESTDIR/queries"
exec "$REAL_UCI" -c "$TESTDIR/config" -C "$TESTDIR/override" -t "$TESTDIR/delta" "$@"
'''
  (self.d/'bin/uci').write_text(wrapper); (self.d/'bin/uci').chmod(0o755)
  self.env=dict(os.environ,TESTDIR=str(self.d),PATH=str(self.d/'bin')+':'+os.environ['PATH'])
  wrapper=self.d/'bin/ucode'
  wrapper.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$TESTDIR/queries"\nexec "'+shutil.which('ucode')+'" "$@"\n')
  wrapper.chmod(0o755)
  self.rpcfile=self.d/'rpc'; self.rpcfile.write_text(private_script('root/usr/libexec/rpcd/luci.fan',self.d))
 def uci(self,*args):
  return subprocess.run([str(self.d/'bin/uci'),*args],env=self.env,text=True,capture_output=True)
 def call(self,method,payload):
  return subprocess.run(['busybox','ash',str(self.rpcfile),'call',method],input=json.dumps(payload)+'\n',env=self.env,text=True,capture_output=True)
 def test_status_reads_real_uci_without_mutating_it(self):
  self.uci('set','fan.settings.mode=manual')
  self.uci('set','fan.settings.manual_pwm=0')
  self.assertEqual(self.uci('commit','fan').returncode,0)
  committed=(self.d/'config/fan').read_bytes()
  self.assertIn(b"option mode 'manual'",committed)
  self.assertEqual(self.uci('changes','fan').stdout,'')
  before=self.uci('export','fan').stdout
  result=self.call('getStatus',{})
  self.assertEqual(result.returncode,0,result.stderr)
  data=json.loads(result.stdout)
  self.assertEqual(data['uci_mode'],'manual')
  self.assertEqual(data['uci_manual_pwm'],0)
  self.assertFalse(data['available'])
  self.assertEqual(self.uci('export','fan').stdout,before)
  self.assertEqual((self.d/'config/fan').read_bytes(),committed)
  for method in ('setMode','setManualPwm','setPreset','setCustomCurve','getCurve','getAllCurves'):
   result=self.call(method,{'mode':'auto','pwm':255})
   self.assertNotEqual(result.returncode,0)
   self.assertEqual(self.uci('export','fan').stdout,before)

 def test_one_settings_snapshot(self):
  for command,expected in [
   (['delete','fan.settings.curve_preset'],['auto','unknown',127]),
   (['set','fan.settings.mode=manual'],['manual','unknown',127]),
   (['set',"fan.settings.extra=foo'\nfan.settings.mode=auto\nbar"],['manual','unknown',127]),
   (['add_list','fan.settings.curve_preset=quiet'],['manual','quiet',127]),
   (['add_list','fan.settings.curve_preset=balanced'],['manual','unknown',127]),
   (['delete','fan.settings'],['unknown','unknown',None])]:
   with self.subTest(command=command):
    self.assertEqual(self.uci(*command).returncode,0)
    self.assertEqual(self.uci('commit','fan').returncode,0)
    log=self.d/'queries'; log.write_text('')
    result=self.call('getStatus',{})
    self.assertEqual(result.returncode,0,result.stderr)
    data=json.loads(result.stdout)
    self.assertEqual([data[k] for k in ('uci_mode','uci_preset','uci_manual_pwm')],expected)
    self.assertEqual(len(log.read_text().splitlines()),1)

 def test_status_uci_edge_values_keep_get_semantics(self):
  cases=[
   (['set','fan.settings.mode=manual\n'], 'manual'),
   (['set','fan.settings.mode=auto\nmanual'], 'unknown'),
   (['set','fan.settings.mode=auto'], 'auto'),
   (['delete','fan.settings.mode'], 'unknown'),
   (['add_list','fan.settings.mode=manual'], 'manual'),
   (['add_list','fan.settings.mode=auto'], 'unknown'),
   (['set',"fan.settings.mode='auto'"], 'unknown'),
   (['set','fan.settings.mode='], 'unknown'),
  ]
  for command,expected in cases:
   with self.subTest(command=command):
    self.assertEqual(self.uci(*command).returncode,0)
    self.assertEqual(self.uci('commit','fan').returncode,0)
    before=self.uci('export','fan').stdout
    result=self.call('getStatus',{})
    self.assertEqual(result.returncode,0,result.stderr)
    self.assertEqual(json.loads(result.stdout)['uci_mode'],expected)
    self.assertEqual(self.uci('export','fan').stdout,before)
  for value,expected in [('0',0),('255\n',255),('255\n0',None),('08',None),('-1',None),('256',None)]:
   self.assertEqual(self.uci('set','fan.settings.manual_pwm='+value).returncode,0)
   self.assertEqual(self.uci('commit','fan').returncode,0)
   self.assertEqual(json.loads(self.call('getStatus',{}).stdout)['uci_manual_pwm'],expected)

 def test_init_with_real_uci_and_real_file_writes(self):
  hw=self.d/'sys/class/hwmon/hwmon9'; hw.mkdir(parents=True)
  for name,value in {'name':'nct7802','pwm1':'0','pwm1_enable':'2'}.items(): (hw/name).write_text(value+'\n')
  for i in range(1,6):
   (hw/f'pwm1_auto_point{i}_temp').write_text('0\n')
   if i<5: (hw/f'pwm1_auto_point{i}_pwm').write_text('0\n')
  script=self.d/'init'; script.write_text(private_script('root/etc/init.d/fan',self.d))
  def run(): return subprocess.run(['busybox','ash','-c',f'. {script}; logger() {{ :; }}; apply_settings'],env=self.env,text=True,capture_output=True)
  r=run(); self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual((hw/'pwm1_enable').read_text(),'2\n')
  self.assertEqual((hw/'pwm1_auto_point5_temp').read_text(),'80000\n')
  # A preserved config may contain the old built-ins alongside user settings.
  for i,pwm in enumerate([30,60,100,165],1):
   self.assertEqual(self.uci('set',f'fan.custom.point{i}_pwm={pwm}').returncode,0)
  self.assertEqual(self.uci('set','fan.settings.manual_pwm=143').returncode,0)
  for preset,expected in [('quiet',[30,50,95,165]),('balanced',[40,65,110,175]),
                          ('performance',[60,90,135,195]),('custom',[30,60,100,165])]:
   with self.subTest(preset=preset):
    if preset!='custom':
     self.assertEqual(self.uci('set',f'fan.{preset}=curve').returncode,0)
     self.assertEqual(self.uci('set',f'fan.{preset}.point1_pwm=54').returncode,0)
    self.assertEqual(self.uci('set',f'fan.settings.curve_preset={preset}').returncode,0)
    self.assertEqual(self.uci('commit','fan').returncode,0)
    config=(self.d/'config/fan').read_bytes()
    r=run(); self.assertEqual(r.returncode,0,r.stderr)
    self.assertEqual([int((hw/f'pwm1_auto_point{i}_pwm').read_text()) for i in range(1,5)],expected)
    self.assertEqual((self.d/'config/fan').read_bytes(),config)
    self.assertEqual(self.uci('changes','fan').stdout,'')
  before={p.name:p.read_text() for p in hw.iterdir()}
  self.assertEqual(self.uci('set','fan.settings.mode=manual').returncode,0)
  log=self.d/'queries'; log.write_text('')
  self.assertEqual(run().returncode,0)
  self.assertEqual({p.name:p.read_text() for p in hw.iterdir()},before)
  self.assertEqual(len(log.read_text().splitlines()),1)
  self.assertEqual(json.loads(self.call('getStatus',{}).stdout)['uci_mode'],'auto')
  self.assertTrue(self.uci('changes','fan').stdout)
  self.assertEqual(self.uci('revert','fan').returncode,0)
  self.uci('set','fan.custom.point5_pwm=254'); self.assertEqual(self.uci('commit','fan').returncode,0); r=run()
  self.assertNotEqual(r.returncode,0); self.assertEqual({p.name:p.read_text() for p in hw.iterdir()},before)
  self.assertEqual(self.uci('set','fan.settings.mode=manual').returncode,0)
  self.assertEqual(self.uci('commit','fan').returncode,0)
  r=run(); self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual(int((hw/'pwm1').read_text()),143)
  self.assertEqual(int((hw/'pwm1_enable').read_text()),1)
 def test_real_uci_rejects_multiple_assignments(self):
  self.assertNotEqual(self.uci('set','fan.settings.mode=manual','fan.settings.manual_pwm=255').returncode,0)

if __name__=='__main__': unittest.main(verbosity=2)
