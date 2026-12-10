import { render } from 'preact';
import './styles/app.css';
import { App } from './App';
import { applyTheme, themeSignal } from './state/store';

applyTheme(themeSignal.value);

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
