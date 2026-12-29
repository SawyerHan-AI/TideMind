import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, resetConfigCache } from '../../src/config.js';
import { closeDb, getDb, initVec, isReembedNeeded, isVecLoaded } from '../../src/db/connection.js';

describe('sqlite-vec connection lifetime', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-connection-'));
    fs.mkdirSync(path.join(dir, 'graph'));
    const configFile = path.join(dir, 'config.toml');
    fs.writeFileSync(configFile, '[general]\ndata_dir=' + JSON.stringify(dir) + '\n');
    loadConfig(configFile);
  });
  afterEach(() => {
    closeDb();
    resetConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not report a loaded extension or a pending rebuild from a closed database', async () => {
    const first = getDb();
    first.exec("INSERT INTO nodes(id,type,content,created,updated) VALUES ('n','fact','text',datetime('now'),datetime('now'))");
    expect(await initVec()).toBe('ready');
    expect(isReembedNeeded()).toBe(true);
    closeDb();
    expect(isVecLoaded()).toBe(false);
    expect(isReembedNeeded()).toBe(false);
    expect(await initVec()).toBe('unavailable');
    const reopened = getDb();
    expect(await Promise.all([initVec(), initVec()])).toEqual(['ready', 'ready']);
    expect(reopened.prepare('SELECT vec_version()').pluck().get()).toEqual(expect.any(String));
  });

  it('does not initialize a replacement connection after the original was closed during import', async () => {
    getDb();
    const obsolete = initVec();
    closeDb();
    const next = getDb();
    expect(await obsolete).toBe('unavailable');
    expect(isVecLoaded()).toBe(false);
    expect(next.prepare("SELECT value FROM metadata WHERE key='vector_dimensions'").get()).toBeUndefined();
    expect(await initVec()).toBe('ready');
  });
});
