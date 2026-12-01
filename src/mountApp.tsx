import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App, { type AppProps } from './App';
import { isDesktopApp } from './ospanel';
import { initializeSettings } from './settingsStorage';
import './styles.css';
import './components/widgets/formControls.css';
import './projectTags.css';
import './components/ui/styles.css';

export async function mountApp(props?: AppProps): Promise<void> {
  // Keep the browser context menu available when inspecting the application outside the desktop shell.
  if (isDesktopApp()) document.addEventListener('contextmenu', (event) => event.preventDefault());
  const root = document.getElementById('root');
  if (!root) throw new Error('Root element #root not found');
  await initializeSettings();
  createRoot(root).render(
    <StrictMode>
      <App {...props} />
    </StrictMode>,
  );
}
