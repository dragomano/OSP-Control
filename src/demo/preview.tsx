import { mountApp } from '../mountApp';
import { setBrowserStorage } from '../settingsStorage';
import { DemoViewSync, demoStorage, initialDemoAddonsView, initialDemoPage } from './runtime';

if ('__TAURI_INTERNALS__' in window) throw new Error('The demo requires browser mode');
setBrowserStorage(demoStorage);
void mountApp({
  initialPage: initialDemoPage(),
  initialAddonsView: initialDemoAddonsView(),
  ViewSync: DemoViewSync,
});
