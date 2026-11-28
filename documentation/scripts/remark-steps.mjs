/**
 * remark plugin: transforms instruction-like ordered lists into <Steps> blocks
 * (the Rspress theme component, styled via .rp-steps CSS counters).
 *
 * A top-level ordered list qualifies when it has 2+ items AND any of:
 *   - every item starts with a bold "title" paragraph (the wiki's step shape);
 *   - one of the up-to-3 preceding paragraphs/headings mentions steps/methods/
 *     instructions, or the immediate one is a purpose lead-in ending with ':'
 *     ("To enable an extension:" / "Чтобы активировать расширение:");
 *   - only headings precede the list (it is the page's main content).
 *
 * Everything else (plain-text enumerations whose items don't start with a bold
 * title and have no step-intro lead) stays a regular list.
 *
 * Each list item becomes an <h4> step title + body:
 *   - bold-titled items: the <strong> is the title, trailing text and remaining
 *     item content become the body;
 *   - plain items: the title is the item's first paragraph split at the first
 *     ':' in plain text (code/links are not split); with no ':' the whole
 *     paragraph is the title.
 *
 * The component is resolved by name via markdown.globalComponents (see
 * rspress.config.ts), so .md files need no import statements.
 */

// NOTE: no \b anchors — JS \b is ASCII-only and never matches around Cyrillic
// letters, which silently disabled every Russian step-word below. The
// (?:^|\s) prefix keeps "ways"/"метод" from matching inside longer words.
const STEP_WORD_RE = /(?:^|\s)(steps?|шаг|действ|method|метод|спос|way|instruction|инструкц|import|импорт)/i;

const collectText = (node) => {
  let out = '';
  const walk = (n) => {
    if (n.type === 'text') out += n.value;
    n.children?.forEach(walk);
  };
  walk(node);
  return out;
};

const isStrongStart = (item) => {
  const first = item.children?.[0];
  if (first?.type !== 'paragraph') return false;
  const inline = first.children?.[0];
  return inline?.type === 'strong';
};

/** Non-content nodes Rspress injects at the top of every compiled page. */
const isInjectedNode = (n) => n.type === 'mdxjsEsm' || n.type === 'yaml' || n.type === 'import';

/**
 * Step-intro signal: one of the up-to-3 preceding paragraphs/headings mentions
 * steps/methods/instructions, or the immediate one is a purpose lead-in ending
 * with ':' ("To enable an extension:" / "Чтобы активировать расширение:").
 */
/** Benefit/advantage enumerations that follow a colon intro are not steps. */
const NOT_STEPS_INTRO_RE = /преимуществ|benefits|advantages|недостатк|drawbacks/i;

function hasStepIntro(children, listIndex) {
  let count = 0;
  for (let k = listIndex - 1; k >= 0; k--) {
    const n = children[k];
    if (isInjectedNode(n)) continue;
    if (n.type !== 'paragraph' && n.type !== 'heading') break;
    const t = collectText(n).trimEnd();
    if (STEP_WORD_RE.test(t)) return true;
    // purpose lead-in: the paragraph opens with "To …" / "Чтобы …" — the list
    // that follows is the way to accomplish it, with or without a colon
    if (count === 0 && /^(?:to\s|чтобы\s)/i.test(t)) return true;
    // a colon-intro ("Выполнение команды в среде проекта:") introduces the
    // list — except benefit/advantage enumerations ("Это даст два преимущества:")
    if (count === 0 && t.endsWith(':') && !NOT_STEPS_INTRO_RE.test(t)) {
      return true;
    }
    count++;
  }
  return false;
}

/** The list is the page's main content — only headings precede it. */
function precededOnlyByHeadings(children, listIndex) {
  return children
    .slice(0, listIndex)
    .filter((n) => !isInjectedNode(n))
    .every((n) => n.type === 'heading');
}

/**
 * Split inline content at the first ':' of a plain text node that is NOT inside
 * parentheses — «(автор: Xdebug)» is a parenthetical, not a title delimiter.
 * Parens inside formatted nodes (code, links) are ignored; the split point must
 * land inside a plain text node.
 */
function splitAtColon(inlines) {
  let depth = 0;
  for (let idx = 0; idx < inlines.length; idx++) {
    const n = inlines[idx];
    if (n.type !== 'text' || !n.value.includes(':')) {
      // parens inside formatted nodes still affect depth
      const v = n.type === 'text' ? n.value : (n.children?.map((c) => c.value ?? '').join('') ?? '');
      for (const ch of v) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
      }
      continue;
    }
    const v = n.value;
    let splitAt = -1;
    for (let c = 0; c < v.length; c++) {
      const ch = v[c];
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) {
        splitAt = c;
        break;
      }
    }
    if (splitAt === -1) continue;
    const titlePart = v.slice(0, splitAt);
    if (titlePart.trim() === '' && idx === 0) return [inlines, []];
    const titleInlines = inlines.slice(0, idx);
    if (titlePart.trim() !== '') titleInlines.push({ type: 'text', value: titlePart.trimEnd() });
    const body = [];
    const bodyPart = v.slice(splitAt + 1).replace(/^\s+/, '');
    if (bodyPart.trim() !== '') body.push({ type: 'text', value: bodyPart });
    body.push(...inlines.slice(idx + 1));
    if (body.length > 0 && body[0].type === 'text' && body[0].value.trim() === '') body.shift();
    return [titleInlines, body];
  }
  return [inlines, []];
}

export function remarkSteps() {
  return (tree) => {
    const children = tree.children ?? [];
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node.type !== 'list' || node.ordered !== true) continue;
      const items = node.children ?? [];
      if (items.length < 2) continue;

      const introSignal = hasStepIntro(children, i);
      const pageMainList = precededOnlyByHeadings(children, i);
      const allBold = items.every(isStrongStart);
      if (!allBold && !introSignal && !pageMainList) continue;

      const stepChildren = [];
      for (const item of items) {
        const firstPara = item.children?.[0];

        if (isStrongStart(item)) {
          const [lead, ...trailing] = firstPara.children;
          stepChildren.push({ type: 'heading', depth: 4, children: [lead] });

          const bodyInlines = [];
          const firstTrailing = trailing[0];
          if (firstTrailing?.type === 'text') {
            firstTrailing.value = firstTrailing.value.replace(/^\s+/, '');
          }
          if (firstTrailing && firstTrailing.value?.trim() !== '') {
            bodyInlines.push(firstTrailing);
          }
          bodyInlines.push(...trailing.slice(1).filter((n) => !(n.type === 'text' && n.value.trim() === '')));
          if (bodyInlines.length > 0) {
            stepChildren.push({ type: 'paragraph', children: bodyInlines });
          }
          stepChildren.push(...item.children.slice(1));
          continue;
        }

        if (firstPara?.type === 'paragraph') {
          const [titleInlines, bodyInlines] = splitAtColon(firstPara.children);
          stepChildren.push({ type: 'heading', depth: 4, children: titleInlines });
          if (bodyInlines.length > 0) {
            stepChildren.push({ type: 'paragraph', children: bodyInlines });
          }
          stepChildren.push(...item.children.slice(1));
          continue;
        }

        // item does not start with a paragraph — keep its content as-is
        stepChildren.push(...(item.children ?? []));
      }

      children[i] = {
        type: 'mdxJsxFlowElement',
        name: 'Steps',
        attributes: [],
        children: stepChildren,
      };
    }
    return tree;
  };
}
