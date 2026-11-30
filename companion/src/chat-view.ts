import { WebContentsView, session, dialog, shell, systemPreferences, type BrowserWindow, type DownloadItem, type WebContents, type Event } from 'electron';
import { sameSite, sessionPartition } from './site-policy.ts';
import { BrowserLogin, type BrowserLoginState } from './browser-login.ts';
import os from 'node:os';
export interface ChatState { state: 'setup'|'loading'|'ready'|'error'; error: string; url: string; browserLogin?: BrowserLoginState }
export class ChatView {
  view?: WebContentsView;
  login?: BrowserLogin;
  status:ChatState={state:'setup',error:'',url:''};
  private owner:BrowserWindow;private changed:()=>void;private navigateMac:()=>void;private visible=false;private site='';private downloadCleanup?:()=>void;
  constructor(owner:BrowserWindow,changed:()=>void,navigateMac:()=>void){this.owner=owner;this.changed=changed;this.navigateMac=navigateMac;owner.on('resize',()=>this.resize());}
  resize(){const [width,height]=this.owner.getContentSize();this.view?.setBounds({x:0,y:92,width,height:Math.max(0,height-92)});}
  show(visible:boolean){this.visible=visible;const ready=visible&&this.status.state==='ready'&&!this.login?.state;this.view?.setVisible(ready);this.resize();if(ready)this.view?.webContents.focus();}
  open(site:string,route?:string){
    if(!site){this.dispose();this.status={state:'setup',url:'',error:''};this.changed();return;}
    if(site===this.site&&this.view){if(route)void this.view.webContents.loadURL(site+route).catch(()=>{});else if(this.status.state==='error')this.reload();this.show(this.visible);return;}
    this.dispose();this.site=site;
    const partition=session.fromPartition(sessionPartition(site));
    const view=new WebContentsView({webPreferences:{session:partition,contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,spellcheck:true}});
    this.view=view;this.owner.contentView.addChildView(view);this.resize();view.setVisible(false);
    const wc=view.webContents;
    wc.setUserAgent(wc.getUserAgent()+' AIWebDesktop/1');
    this.login=new BrowserLogin(site,os.hostname(),(url,init)=>partition.fetch(url,init),url=>shell.openExternal(url),()=>{this.show(this.visible);this.changed();},()=>{wc.reload();this.owner.show();this.owner.focus();});
    partition.setPermissionCheckHandler((contents,permission,origin)=>contents===wc&&sameSite(origin,site)&&['media','clipboard-sanitized-write','notifications'].includes(permission));
    partition.setPermissionRequestHandler(async(contents,permission,callback,details)=>{
      if(contents!==wc||!sameSite(details.requestingUrl,site)||!['media','notifications'].includes(permission)){callback(false);return;}
      if(permission==='media'){
        const media='mediaTypes' in details ? details.mediaTypes??[] : [];if(media.includes('video')||!media.includes('audio')){callback(false);return;}
        callback(process.platform!=='darwin'||await systemPreferences.askForMediaAccess('microphone'));return;
      }
      const result=await dialog.showMessageBox(this.owner,{type:'question',message:'Разрешить уведомления AI-web?',buttons:['Разрешить','Отмена'],defaultId:1,cancelId:1});callback(result.response===0);
    });
    const external=(url:string)=>{try{const parsed=new URL(url);if(parsed.protocol==='https:'||parsed.protocol==='http:')void shell.openExternal(parsed.href);}catch{}};
    const beginLogin=(url:string)=>sameSite(url,site)&&new URL(url).pathname==='/desktop-login/start';
    wc.on('will-navigate',(event,url)=>{if(beginLogin(url)){event.preventDefault();wc.stop();this.status={state:'ready',error:'',url:wc.getURL()};void this.login?.start();return;}if(!sameSite(url,site)){event.preventDefault();external(url);}});
    wc.on('will-redirect',(event,url)=>{if(!sameSite(url,site))event.preventDefault();});
    wc.on('will-frame-navigate',(event)=>{if(!sameSite(event.url,site))event.preventDefault();});
    wc.setWindowOpenHandler(({url})=>{if(beginLogin(url))void this.login?.start();else if(sameSite(url,site))void wc.loadURL(url);else external(url);return{action:'deny'};});
    wc.on('did-start-loading',()=>{if(this.view!==view)return;this.status={state:'loading',error:'',url:site};this.changed();});
    wc.on('did-finish-load',()=>{if(this.view!==view||this.status.state==='error')return;this.status={state:'ready',error:'',url:wc.getURL()};this.show(this.visible);this.changed();});
    wc.on('did-stop-loading',()=>{if(this.view===view&&this.status.state==='loading'&&sameSite(wc.getURL(),site)){this.status={state:'ready',error:'',url:wc.getURL()};this.show(this.visible);this.changed();}});
    wc.on('did-fail-load',(_event,code,_description,_url,main)=>{if(!main||code===-3||this.view!==view)return;this.status={state:'error',error:code===-202?'Не удалось проверить сертификат сервера. Проверьте HTTPS-адрес и доверие к сертификату.':'Нет связи с сайтом AI-web. Проверьте сеть и адрес сервера.',url:site};view.setVisible(false);this.changed();});
    wc.on('render-process-gone',()=>{if(this.view!==view)return;this.status={state:'error',error:'Окно чата остановилось. Нажмите «Повторить».',url:site};view.setVisible(false);this.changed();});
    wc.on('before-input-event',(event,input)=>{if((input.meta||input.control)&&input.type==='keyDown'){
      if(input.key===','){event.preventDefault();this.navigateMac();}
      if(input.key.toLowerCase()==='n'){event.preventDefault();void wc.loadURL(site+'/');}
    }});
    const download = (event:Event,item:DownloadItem,contents:WebContents)=>{if(contents!==wc||!(sameSite(item.getURL(),site)||(item.getURL().startsWith('blob:')&&sameSite(item.getURL().slice(5),site)))){event.preventDefault();return;}item.setSaveDialogOptions({title:'Сохранить на этом Mac',defaultPath:item.getFilename()});};
    partition.on('will-download',download);this.downloadCleanup=()=>partition.removeListener('will-download',download);
    this.status={state:'loading',error:'',url:site};this.changed();void wc.loadURL(site+(route??'/')).catch(()=>{});
  }
  reload(){this.status={state:'loading',error:'',url:this.site};this.changed();this.view?.webContents.reload();}
  async flush(){const browserSession=this.view?.webContents.session;await browserSession?.cookies.flushStore();browserSession?.flushStorageData();}
  dispose(){this.login?.cancel();this.login=undefined;this.downloadCleanup?.();this.downloadCleanup=undefined;if(this.view){this.owner.contentView.removeChildView(this.view);this.view.webContents.close();this.view=undefined;}this.site='';}
}
