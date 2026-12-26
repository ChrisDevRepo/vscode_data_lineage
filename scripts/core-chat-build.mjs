import { fileURLToPath } from 'node:url';

const fromRoot = path => fileURLToPath(new URL('../' + path, import.meta.url));

/** Keep the browser runtime on the same patched SDK and inert tracing implementation as the extension. */
export function coreChatBuild() {
  return {
    name: 'core-chat-runtime',
    enforce: 'pre',
    resolveId(id) {
      if (/^langsmith(?:\/|$)/.test(id)) return fromRoot('stubs/langsmith/index.js');

    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter(entry => entry.type === 'chunk');
      const modules = chunks.flatMap(chunk => Object.keys(chunk.modules));
      if (!modules.some(id => /[/\\]@langchain[/\\]openai[/\\]dist[/\\]chat_models[/\\]responses\.js$/.test(id))
          || !modules.some(id => id.includes(fromRoot('stubs/langsmith/index.js')))) {
        this.error('The packed chat runtime must bundle the Responses SDK and the local tracing stub.');
      }
      for (const chunk of chunks) {
        if (Object.keys(chunk.modules).some(id => /[/\\]node_modules[/\\]langsmith[/\\]/.test(id))
            || /langsmith-js|LangSmithFormBoundary/.test(chunk.code)) {
          this.error(`Unexpected LangSmith client in ${chunk.fileName}`);
        }
      }
    },
  };
}
