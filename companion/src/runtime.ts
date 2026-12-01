import os from 'node:os';
export const runtime = {
  directory: process.env.AI_WEB_CONNECT_DATA_DIR!,
  version: process.env.AI_WEB_APP_VERSION ?? '2.1.1',
  exe: process.env.AI_WEB_APP_EXE ?? process.execPath,
  pid: Number(process.env.AI_WEB_HOST_PID ?? process.pid),
  packaged: process.env.AI_WEB_PACKAGED === '1',
  home: os.homedir(),
  temp: os.tmpdir(),
};
