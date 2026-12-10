import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerGoogleControl } from './google-tools.ts';

test('Sheets uses official MCP with a separate live grant, restricted batch edits and no replay on errors', async t => {
  const token = 'sheets-private-test-token';
  const granted = { connected: true, write: false, sheets: false };
  const app = Fastify();
  t.after(() => app.close());
  let revokeDuringRefresh = false;
  registerGoogleControl(app, () => ({ ...granted }), async () => {
    if (revokeDuringRefresh) granted.sheets = false;
    return token;
  });
  const sheets = 'https://sheetsmcp.googleapis.com/mcp/v1';
  const writes: unknown[] = [];
  let sheetsRequests = 0, failDiscovery = false, failWrite = false;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    const body = JSON.parse(String(init.body));
    if (url.origin === 'https://sheets.googleapis.com') {
      assert.equal(url.pathname, '/v4/spreadsheets');
      writes.push(body);
      return Response.json({ spreadsheetId: 'new-id', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/new-id/edit' });
    }
    const tools = url.href === sheets ? ['get_values', 'get_spreadsheet', 'update_values', 'update_spreadsheet', 'append_values', 'update_formulas', 'insert_dimension', 'batch_clear_values', 'copy_sheet_to_another_spreadsheet']
      : url.hostname === 'drivemcp.googleapis.com' ? ['search_files', 'read_file_content'] : ['read_doc', 'update_doc'];
    if (url.href === sheets) {
      sheetsRequests++;
      if (failDiscovery) throw new Error('unavailable');
    }
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'initialize') return ok({ protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') return ok({ tools: tools.map(name => ({ name, inputSchema: { type: 'object' } })) });
    assert.equal(body.method, 'tools/call');
    assert.equal(url.href, sheets);
    if (body.params.name === 'get_values') return ok({ content: [{ type: 'text', text: '42' }] });
    writes.push(body.params);
    if (failWrite) return ok({ isError: true, content: [{ type: 'text', text: token }] });
    return ok({ content: [{ type: 'text', text: 'updated' }] });
  });
  const names = async () => (await app.inject({ method: 'POST', url: '/google/tools', payload: {} })).json().tools.map((tool: { name: string }) => tool.name);
  const call = (name: string, args: object = {}) => app.inject({ method: 'POST', url: '/google/call', payload: { name, arguments: args } });
  assert.equal((await names()).includes('get_values'), false);
  assert.equal((await call('get_values')).statusCode, 403);
  assert.equal((await call('create_spreadsheet')).statusCode, 403);
  assert.equal(sheetsRequests, 0);
  granted.sheets = true;
  const enabled = await names();
  for (const name of ['get_values', 'get_spreadsheet', 'update_values', 'update_spreadsheet', 'append_values', 'update_formulas', 'insert_dimension', 'create_spreadsheet']) assert.ok(enabled.includes(name));
  for (const name of ['update_doc', 'batch_clear_values', 'copy_sheet_to_another_spreadsheet']) {
    assert.ok(!enabled.includes(name));
    assert.equal((await call(name)).statusCode, 403);
  }
  const range = { spreadsheetId: 'book', range: "'Расчёт'!B2" };
  assert.equal((await call('get_values', range)).json().content[0].text, '42');
  const values = { ...range, values: [[42]] };
  assert.equal((await call('update_values', values)).statusCode, 200);
  const batch = { spreadsheetId: 'book', requests: [
    { addSheet: { properties: { title: 'Summary' } } },
    { repeatCell: { range: { sheetId: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } },
  ] };
  assert.equal((await call('update_spreadsheet', batch)).statusCode, 200);
  for (const request of [{ deleteSheet: {} }, { addSheet: {}, deleteSheet: {} }, { repeatCell: { fields: '*' } },
    { updateSheetProperties: { fields: 'gridProperties.rowCount' } }, { repeatCell: { fields: 'userEnteredFormat,userEnteredValue' } }]) {
    assert.equal((await call('update_spreadsheet', { spreadsheetId: 'book', requests: [request] })).statusCode, 400);
  }
  assert.equal((await call('create_spreadsheet', { title: 'Book', sheetTitles: ['A', 'B'] })).statusCode, 200);
  assert.deepEqual(writes, [
    { name: 'update_values', arguments: values }, { name: 'update_spreadsheet', arguments: batch },
    { properties: { title: 'Book' }, sheets: [{ properties: { title: 'A' } }, { properties: { title: 'B' } }] },
  ]);
  failWrite = true;
  const failure = await call('append_values', values);
  assert.equal(failure.statusCode, 502);
  assert.ok(!failure.body.includes(token));
  assert.equal(writes.length, 4);
  failDiscovery = true;
  assert.ok((await names()).includes('read_doc'));
  failDiscovery = false;
  revokeDuringRefresh = true;
  assert.equal((await call('update_values', values)).statusCode, 403);
  assert.equal((await call('update_spreadsheet', batch)).statusCode, 403);
  assert.equal(writes.length, 4);
});
