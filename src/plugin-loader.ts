/**
 * Pro 模块动态加载器
 *
 * 尝试加载 pro/ 目录下的闭源商业模块。
 * 模块不存在时静默跳过——这就是开源版的正常运行路径。
 */

import type Database from 'better-sqlite3';
import { createLogger } from './utils/logger.js';

const log = createLogger('plugin');

export interface PluginContext {
  db: Database.Database;
}

interface ProModule {
  register(ctx: PluginContext): void | Promise<void>;
}

const PRO_MODULES = [
  { name: 'cloud-sync', path: '../pro/cloud-sync/index.js' },
  { name: 'account', path: '../pro/account/index.js' },
  { name: 'billing', path: '../pro/billing/index.js' },
];

export async function loadProModules(ctx: PluginContext): Promise<void> {
  let loaded = 0;

  for (const mod of PRO_MODULES) {
    try {
      const m = (await import(mod.path)) as ProModule;
      await m.register(ctx);
      loaded++;
      log.info(`Pro 模块已加载: ${mod.name}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') {
        // Node 的 ESM 错误也会在 imported from 后列出导入方，CJS 则附加
        // Require stack。只匹配缺失目标，否则会吞掉由插件入口直接导入的依赖错误。
        const { message, url } = err as Error & { url?: string };
        const missing = url || String(message ?? '').split(/ imported from |\r?\n/u, 1)[0];
        const isSelfMissing = missing.replaceAll('\\', '/').replace(/['"]$/u, '')
          .endsWith(`/pro/${mod.name}/index.js`);
        if (isSelfMissing) {
          log.debug(`Pro 模块未安装,跳过: ${mod.name}`);
        } else {
          // 传递性依赖缺失 — 真 bug,不能吞
          log.error(`Pro 模块 ${mod.name} 加载失败:其依赖解析失败(不是模块本身缺失)`, err);
          throw err;
        }
      } else {
        log.error(`Pro 模块加载出错: ${mod.name}`, err);
      }
    }
  }

  if (loaded > 0) {
    log.info(`共加载 ${loaded} 个 Pro 模块`);
  }
}
