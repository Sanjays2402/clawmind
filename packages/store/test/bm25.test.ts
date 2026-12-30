import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { BM25Index, tokenize } from '../src/bm25-index.js';
import type { Chunk } from '@clawmind/types';

const mk = (id: string, text: string, ns = 'memory' as const): Chunk => ({
  id, documentId: id, path: `/${id}.md`, namespace: ns,
  text, startLine: 1, endLine: 1, tokens: text.split(' ').length, ord: 0,
});

describe('tokenize', () => {
  it('lowercases and drops stopwords', () => {
    expect(tokenize('The quick BROWN fox')).toEqual(['quick', 'brown', 'fox']);
  });
});

describe('BM25Index', () => {
  it('ranks relevant docs first', () => {
    const idx = new BM25Index();
    idx.add([
      mk('a', 'snip is a screenshot tool i built'),
      mk('b', 'today the weather was nice'),
      mk('c', 'committed snip launch v2 with new ocr'),
    ]);
    const res = idx.search('snip launch', 5);
    expect(res[0]?.id).toBe('c');
  });
  it('finds constructor alone and alongside other terms', () => {
    const idx = new BM25Index();
    idx.add([mk('a', 'constructor constructor'), mk('b', 'dependency injection')]);
    expect(idx.search('constructor', 5).map((r) => r.id)).toEqual(['a']);
    expect(idx.search('constructor injection', 5).map((r) => r.id).sort()).toEqual(['a', 'b']);
  });

  it('preserves constructor scores on reload and repairs older word counts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clawmind-bm25-'));
    try {
      const file = join(dir, 'index.json');
      const idx = new BM25Index();
      idx.add([mk('a', 'constructor constructor'), mk('b', 'dependency injection')]);
      const expected = idx.search('constructor injection', 5);
      expect(expected).toHaveLength(2);
      await idx.save(file);
      const loaded = await BM25Index.load(file);
      expect(loaded.search('constructor injection', 5)).toEqual(expected);
      expect(loaded.search('constructor', 5).map((r) => r.id)).toEqual(['a']);

      const legacy = JSON.parse(await readFile(file, 'utf8'));
      legacy.docs[0].tf.constructor = 'function Object() { [native code] }11';
      await writeFile(file, JSON.stringify(legacy));
      const repaired = await BM25Index.load(file);
      expect(repaired.search('constructor injection', 5)).toEqual(expected);
      expect(repaired.documentFrequency('constructor')).toBe(1);
      await repaired.save(file);
      const saved = JSON.parse(await readFile(file, 'utf8'));
      expect(saved.docs[0].tf.constructor).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('filters by namespace', () => {
    const idx = new BM25Index();
    idx.add([mk('a', 'lance vectors', 'memory'), mk('b', 'lance vectors', 'projects')]);
    const res = idx.search('lance', 5, ['projects']);
    expect(res).toHaveLength(1);
    expect(res[0]?.namespace).toBe('projects');
  });
});
