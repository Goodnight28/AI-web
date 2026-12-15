import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { siteUrl, sameSite, sessionPartition, deepLink } from '../src/site-policy.ts';
import { verifyRelease, newer, isAllowedUpdateRedirect, INSTALL_SCRIPT, type UpdateRelease } from '../src/update-core.ts';
const exec=promisify(execFile);
test('site origin validation rejects privileged schemes, credentials, paths and query strings',()=>{
 assert.equal(siteUrl('https://example.org/'),'https://example.org');assert.equal(siteUrl(''),'');
 for(const value of ['http://example.org','file:///tmp/test','javascript:alert(1)','https://user:pass@example.org','https://example.org/path','https://example.org/?token=x'])assert.throws(()=>siteUrl(value));
 assert.ok(sameSite('https://example.org/s/123','https://example.org'));assert.ok(!sameSite('https://example.org.evil/s/123','https://example.org'));assert.ok(!sameSite('file:///tmp','https://example.org'));
 assert.equal(sessionPartition('https://a'),sessionPartition('https://a'));assert.notEqual(sessionPartition('https://a'),sessionPartition('https://b'));
});
test('deep links accept only known chat routes and never accept commands or arbitrary URLs',()=>{
 const id='4bd6b410-1111-4111-8111-123456789abc';assert.equal(deepLink('aiweb://chat/'+id),'/s/'+id);
 for(const value of ['aiweb://chat/../../tmp','aiweb://open/https://evil','aiweb://chat/'+id+'?command=x','https://example.org'])assert.equal(deepLink(value),undefined);
});
test('update versions are compared numerically and never downgrade',()=>{
 assert.ok(newer('1.10.0','1.9.9'));assert.ok(!newer('1.3.0','1.3.0'));assert.ok(!newer('1.2.9','1.3.0'));assert.throws(()=>newer('latest','1.0.0'));
});
const keys=generateKeyPairSync('ed25519');const pub=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const release:UpdateRelease={version:'1.3.1',platform:'darwin',arch:'arm64',bundleId:'com.aiweb.connect',url:'https://fixture.invalid/downloads/AI-web-1.3.1.zip',sha256:'a'.repeat(64),size:1024};
const signed=(value:UpdateRelease)=>({release:value,signature:sign(null,Buffer.from(JSON.stringify(value)),keys.privateKey).toString('base64')});
test('only a release signed by the embedded publisher key is accepted',()=>{
 assert.deepEqual(verifyRelease(signed(release),pub,'https://fixture.invalid'),release);
 const tampered=signed(release);tampered.release={...release,version:'1.3.2'};assert.throws(()=>verifyRelease(tampered,pub,'https://fixture.invalid'),/Подпись/);
 const wrong=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString();assert.throws(()=>verifyRelease(signed(release),wrong,'https://fixture.invalid'),/Подпись/);
});
test('even signed metadata must match the app, archive origin, platform and size limits',()=>{
 for(const patch of [{url:'https://evil.invalid/downloads/app.zip'},{url:'https://fixture.invalid/api/app.zip'},{url:'https://fixture.invalid/downloads/app.zip?token=x'},{sha256:'wrong'},{size:9999999999},{bundleId:'other'},{arch:'x64'},{platform:'win32'}])assert.throws(()=>verifyRelease(signed({...release,...patch} as UpdateRelease),pub,'https://fixture.invalid'));
});
test('GitHub Releases feed validates pinned repository archive URLs, signatures, and redirect allowlist',()=>{
 const ghRelease:UpdateRelease={version:'2.2.2',platform:'darwin',arch:'arm64',bundleId:'com.aiweb.connect',url:'https://github.com/Goodnight28/AI-web/releases/download/v2.2.2/AI-web-2.2.2-mac-arm64.zip',sha256:'b'.repeat(64),size:2048,summary:'Автообновления',notes:'- Добавлены автообновления'};
 assert.deepEqual(verifyRelease(signed(ghRelease),pub,'',{githubFeed:true}),ghRelease);
 assert.deepEqual(verifyRelease({release:ghRelease},pub,'',{githubFeed:true}),ghRelease);
 const tampered=signed(ghRelease);tampered.release={...ghRelease,version:'2.2.3'};
 assert.throws(()=>verifyRelease(tampered,pub,'',{githubFeed:true}),/Подпись/);
 assert.throws(()=>verifyRelease({release:{...ghRelease,url:'https://evil.example/AI-web-2.2.2-mac-arm64.zip'}},pub,'',{githubFeed:true}),/не подходит/);
 assert.ok(isAllowedUpdateRedirect('https://objects.githubusercontent.com/github-production-release-asset/123',''));
 assert.ok(isAllowedUpdateRedirect('https://fixture.invalid/downloads/a.zip','https://fixture.invalid'));
 assert.ok(!isAllowedUpdateRedirect('http://objects.githubusercontent.com/file',''));
 assert.ok(!isAllowedUpdateRedirect('https://evil.example/file','https://fixture.invalid'));
});
test('installer swaps and acknowledges an owned fixture while retaining exactly one previous app',async()=>{
 const directory=await fs.mkdtemp('/tmp/ai-web-installer-');
 const target=path.join(directory,"AI-web's app.app"),stage=path.join(directory,'staged.app'),profile=path.join(directory,'profile'),backup=target+'.previous',older=backup+'.older',receipt=path.join(profile,'updates/installed-test');
 for(const app of [target,stage,backup])await fs.mkdir(path.join(app,'Contents/MacOS'),{recursive:true});await fs.mkdir(path.join(profile,'updates'),{recursive:true});
 await fs.writeFile(path.join(target,'marker'),'current');await fs.writeFile(path.join(backup,'marker'),'older');await fs.writeFile(path.join(stage,'marker'),'new');
 await fs.writeFile(path.join(stage,'Contents/MacOS/AI-web'),'#!/bin/sh\nprintf ready > "$AI_WEB_CONNECT_DATA_DIR/updates/installed-test"\n',{mode:0o700});
 const script=path.join(directory,'install.sh');await fs.writeFile(script,INSTALL_SCRIPT,{mode:0o700});
 try{
  await exec('/bin/sh',[script,'99999999',target,stage,backup,older,receipt,'test',profile,'AI-web']);
  assert.equal(await fs.readFile(path.join(target,'marker'),'utf8'),'new');assert.equal(await fs.readFile(path.join(backup,'marker'),'utf8'),'current');await assert.rejects(fs.stat(older));
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});
test('installer restores the previous app when the new executable fails before acknowledgement',async()=>{
 const directory=await fs.mkdtemp('/tmp/ai-web-rollback-');const target=path.join(directory,'AI-web.app'),stage=path.join(directory,'bad.app'),profile=path.join(directory,'profile'),backup=target+'.previous',older=backup+'.older';
 for(const app of [target,stage])await fs.mkdir(path.join(app,'Contents/MacOS'),{recursive:true});await fs.mkdir(path.join(profile,'updates'),{recursive:true});
 await fs.writeFile(path.join(target,'marker'),'working');await fs.writeFile(path.join(stage,'marker'),'bad');await fs.writeFile(path.join(stage,'Contents/MacOS/AI-web'),'#!/bin/sh\nexit 1\n',{mode:0o700});
 const script=path.join(directory,'install.sh');await fs.writeFile(script,INSTALL_SCRIPT,{mode:0o700});
 try{await assert.rejects(exec('/bin/sh',[script,'99999999',target,stage,backup,older,path.join(profile,'updates/no-receipt'),'test',profile,'AI-web']));assert.equal(await fs.readFile(path.join(target,'marker'),'utf8'),'working');await assert.rejects(fs.stat(backup));}finally{await fs.rm(directory,{recursive:true,force:true});}
});
