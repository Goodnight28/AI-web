import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { LoginBrowserError } from './login-browser.ts';

export const readSheets = ['get_spreadsheet', 'get_values'];
export const writeSheets = ['update_values', 'update_formulas', 'append_values', 'insert_dimension', 'update_spreadsheet'];
export const sheetsError = () => new LoginBrowserError(502,
  'Google Sheets не подтвердил операцию. Проверьте доступ к таблице, параметры и службы sheets.googleapis.com и sheetsmcp.googleapis.com в проекте Google Cloud. Перед повтором записи проверьте результат в таблице.');

export const createSpreadsheet: Tool = {
  name: 'create_spreadsheet',
  description: 'Create a new Google spreadsheet with optional named tabs. To add tabs to an existing spreadsheet use update_spreadsheet with addSheet.',
  inputSchema: { type: 'object', properties: {
    title: { type: 'string', minLength: 1 },
    sheetTitles: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 100, uniqueItems: true },
  }, required: ['title'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};

// Keep the official MCP input schema, but advertise only the subset allowed here.
// The upstream description also documents destructive requests such as deleteSheet.
export const updateDescription = 'Apply Google Sheets batchUpdate requests. Allowed: addSheet, repeatCell (userEnteredFormat fields only), updateBorders, autoResizeDimensions, updateDimensionProperties (pixelSize), updateSheetProperties (title or frozen row/column counts). Example requests: [{"addSheet":{"properties":{"title":"Summary"}}}]. Use numeric sheetId from get_spreadsheet and zero-based grid indices with exclusive ends. Use update_values or update_formulas to write cells.';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function allowedUpdate(request: unknown) {
  if (!object(request) || Object.keys(request).length !== 1) return false;
  const [key, value] = Object.entries(request)[0];
  if (!object(value)) return false;
  if (['addSheet', 'updateBorders', 'autoResizeDimensions'].includes(key)) return true;
  if (typeof value.fields !== 'string') return false;
  const fields = value.fields.split(',').map(f => f.trim());
  if (key === 'repeatCell') return fields.every(f => /^userEnteredFormat(?:\.\w+)*$/.test(f));
  if (key === 'updateDimensionProperties') return fields.every(f => f === 'pixelSize');
  if (key === 'updateSheetProperties') return fields.every(f =>
    ['title', 'gridProperties.frozenRowCount', 'gridProperties.frozenColumnCount'].includes(f));
  return false;
}

export function validateSheetUpdate(args: Record<string, unknown>) {
  if (!Array.isArray(args.requests) || !args.requests.length || !args.requests.every(allowedUpdate)
    || Object.keys(args).some(k => !['spreadsheetId', 'requests', 'writeControl'].includes(k))) {
    throw new LoginBrowserError(400, 'Разрешены добавление и переименование листов, оформление и закрепление строк и столбцов. Для записи ячеек используйте update_values или update_formulas.');
  }
}

// The official MCP can add tabs but cannot create a spreadsheet file.
// Use the same Sheets permission for this one REST operation.
export async function createSpreadsheetFile(token: string, args: Record<string, unknown>) {
  const { title, sheetTitles } = args;
  if (Object.keys(args).some(k => !['title', 'sheetTitles'].includes(k))
    || typeof title !== 'string' || !title.trim()
    || (sheetTitles !== undefined && (!Array.isArray(sheetTitles) || !sheetTitles.length || sheetTitles.length > 100
      || sheetTitles.some(t => typeof t !== 'string' || !t.trim()) || new Set(sheetTitles).size !== sheetTitles.length))) {
    throw new LoginBrowserError(400, 'Укажите название таблицы title и при необходимости разные названия листов sheetTitles.');
  }
  try {
    const response = await fetch('https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId,spreadsheetUrl,sheets(properties(sheetId,title))', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { title }, sheets: sheetTitles?.map(title => ({ properties: { title } })) }),
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw sheetsError();
    const result = await response.json() as { spreadsheetId?: string };
    const text = JSON.stringify(result);
    if (!result.spreadsheetId || !/^[\w-]+$/.test(result.spreadsheetId) || text.includes(token)) throw sheetsError();
    return { content: [{ type: 'text', text }] };
  } catch { throw sheetsError(); }
}
