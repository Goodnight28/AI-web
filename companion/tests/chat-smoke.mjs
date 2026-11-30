import fs from 'node:fs/promises';import https from 'node:https';import path from 'node:path';import {execFile} from 'node:child_process';import {promisify} from 'node:util';import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';import assert from 'node:assert/strict';import {X509Certificate,randomUUID} from 'node:crypto';
import {sessionPartition} from '../src/site-policy.ts';
const exec=promisify(execFile),require=createRequire(import.meta.url),serverRequire=createRequire(path.resolve(import.meta.dirname,'../../server/package.json'));
const {WebSocketServer}=serverRequire('ws');const {_electron}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const liveSite=process.env.CONNECT_LIVE_SITE;
const project=path.resolve(import.meta.dirname,'..'),directory=await fs.mkdtemp('/tmp/ai-web-chat-'),profile=path.join(directory,'profile');await fs.mkdir(profile);
await exec('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(directory,'key.pem'),'-out',path.join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost']);
const key=await fs.readFile(path.join(directory,'key.pem')),cert=await fs.readFile(path.join(directory,'cert.pem'));const fingerprint=new X509Certificate(cert).fingerprint256;
let site='';let authenticatedRequests=0;
const server=https.createServer({key,cert},(req,res)=>{
 if(req.url==='/api/login'&&req.method==='POST'){assert.equal(req.headers.origin,site);res.setHeader('set-cookie','fixture=valid; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600');res.end('{}');return;}
 if(req.url==='/download'){res.setHeader('content-disposition','attachment; filename="fixture.txt"');res.end('downloaded on this Mac');return;}
 const auth=req.headers.cookie?.includes('fixture=valid');if(auth)authenticatedRequests++;
 res.setHeader('content-type','text/html; charset=utf-8');res.setHeader('content-security-policy',"default-src 'self';script-src 'self' 'unsafe-inline';connect-src 'self';style-src 'unsafe-inline';frame-ancestors 'none'");res.setHeader('x-frame-options','DENY');
 res.end(auth?`<h1>Тестовые чаты</h1><textarea aria-label="Сообщение"></textarea><button id="send">Отправить</button><p id="reply"></p><a href="/download" download>Скачать</a><script>let ws=new WebSocket('wss://'+location.host+'/ws');document.querySelector('#send').onclick=()=>ws.send(document.querySelector('textarea').value);ws.onmessage=(e)=>document.querySelector('#reply').textContent=e.data;</script>`:`<h1>Вход в тестовый AI-web</h1><button onclick="fetch('/api/login',{method:'POST',headers:{'x-cw':'1'}}).then(()=>location.reload())">Войти</button>`);
});
const wss=new WebSocketServer({server});wss.on('connection',(socket,req)=>{assert.ok(req.headers.cookie?.includes('fixture=valid'));socket.on('message',(value)=>socket.send('Ответ: '+value));});
await new Promise((resolve)=>server.listen(0,'127.0.0.1',resolve));site='https://localhost:'+server.address().port;
const initial={id:randomUUID(),name:'Fixture Mac',host:'',sshUser:'dev',cliPath:'~/.local/bin/claude-web',roots:[],commands:false,login:false,mcps:[],webUrl:'',autoCheckUpdates:false,appearance:{theme:'light',compact:false,minimizeToMenu:true}};
await fs.writeFile(path.join(profile,'settings.json'),JSON.stringify(initial));
let application;
async function launch(){application=await _electron.launch({executablePath:process.env.CONNECT_EXECUTABLE||require('electron'),args:process.env.CONNECT_EXECUTABLE?[]:[project],env:{...process.env,AI_WEB_CONNECT_DATA_DIR:profile}});const native=await application.firstWindow();native.setDefaultTimeout(8000);
 await application.evaluate(({session},{partition,fingerprint})=>session.fromPartition(partition).setCertificateVerifyProc((req,callback)=>{const X509=process.getBuiltinModule('node:crypto').X509Certificate;callback(req.hostname==='localhost'&&new X509(req.certificate.data).fingerprint256===fingerprint?0:-3);}),{partition:sessionPartition(site),fingerprint});return native;}
