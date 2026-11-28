import { useDark } from '@rspress/core/runtime';
import mermaid from 'mermaid';
import { useEffect, useState } from 'react';

interface MermaidRenderProps {
  code: string;
}

/** Light theme keeps the green look the wiki diagrams were designed with. */
const THEME_BY_MODE = { light: 'forest', dark: 'dark' } as const;

const hash = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
};

/**
 * Diagram renderer:
 *  - re-renders reactively when the site light/dark theme flips (useDark) with
 *    a theme-suffixed mermaid id, so re-renders never collide with the already
 *    mounted SVG (the stock renderer's same-id re-render can throw and blank
 *    the diagram);
 *  - strips the hardcoded `%%{init: {'theme':'forest'}}%%` directive from the
 *    wiki sources so the diagram follows the site theme;
 *  - renders SVG text labels (htmlLabels: false) sized with the site's real
 *    font — html labels inherit the page typography (line-height, margins) in
 *    their final position but are measured in mermaid's sandbox, which clips
 *    the last line of every node.
 */
export default function MermaidRender({ code }: MermaidRenderProps) {
  const isDark = useDark();
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // directives would pin the theme and fight initialize() — drop them
    const source = code.replace(/%%\{init:[\s\S]*?\}%%\s*/g, '');
    const theme = isDark ? THEME_BY_MODE.dark : THEME_BY_MODE.light;
    // theme + content in the id: switching themes gets a fresh id, so the
    // already-mounted SVG can never collide with mermaid's temporary element
    const renderId = `mermaid-${isDark ? 'd' : 'l'}-${hash(source)}`;

    // measure with the site's real font so labels are sized exactly as rendered
    const siteFont = (() => {
      try {
        if (typeof document === 'undefined') return 'inherit';
        return getComputedStyle(document.body).fontFamily;
      } catch {
        return 'inherit';
      }
    })();
    const siteFontSize = (() => {
      try {
        if (typeof document === 'undefined') return '16px';
        return getComputedStyle(document.body).fontSize;
      } catch {
        return '16px';
      }
    })();

    mermaid.initialize({
      securityLevel: 'strict',
      startOnLoad: false,
      theme,
      flowchart: { htmlLabels: false, curve: 'basis', padding: 14, nodeSpacing: 50, rankSpacing: 50 },
      themeVariables: { fontFamily: siteFont, fontSize: siteFontSize },
    });

    mermaid
      .render(renderId, source)
      .then(({ svg: next }) => {
        if (!cancelled) {
          setSvg(next);
          setFailed(false);
        }
      })
      .catch(() => {
        // keep the last good diagram instead of blanking the block
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [code, isDark]);

  if (failed && !svg) {
    return (
      <div className="rp-mermaid-fallback">
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    );
  }
  // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid sanitizes the generated SVG in strict mode.
  return <div dangerouslySetInnerHTML={{ __html: svg }} />;
}
