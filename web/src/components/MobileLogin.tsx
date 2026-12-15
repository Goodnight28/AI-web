import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { mobileKey } from '../lib/mobile-key';
import { IconSparkle } from './icons';

export function MobileLogin({ onLogin }: { onLogin: () => void }) {
  const [step, setStep] = useState<'loading' | 'install' | 'manual' | 'waiting' | 'failed'>('loading');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [manual, setManual] = useState('');
  const [browser, setBrowser] = useState(false);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;
  const [secret] = useState(() => /^#pair=([A-Z2-7]{26})$/.exec(location.hash)?.[1]);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    async function run() {
      setStep('loading');
      setError('');
      if (secret && !browser) {
        history.replaceState(null, '', location.pathname);
        await api.post('/api/mobile/prepare', { secret });
      }
      if (!standalone && !browser) {
        if (active) setStep('install');
        return;
      }
      const device = await mobileKey();
      async function check(first: boolean) {
        if (!active) return;
        const result = await device.authenticate();
        if (!active) return;
        if ('authenticated' in result) return onLogin();
        let match = result.code;
        if (!match && first) {
          try { match = (await device.claim(manual)).code; }
          catch (e) {
            if (!(e instanceof ApiError && e.status === 410)) throw e;
            if (manual) setError(e.message);
          }
        }
        if (!active) return;
        if (!match) {
          if (!first) setError('Запрос отменён или истёк. Создайте новый QR-код.');
          setStep('manual');
          return;
        }
        setCode(match);
        setStep('waiting');
        timer = window.setTimeout(() => void check(false).catch(fail), 2000);
      }
      await check(true);
    }
    function fail(e: unknown) {
      if (!active) return;
      setError(e instanceof ApiError ? e.message : 'Проверьте интернет и разрешите хранение данных сайта.');
      setStep('failed');
    }
    void run().catch(fail);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt, browser, onLogin, secret, standalone]);

  if (step === 'loading') return <div className="boot"><span className="spinner" /></div>;
  return <div className="login"><section className="login-card desktop-login-card">
    <div className="login-brand"><span className="brand-mark"><IconSparkle size={18} /></span><h1>AI-web</h1></div>
    {step === 'install' && <>
      <h2>Добавьте AI-web на экран «Домой»</h2>
      <p>{/Android/.test(navigator.userAgent) ? 'В меню Chrome выберите «Установить приложение» или «Добавить на главный экран».' : 'В Safari нажмите «Поделиться» → «На экран Домой». Если есть переключатель «Открывать как веб-приложение», оставьте его включённым.'}</p>
      <p>Откройте AI-web с новой иконки и сверьте код с компьютером. Если иконка уже есть, откройте её и введите код под QR.</p>
      <button className="link-btn" onClick={() => setBrowser(true)}>Подключить только этот браузер</button>
    </>}
    {step === 'manual' && <>
      <h2>Подключите устройство</h2>
      <p>На компьютере откройте «Настройки → Устройства → Подключить телефон». Введите 12 символов под QR-кодом.</p>
      <form className="modal-form" onSubmit={e => { e.preventDefault(); setAttempt(n => n + 1); }}>
        <input aria-label="Код подключения" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false}
          placeholder="XXXX XXXX XXXX" value={manual} onChange={e => setManual(e.target.value.toUpperCase().replace(/[\s-]/g, '').slice(0, 12))} />
        <button className="btn btn-primary" disabled={manual.length !== 12}>Продолжить</button>
      </form>
    </>}
    {step === 'waiting' && <>
      <h2>Сверьте код на компьютере</h2>
      <strong className="login-match-code">{code}</strong>
      <p role="status">Если коды совпадают, подтвердите подключение на компьютере. Чаты откроются автоматически.</p>
    </>}
    {error && <div role="alert" className="login-error">{error}</div>}
    {step === 'failed' && <button className="btn" onClick={() => location.reload()}>Повторить</button>}
  </section></div>;
}
