import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, getTheme, syncThemeColor } from './components/SettingsPage';
import './styles.css';

applyTheme(getTheme());
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor);
createRoot(document.getElementById('root')!).render(<App />);
