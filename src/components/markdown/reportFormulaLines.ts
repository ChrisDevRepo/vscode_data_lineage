/** Put introduced assignments on their own line and keep ordinary predicates in the prose. */
export function separateReportFormulas(report: Element): void {
  for (const expression of report.querySelectorAll(':is(p, li) > :is(code, .ln-katex-container)')) {
    if (expression.closest('table') || expression.querySelector('.katex-display')) continue;
    const before = expression.previousSibling;
    if (!(before instanceof Text)) continue;
    const previousLine = before.previousSibling;
    const joined = /^\s*and\s*$/i.test(before.data) && previousLine instanceof Element
      && previousLine.classList.contains('ln-report-formula-line');
    const latex = expression.getAttribute('data-latex');
    const source = latex ?? expression.textContent.trim();
    const introduced = /\b(?:creates?|derives?|computes?|calculates?|produces?|yields?|sets?)\s*:?\s*$/i.test(before.data);
    // A colon alone also introduces conditions. Require a calculation label or aggregate.
    const aggregate = /\\(?:sum|prod)(?![a-zA-Z])|\b(?:SUM|AVG|MIN|MAX|COUNT)\s*\(/i.test(source);
    const afterColon = /:\s*$/.test(before.data)
      && !/\b(?:if|when|unless|condition|predicate)\s*:\s*$/i.test(before.data)
      && (aggregate || /\b(?:formula|calculation|result)\s*:\s*$/i.test(before.data));
    if (!joined && !introduced && !afterColon) continue;

    // A SQL assignment starts with the assigned name. A predicate such as Qty >= 0 does not.
    const assignment = latex === null
      ? /^(?:[\w@#.]+|\[[^\]]+\])\s*=\s*[^=]/.test(source)
      : /[^<>!=]=[^=]/.test(latex);
    // A constant (`IsValid = 0`) is a state in the sentence, not a calculation.
    if (!assignment || /=\s*(?:-?\d+(?:\.\d+)?|NULL|N?'[^']*')$/i.test(source)) continue;

    const after = expression.nextSibling;
    const line = report.ownerDocument.createElement('span');
    line.className = 'ln-report-formula-line';
    expression.before(line);
    if (joined) line.append(before);
    line.append(expression);
    if (after instanceof Text && /^[.,;:!?](?:\s|$)/.test(after.data)) {
      after.splitText(1);
      line.append(after);
    }
  }
}
