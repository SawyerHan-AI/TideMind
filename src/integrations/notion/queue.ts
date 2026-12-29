// ============================================================
// Notion 页面处理队列
// ============================================================

import type Database from 'better-sqlite3';
import { SqliteRepository } from '../../db/sqlite-repository.js';
import { createLogger } from '../../utils/logger.js';
import { digest } from '../../tools/digest.js';
import { discardSourceSegments, replaceSourceSegments } from '../shared/version.js';
import { createTagNodeScope, promotePropertyValues, getOrCreateTagNode, type TagNodeScope } from '../shared/property-promote.js';
import { createLink } from '../../db/links.js';
import { getPageProperties, getParentTitle } from './api-client.js';
import { preprocessNotionPage } from './preprocessor.js';
import { segmentContent } from './segmenter.js';
import {
  getPageState,
  updatePageState,
  addPendingRelation,
  getPendingRelationsForTarget,
  removePendingRelation,
  removePendingRelationsForSource,
  recordPageFailure,
  clearPageFailure,
} from './sync-state.js';
import { NOTION_SYSTEM_PROPERTIES } from './types.js';
import type { ImportProgress, NotionPageSummary } from './types.js';

const log = createLogger('notion:queue');

// ── 进度追踪 ──────────────────────────────────────────────────

const progressMap = new Map<string, ImportProgress>();

function getProgress(sourceId: string): ImportProgress {
  if (!progressMap.has(sourceId)) {
    progressMap.set(sourceId, {
      phase: 'idle',
      totalFiles: 0,
      processedFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      currentFile: null,
      startedAt: null,
    });
  }
  return progressMap.get(sourceId)!;
}

export function getImportProgress(sourceId: string): ImportProgress {
  return { ...getProgress(sourceId) };  // 返回浅拷贝，不暴露内部可变状态
}

export function resetProgress(sourceId?: string): void {
  if (sourceId === undefined) progressMap.clear();
  else progressMap.delete(sourceId);
}

/**
 * 测试用:暴露 progressMap 状态供 F15 回归断言。
 * 业务路径不要调,直接走 getImportProgress / resetProgress。
 */
export const __testing = {
  hasProgress: (sourceId: string): boolean => progressMap.has(sourceId),
  /** 直接写入 progress 用于模拟"add source → start sync"中间态 */
  seedProgress: (sourceId: string): void => {
    progressMap.set(sourceId, {
      phase: 'processing',
      totalFiles: 5,
      processedFiles: 2,
      skippedFiles: 0,
      failedFiles: 0,
      currentFile: 'page-X',
      startedAt: new Date().toISOString(),
    });
  },
};

// ── 主处理函数 ────────────────────────────────────────────────

/**
 * 处理一批 Notion 页面
 *
 * @param onPageDone 每处理完一个页面（成功或失败）调用一次，用于外部驱动的进度追踪
 *                   只报告本页成功提交的新节点，失败或未变更时为空数组。
 */
