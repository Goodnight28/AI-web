import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, getTheme, syncThemeColor } from './components/SettingsPage';
import './styles.css';

applyTheme(getTheme());
window.addEventListener('ai-web-native-theme', () => applyTheme(getTheme()));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor);
createRoot(document.getElementById('root')!).render(<App />);
