import { useEffect, useState } from 'react';
import styles from './snowfall.css?inline';

const cdn = 'https://cdn.jsdelivr.net/gh/Alaev-Co/snowflakes@cdc8fbe4736d31327359343be09c1a3478152f6a/dist';
const scriptIntegrity = 'sha384-tlcRgn+/TEZmlgN9DhpDAxRBhT5EGEfuW6IfHz94GtaKeL1/onytYfKEfJLN/Tkq';
const styleIntegrity = 'sha384-M5c3CtSXKZ6MAe2GW/GwGII58K5kqt0ZCUEZBsLMmzCvUg7KnQWUVrCvb+gFbnki';
const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

// Keep the drifts shallow and let them settle at the bottom of the window.
// Snowflakes restarts growth from each drift's cleanup event, so defer plowing.
const snowOptions = {
  countSnowflake: 48,
  iconSize: 17,
  snowBallsLength: 7,
  snowBallIterations: 12,
  snowBallIterationsInterval: 450,
  clearSnowBalls: 2_147_483_647,
};
const snowDocument = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' ${cdn}/Snow.min.js; style-src 'unsafe-inline' ${cdn}/snow.min.css; base-uri 'none'">
<link id="snow-styles" rel="stylesheet" href="${cdn}/snow.min.css" integrity="${styleIntegrity}" crossorigin="anonymous" referrerpolicy="no-referrer">
<style>${styles}</style>
<body>
<script src="${cdn}/Snow.min.js" integrity="${scriptIntegrity}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script>
  if (document.getElementById('snow-styles').sheet && typeof Snow === 'function') {
    new Snow(${JSON.stringify(snowOptions)});
  }
</script>`;

function Snowfall({ title }: { title: string }) {
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia(reducedMotionQuery).matches);
  useEffect(() => {
    const query = window.matchMedia(reducedMotionQuery);
    const update = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  // Removing the sandbox also removes the upstream timers and listeners.
  return reducedMotion ? null : (
    <iframe
      title={title}
      aria-hidden="true"
      tabIndex={-1}
      sandbox="allow-scripts"
      srcDoc={snowDocument}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        border: 0,
        pointerEvents: 'none',
        colorScheme: 'normal',
        zIndex: 5,
      }}
    />
  );
}

export const snowflakesTheme = {
  id: 'snowflakes',
  name: 'Snowflakes',
  initialMonths: [12, 1, 2],
  Overlay: Snowfall,
  colors: {
    'color-scheme': 'dark',
    '--color-base-100': 'oklch(25% 0.033 243)',
    '--color-base-200': 'oklch(22% 0.031 243)',
    '--color-base-300': 'oklch(18% 0.026 243)',
    '--color-base-content': 'oklch(94% 0.017 234)',
    '--color-primary': 'oklch(82% 0.104 225)',
    '--color-secondary': 'oklch(74% 0.125 164)',
    '--color-accent': 'oklch(80% 0.112 344)',
    '--color-neutral': 'oklch(29% 0.044 247)',
    '--color-info': 'oklch(75% 0.132 255)',
    '--color-success': 'oklch(78% 0.14 146)',
    '--color-warning': 'oklch(86% 0.126 83)',
    '--color-error': 'oklch(75% 0.149 21)',
  },
};