export async function processNotionPages(
  db: Database.Database,
  token: string,
  pages: NotionPageSummary[],
  sourceId: string,
  onPageDone?: (createdIds: string[]) => void,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const progress = getProgress(sourceId);
  Object.assign(progress, {
    phase: 'processing' as const,
    totalFiles: pages.length,
    processedFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    startedAt: new Date().toISOString(),
  });

  for (const pageSummary of pages) {
    if (shouldStop?.()) {
      progress.phase = 'idle';
      progress.currentFile = null;
      return;
    }
    progress.currentFile = pageSummary.title;

    let createdIds: string[] | undefined;
    try {
      createdIds = await processOnePage(db, token, pageSummary, sourceId, shouldStop, signal);
      if (shouldStop?.()) break;
      progress.processedFiles++;
      // B-2: 成功一次就清掉重试记录(可能本来就没有,DELETE 无 row 不会报错)。
      try {
        clearPageFailure(db, pageSummary.id, sourceId);
      } catch (clearErr) {
        // 表不存在(老 DB 未迁移)或 DB 异常 — 主流程不应被影响
        log.warn(`clearPageFailure 失败 (${pageSummary.id}): ${(clearErr as Error).message}`);
      }
    } catch (e) {
      if (shouldStop?.()) break;
      const errMsg = (e as Error).message;
      log.error(`处理页面失败 (${pageSummary.id}): ${errMsg}`);
      progress.failedFiles++;
      // B-2: 失败入 pending_retry,attempts+1。若达到 MAX → dead_letter,
      // 不再被 getPagesPendingRetry 合入下次 sync。
      try {
        recordPageFailure(db, pageSummary.id, sourceId, errMsg);
      } catch (recordErr) {
        // 丢失重试记录后不能再让上层推进水位。
        progress.phase = 'idle';
        progress.currentFile = null;
        throw recordErr;
      }
    }

    if (onPageDone) {
      try {
        onPageDone(createdIds ?? []);
      } catch {
        // 忽略回调异常，不影响主流程
      }
    }
  }

  progress.phase = shouldStop?.() ? 'idle' : 'done';
  progress.currentFile = null;
}

// ── 单页面处理 ────────────────────────────────────────────────

async function processOnePage(
  db: Database.Database,
  token: string,
  pageSummary: NotionPageSummary,
  sourceId: string,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const pageId = pageSummary.id;
  const pageType = pageSummary.parentType === 'database_id' ? 'database_page' : 'page';
  const fullPage = await getPageProperties(token, pageId, { signal });
  if (shouldStop?.() || fullPage.archived || fullPage.in_trash) return;
  // 搜索与单页结果可能暂时不一致。不能用旧正文认领较新的搜索版本。
  if (Date.parse(fullPage.last_edited_time) < Date.parse(pageSummary.lastEditedTime)) {
    throw new Error('Notion page snapshot is older than the search result');
  }
  const { page, contentHash, readError } = await preprocessNotionPage(token, fullPage, { signal });
  if (shouldStop?.()) return;
  if (readError) throw readError;
  if (!page) return;
  const prevState = getPageState(db, pageId, sourceId);
  if (!prevState && !page.cleanContent.trim() && !Object.keys(page.metadata.properties).length) return;
  if (prevState?.content_hash === contentHash) {
    // 远端编辑时间已变、内容未变。记住该版本，重启后无需再次抓取正文。
    if (prevState.last_edited_time !== pageSummary.lastEditedTime) {
      updatePageState(db, pageId, contentHash, pageSummary.lastEditedTime, pageType, prevState.node_ids, sourceId);
    }
    return;
  }

  const segments = segmentContent(page.cleanContent, page.title);
  // 仅有标题也必须走版本替换和状态提交，不能绕过旧正文的清理。
  const parts = segments.length ? segments : [{ content: page.title, context: page.title }];
  const repo = new SqliteRepository(db);
  const ids: string[] = [];
  const scope = createTagNodeScope(db, shouldStop);
  let committed = false;
  try {
    for (const part of parts) {
      if (scope.isStopped()) return;
      const result = await digest(repo, {
        content: part.content,
        title: page.title,
        source: { tool: 'notion', files: [pageId] },
        context: part.context === page.title ? page.title : `${page.title} > ${part.context}`,
        tags: ids.length === 0 && page.metadata.tags.length ? page.metadata.tags : undefined,
        async: false,
        skipDedupMerge: true,
      });
      if (result.status !== 'processed' || !result.created_nodes?.length) {
        throw new Error('Notion segment was not saved');
      }
      ids.push(...result.created_nodes.map(node => node.id));
    }
    if (scope.isStopped()) return;
    const propertyLinks: Array<() => void> = [];
    await promotePropertyValues(db, page.metadata.properties, ids, 'notion', NOTION_SYSTEM_PROPERTIES,
      undefined, scope, create => propertyLinks.push(create));
    if (scope.isStopped()) return;
    await processParentTag(db, token, pageSummary, ids, scope, signal);
    if (scope.isStopped()) return;

    // 网络和模型调用均已结束，版本、页间引用及同步进度共同提交。
    db.transaction(() => {
      for (let i = 1; i < ids.length; i++) {
        createLink(db, {
          from_id: ids[i], to_id: ids[i - 1],
          relation: [{ type: 'part_of', confidence: 0.95 }],
          strength: 0.9, note: 'Notion page segment chain', auto: true, status: 'confirmed',
        });
      }
      replaceSourceSegments(db, prevState?.node_ids ?? [], ids);
      for (const create of propertyLinks) create();
      removePendingRelationsForSource(db, pageId, sourceId);
      processRelations(db, pageId, page.metadata.pageRefs, ids[0], sourceId);
      fulfillPendingRelations(db, pageId, ids[0], sourceId);
      updatePageState(db, pageId, contentHash, pageSummary.lastEditedTime, pageType, ids, sourceId);
    }).immediate();
    committed = true;
    log.info(`已处理: ${page.title} → ${ids.length} 个节点`);
    return ids;
  } finally {
    try {
      if (!committed) discardSourceSegments(db, ids);
    } finally { scope.finish(); }
  }
}

