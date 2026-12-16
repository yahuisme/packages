'use strict';
const assert=require('assert/strict');
const {pageBoot}=require('./helpers/test_page_lifecycle.cjs');
(async()=>{
 const hint='使用 IPv6 DNS 地址前，请先开启 IPv6 支持。';
 const h=await pageBoot('client',{'Expecting: %s':'请输入：%s','valid DNS server address':'有效的 DNS 服务器地址',
  'Enable IPv6 support to use an IPv6 DNS address.':hint},{values:{config:{ipv6_support:'1'}}});
 try {
  const option=name=>h.map.lookupOption(name,'config')[0];
  const set=(name,value)=>{option(name).getUIElement('config').setValue(value);h.map.checkDepends();};
  for(const name of ['dns_server','china_dns_server']){
   const o=option(name);
   for(const value of ['udp://1.1.1.1:','https://dns.example.com:/dns-query','tcp://1.1.1.1/abc/..',
    'tls://dns.example.com/%2e','quic://dns.example.com?','udp://[2001:db8::1]:','udp://1.1.1.1:65536',
    'udp://1.1.1.1:0','https://dns.example.com:000/dns-query','ftp://dns.example.com','https://user:secret@dns.example.com/dns-query',
    'udp://@1.1.1.1','https://dns.example.com/dns-query#fragment','tcp://1.1.1.1/path','tls://dns.example.com?ignored=yes'])
    assert.equal(o.validate('config',value),'请输入：有效的 DNS 服务器地址',name+': '+value);
   for(const value of ['wan','1.1.1.1','2001:4860:4860::8888','udp://1.1.1.1:53','https://dns.example.com:80/dns-query','udp://[2001:db8::1]:65535','tcp://1.1.1.1','tls://dns.example.com','quic://dns.example.com','https://dns.example.com/dns-query','h3://dns.example.com/dns-query'])
    assert.equal(o.validate('config',value),true,name+': '+value);
  }
  set('dns_server','tcp://1.1.1.1/abc/..');
  set('ipv6_support','0');
  await assert.rejects(h.map.save(null,true),/有效的 DNS/);
  await h.map.reset();
  assert.equal(h.mods.uci.get('homeproxy','config','ipv6_support'),'1','failed DNS validation must not stage the switch');
  set('dns_server','2001:db8::53');
  set('china_dns_server','udp://[2001:db8::1]:53');
  set('ipv6_support','0');
  for(const name of ['dns_server','china_dns_server']){
   const o=option(name);
   assert.equal(o.isValid('config'),false);
   assert.equal(o.validate('config','https://[2001:db8::1]/dns-query'),hint);
   for(const value of ['wan','1.1.1.1','tcp://1.1.1.1:53/','https://dns.example.com/dns-query?x=1','h3://dns.example.com:443/'])
    assert.equal(o.validate('config',value),true,name+': '+value);
  }
  await assert.rejects(h.map.save(null,true),/IPv6 DNS/);
  assert(!h.calls.some(c=>c.obj==='uci' && c.method==='set'));
  set('ipv6_support','1');
  await h.map.parse();
  set('ipv6_support','0');
  set('main_node','nil');
  await h.map.parse();
  set('main_node','n1');
  set('routing_mode','global');
  set('dns_server','wan');
  assert(!option('china_dns_server').isActive('config'));
  await h.map.parse();
  set('routing_mode','bypass_mainland_china');
  assert.equal(option('china_dns_server').formvalue('config'),'udp://[2001:db8::1]:53');
  await assert.rejects(h.map.parse(),/IPv6 DNS/);
  console.log('PASS: native DNS syntax, IPv6 switches, disabled nodes and retained China DNS');
 }finally{h.w.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
