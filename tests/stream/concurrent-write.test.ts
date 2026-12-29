/**
 * stream/writer.ts 并发写入测试（Bug #13）
 *
 * 用真实 fs（指向临时目录）验证：
 * 1. 多次连续 append 不会因为锁残留而失败
 * 2. 文件结构没有字节级交错（每个 anchor 后必须紧跟对应 header）
 * 3. fsync 路径走通——文件落盘后能被立刻读到完整内容
 * 4. 写完后 .lock 文件不残留
 *
 * 注：C-1 起 appendToStream 是 async（锁退避走 setTimeout，让事件循环不被冻结）。
 * 真正的跨进程并发由 fs.openSync(path, 'wx') 的 EEXIST 语义保证，已在
 * writer.ts 注释里说明。同时覆盖单进程交错和三个独立 Node 进程。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-stream-concur-'));
let currentDataDir = '';

vi.mock('../../src/config.js', () => ({
  getDataDir: () => currentDataDir,
}));

beforeEach(() => {
  currentDataDir = fs.mkdtempSync(path.join(tmpRoot, 'case-'));
});

afterEach(() => fs.rmSync(currentDataDir, { recursive: true, force: true, maxRetries: 3 }));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }));

describe('appendToStream concurrent safety (Bug #13)', () => {
  it('writes complete UTF-8 headers and bodies after partial writes', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const { readStreamEntry } = await import('../../src/stream/reader.js');
    const write = fs.writeSync;
    const smallWrites = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer | string, offset = 0) => {
      const bytes = Buffer.from(data);
      const start = offset ?? 0;
      return write(fd, bytes, start, Math.min(7, bytes.length - start));
    }) as typeof fs.writeSync);
    const content = '测试跨字节边界的流写入。🎯'.repeat(4);
    try {
      const ref = await appendToStream({ content });
      const file = fs.readFileSync(path.join(currentDataDir, ref.split('#')[0]), 'utf8');
      expect(file).toMatch(/^# \d{4}-\d{2}-\d{2}\n\n/);
      expect(readStreamEntry(ref)?.content).toBe(content);
    } finally { smallWrites.mockRestore(); }
  });

  it('连续 100 次 append 都成功且 anchor ID 唯一', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const refs: string[] = [];
    for (let i = 0; i < 100; i++) {
      refs.push(await appendToStream({ content: `entry-${i}`, tool: 'test' }));
    }
    expect(new Set(refs).size).toBe(100);
  });

  it('写完后 .lock 文件不残留', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const ref = await appendToStream({ content: '内容' });
    const fname = ref.split('#')[0]; // stream/YYYY-MM-DD.md
    const filePath = path.join(currentDataDir, fname);
    expect(fs.existsSync(`${filePath}.lock`)).toBe(false);
  });

  it('文件结构未被交错（每个 anchor 后紧跟对应 header）', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const N = 50;
    const refs: string[] = [];
    for (let i = 0; i < N; i++) {
      refs.push(await appendToStream({ content: `entry-${i}`, tool: 'test' }));
    }
    const fname = refs[0].split('#')[0];
    const filePath = path.join(currentDataDir, fname);
    const content = fs.readFileSync(filePath, 'utf-8');

    // 每条目格式: <a id="s-..."></a>\n\n## HH:MM:SS · test\n\nentry-i\n\n---\n
    const anchorRegex = /<a id="s-[^"]+"><\/a>\n\n## \d{2}:\d{2}:\d{2} · test/g;
    const matches = content.match(anchorRegex) || [];
    expect(matches.length).toBe(N);

    // 所有 entry 内容都在
    for (let i = 0; i < N; i++) {
      expect(content).toContain(`entry-${i}`);
    }
  });

  it('fsync 路径生效——写后立刻 read 能拿到完整内容', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const ref = await appendToStream({ content: 'persistent payload xyz', tool: 't' });
    const fname = ref.split('#')[0];
    const filePath = path.join(currentDataDir, fname);
    const content = fs.readFileSync(filePath, 'utf-8');
    expect(content).toContain('persistent payload xyz');
    expect(content.endsWith('---\n')).toBe(true);
  });

  it('当 .lock 已存在且 stale (>30s) 时能强行抢占', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');
    const { today } = await import('../../src/utils/time.js');
    const dataDir = currentDataDir;
    const streamDir = path.join(dataDir, 'stream');
    fs.mkdirSync(streamDir, { recursive: true });
    // 找出今天的 lock path
    const filePath = path.join(streamDir, `${today()}.md`);
    const lockPath = `${filePath}.lock`;
    // 创建 stale lock：mtime 设为 1 分钟前
    fs.writeFileSync(lockPath, '');
    const past = (Date.now() - 60_000) / 1000;
    fs.utimesSync(lockPath, past, past);

    const ref = await appendToStream({ content: 'after-stale-lock' });
    expect(ref).toMatch(/^stream\//);
    expect(fs.existsSync(lockPath)).toBe(false);
    const content = fs.readFileSync(filePath, 'utf-8');
    expect(content).toContain('after-stale-lock');
  });

  // C-1: 验证 async 化后主线程能在锁等待期间继续跑其他任务（不冻结事件循环）。
  // 之前用 `while (Date.now() < until) {}` 同步自旋会让此 setTimeout 完全饿死。
  it('并发 5 个 appendToStream → 主线程不冻结(setTimeout 在等待期间能跑)', async () => {
    const { appendToStream } = await import('../../src/stream/writer.js');

    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks++; }, 10);

    try {
      // 5 个并发同步触发 → 第一个拿锁,其他 4 个进入 acquireLock 异步退避
      const promises = Array.from({ length: 5 }, (_, i) =>
        appendToStream({ content: `concurrent-${i}`, tool: 't' }),
      );
      const refs = await Promise.all(promises);
      expect(refs.length).toBe(5);
      expect(new Set(refs).size).toBe(5);
      // 等待期 + 写入期里, setInterval 应当有机会跑至少几次
      // (5 次 append, 退避 10/20/40/80ms, 大概累计 150ms+)
      expect(timerTicks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  });
});

describe('concurrent appenders', () => {
  it('keeps entries from three independent Node processes intact', async () => {
    const dataDir = path.join(currentDataDir, '.tidemind');
    const child = `
      import { getDataDir } from '${new URL('../../src/config.ts', import.meta.url).href}';
      import { appendToStream } from '${new URL('../../src/stream/writer.ts', import.meta.url).href}';
      import { readStreamEntry } from '${new URL('../../src/stream/reader.ts', import.meta.url).href}';
      if (getDataDir() !== process.argv[1]) throw new Error('unexpected test data path');
      const entries = [];
      for (let i = 0; i < 5; i++) {
        const content = process.argv[2] + '-' + i + ' ' + '合成记录'.repeat(1024);
        const ref = await appendToStream({ content });
        if (readStreamEntry(ref)?.content !== content) throw new Error('incomplete append');
        entries.push(ref);
      }
      process.stdout.write(JSON.stringify(entries));
    `;
    const run = promisify(execFile);
    const tags = ['first', 'second', 'third'];
    const results = await Promise.all(tags.map(tag => run(process.execPath, [
      '--import', 'tsx', '--input-type=module', '--eval', child, dataDir, tag,
    ], {
      env: { HOME: currentDataDir, CFFIXED_USER_HOME: currentDataDir, TMPDIR: currentDataDir, PATH: process.env.PATH },
      timeout: 12_000,
    })));
    const refs = results.flatMap(result => JSON.parse(result.stdout) as string[]);
    expect(new Set(refs).size).toBe(15);
    for (const name of new Set(refs.map(ref => ref.split('#')[0]))) {
      const file = path.join(dataDir, name);
      expect(fs.existsSync(file + '.lock')).toBe(false);
      const content = fs.readFileSync(file, 'utf8');
      expect(content.match(/^# \d{4}-\d{2}-\d{2}$/gm)).toHaveLength(1);
      for (const [i, ref] of refs.entries()) {
        if (ref.split('#')[0] !== name) continue;
        expect(content).toContain(`<a id="${ref.split('#')[1]}"></a>`);
        expect(content).toContain(`${tags[Math.floor(i / 5)]}-${i % 5} ${'合成记录'.repeat(1024)}\n\n---`);
      }
    }
  }, 15_000);

  it('keeps simultaneous in-process calls serialized', async () => {
    const dataDir = currentDataDir;
    const { today } = await import('../../src/utils/time.js');
    const { appendToStream } = await import('../../src/stream/writer.js');
    const N = 5;
    const tags = ['p1', 'p2', 'p3'];
    const startedAt = Date.now();
    const allRefs = await Promise.all(
      tags.flatMap(tag =>
        Array.from({ length: N }, (_, i) =>
          appendToStream({ content: `${tag}-${i}`, tool: 'race' }),
        ),
      ),
    );
    const elapsed = Date.now() - startedAt;

    expect(allRefs.length).toBe(N * tags.length);
    expect(new Set(allRefs).size).toBe(N * tags.length);
    expect(elapsed).toBeLessThan(5_000);

    const filePath = path.join(dataDir, 'stream', `${today()}.md`);
    expect(fs.existsSync(`${filePath}.lock`)).toBe(false);
    const content = fs.readFileSync(filePath, 'utf-8');
    for (const tag of tags) {
      for (let i = 0; i < N; i++) {
        expect(content).toContain(`${tag}-${i}`);
      }
    }
  });
});