function processRelations(
  db: Database.Database,
  sourcePageId: string,
  pageRefs: string[],
  sourceNodeId: string,
  sourceId: string,
): void {
  for (const targetPageId of pageRefs) {
    const targetState = getPageState(db, targetPageId, sourceId);

    if (targetState && targetState.node_ids.length > 0) {
      // 目标已同步 → 创建 pending link（Phase 6 LLM 评估时重判关系类型）
      createLink(db, {
        from_id: sourceNodeId,
        to_id: targetState.node_ids[0],
        relation: [{ type: 'supports', confidence: 0.7 }],
        strength: 0.5,
        note: `Notion relation/mention`,
        auto: true,
        status: 'pending',
      });
    } else {
      // 目标未同步 → 记录 pending relation
      addPendingRelation(db, {
        source_page_id: sourcePageId,
        target_page_id: targetPageId,
        source_node_id: sourceNodeId,
        property_name: 'relation',
        source_id: sourceId,
      });
    }
  }
}

// ── Parent tag 处理 ──────────────────────────────────────────

async function processParentTag(
  db: Database.Database,
  token: string,
  pageSummary: NotionPageSummary,
  nodeIds: string[],
  scope: TagNodeScope,
  signal?: AbortSignal,
): Promise<void> {
  if (!pageSummary.parentId || pageSummary.parentType === 'workspace') return;

  const parentTitle = await getParentTitle(token, pageSummary.parentType, pageSummary.parentId, { signal });
  if (!parentTitle || scope.isStopped()) return;

  const tagNodeId = await getOrCreateTagNode(db, parentTitle, 'notion', undefined, scope);
  if (scope.isStopped()) return;

  createLink(db, {
    from_id: nodeIds[0],
    to_id: tagNodeId,
    relation: [{ type: 'tagged', confidence: 0.7 }],
    strength: 0.7,
    note: `Notion parent: ${pageSummary.parentType}`,
    auto: true,
    status: 'confirmed',
  });
}

// ── Pending relation 回填 ────────────────────────────────────

function fulfillPendingRelations(
  db: Database.Database,
  targetPageId: string,
  targetNodeId: string,
  sourceId: string,
): void {
  const pending = getPendingRelationsForTarget(db, targetPageId, sourceId);

  for (const rel of pending) {
    createLink(db, {
      from_id: rel.source_node_id,
      to_id: targetNodeId,
      relation: [{ type: 'supports', confidence: 0.7 }],
      strength: 0.5,
      note: `Notion relation: ${rel.property_name}`,
      auto: true,
      status: 'pending',
    });
    removePendingRelation(db, rel.source_page_id, targetPageId, sourceId);
  }
}
