/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License.
 *
 *  Vendored from microsoft/vscode:
 *    src/vs/workbench/contrib/markdown/common/markedKatexExtension.ts
 *  which is itself derived from https://github.com/UziTech/marked-katex-extension (MIT).
 *
 *  Modifications: namespace flattened to module exports, VS Code-internal imports replaced
 *  with the `marked`/`katex` packages and a local `htmlAttributeEncodeValue`.
 *
 *  Block math follows @vscode/markdown-it-katex (src/index.ts `blockMath`) rather than UziTech,
 *  which requires a newline after the opener (UziTech/marked-katex-extension#363). A line that
 *  opens and closes `$$` stays an inline display formula. See THIRD_PARTY_NOTICES.md.
 *--------------------------------------------------------------------------------------------*/
import type { KatexOptions } from 'katex';
import type katex from 'katex';
import type {
  MarkedExtension,
  RendererExtensionFunction,
  Token,
  Tokens,
  TokenizerAndRendererExtension,
} from 'marked';

/**
 * Inline `$…$` or `$$…$$` math. The guards reject prose amounts such as `$20,000 and $30,000`
 * while `$\rightarrow$` still parses.
 */
const mathInlineRegExp =
  /(?<![a-zA-Z0-9])(?<dollars>\${1,2})(?!\.|\(["'])((?:\\.|[^\\\n])*?(?:\\.|[^\\\n$]))\k<dollars>(?![a-zA-Z0-9])/;

const katexContainerClassName = 'ln-katex-container';
const katexContainerLatexAttributeName = 'data-latex';

/** {@link mathInlineRegExp} anchored at `lastIndex`, so its lookbehind sees the preceding text. */
const inlineRule = new RegExp(mathInlineRegExp.source, 'y');
/**
 * Block math opened by `$$` (formula text may follow on the opener line) or a lone `$` line. The
 * closer may stand alone or end the last formula line. A line closing its own opener is left to
 * the inline rule.
 */
const blockRule = /^(\$\$|\$(?=\n))(?![^\n]*\1[ \t]*(?:\n|$))[ \t]*\n?((?:\\[^]|(?!\1)[^\\])+?)\n?[ \t]*\1[ \t]*(?:\n|$)/;

/**
 * KaTeX macro for `_` in a refused formula: a literal underscore in text mode, where KaTeX accepts
 * no bare one, and the subscript everywhere else.
 */
const literalUnderscoreInText = (expander: { mode: string }) => (
  expander.mode === 'text' ? '\\_' : { tokens: [{ text: '_', noexpand: true }], numArgs: 0 }
);

interface MarkedKatexOptions extends KatexOptions { }

function htmlAttributeEncodeValue(value: string): string {
  return value.replace(/[<>"'&]/g, ch => {
    switch (ch) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case '\'': return '&apos;';
      case '&': return '&amp;';
      default: return ch;
    }
  });
}

function createRenderer(
  katexInstance: typeof katex,
  options: MarkedKatexOptions,
  isBlock: boolean,
): RendererExtensionFunction {
  return (token: Tokens.Generic) => {
    let out: string;
    try {
      const render = (tex: string, macros = options.macros) => katexInstance.renderToString(tex, {
        ...options,
        macros,
        throwOnError: true,
        displayMode: token.displayMode,
      });
      let html: string;
      // KaTeX refuses a column name (`\text{unit_price}`) and a SQL JSON path (`'$.amount'`).
      // Dollars in display math only: in mismatched prose delimiters (`$$ x $`) they stay raw.
      const dollarsEscaped = () => token.text.replace(/\\[^]|\$/g, (m: string) => (m === '$' ? '\\$' : m));
      try { html = render(token.text); } catch {
        html = render(token.displayMode ? dollarsEscaped() : token.text,
          { ...options.macros, _: literalUnderscoreInText });
      }

      out = `<span class="${katexContainerClassName}" ${katexContainerLatexAttributeName}="${htmlAttributeEncodeValue(token.text)}">${html}</span>`;
    } catch {
      out = htmlAttributeEncodeValue(token.raw);
    }
    return out + (isBlock ? '\n' : '');
  };
}

function inlineKatex(renderer: RendererExtensionFunction): TokenizerAndRendererExtension {
  return {
    name: 'inlineKatex',
    level: 'inline',
    start(src: string) {
      return mathInlineRegExp.exec(src)?.index;
    },
    tokenizer(src: string, tokens: Token[]) {
      // marked passes only the unconsumed suffix; prepend the previous character so the lookbehind
      // still sees it.
      const prefix = tokens.at(-1)?.raw.slice(-1) ?? '';
      inlineRule.lastIndex = prefix.length;
      const match = inlineRule.exec(prefix + src);
      if (match) {
        return {
          type: 'inlineKatex',
          raw: match[0],
          text: match[2].trim(),
          displayMode: match[1].length === 2,
        };
      }
    },
    renderer,
  };
}

function blockKatex(renderer: RendererExtensionFunction): TokenizerAndRendererExtension {
  return {
    name: 'blockKatex',
    level: 'block',
    start(src: string) {
      return src.match(new RegExp(blockRule.source, 'm'))?.index;
    },
    tokenizer(src: string, _tokens: Token[]) {
      const match = src.match(blockRule);
      if (match) {
        return {
          type: 'blockKatex',
          raw: match[0],
          text: match[2].trim(),
          displayMode: match[1].length === 2,
        };
      }
    },
    renderer,
  };
}

/**
 * Builds the `marked` extension (for `marked.use()`) that renders `$…$` and `$$…$$` math with the
 * given KaTeX module and options.
 */
export function markedKatexExtension(
  katexInstance: typeof katex,
  options: MarkedKatexOptions = {},
): MarkedExtension {
  return {
    extensions: [
      inlineKatex(createRenderer(katexInstance, options, false)),
      blockKatex(createRenderer(katexInstance, options, true)),
    ],
  };
}
