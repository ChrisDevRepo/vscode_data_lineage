import { useEffect, useRef, useState } from 'react';
import Editor, { loader, type BeforeMount } from '@monaco-editor/react';
import * as monacoEditor from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/sql/register';
import 'monaco-editor/features/codicon/register';
import 'monaco-editor/features/find/register';
import 'monaco-editor/features/folding/register';
import type * as Monaco from 'monaco-editor';
import { DetailHeader } from '../components/DetailHeader';
import { FindIcon } from '../components/ui/FindIcon';
import { Tooltip } from '../components/ui/Tooltip';
import type { LineageNode } from '../engine/types';
import { getMonacoTheme, sqlThemes } from './monacoTheme';
import { onThemeKindChange } from '../utils/themeKind';

/** Configures the React loader with the core editor and the features imported above. */
loader.config({ monaco: monacoEditor });

/** Runs in Monaco's BeforeMount hook, when the theme service is available. */
const defineSqlThemes: BeforeMount = ({ editor }) => {
  for (const theme of Object.values(sqlThemes)) {
    editor.defineTheme(`ln-sql-${theme.base}`, theme);
  }
};

interface MonacoSqlViewProps {
  /** The SQL lineage node containing the DDL script to display. */
  node: LineageNode;
  /** An optional search query for highlighting specific terms within the script. */
  findQuery?: string;
  onClose: () => void;
}

/** Renders read-only SQL with theme synchronization and search decorations. */
export function MonacoSqlView({ node, findQuery, onClose }: MonacoSqlViewProps) {
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const decorationsRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  const contentListenerRef = useRef<Monaco.IDisposable | null>(null);
  const findQueryRef = useRef(findQuery);
  const [monacoTheme, setMonacoTheme] = useState(getMonacoTheme);
  findQueryRef.current = findQuery;

  useEffect(() => onThemeKindChange(() => setMonacoTheme(getMonacoTheme())), []);

  /** Highlights the search `query` inline in editor `ed`. */
  function applyHighlights(ed: Monaco.editor.IStandaloneCodeEditor, query: string | undefined) {
    if (!decorationsRef.current) {
      decorationsRef.current = ed.createDecorationsCollection([]);
    }
    if (!query) {
      decorationsRef.current.set([]);
      return;
    }
    const model = ed.getModel();
    if (!model) return;
    const matches = model.findMatches(query, true, false, false, null, false);
    decorationsRef.current.set(
      matches.map(m => ({
        range: m.range,
        options: { inlineClassName: 'monaco-search-highlight' },
      }))
    );
    if (matches.length > 0) {
      // The find box opens with the selected text, so it walks these hits.
      ed.setSelection(matches[0].range);
      ed.revealRangeInCenterIfOutsideViewport(matches[0].range);
    }
  }

  useEffect(() => {
    if (editorRef.current) {
      applyHighlights(editorRef.current, findQuery);
    }
  }, [findQuery]);

  useEffect(() => {
    return () => {
      decorationsRef.current?.clear();
      decorationsRef.current = null;
      contentListenerRef.current?.dispose();
      contentListenerRef.current = null;
    };
  }, []);

  /** Stores the editor instance and attaches its content listener. */
  function handleEditorMount(ed: Monaco.editor.IStandaloneCodeEditor) {
    editorRef.current = ed;
    contentListenerRef.current?.dispose();
    contentListenerRef.current = ed.onDidChangeModelContent(() => {
      applyHighlights(ed, findQueryRef.current);
    });
    applyHighlights(ed, findQueryRef.current);
  }

  function openFind() {
    editorRef.current?.focus();
    editorRef.current?.trigger('header', 'actions.find', null);
  }

  const sql = node.bodyScript ?? `-- No SQL body available for ${node.fullName}`;

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--ln-bg)' }}>
      <DetailHeader onClose={onClose}>
        <div className="truncate" style={{ fontSize: 12, fontWeight: 600, color: 'var(--ln-fg)' }}>
          {node.fullName}
          <span style={{ fontWeight: 400, color: 'var(--ln-fg-muted)', marginLeft: 8 }}>
            {node.type.toUpperCase()}
          </span>
        </div>
        <Tooltip content="Search in the SQL (⌘/Ctrl+F)" asChild>
          <button type="button" onClick={openFind} aria-label="Search in the SQL"
            className="opacity-60 hover:opacity-100 cursor-pointer shrink-0 ml-auto"
            style={{ color: 'var(--ln-fg)', background: 'none', border: 'none', padding: 0 }}>
            <FindIcon />
          </button>
        </Tooltip>
      </DetailHeader>

      <div style={{ flex: 1, minHeight: 0 }}>
        <Editor
          beforeMount={defineSqlThemes}
          language="sql"
          value={sql}
          theme={`ln-sql-${monacoTheme}`}
          options={{
            readOnly: true,
            // A text area has the focus, so the graph's single-key shortcuts leave its keys alone.
            editContext: false,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'off',
            automaticLayout: true,
            fontSize: 13,
            lineNumbers: 'on',
            renderLineHighlight: 'all',
            folding: true,
          }}
          onMount={handleEditorMount}
        />
      </div>
    </div>
  );
}
