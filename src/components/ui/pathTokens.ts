// Match recognizable file and folder tokens in translated prose. The allowlist keeps
// generic words and ordinary slash-separated text such as "module/add-on" unstyled.

const PANEL_DIR =
  /^(?:home|system|modules|bin|config|backups|locales|domains|userdata|public|addons|\{\w+\})[\\/]/i;
const OSP_MARK = /\.osp(?:[-\\/]|$)/i;
const FILE_EXT =
  /\.(?:ini|dat|json|exe|bat|cmd|log|conf|cfg|txt|xml|yaml|yml|md|php|css|sql|zip|db|sqlite|html|htm|htaccess|sh|ps1|crt|lock)$/i;

const BARE_PATH = /^(?:config|node_modules|vendor|\.env|\.gitignore|\.editorconfig|Dockerfile)$/i;

// Keep sentence punctuation and an attached Arabic conjunction outside the badge,
// preserving the opening brace of a path that starts with a directory variable.
const LEAD = /^(?:(?!\{\w+\}[\\/])[([{«“‘"'`])*(?:و(?=\.[a-z]))?/i;
const TRAIL = /[)\]}»”’"'`.,;:!?…،؛؟]+$/;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

export type TextPart = { text: string; path: boolean };

export function isPathToken(token: string): boolean {
  if (URL_SCHEME.test(token) || !/[\p{L}\p{N}]/u.test(token)) return false;

  return (
    token.includes('\\') ||
    PANEL_DIR.test(token) ||
    OSP_MARK.test(token) ||
    FILE_EXT.test(token) ||
    BARE_PATH.test(token)
  );
}

// The text split into path and plain runs; the runs join back into the original string
// character for character, whitespace included.
export function splitPaths(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let index = 0;

  const push = (value: string, path: boolean) => {
    if (!value) return;

    const last = parts[parts.length - 1];

    if (last && last.path === path) last.text += value;
    else parts.push({ text: value, path });
  };

  for (const match of text.matchAll(/\S+/g)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const lead = LEAD.exec(raw)?.[0] ?? '';
    const trailMatch = TRAIL.exec(raw);
    const trail = trailMatch && raw.length - lead.length >= trailMatch[0].length ? trailMatch[0] : '';
    const core = raw.slice(lead.length, raw.length - trail.length);

    push(text.slice(index, start), false);

    if (isPathToken(core)) {
      push(lead, false);
      push(core, true);
      push(trail, false);
    } else {
      push(raw, false);
    }

    index = start + raw.length;
  }

  push(text.slice(index), false);

  return parts;
}
