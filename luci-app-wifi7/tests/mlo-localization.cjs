// Compile the actual PO, load LMO values into native LuCI TR, render real forms.
const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
const {execFileSync}=require('child_process');
const {boot}=require('./mlo-luci-dom.cjs');
const app=path.resolve(__dirname,'..');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'wifi7-i18n-'));
const converter=process.env.PO2LMO||path.resolve(process.env.LUCI_RESOURCE_DIR,'../../../src/po2lmo');
const previous=process.env.MLO_LMO;
const source=fs.readFileSync(path.join(app,'htdocs/luci-static/resources/wifi7/mlo.js'),'utf8');
(async()=>{
 try {
  const po=path.join(app,'po/zh_Hans/wifi7.po');
  execFileSync('msgfmt',['--check','-o',path.join(tmp,'wifi7.mo'),po],{stdio:'inherit'});
  execFileSync(converter,[po,path.join(tmp,'wifi7.lmo')],{stdio:'inherit'});
  process.env.MLO_LMO=path.join(tmp,'wifi7.lmo');
  const catalog=JSON.parse(execFileSync('python3',['-c',
   'import json,runpy,pathlib,sys; print(json.dumps(runpy.run_path(sys.argv[1])["catalog"](pathlib.Path(sys.argv[2]))))',
   path.join(__dirname,'catalog.test.py'),po],{encoding:'utf8'}));
  const previousTranslations=process.env.WIFI7_TRANSLATIONS, previousWifiLmo=process.env.WIFI7_LMO;
  fs.writeFileSync(path.join(tmp,'catalog.json'),JSON.stringify(catalog));
  process.env.WIFI7_TRANSLATIONS=path.join(tmp,'catalog.json');
  process.env.WIFI7_LMO=process.env.MLO_LMO;
  try {
   const sbe=await require('./integration.cjs').boot({firmware:{code:0,stdout:'@@ ath12k\n'}});
   try {
    assert.equal(sbe.q('.wifi7-info-label').textContent,'ath12k 驱动固件');
    for (const label of ['工作频率','信道噪声','已上报关联数','驱动国家码','无线芯片','无线芯片最高温度','MLO 实测频段组合'])
     assert(sbe.node.textContent.includes(label),label);
    assert.match(sbe.node.textContent,/共用一个 wiphy。国家码和发射功率设置可能影响所有频段/);
    assert.equal(sbe.field('radio1','radar'), null);
   } finally {sbe.w.close();}
   const parent=await require('./integration.cjs').boot();
   try {
    const title=parent.q(':scope > h2'),description=parent.q(':scope > .cbi-map-descr');
    assert.equal(title.textContent,'WiFi 7');
    assert.equal(title.nextElementSibling,description);
    assert.equal(description.nextElementSibling,parent.q(':scope > .cbi-tabmenu'));
    assert.equal(description.textContent,'Wi-Fi 7 (802.11be) 和 MLO 设置');
    assert.equal(description.getAttribute('style'),null);
    console.log('PASS native Chinese page description between original title and tabs');
    assert.deepEqual([...parent.q(':scope > .cbi-tabmenu').querySelectorAll('a')].map(a=>a.textContent),['射频状态','射频设置','MLO','客户端']);
    assert.equal(parent.field('radio0','country').nextElementSibling.textContent,'修改国家码后，请先应用，再选择信道。');
    await parent.tab(2);
    const guidance=parent.q('.wifi7-mlo-content > .cbi-map-descr');
    assert(guidance.textContent.includes('请在“客户端”查看实际链路。'));
    assert.notEqual(parent.w.getComputedStyle(guidance).display,'none','embedded MLO explanation must be visible');
    const post=parent.mods.request.post;
    let confirmed=false;
    parent.mods.request.post=async(url,req)=>{
     const [,object,method,p]=req.params;
     if(object==='uci'&&method==='confirm')confirmed=true;
     if(confirmed&&object==='uci'&&method==='get'&&p.config==='wireless')
      return {ok:true,status:200,json:()=>parent.w.JSON.parse(JSON.stringify({jsonrpc:'2.0',id:req.id,result:[7]}))};
     return post(url,req);
    };
    parent.field('radio0','power').value='24';await parent.clickSave();
    assert.equal(parent.save.textContent,'刷新已应用的配置');
    assert.equal(parent.q('[data-mlo-action="apply"]').textContent,'刷新已应用的配置');
   } finally {parent.w.close();}
  } finally {
   if(previousTranslations===undefined)delete process.env.WIFI7_TRANSLATIONS;
   else process.env.WIFI7_TRANSLATIONS=previousTranslations;
   if(previousWifiLmo===undefined)delete process.env.WIFI7_LMO;
   else process.env.WIFI7_LMO=previousWifiLmo;
  }
  let x=await boot({radios:{
   radio0:{'.name':'radio0','.type':'wifi-device',band:'5g',channel:'36'},
   radio1:{'.name':'radio1','.type':'wifi-device',band:'6g',channel:'auto'}
  }});
  try {
   for(const [key,value]of Object.entries(catalog))assert.equal(x.w._(key),value,'native translation lookup: '+key);
   assert(x.node.textContent.includes('MLO 接口配置和运行状态可能不同。请在“客户端”查看实际链路。'));
   assert(x.node.textContent.includes('添加 MLO'));
   assert(x.node.textContent.includes('信道 36'));
   assert.match(x.node.querySelector('.mlo-overview-radios').textContent,/信道 自动/);
   await x.map.children[0].renderMoreOptionsModal('test');
   const modal=x.w.document.querySelector('.modal .cbi-map');assert(modal);
   for(const text of ['常规','安全','高级','射频设备','关联网络','加密','密码短语','802.11w 管理帧保护','启用 WDS / 四地址模式','低 ACK 时断开关联'])assert(modal.textContent.includes(text),'missing modal Chinese: '+text);
   for(const match of source.matchAll(/_\('([^']+)'\)/g)){
    const key=match[1];if(catalog[key]!==key)assert(!modal.textContent.includes(key),'English leaked: '+key);
   }
   assert.match(modal.textContent,/信道 自动/);
   const m=x.mods.dom.findClassInstance(modal);
   assert.equal(m.lookupOption('device','test')[0].validate('test',['radio0']),'MLO 至少需要两个射频设备');
   console.log('PASS native cbi.js lookup for '+Object.keys(catalog).length+' catalog entries; Chinese real MLO table, editor and validation');
  } finally {x.j.window.close();}
  x=await boot({unknown:true});
  try{assert(x.node.textContent.includes('运行状态不可用'));assert(!x.node.textContent.includes('Runtime status unavailable'));console.log('PASS translated RPC-unavailable state');}finally{x.j.window.close();}
 } finally {
  if(previous===undefined)delete process.env.MLO_LMO;else process.env.MLO_LMO=previous;
  fs.rmSync(tmp,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
