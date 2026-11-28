/**
 * remark plugin: replaces ```mermaid code blocks with a <MermaidRender> global
 * component node (theme/MermaidRender.tsx, registered via markdown.globalComponents).
 *
 * Replaces the rspress-plugin-mermaid renderer: the stock component re-renders
 * with a stable mermaid id on theme switches (which can throw and blank the
 * diagram) and cannot adapt to the site's light/dark themes because the wiki
 * diagrams hardcode `%%{init: {'theme':'forest'}}%%`.
 */

function replaceMermaidBlocks(node, visit) {
  if (!node.children) return;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.type === 'code' && child.lang === 'mermaid') {
      visit(child, i, node);
      continue; // the replacement has no code children
    }
    replaceMermaidBlocks(child, visit);
  }
}

export function remarkMermaid() {
  return (tree) => {
    replaceMermaidBlocks(tree, (code, index, parent) => {
      parent.children.splice(index, 1, {
        type: 'mdxJsxFlowElement',
        name: 'MermaidRender',
        attributes: [{ type: 'mdxJsxAttribute', name: 'code', value: code.value }],
        children: [],
      });
    });
    return tree;
  };
}
