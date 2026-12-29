// ============================================================
// Apple Notes 批量处理队列
//
// 模式同 logseq/queue.ts：批量 + 并发 + digest + supersede
// ============================================================

import type Database from 'better-sqlite3';
import { createLogger } from '../../utils/logger.js';
import { SqliteRepository } from '../../db/sqlite-repository.js';
import { digest } from '../../tools/digest.js';
import { discardSourceSegments, replaceSourceSegments } from '../shared/version.js';
import { createTagNodeScope, getOrCreateTagNode } from '../shared/property-promote.js';
import { createLink, linkExists } from '../../db/links.js';
import { coreDataToISO } from './database.js';
import { decodeNoteData, buildCleanTextWithMap, extractHeadingPositions, mapHeadingOffsets } from './protobuf.js';
import { getNoteState, setNoteState, computeContentHash, isNoteChanged } from './sync-state.js';
import { segmentNote } from './segmenter.js';
import type { AppleNote, AppleTag, AttachmentText, ImportProgress, QueueConfig } from './types.js';

const log = createLogger('apple-notes-queue');

// ======== 进度追踪 ========

const DEFAULT_PROGRESS: ImportProgress = {
  phase: 'idle',
  totalNotes: 0,
  processedNotes: 0,
  skippedNotes: 0,
  failedNotes: 0,
  currentNote: null,
  startedAt: null,
};

const progressMap = new Map<string, ImportProgress>();

function getProgress(sourceId?: string): ImportProgress {
  const key = sourceId ?? '';
  if (!progressMap.has(key)) {
    progressMap.set(key, { ...DEFAULT_PROGRESS });
  }
  return progressMap.get(key)!;
}

export function getImportProgress(sourceId?: string): ImportProgress {
  return { ...getProgress(sourceId) };
}

export function resetProgress(sourceId?: string): void {
  const key = sourceId ?? '';
  progressMap.set(key, { ...DEFAULT_PROGRESS });
}

// ======== 批量处理 ========

const DEFAULT_CONFIG: QueueConfig = {
  concurrency: 3,
  batchSize: 10,
  delayBetweenBatches: 1000,
};

/** processNoteQueue 返回的汇总结果 */
export interface QueueResult {
  nodeIdsCreated: string[];  // 本次入库新建的节点 ID（不含 supersede 前的旧节点）
  linksCreated: number;      // 本次入库创建的链接数（含 part_of、文件夹 tag chain 等）
  notesProcessed: number;
  notesSkipped: number;
  notesFailed: number;
}

interface ProcessContext {
  db: Database.Database;
  folderPathMap: Map<number, string>;
  tagsByNote: Map<number, AppleTag[]>;
  attachTextsByNote: Map<number, AttachmentText[]>;
  sourceId: string;
  /** 收集本次处理产生的节点 ID 和链接计数 */
  result: QueueResult;
  shouldStop?: () => boolean;
}

/**
 * 批量处理笔记队列
 *
 * @param shouldStop 可选的中断谓词，在每个 batch / 并发组之间检查，
 *                   返回 true 则立即跳出循环。用于支持 stopAppleNotesSource 的及时中断。
 */
