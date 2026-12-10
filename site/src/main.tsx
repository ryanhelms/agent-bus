import '@ryanhelms/ui/css/fonts.css';
import '@ryanhelms/tokens/index.css';
import '@ryanhelms/ui/css/base/reset.css';
import '@ryanhelms/ui/css/base/reduced-motion.css';
import '@ryanhelms/docs/styles.css';
import './styles/site.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
