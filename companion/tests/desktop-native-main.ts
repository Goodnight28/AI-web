import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createDesktop } from '../src/desktop.ts';
app.setName('AI-web Connect Desktop Test');
app.setPath('userData', process.env.AI_WEB_CONNECT_DATA_DIR!);
void app.whenReady().then(async () => {
const desktop = createDesktop(() => ({ enabled: true, input: true }));
const client = new Client({ name: 'owned-native-test', version: '1' });
await client.connect(await desktop.controller.connect({ id: 'native-fixture', computerId: 'fixture', rootId: 'fixture', cwd: '/tmp', mcpIds: ['connect-desktop'] }));
ipcMain.handle('fixture:call', (_event, name, args) => client.callTool({ name, arguments: args }));
ipcMain.handle('fixture:status', () => desktop.permissions());
const window = new BrowserWindow({ width: 680, height: 620, x: 100, y: 100, webPreferences: { preload: path.join(import.meta.dirname, 'desktop-native-preload.cjs'), contextIsolation: true } });
await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<html><body style="margin:24px;font:18px system-ui"><h1>Connect native test</h1><button id="button" style="height:44px">Click fixture</button><textarea id="text" style="display:block;width:500px;height:70px;margin:20px 0"></textarea><div id="scroll" style="width:500px;height:90px;overflow:auto;border:1px solid"><div style="height:1200px">Scroll fixture</div></div><div id="drag" style="height:70px;width:500px;background:#ddd;margin-top:20px">Drag fixture</div><script>window.clicks=0;window.dragged=0;document.querySelector('#button').onclick=()=>window.clicks++;document.querySelector('#drag').onmousemove=(e)=>{if(e.buttons===1)window.dragged++};</script></body></html>`));
window.show(); window.focus();
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { desktop.controller.invalidate(); void client.close(); });

});