export async function processNoteQueue(
  db: Database.Database,
  notes: AppleNote[],
  folderPathMap: Map<number, string>,
  tagsByNote: Map<number, AppleTag[]>,
  attachTextsByNote: Map<number, AttachmentText[]>,
  sourceId: string,
  config?: Partial<QueueConfig> & { onProgress?: (delta: number) => void },
  shouldStop?: () => boolean,
): Promise<QueueResult> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const progress = getProgress(sourceId);
  progress.phase = 'processing';
  progress.totalNotes = notes.length;
  progress.processedNotes = 0;
  progress.skippedNotes = 0;
  progress.failedNotes = 0;
  progress.startedAt = new Date().toISOString();

  const result: QueueResult = {
    nodeIdsCreated: [],
    linksCreated: 0,
    notesProcessed: 0,
    notesSkipped: 0,
    notesFailed: 0,
  };

  const ctx: ProcessContext = { db, folderPathMap, tagsByNote, attachTextsByNote, sourceId, result, shouldStop };

  let completed = false;
  try {
    for (let i = 0; i < notes.length; i += cfg.batchSize) {
      const batch = notes.slice(i, i + cfg.batchSize);
      const skippedBefore = progress.skippedNotes;
      for (let j = 0; j < batch.length; j += cfg.concurrency) {
        if (shouldStop?.()) return result;
        const group = batch.slice(j, j + cfg.concurrency);
        // 补偿本身也可能失败。必须等同组所有写入都结束，才能让 stop 排空或重启。
        const settled = await Promise.allSettled(group.map(note => processOneNote(ctx, note)));
        const failure = settled.find(r => r.status === 'rejected');
        if (failure) throw failure.reason;
        if (shouldStop?.()) return result;
        cfg.onProgress?.(group.length);
      }

      if (i + cfg.batchSize < notes.length) {
        // 原样重启时整批跳过，不占用 digest 资源，只需让出事件循环。
        if (progress.skippedNotes - skippedBefore === batch.length) {
          await new Promise<void>(resolve => setImmediate(resolve));
        } else {
          await new Promise(resolve => setTimeout(resolve, cfg.delayBetweenBatches));
        }
      }
    }
    completed = !shouldStop?.();
    return result;
  } finally {
    progress.phase = completed ? 'done' : 'idle';
    progress.currentNote = null;
    result.notesProcessed = progress.processedNotes;
    result.notesSkipped = progress.skippedNotes;
    result.notesFailed = progress.failedNotes;
  }
}

/**
 * 处理单条笔记
 */
async function processOneNote(
  ctx: ProcessContext,
  note: AppleNote,
): Promise<void> {
  const { db, folderPathMap, tagsByNote, attachTextsByNote, sourceId, result } = ctx;
  const repo = new SqliteRepository(db);
  const progress = getProgress(sourceId);
  progress.currentNote = note.title ?? note.uuid;
  const newNodeIds: string[] = [];
  const scope = createTagNodeScope(db, ctx.shouldStop);
  let committed = false;

  try {
    // 1. 解码 protobuf
    if (!note.zdata) {
      progress.skippedNotes++;
      return;
    }

    const decoded = decodeNoteData(note.zdata);
    if (!decoded) throw new Error('Apple Notes body could not be decoded');

    // 2. 构建纯文本（同时拿到原始 noteText → cleanText 的偏移映射）
    const attachTexts = attachTextsByNote.get(note.zpk) ?? [];
    const { cleanText, offsetMap } = buildCleanTextWithMap(decoded, attachTexts);

    // 3. 变更检测（复用 sync-state.ts 的 isNoteChanged，避免重复实现）
    const contentHash = computeContentHash(cleanText);
    const syncState = getNoteState(db, note.uuid, sourceId);

    if ((!syncState && cleanText.trim().length < 10)
      || !isNoteChanged(note.modificationDate, contentHash, syncState)) {
      progress.skippedNotes++;
      return;
    }

    // 4. 分段
    //    标题 offset 是相对原始 noteText 的，必须经 offsetMap 转换到 cleanText
    //    坐标系后再传给 segmentNote，否则清单/附件较多的长笔记会切错位置。
    const rawHeadingPositions = extractHeadingPositions(decoded);
    const headingPositions = mapHeadingOffsets(rawHeadingPositions, offsetMap);
    const title = note.title?.trim() || '无标题笔记';
    const segments = segmentNote(cleanText, title, headingPositions);
    // The minimum import length is a filter for new notes. A shortened
    // existing note still supersedes its old text, including a clear to zero.
    if (!segments.length && cleanText.trim()) segments.push({ content: cleanText, context: title });

    // 5. 收集元数据
    const noteTags = (tagsByNote.get(note.zpk) ?? []).map(t => t.displayText);
    const folderPath = note.folderZpk ? folderPathMap.get(note.folderZpk) ?? null : null;
    const folderTags = folderPath ? folderPath.split('/') : [];
    const allTags = [...new Set([...noteTags, ...folderTags])];

    // 构建 context 字符串
    const contextParts = [
      `Apple Notes: ${title}`,
      folderPath ? `文件夹: ${folderPath}` : '',
      allTags.length > 0 ? `标签: ${allTags.join(', ')}` : '',
    ].filter(Boolean).join(' | ');

    // 6. Digest 每个 segment
    const oldNodeIds = syncState?.node_ids ?? [];

    for (const segment of segments) {
      if (scope.isStopped()) return;
      const digestResult = await digest(repo, {
        content: segment.content,
        title,
        source: { tool: 'apple-notes', files: [note.uuid] },
        context: contextParts,
        tags: allTags.length > 0 ? allTags : undefined,
        async: false,
        created: coreDataToISO(note.creationDate),
        // 身份由 note.uuid + segment hash 负责
        skipDedupMerge: true,
      });

      if (digestResult.status !== 'processed' || !digestResult.created_nodes?.length) {
        throw new Error('Apple Notes segment was not saved');
      }
      newNodeIds.push(...digestResult.created_nodes.map(n => n.id));
    }
    // 异步准备 tag 身份，关系和来源版本在同一事务提交。否则失败时新子标签
    // 已经连到共享父标签，会被补偿逻辑误判为已被其他笔记采用。
    const folderTagIds: string[] = [];
    for (const part of newNodeIds.length ? folderTags : []) {
      if (!part || part === 'Notes') continue;
      if (scope.isStopped()) return;
      folderTagIds.push(await getOrCreateTagNode(db, part, 'brain', undefined, scope));
    }
    if (scope.isStopped()) return;

    let links = 0;
    db.transaction(() => {
      links = createFolderTagChain(db, folderTagIds, newNodeIds);
      if (newNodeIds.length) replaceSourceSegments(db, oldNodeIds, newNodeIds);
      else discardSourceSegments(db, oldNodeIds);
      for (let k = 1; k < newNodeIds.length; k++) {
        if (linkExists(db, newNodeIds[k], newNodeIds[k - 1], 'from_to')) continue;
        const link = createLink(db, {
          from_id: newNodeIds[k],
          to_id: newNodeIds[k - 1],
          relation: [{ type: 'part_of', confidence: 0.95 }],
          strength: 0.9,
          note: `笔记分段 ${k + 1}/${newNodeIds.length}: ${title}`,
          auto: true, status: 'confirmed',
        });
        if (link) links++;
      }
      setNoteState(db, {
        note_uuid: note.uuid,
        modification_date: note.modificationDate,
        content_hash: contentHash,
        last_synced: new Date().toISOString(),
        node_ids: newNodeIds,
        source_id: sourceId,
      });
    }).immediate();
    committed = true;
    result.nodeIdsCreated.push(...newNodeIds);
    result.linksCreated += links;
    progress.processedNotes++;
  } catch (err) {
    log.error(`处理笔记失败 ${note.uuid}:`, (err as Error).message);
    progress.failedNotes++;
  } finally {
    try {
      if (!committed) discardSourceSegments(db, newNodeIds);
    } finally { scope.finish(); }
  }
}

