import { editor } from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/sql/register';
import { aiCommentMask } from '../../utils/sqlComments';

let sqlReady: Promise<string> | undefined;

/** Adds semantic SQL token spans to marked blocks while keeping the original text. */
export async function colorizeSqlBlocks(root: ParentNode): Promise<void> {
  // Monaco's synchronous tokenizer needs the lazy SQL definition to finish loading first.
  await (sqlReady ??= editor.colorize('', 'sql', {}).catch((err) => { sqlReady = undefined; throw err; }));
  for (const block of root.querySelectorAll('code[data-lang="sql"]')) {
    const sql = block.textContent.replace(/\r\n?/g, '\n');
    const lines = sql.split('\n');
    const marked = aiCommentMask(sql);
    let lineStart = 0;
    const document = block.ownerDocument;
    const rendered = document.createDocumentFragment();
    for (const [row, tokens] of editor.tokenize(sql, 'sql').entries()) {
      if (row > 0) rendered.append('\n');
      for (const [index, token] of tokens.entries()) {
        const text = lines[row].slice(token.offset, tokens[index + 1]?.offset);
        const role = marked[lineStart + token.offset] ? 'ai-comment' : token.type.split('.', 1)[0];
        if (role) {
          const span = document.createElement('span');
          span.className = `ln-sql-${role}`;
          span.textContent = text;
          rendered.append(span);
        } else {
          rendered.append(text);
        }
      }
      lineStart += lines[row].length + 1;
    }
    block.replaceChildren(rendered);
    block.removeAttribute('data-lang');
  }
}
