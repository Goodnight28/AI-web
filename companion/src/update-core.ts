import { createPublicKey, verify } from 'node:crypto';
import { sameSite } from './site-policy.ts';
export interface UpdateRelease { version:string; platform:'darwin';arch:'arm64';bundleId:'com.aiweb.connect';url:string;sha256:string;size:number }
export interface SignedUpdate { release:UpdateRelease;signature:string }
export interface UpdateState { state:'idle'|'checking'|'current'|'available'|'downloading'|'ready'|'installing'|'error';version?:string;progress?:number;error?:string;checkedAt?:number }
export function versionParts(version:string){if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('Некорректная версия приложения');return version.split('.').map(Number);}
export function newer(version:string,current:string){const a=versionParts(version),b=versionParts(current);for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]>b[i];}return false;}
export function verifyRelease(value:unknown,publicKey:string,site:string):UpdateRelease {
 if(!value||typeof value!=='object')throw new Error('Некорректный ответ сервера обновлений');
 const signed=value as SignedUpdate;const release=signed.release;
 if(!release||typeof signed.signature!=='string'||!verify(null,Buffer.from(JSON.stringify(release)),createPublicKey(publicKey),Buffer.from(signed.signature,'base64')))throw new Error('Подпись обновления не прошла проверку');
 versionParts(release.version);
 if(release.platform!=='darwin'||release.arch!=='arm64'||release.bundleId!=='com.aiweb.connect'||typeof release.url!=='string'||!sameSite(release.url,site)||!new URL(release.url).pathname.startsWith('/downloads/')||!new URL(release.url).pathname.endsWith('.zip')||new URL(release.url).search||new URL(release.url).hash||!/^[a-f0-9]{64}$/.test(release.sha256)||!Number.isSafeInteger(release.size)||release.size<1||release.size>600*1024*1024)throw new Error('Пакет обновления не подходит этому приложению');
 return release;
}
/** Static script; all paths are positional arguments, never interpolated as shell code. */
export const INSTALL_SCRIPT=`#!/bin/sh
set -eu
old_pid="$1"; target="$2"; staged="$3"; backup="$4"; older="$5"; receipt="$6"; token="$7"; profile="$8"; executable="$9"
i=0
while kill -0 "$old_pid" 2>/dev/null; do
  i=$((i+1)); [ "$i" -lt 600 ] || exit 20
  sleep 0.1
done
candidate="\${target}.next-\${token}"
swapped=0; previous_moved=0; new_pid=''
recover() {
  result=$?
  if [ "$result" -ne 0 ]; then
    if [ -n "$new_pid" ]; then kill -TERM "$new_pid" 2>/dev/null || true; wait "$new_pid" 2>/dev/null || true; fi
    if [ "$swapped" -eq 1 ]; then
      [ ! -e "$target" ] || /bin/mv "$target" "\${target}.failed-\${token}"
      /bin/mv "$backup" "$target"
    fi
    if [ "$previous_moved" -eq 1 ]; then /bin/mv "$older" "$backup"; fi
    /usr/bin/open -n "$target" || true
  fi
}
trap recover EXIT
/usr/bin/ditto "$staged" "$candidate"
if [ -e "$backup" ]; then /bin/mv "$backup" "$older"; previous_moved=1; fi
/bin/mv "$target" "$backup"; swapped=1
/bin/mv "$candidate" "$target"
AI_WEB_CONNECT_DATA_DIR="$profile" "$target/Contents/MacOS/$executable" "--ai-web-update-token=$token" > "$profile/updates/relaunch.log" 2>&1 &
new_pid=$!
i=0
while [ ! -f "$receipt" ]; do
  i=$((i+1))
  if [ "$i" -ge 1800 ] || ! kill -0 "$new_pid" 2>/dev/null; then exit 22; fi
  sleep 0.1
done
[ ! -e "$older" ] || /bin/rm -rf "$older"
`;
