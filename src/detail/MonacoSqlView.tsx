import { useEffect, useRef, useState } from 'react';
import Editor, { loader, type BeforeMount } from '@monaco-editor/react';
import * as monacoEditor from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/sql/register';
import 'monaco-editor/features/folding/register';
import type * as Monaco from 'monaco-editor';
import type { LineageNode } from '../engine/types';
import { getMonacoTheme, sqlThemes } from './monacoTheme';
import { onThemeKindChange } from '../utils/themeKind';

/** Configures the React loader with the core editor and SQL tokenizer only. */
loader.config({ monaco: monacoEditor });

/** Initialize Monaco's theme service only when the SQL editor mounts. */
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
}

/** Renders read-only SQL with theme synchronization and search decorations. */
export function MonacoSqlView({ node, findQuery }: MonacoSqlViewProps) {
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

  /** Callback invoked when the Monaco editor instance has mounted successfully. */
  function handleEditorMount(ed: Monaco.editor.IStandaloneCodeEditor) {
    editorRef.current = ed;
    contentListenerRef.current?.dispose();
    contentListenerRef.current = ed.onDidChangeModelContent(() => {
      applyHighlights(ed, findQueryRef.current);
    });
    applyHighlights(ed, findQueryRef.current);
  }

  const sql = node.bodyScript ?? `-- No SQL body available for ${node.fullName}`;

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--ln-bg)' }}>
      <div
        style={{
          padding: '6px 12px',
          background: 'var(--ln-sidebar-header-bg)',
          borderBottom: '1px solid var(--ln-border)',
          fontSize: 12,
          fontWeight: 600,
          color: 'var(--ln-fg)',
          flexShrink: 0,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {node.fullName}
        <span style={{ fontWeight: 400, color: 'var(--ln-fg-muted)', marginLeft: 8 }}>
          {node.type.toUpperCase()}
        </span>
      </div>

      <div style={{ flex: 1, minHeight: 0 }}>
        <Editor
          beforeMount={defineSqlThemes}
          language="sql"
          value={sql}
          theme={`ln-sql-${monacoTheme}`}
          options={{
            readOnly: true,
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
