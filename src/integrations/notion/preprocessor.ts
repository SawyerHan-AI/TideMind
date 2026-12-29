// ============================================================
// Notion 预处理器
//
// 组合 api-client + block-renderer + property-extractor，
// 将 Notion 页面转换为 PreprocessedPage。
// ============================================================

import type { PageObjectResponse, BlockObjectResponse } from '@notionhq/client/build/src/api-endpoints.js';
import { createLogger } from '../../utils/logger.js';
import { getPageBlocks, getFullRelationProperty } from './api-client.js';
import { renderBlocks } from './block-renderer.js';
import { extractMetadata, renderPropertiesHeader, extractTitle } from './property-extractor.js';
import type { PreprocessedPage } from './types.js';
import { createHash } from 'crypto';

const log = createLogger('notion:preprocess');

/** 预处理结果，包含 content hash（避免双重 block 获取） */
export interface PreprocessResult {
  page: PreprocessedPage | null;
  readError?: Error;
  contentHash: string;
}

/**
 * 将 Notion 页面预处理为 PreprocessedPage + contentHash。
 *
 * blocks 只获取一次，同时用于渲染和 hash 计算。
 */
export async function preprocessNotionPage(
  token: string,
  page: PageObjectResponse,
  options?: { signal?: AbortSignal },
): Promise<PreprocessResult> {
  const title = extractTitle(page);
  // 先补齐 relation，再由同一份属性计算引用和 hash，避免尾部变化无法触发更新。
  let properties: PageObjectResponse['properties'];
  let blocks: BlockObjectResponse[];
  try {
    properties = await resolveRelationPagination(token, page, options);
    blocks = await getPageBlocks(token, page.id, options);
  } catch (e) {
    if (options?.signal?.aborted) throw e;
    log.error(`获取页面内容失败 (${page.id}): ${(e as Error).message}`);
    // 任一分页失败都不能提交截断快照，让队列重试本页。
    const propsHash = createHash('sha256')
      .update(JSON.stringify(page.properties) + '__BLOCKS_FAILED__')
      .digest('hex').slice(0, 16);
    return { page: null, contentHash: propsHash, readError: e instanceof Error ? e : new Error(String(e)) };
  }

  // 4. 计算 content hash（properties + icon + blocks，共享同一次 block 获取）
  // 修复 F9(2026-05-21): icon (emoji) 必须纳入 hash,否则用户只改 emoji icon
  // 时 hash 不变,sync 误认为页面无变化,UI 上的 icon 永远是旧的。
  const metadata = extractMetadata({ ...page, properties });
  const propsJson = JSON.stringify(properties);
  const blocksJson = JSON.stringify(blocks.map(b => ({ id: b.id, type: b.type, last_edited_time: b.last_edited_time })));
  const iconJson = JSON.stringify(page.icon ?? null);
  const contentHash = createHash('sha256')
    .update(propsJson)
    .update(iconJson)
    .update(blocksJson)
    .digest('hex').slice(0, 16);

  // 5. 渲染 blocks → Markdown
  const renderResult = renderBlocks(blocks);

  // 合并 pageRefs（来自属性 relation + 正文 mention）
  for (const ref of renderResult.pageRefs) {
    if (!metadata.pageRefs.includes(ref)) {
      metadata.pageRefs.push(ref);
    }
  }

  // 6. 组装 cleanContent：属性头部 + 正文
  const propsHeader = renderPropertiesHeader(metadata.properties);
  const cleanContent = propsHeader + renderResult.text;

  // An empty snapshot can represent a user clearing a previously synced page.
  // Only the queue knows whether the page has an existing version to retire.
  return { page: { title, cleanContent, metadata }, contentHash };
}

// ── 内部辅助 ──────────────────────────────────────────────────

/**
 * 处理 relation 属性的 >25 条截断
 */
async function resolveRelationPagination(
  token: string,
  page: PageObjectResponse,
  options?: { signal?: AbortSignal },
): Promise<PageObjectResponse['properties']> {
  const properties = { ...page.properties };
  for (const [key, prop] of Object.entries(properties)) {
    if (prop.type !== 'relation' || !('has_more' in prop && prop.has_more)) continue;
    const ids = await getFullRelationProperty(token, page.id, prop.id, options);
    properties[key] = { ...prop, relation: ids.map(id => ({ id })) };
  }
  return properties;
}
