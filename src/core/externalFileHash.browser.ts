import { hash } from 'fast-sha256';

/** The model builder's one-shot digest contract. Preserve every UTF-16 code unit. */
export function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new Error('Unsupported file ID hash.');
  return {
    update(text: string, encoding: string) {
      if (encoding !== 'utf16le') throw new Error('Unsupported file ID encoding.');
      const bytes = new Uint8Array(text.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), true);
      return {
        digest(format: string) {
          if (format !== 'hex') throw new Error('Unsupported file ID digest format.');
          return Array.from(hash(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
        },
      };
    },
  };
}
