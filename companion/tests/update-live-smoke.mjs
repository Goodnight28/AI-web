import fs from 'node:fs/promises';import path from 'node:path';import {execFile} from 'node:child_process';import {promisify} from 'node:util';import {pathToFileURL} from 'node:url';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
const exec=promisify(execFile),{_electron}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const source=process.env.CONNECT_APP;if(!source)throw new Error('Set CONNECT_APP to the signed app bundle');
const expected=JSON.parse(await fs.readFile(path.resolve(import.meta.dirname,'../package.json'),'utf8')).version;
const directory=await fs.mkdtemp('/tmp/ai-web-update-e2e-'),target=path.join(directory,'AI-web.app'),profile=path.join(directory,'profile');await fs.mkdir(profile);
await exec('/usr/bin/ditto',[source,target]);
const initial={id:randomUUID(),name:'Update fixture',host:'',sshUser:'dev',cliPath:'~/.local/bin/claude-web',roots:[],commands:false,login:false,mcps:[],webUrl:'',autoCheckUpdates:false,appearance:{theme:'light',compact:false,minimizeToMenu:true}};
await fs.writeFile(path.join(profile,'settings.json'),JSON.stringify(initial));
const executable=path.join(target,'Contents/MacOS/AI-web');let application,newPid;
try{
 application=await _electron.launch({executablePath:executable,args:[],env:{...process.env,AI_WEB_CONNECT_DATA_DIR:profile}});const page=await application.firstWindow();page.setDefaultTimeout(10000);await page.getByRole('heading',{name:'Ваш AI-web — в приложении'}).waitFor();
 // Simulate an older running version without modifying the signed app on disk or its verification key.
 await application.evaluate(({app})=>{app.getVersion=()=> '1.2.9';});
 let state=await page.evaluate(()=>window.computer.update('check'));assert.equal(state.update.state,'available',state.update.error);assert.equal(state.update.version,expected);
 console.log('Verified published feed; downloading signed archive.');
 state=await page.evaluate(()=>window.computer.update('download'));assert.equal(state.update.state,'ready',state.update.error);
 console.log('Archive hash, bundle and code signature verified; testing restart installer.');
 const old=application.process();await page.evaluate(()=>window.computer.update('install')).catch((error)=>{if(!/closed|destroyed|Target/i.test(error.message))throw error;});
 for(let i=0;i<150&&old.exitCode===null;i++)await new Promise((r)=>setTimeout(r,100));assert.equal(old.exitCode,0);application=undefined;
 let receipt;
 for(let i=0;i<400;i++){const names=await fs.readdir(path.join(profile,'updates'));const name=names.find((name)=>name.startsWith('installed-'));if(name){receipt=JSON.parse(await fs.readFile(path.join(profile,'updates',name),'utf8'));break;}await new Promise((r)=>setTimeout(r,100));}
 assert.ok(receipt,'updated app must confirm a healthy native renderer');assert.equal(receipt.version,expected);newPid=receipt.pid;
 assert.equal(JSON.parse(await fs.readFile(path.join(profile,'settings.json'),'utf8')).id,initial.id);
 assert.ok((await fs.stat(path.join(directory,'.AI-web.app.previous'))).isDirectory());
 await exec('/usr/bin/codesign',['--verify','--deep','--strict',target]);
 console.log('Passed: real HTTPS feed → verified signed ZIP → staged app → replacement → relaunch acknowledgement, settings preserved and previous app retained.');
}finally{
 await application?.close();
 if(!newPid){try{const names=await fs.readdir(path.join(profile,'updates'));for(const name of names.filter((name)=>name.startsWith('installed-')))newPid=JSON.parse(await fs.readFile(path.join(profile,'updates',name),'utf8')).pid;}catch{}}
 if(newPid){const command=await exec('/bin/ps',['-p',String(newPid),'-o','command=']).then((r)=>r.stdout.trim(),()=> '');const actual=command.split(' --ai-web-update-token=')[0];assert.equal(await fs.realpath(actual),await fs.realpath(executable));process.kill(newPid,'SIGTERM');for(let i=0;i<150;i++){try{process.kill(newPid,0);}catch{break;}await new Promise((r)=>setTimeout(r,50));}}
 await fs.rm(directory,{recursive:true,force:true});
}
