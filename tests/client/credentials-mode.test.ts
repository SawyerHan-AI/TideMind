// 旧文件曾以 0644 创建。替换时必须从创建临时文件起就是 0600，且不先删除旧文件。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@server/llm/client.js', () => ({ clearClientCache: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

import { writeVertexCredentials } from '../../client/electron/ipc/credentials.js';

describe('writeVertexCredentials — 强制 0o600 mode', () => {
  let tmpDir: string;
  let destPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-cred-test-'));
    destPath = path.join(tmpDir, 'vertex-credentials.json');
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // Skip on Windows:NTFS 没有 POSIX mode,statSync().mode & 0o777 总返回 0o666 (rw-rw-rw-)
  // 或全 0,与 POSIX 含义不对应。该 bug 影响 Unix-likes,Windows 走 ACL,本测试
  // 不需在 Win 上运行。
  const itPosix = process.platform === 'win32' ? it.skip : it;

  it('写入失败时旧凭证保持完整，且可以重试', () => {
    fs.writeFileSync(destPath, 'old credential');
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('simulated disk full'); });
    try {
      expect(() => writeVertexCredentials(destPath, 'replacement')).toThrow('simulated disk full');
    } finally { spy.mockRestore(); }
    expect(fs.readFileSync(destPath, 'utf8')).toBe('old credential');
    expect(fs.readdirSync(tmpDir)).toEqual([path.basename(destPath)]);
    writeVertexCredentials(destPath, 'replacement');
    expect(fs.readFileSync(destPath, 'utf8')).toBe('replacement');
  });

  itPosix('目标文件不存在 → mode = 0o600', () => {
    expect(fs.existsSync(destPath)).toBe(false);
    writeVertexCredentials(destPath, JSON.stringify({ type: 'service_account', project_id: 'p1' }));
    const stat = fs.statSync(destPath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  itPosix('已存在 0o644 文件 → 覆盖后 mode = 0o600(关键防回归)', () => {
    // 预存一份 0o644 的"老文件"(模拟历史版本写入或外部拷贝)
    fs.writeFileSync(destPath, 'old contents', { mode: 0o644 });
    // 显式 chmod 兜一下:某些 FS 上 writeFileSync 的 mode 受 umask 影响
    fs.chmodSync(destPath, 0o644);
    expect(fs.statSync(destPath).mode & 0o777).toBe(0o644);

    // 跑写入流程
    writeVertexCredentials(destPath, JSON.stringify({ type: 'service_account', project_id: 'p2' }));

    // 新文件不能继承旧文件的 0644 权限。
    const stat = fs.statSync(destPath);
    expect(stat.mode & 0o777, 'after writeVertexCredentials, mode must be 0o600').toBe(0o600);

    // 内容也应更新。
    const content = fs.readFileSync(destPath, 'utf-8');
    expect(JSON.parse(content).project_id).toBe('p2');
  });

  itPosix('已存在 0o600 文件 → 覆盖后保持 0o600(回归)', () => {
    fs.writeFileSync(destPath, 'old', { mode: 0o600 });
    fs.chmodSync(destPath, 0o600);

    writeVertexCredentials(destPath, JSON.stringify({ type: 'service_account', project_id: 'p3' }));

    expect(fs.statSync(destPath).mode & 0o777).toBe(0o600);
  });

  itPosix('替换前旧文件仍在，临时文件已经是 0o600', () => {
    fs.writeFileSync(destPath, 'old', { mode: 0o644 });
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    });
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce((tmp, target) => {
      expect(target).toBe(destPath);
      expect(fs.readFileSync(target, 'utf8')).toBe('old');
      expect(fs.statSync(tmp).mode & 0o777).toBe(0o600);
      rename(tmp, target);
    });
    try {
      writeVertexCredentials(destPath, 'replacement');
      expect(spy).toHaveBeenCalledOnce();
      expect(unlink).not.toHaveBeenCalledWith(destPath);
    } finally {
      unlink.mockRestore();
      spy.mockRestore();
    }
    expect(fs.statSync(destPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(destPath, 'utf8')).toBe('replacement');
  });
});
