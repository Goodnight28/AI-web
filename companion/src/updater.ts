import { app } from 'electron';
import https from 'node:https';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyRelease, newer, INSTALL_SCRIPT, type UpdateRelease, type UpdateState } from './update-core.ts';
const exec=promisify(execFile);
async function transfer(url:string,maximum:number,write:(chunk:Buffer)=>Promise<void>){
 await new Promise<void>((resolve,reject)=>{
  const request=https.get(url,{headers:{'User-Agent':'AI-web/'+app.getVersion()}},async(response)=>{
   try{
    if(response.statusCode!==200)throw new Error('Сервер обновлений вернул HTTP '+response.statusCode);
    let size=0;for await(const chunk of response){size+=chunk.length;if(size>maximum)throw new Error('Пакет превышает ожидаемый размер');await write(chunk);}resolve();
   }catch(error){response.destroy();reject(error);}
  });request.setTimeout(30000,()=>request.destroy(new Error('Сервер обновлений не отвечает')));request.on('error',reject);
 });
}
export class AppUpdater {
 state:UpdateState={state:'idle'};private release?:UpdateRelease;private prepared?:{app:string;directory:string};private busy=false;private publicKey:string;
 constructor(private getSite:()=>string,private directory:string,private changed:()=>void,private active:()=>boolean,private quit:()=>void){this.publicKey='';}
 private set(value:UpdateState){this.state=value;this.changed();}
 async check(){
  if(this.busy||this.state.state==='ready')return;const site=this.getSite();if(!site){this.set({state:'error',error:'Сначала укажите адрес сайта AI-web'});return;}
  this.busy=true;this.set({state:'checking'});
  try{this.publicKey=await fs.readFile(path.join(import.meta.dirname,'assets/update-public.pem'),'utf8');const chunks:Buffer[]=[];await transfer(site+'/downloads/ai-web-mac-arm64-update.json',65536,async(chunk)=>{chunks.push(chunk);});
   const release=verifyRelease(JSON.parse(Buffer.concat(chunks).toString('utf8')),this.publicKey,site);this.release=release;
   this.set({state:newer(release.version,app.getVersion())?'available':'current',version:release.version,checkedAt:Date.now()});
  }catch(error){this.set({state:'error',error:(error as Error).message});}finally{this.busy=false;}
 }
 async download(){
  if(this.busy||!this.release||!['available','error'].includes(this.state.state))return;
  if(!app.isPackaged)throw new Error('Обновления устанавливаются в собранное приложение');
  const release=this.release;this.busy=true;let directory='';this.set({state:'downloading',version:release.version,progress:0});
  try{
   if(!newer(release.version,app.getVersion()))throw new Error('Эта версия уже установлена');
   const updates=path.join(this.directory,'updates');await fs.mkdir(updates,{recursive:true,mode:0o700});directory=await fs.mkdtemp(path.join(updates,'staging-'));
   const archive=path.join(directory,'update.zip'),hash=createHash('sha256');let size=0,percent=-1;const file=await fs.open(archive,'wx',0o600);
   try{await transfer(release.url,release.size,async(chunk)=>{size+=chunk.length;hash.update(chunk);await file.writeFile(chunk);const next=Math.floor(size/release.size*100);if(next!==percent){percent=next;this.set({state:'downloading',version:release.version,progress:next});}});}finally{await file.close();}
   if(size!==release.size||hash.digest('hex')!==release.sha256)throw new Error('Контрольная сумма обновления не совпадает');
   const extracted=path.join(directory,'package');await fs.mkdir(extracted);
   await exec('/usr/bin/ditto',['-x','-k',archive,extracted]);
   const staged=path.join(extracted,'AI-web.app');if(!(await fs.lstat(staged)).isDirectory()||(await fs.lstat(staged)).isSymbolicLink())throw new Error('Некорректный пакет приложения');
   const {stdout}=await exec('/usr/bin/plutil',['-convert','json','-o','-',path.join(staged,'Contents/Info.plist')]);const info=JSON.parse(stdout);
   if(info.CFBundleIdentifier!==release.bundleId||info.CFBundleShortVersionString!==release.version||info.CFBundleExecutable!=='AI-web')throw new Error('Версия или идентификатор пакета не совпадает');
   await exec('/usr/bin/codesign',['--verify','--deep','--strict',staged]);this.prepared={app:staged,directory};this.set({state:'ready',version:release.version,progress:100});
  }catch(error){if(directory)await fs.rm(directory,{recursive:true,force:true});this.set({state:'error',version:release.version,error:(error as Error).message});}finally{this.busy=false;}
 }
 async install(){
  if(this.busy||!this.prepared||this.state.state!=='ready')return;
  if(this.active())throw new Error('На Mac выполняются команды или инструменты. Дождитесь их завершения и повторите обновление.');
  const target=path.resolve(app.getPath('exe'),'../../..');
  if(target.startsWith('/Volumes/'))throw new Error('Сначала перенесите AI-web из образа в Программы и запустите оттуда');
  await fs.access(path.dirname(target),constants.W_OK);
  const backup=path.join(path.dirname(target),'.'+path.basename(target)+'.previous');
  try{const {stdout}=await exec('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw',path.join(backup,'Contents/Info.plist')]);if(stdout.trim()!=='com.aiweb.connect')throw new Error('Неизвестное приложение в папке резервной копии');}catch(error:any){if(await fs.stat(backup).then(()=>true,()=>false))throw error;}
  const token=randomUUID(),receipt=path.join(this.directory,'updates','installed-'+token),script=path.join(this.prepared.directory,'install.sh');
  await fs.writeFile(script,INSTALL_SCRIPT,{mode:0o700});await fs.copyFile(path.join(this.directory,'settings.json'),path.join(this.directory,'updates','settings-before-update.json'));await fs.chmod(path.join(this.directory,'updates','settings-before-update.json'),0o600);
  // Recheck after disk work, immediately before disconnecting the transport.
  if(this.active())throw new Error('Началась локальная операция. Повторите обновление после её завершения.');
  const child=spawn('/bin/sh',[script,String(process.pid),target,this.prepared.app,backup,backup+'.older-'+token,receipt,token,this.directory,'AI-web'],{detached:true,stdio:'ignore',env:{HOME:app.getPath('home'),PATH:'/usr/bin:/bin',SHELL:process.env.SHELL??'/bin/zsh',TMPDIR:app.getPath('temp')}});child.unref();this.set({state:'installing',version:this.release?.version});this.quit();
 }
}
