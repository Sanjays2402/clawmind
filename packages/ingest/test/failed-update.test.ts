import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BM25Index, IngestManifest, LanceStore } from '@clawmind/store';
import type { EmbedProvider } from '@clawmind/types';
import { ingestPaths } from '../src/pipeline.js';

let dir: string;
let store: LanceStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clawmind-update-'));
  store = new LanceStore({ dir: join(dir, 'index'), dim: 3 });
  await store.init();
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

async function indexedNote() {
  const note = join(dir, 'note.md');
  const embed: EmbedProvider = {
    id: 'fake', dim: () => 3, health: async () => true,
    embed: async ({ texts }) => ({ vectors: texts.map(() => [0, 1, 0]), model: 'fake', dim: 3 }),
  };
  const opts = {
    store, embed, embedModel: 'fake', bm25: new BM25Index(),
    bm25File: join(dir, 'bm25.json'), manifest: new IngestManifest(join(dir, 'manifest.json')),
  };
  await writeFile(note, 'Scheduled garden watering.');
  await ingestPaths([note], opts);
  const entry = opts.manifest.get(note)!;
  expect(entry.chunkCount).toBe(1);
  return { note, opts, entry };
}

it('keeps the indexed version on an embedding failure and retries the change', async () => {
  const { note, opts, entry } = await indexedNote();
  await writeFile(note, 'Updated orchard schedule.');
  const offline = { ...opts.embed, embed: async () => { throw new Error('offline'); } };
  expect(await ingestPaths([note], { ...opts, embed: offline })).toMatchObject({ skipped: 1 });
  const saved = await BM25Index.load(opts.bm25File);
  expect(saved.search('garden', 5)).toHaveLength(1);
  expect((await store.chunksForPath(note))[0]?.text).toContain('garden');
  expect(opts.manifest.get(note)).toEqual(entry);

  expect(await ingestPaths([note], opts)).toMatchObject({ processed: 1 });
  expect(opts.bm25.search('garden', 5)).toHaveLength(0);
  expect(opts.bm25.search('orchard', 5)).toHaveLength(1);
  expect((await store.chunksForPath(note))[0]?.text).toContain('orchard');
  expect(await store.count()).toBe(1);
  expect(opts.manifest.get(note)?.hash).not.toBe(entry.hash);
});

it('keeps the old note when the provider returns an incomplete batch', async () => {
  const { note, opts, entry } = await indexedNote();
  await writeFile(note, 'First section.\n# Orchard\nSecond section.');
  const partial = { ...opts.embed, embed: async () => ({ vectors: [[0, 1, 0]], model: 'fake', dim: 3 }) };
  await ingestPaths([note], { ...opts, embed: partial });

  expect(opts.bm25.search('garden', 5)).toHaveLength(1);
  expect((await store.chunksForPath(note))[0]?.text).toContain('garden');
  expect(opts.manifest.get(note)).toEqual(entry);
});

it('removes a now-empty note from the vector store, keyword index and manifest', async () => {
  const { note, opts } = await indexedNote();
  await writeFile(note, '');
  await ingestPaths([note], opts);

  expect(await store.count()).toBe(0);
  expect((await BM25Index.load(opts.bm25File)).size()).toBe(0);
  const manifest = new IngestManifest(join(dir, 'manifest.json'));
  await manifest.load();
  expect(manifest.get(note)).toBeUndefined();
});
