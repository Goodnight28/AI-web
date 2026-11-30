import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { groupAliases, groupMcps, mcpConnectionKey } from './computer/mcp-config.ts';
import { LocalMcps, type LocalMcpConfig } from './computer/mcp.ts';
const entry = (patch: Partial<LocalMcpConfig> = {}): LocalMcpConfig => ({ id: randomUUID(), name: 'jira', source: 'Claude Code', enabled: true, url: 'https://fixture.invalid/mcp', ...patch });
test('identical connections merge across names and sources, preserving original records and IDs', () => {
  const a = entry(), b = entry({ name: 'jira-alias', source: 'Claude Desktop' }), c = entry({ source: 'Codex' });
  const groups = groupMcps([a,b,c]); assert.equal(groups.length, 1);
  assert.equal(groups[0].config, a); assert.deepEqual(groupAliases(groups[0]), [b.id,c.id]);
  assert.deepEqual(groups[0].sources, ['Claude Code','Claude Desktop','Codex']); assert.equal(groups[0].members.length, 3);
});
test('different credentials, URLs, environments, working directories and launch arguments stay separate', () => {
  const original = entry({ command: 'fixture', args: ['one'], env: { TOKEN: 'test-one' }, headers: { Authorization: 'test-one' }, cwd: '/tmp/one' });
  for (const patch of [{ url: 'https://other.invalid/mcp' }, { args: ['two'] }, { command: 'other' }, { env: { TOKEN: 'test-two' } }, { headers: { Authorization: 'test-two' } }, { cwd: '/tmp/two' }, { type: 'sse' }, { envVars: ['DIFFERENT'] }]) assert.equal(groupMcps([original,entry({ ...original,...patch,id:randomUUID() })]).length, 2);
});
test('object order and empty defaults do not create duplicates; argument order remains meaningful', () => {
  assert.equal(mcpConnectionKey(entry({ env: { A:'a',B:'b' },headers:{ X:'x',Y:'y' },envVars:['A','B'] })),mcpConnectionKey(entry({ env: { B:'b',A:'a' },headers:{ Y:'y',X:'x' },envVars:['B','A','A'] })));
  assert.equal(mcpConnectionKey(entry()),mcpConnectionKey(entry({args:[],env:{},headers:{},envVars:[],type:'http'})));
  assert.notEqual(mcpConnectionKey(entry({args:['a','b']})),mcpConnectionKey(entry({args:['b','a']})));
});
test('project contexts and built-in server identities remain distinct', () => {
  assert.equal(groupMcps([entry({source:'/project/a'}),entry({source:'/project/b'})]).length, 2);
  assert.equal(groupMcps([entry({type:'builtin',id:'one'}),entry({type:'builtin',id:'two'})]).length, 2);
});
test('mixed enabled states preserve disabled grants and leave all-disabled groups off', () => {
  const off = entry({enabled:false}), on = entry(), secondOn = entry();
  const group = groupMcps([off,on,secondOn])[0]; assert.equal(group.config.id,on.id); assert.deepEqual(groupAliases(group),[secondOn.id]); assert.equal(off.enabled,false);
  const disabled=groupMcps([off,entry({enabled:false})])[0];assert.equal(disabled.config.enabled,false);assert.deepEqual(groupAliases(disabled),[]);
});
test('matching tool counts do not merge different connection configurations', () => {
  assert.equal(groupMcps([entry(),entry({url:'https://other.invalid/mcp'})]).length,2);
});
test('real stdio imports share one MCP process per chat while different chats remain isolated', async () => {
  const directory=await fs.mkdtemp('/tmp/aiwc-dedup-'); const log=path.join(directory,'starts'); const wrapper=path.join(directory,'wrapper.mjs');
  const fixture=pathToFileURL(path.join(import.meta.dirname,'computer/fixtures/mcp.ts')).href;
  await fs.writeFile(wrapper,`import fs from 'node:fs/promises';await fs.appendFile(${JSON.stringify(log)},'start\\n');await import(${JSON.stringify(fixture)});`);
  const a=entry({url:undefined,command:process.execPath,args:[wrapper]}), b={...a,id:randomUUID(),source:'Codex'};
  const configs=[a,b]; const mcps=new LocalMcps(()=>configs,()=>process.env,async()=>({action:'decline'}));
  const binding={id:randomUUID(),computerId:'mac',rootId:'root',cwd:directory,mcpIds:[a.id,b.id]};
  try {
    assert.equal((await mcps.check(a,binding)).tools.length,2);assert.equal((await mcps.check(b,binding)).tools.length,2);
    await mcps.call(b.id,'echo',{text:'same connection'},binding);
    assert.equal((await fs.readFile(log,'utf8')).trim().split('\n').length,1);
    await mcps.check(b,{...binding,id:randomUUID()}); assert.equal((await fs.readFile(log,'utf8')).trim().split('\n').length,2);
    b.enabled=false; await assert.rejects(mcps.call(b.id,'echo',{},binding),/отключён/);
  } finally { await mcps.close(); await fs.rm(directory,{recursive:true,force:true}); }
});