async function remote(){for(let i=0;i<100;i++){const page=application.context().pages().find((page)=>page.url().startsWith(site));if(page)return page;await new Promise((resolve)=>setTimeout(resolve,50));}throw new Error('Remote WebContentsView not found');}
try{
 const native=await launch();await native.getByLabel('Адрес сайта AI-web',{exact:true}).fill(site);await native.getByRole('button',{name:'Открыть чаты',exact:true}).click();
 const chat=await remote();chat.setDefaultTimeout(8000);await chat.getByRole('heading',{name:'Вход в тестовый AI-web'}).waitFor();
 assert.deepEqual(await chat.evaluate(()=>({computer:typeof window.computer,require:typeof require,process:typeof process})),{computer:'undefined',require:'undefined',process:'undefined'});
 await chat.getByRole('button',{name:'Войти',exact:true}).click();await chat.getByRole('heading',{name:'Тестовые чаты'}).waitFor();
 await chat.getByLabel('Сообщение').fill('Привет');await chat.getByRole('button',{name:'Отправить',exact:true}).click();await chat.getByText('Ответ: Привет',{exact:true}).waitFor();
 await native.getByRole('button',{name:'Этот Mac',exact:true}).click();await native.getByRole('heading',{name:'Подключите этот Mac',exact:true}).waitFor();
 await native.getByRole('button',{name:'Чаты',exact:true}).click();assert.equal(await chat.getByLabel('Сообщение').inputValue(),'Привет','switching sections must preserve the chat renderer');
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].capturePage().then((image)=>process.getBuiltinModule('node:fs').writeFileSync('/tmp/ai-web-unified-chat.png',image.toPNG())));
 const downloadPath=path.join(directory,'saved.txt');await application.evaluate(({session},{partition,destination})=>session.fromPartition(partition).once('will-download',(_event,item)=>item.setSavePath(destination)),{partition:sessionPartition(site),destination:downloadPath});
 await chat.getByRole('link',{name:'Скачать'}).click();for(let i=0;i<100;i++){if(await fs.stat(downloadPath).then(()=>true,()=>false))break;await new Promise((r)=>setTimeout(r,50));}assert.equal(await fs.readFile(downloadPath,'utf8'),'downloaded on this Mac');
 await chat.evaluate(()=>{location.href='file:///etc/passwd';});await new Promise((r)=>setTimeout(r,150));assert.ok(chat.url().startsWith(site));
 await application.close();application=undefined;
 const reopened=await launch();await reopened.evaluate(()=>window.computer.chatReload());const resumed=await remote();resumed.setDefaultTimeout(8000);await resumed.getByRole('heading',{name:'Тестовые чаты'}).waitFor();assert.ok(authenticatedRequests>1);
 assert.equal((await reopened.evaluate(()=>window.computer.state())).settings.id,initial.id);
 if(liveSite){await reopened.evaluate((site)=>window.computer.site(site),liveSite);let ready=false;for(let i=0;i<200;i++){const state=await reopened.evaluate(()=>window.computer.state());if(state.chat.state==='error')throw new Error(state.chat.error);if(state.chat.state==='ready'){ready=true;break;}await new Promise((r)=>setTimeout(r,100));}assert.ok(ready,'live site must pass normal TLS and render');const live=application.context().pages().find((page)=>page.url().startsWith(liveSite));assert.ok(live);live.setDefaultTimeout(15000);await live.waitForFunction(()=>document.body.innerText.trim().length>20);console.log('Live site rendered:',(await live.locator('body').innerText()).slice(0,160));await application.evaluate(async({BrowserWindow,desktopCapturer})=>{const window=BrowserWindow.getAllWindows()[0];const view=window.contentView.children.find((view)=>view.webContents&&view.webContents!==window.webContents);if(!view?.getVisible())throw new Error('Chat view must be visible in the native window');const id=window.getMediaSourceId();const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:1200,height:820}});const source=sources.find((source)=>source.id===id);if(!source||source.thumbnail.isEmpty())throw new Error('Own window capture unavailable');process.getBuiltinModule('node:fs').writeFileSync('/tmp/ai-web-desktop-live.png',source.thumbnail.toPNG());});}

 console.log('Passed: same-window remote chats, normal HTTPS login/cookies, WebSocket reply, local settings switch, native download, persistent login, sandbox and blocked file navigation.');
}finally{await application?.close();for(const socket of wss.clients)socket.terminate();await new Promise((r)=>wss.close(r));await new Promise((r)=>server.close(r));await fs.rm(directory,{recursive:true,force:true});}
