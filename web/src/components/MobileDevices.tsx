import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { fmtDateTime, relTime } from '../lib/format';
import { toast } from '../lib/toast';
import { desktopMode } from '../lib/desktop';
import { Modal } from './Modal';

interface Device { id: string; name: string; createdAt: number; lastSeenAt: number }
interface Invitation { id: string; qr: string; manual: string }
interface Claim { name: string; code: string }

export function MobileDevices({ refresh }: { refresh: () => Promise<void> }) {
  const [data, setData] = useState<{ origin: string; devices: Device[] }>();
  const [invite, setInvite] = useState<Invitation>();
  const [claim, setClaim] = useState<Claim>();
  const [remove, setRemove] = useState<Device>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setData(await api.get('/api/devices')); }
    catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!invite || busy) return;
    const id = invite.id;
    let active = true;
    let timer: number;
    async function poll() {
      try {
        const response = await api.post<Partial<Claim>>('/api/devices/pair', { id });
        if (!active) return;
        if (response.code && response.name) setClaim({ code: response.code, name: response.name });
        timer = window.setTimeout(poll, 2000);
      } catch (e) {
        if (active) { setInvite(undefined); setError((e as Error).message); }
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [invite, busy]);

  async function act(action: 'start' | 'approve' | 'cancel' | 'revoke') {
    setBusy(true);
    setError('');
    try {
      if (action === 'start') {
        setClaim(undefined);
        setInvite(await api.post('/api/devices/start'));
        return;
      }
      if (action === 'revoke') {
        await api.post('/api/devices/revoke', { id: remove!.id });
        toast('Доступ отозван', 'ok');
      } else {
        await api.post('/api/devices/pair', { id: invite!.id, action, code: claim?.code });
        if (action === 'approve') toast('Устройство подключено', 'ok');
      }
      await Promise.all([load(), refresh()]);
    } catch (e) { setError((e as Error).message); }
    finally {
      if (action !== 'start') setInvite(undefined);
      setRemove(undefined);
      setBusy(false);
    }
  }

  return <div className="mobile-devices card">
    <strong>Доступ с телефона</strong>
    {data?.origin && <>
      <p className="settings-description">Открывайте чаты с домашнего экрана в любой сети. Подключайте только свои устройства.</p>
      <button className="btn btn-primary" disabled={busy} onClick={() => void act('start')}>Подключить телефон</button>
    </>}
    {data && !data.origin && <>
      <p className="modal-text">В приложении AI-web на Mac откройте «Настройки → Настроить вход с телефона». На уже установленном сервере это нужно сделать один раз. Затем обновите страницу.</p>
      {desktopMode().unified && <a className="btn btn-primary" href="aiweb://settings/app">Открыть настройки приложения</a>}
      <button className="btn btn-small" onClick={() => void load()}>Проверить подключение</button>
    </>}
    {error && <div className="login-error" role="alert">{error}</div>}
    {!!data?.devices.length && <ul className="web-sessions">{data.devices.map(d => <li key={d.id}>
      <div><strong>{d.name}</strong><div className="muted small">Подключено {fmtDateTime(d.createdAt)} · активность {relTime(d.lastSeenAt)}</div></div>
      <button className="btn btn-small" onClick={() => setRemove(d)}>Отозвать доступ</button>
    </li>)}</ul>}
    {remove && <Modal title={'Отозвать доступ · ' + remove.name} onClose={() => setRemove(undefined)} dismissible={!busy}>
      <p className="modal-text">Сеанс завершится. Для нового входа понадобится ещё раз подключить устройство.</p>
      <div className="modal-actions"><button className="btn" disabled={busy} onClick={() => setRemove(undefined)}>Отмена</button>
        <button className="btn btn-danger" disabled={busy} onClick={() => void act('revoke')}>Отозвать</button></div>
    </Modal>}
    {invite && <Modal title="Подключить телефон" onClose={() => void act('cancel')} dismissible={!busy}>
      {!claim ? <>
        <p className="modal-text">Наведите камеру на QR-код, добавьте AI-web на домашний экран и откройте с иконки. Код действует 5 минут.</p>
        <img className="mobile-qr" src={invite.qr} alt="Одноразовый QR-код для подключения телефона" />
        <p className="modal-text">Если приложение запросит код, введите</p>
        <strong className="mobile-manual">{invite.manual.match(/.{4}/g)?.join(' ')}</strong>
      </> : <>
        <p className="modal-text">Сверьте код на устройстве <strong>{claim.name}</strong>. Подтверждение предоставит полный доступ к чатам, файлам и терминалу.</p>
        <strong className="login-match-code">{claim.code}</strong>
        <button className="btn btn-primary" disabled={busy} onClick={() => void act('approve')}>Код совпадает, подключить</button>
      </>}
      <button className="btn" disabled={busy} onClick={() => void act('cancel')}>Отмена</button>
    </Modal>}
  </div>;
}