// ======== 文件夹 Tag Chain ========

/**
 * 创建文件夹层级标签链（复用 Obsidian 的 createFolderTagChain 模式）
 *
 * 路径 "工作/项目A" → 创建 tag 节点 "工作" 和 "项目A"
 * → "项目A" --part_of-→ "工作"
 * → content node --tagged-→ "项目A"
 */
function createFolderTagChain(
  db: Database.Database,
  folderTagIds: string[],
  nodeIds: string[],
): number {
  let linksCreated = 0;
  let prevTagId: string | null = null;

  for (const tagId of folderTagIds) {
    if (prevTagId && tagId !== prevTagId && !linkExists(db, tagId, prevTagId, 'from_to')) {
      // 子文件夹 → 父文件夹 part_of 关系
      const link = createLink(db, {
        from_id: tagId,
        to_id: prevTagId,
        relation: [{ type: 'part_of', confidence: 0.9 }],
        strength: 0.8,
        auto: true,
        status: 'confirmed',
      });
      if (link) linksCreated++;
    }
    prevTagId = tagId;
  }

  // 内容节点 → 最内层文件夹 tagged 关系
  if (prevTagId) {
    for (const nodeId of nodeIds) {
      const link = createLink(db, {
        from_id: nodeId,
        to_id: prevTagId,
        relation: [{ type: 'tagged', confidence: 0.7 }],
        strength: 0.6,
        auto: true,
        status: 'confirmed',
      });
      if (link) linksCreated++;
    }
  }

  return linksCreated;
}
