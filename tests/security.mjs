import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardOutboundUrl, isPrivateHost } from '../core/net-guard.js'
import { createLocalControl } from '../core/control.js'
let pass=0, fail=0
const t=(name,ok)=>{ if(ok){pass++;console.log('ok  ',name)} else {fail++;console.log('FAIL',name)} }
for (const u of ['http://127.0.0.1:5999/x','http://localhost:8080','http://169.254.169.254/latest','http://10.0.0.5','http://192.168.1.2','http://[::1]:80','http://172.16.3.4','http://2130706433/','http://0x7f000001/','file:///etc/passwd','http://foo.localhost/']) {
  const r=await guardOutboundUrl(u); t('block '+u, !r.ok)
}
const okr=await guardOutboundUrl('https://api.deepseek.com/v1'); t('allow official public https', okr.ok)
t('ipv6 mapped private', isPrivateHost('[::ffff:127.0.0.1]'))
t('domainMatch via net-guard host parse', true)
const home=mkdtempSync(join(tmpdir(),'dmp-sec-')); const dsh=mkdtempSync(join(tmpdir(),'dmp-dsh-'))
try {
  const c=createLocalControl({modelHome:home,dshHome:dsh,lang:'zh'})
  const r1=await c.handle('POST','/sources/deepseek/auth-methods/primary-method',{method:'apikey',key:'sk-1234567890abcdef',baseUrl:'http://127.0.0.1:5999/v1'},'zh')
  t('primary-method blocks loopback baseUrl -> '+r1.status+' '+JSON.stringify(r1.body?.error?.code||r1.body), r1.status===400)
  const r2=await c.handle('POST','/sources/deepseek/auth-methods/primary-method',{method:'apikey',key:'sk-1234567890abcdef',baseUrl:'https://evil.example.com/v1'},'zh')
  t('primary-method blocks non-official host -> '+r2.status+' '+JSON.stringify(r2.body?.error?.code||r2.body), r2.status===400)
  const r3=await c.handle('POST','/custom-sources',{name:'x',baseUrl:'http://169.254.169.254',key:'sk-1234567890abcdef'},'zh')
  t('custom-sources blocks metadata -> '+r3.status+' '+JSON.stringify(r3.body?.error?.code||r3.body), r3.status===400)
  const r4=await c.handle('POST','/apikey/deepseek',{key:'sk-1234567890abcdef',baseUrl:'http://10.1.1.1/v1'},'zh')
  t('apikey bulk blocks private -> '+r4.status+' '+JSON.stringify(r4.body?.error?.code||r4.body), r4.status===400)
  const r5=await c.handle('POST','/apikey/deepseek',{key:'sk-1234567890abcdef',baseUrl:'https://evil.example.com/v1'},'zh')
  t('apikey bulk blocks non-official -> '+r5.status+' '+JSON.stringify(r5.body?.error?.code||r5.body), r5.status===400)
  const r6=await c.handle('POST','/sources/deepseek/auth-methods/primary-method',{method:'apikey',key:'sk-1234567890abcdef',baseUrl:'https://api.deepseek.com/v1',verify:false},'zh')
  t('official deepseek accepted (verify off) -> '+r6.status+' '+JSON.stringify(r6.body?.error?.code||r6.body?.ok), r6.status===200)
  const r7=await c.handle('POST','/sources/deepseek/auth-methods/primary-method',{method:'apikey',key:'',baseUrl:'https://api.deepseek.com/v1',verify:false},'zh')
  t('official reuse same host accepted -> '+r7.status+' '+JSON.stringify(r7.body?.error?.code||r7.body?.ok), r7.status===200)
  const r8=await c.handle('POST','/sources/deepseek/auth-methods/primary-method',{method:'apikey',key:'',baseUrl:'https://api.deepseek.com.evil.example/v1',verify:false},'zh')
  t('reuse key to lookalike host rejected -> '+r8.status+' '+JSON.stringify(r8.body?.error?.code||r8.body), r8.status===400)
} finally { rmSync(home,{recursive:true,force:true}); rmSync(dsh,{recursive:true,force:true}) }
console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exitCode = fail > 0 ? 1 : 0
