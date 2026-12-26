import { createHash as nodeHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHash } from '../../../src/core/externalFileHash.browser';

describe('browser external-file identity', () => {
  it.each(['', 'https://storage.example/file.sql', '区域/🧭', 'a\ud800b', 'c\udfff'])(
    'preserves the Node model builder digest for %j', url => {
      expect(createHash('sha256').update(url, 'utf16le').digest('hex'))
        .toBe(nodeHash('sha256').update(url, 'utf16le').digest('hex'));
    },
  );

  it('refuses other operations', () => {
    expect(() => createHash('sha1')).toThrow();
    expect(() => createHash('sha256').update('url', 'utf8')).toThrow();
    expect(() => createHash('sha256').update('url', 'utf16le').digest('base64')).toThrow();
  });
});
