/** A single fact and a callout after SQL are two paragraphs, even when authored as bullets. */
export function separateSqlWarningPair(report: Element): void {
  for (const list of report.querySelectorAll(':scope > pre:has(> code.language-sql) + ul')) {
    const items = [...list.children];
    if (items.length !== 2 || items.filter(item => item.matches('li.ln-ai-report-warning')).length !== 1) continue;

    // Loose lists wrap inline text in a paragraph. Keep multi-block and task items intact.
    const contents = items.map(item => item.firstElementChild?.matches('p:only-child') ? item.firstElementChild : item);
    if (contents.some(node => node.querySelector(':scope > :not(a, br, code, del, em, span, strong)'))) continue;

    list.replaceWith(...items.map((item, index) => {
      const paragraph = report.ownerDocument.createElement('p');
      if (item.classList.contains('ln-ai-report-warning')) paragraph.className = 'ln-ai-report-warning';
      paragraph.append(...contents[index].childNodes);
      return paragraph;
    }));
  }
}
