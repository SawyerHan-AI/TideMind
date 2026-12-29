// ============================================================
// 属性值提升为 tag 节点（Logseq / Obsidian 共用）
//
// 纯文本属性值（非数字/日期/URL/布尔）创建 tag 节点，
// 并建立 tagged 链接（confidence 0.6，note 存属性名）。
// ============================================================

import type Database from 'better-sqlite3';
import { SqliteRepository } from '../../db/sqlite-repository.js';
import { createLogger } from '../../utils/logger.js';
import { digest } from '../../tools/digest.js';
import { retireNodeWithoutReplacement } from '../../db/node-lifecycle.js';
import { createLink, linkExists, getLinksForNode } from '../../db/links.js';

const log = createLogger('property-promote');

// Resolved IDs and pending creations are local to a database handle. A
// cycle reset may drop the former but must never split an in-flight creation.
let tagNodeCache = new WeakMap<Database.Database, Map<string, string>>();
const tagNodeInflight = new WeakMap<Database.Database, Map<string, Promise<string>>>();

// 仅显式选择 scope 的导入方参与补偿；其他源采用新 tag 后永久保留该共享身份。
interface ScopedTagRecord { scopes: Set<TagNodeScope>; adopted: boolean }
const scopedTags = new WeakMap<Database.Database, Map<string, ScopedTagRecord>>();

export interface TagNodeScope {
  isStopped(): boolean;
  track(id: string): void;
  finish(): void;
}

/** 一次文件导入的 tag 租约；只有无其他使用者、无活跃外部关系的新 tag 可被退役。 */
export function createTagNodeScope(db: Database.Database, shouldStop?: () => boolean): TagNodeScope {
  const touched = new Set<string>();
  let finished = false;
  const scope: TagNodeScope = {
    isStopped: () => shouldStop?.() ?? false,
    track(id) {
      const record = scopedTags.get(db)?.get(id);
      if (record) { record.scopes.add(scope); touched.add(id); }
    },
    finish() {
      if (finished) return;
      finished = true;
      const records = scopedTags.get(db);
      if (!records) return;
      for (const id of touched) {
        const record = records.get(id);
        if (!record) continue;
        record.scopes.delete(scope);
        if (record.adopted && record.scopes.size === 0) records.delete(id);
      }
      const candidates = new Set([...records].filter(([, r]) => !r.adopted && r.scopes.size === 0).map(([id]) => id));
      if (!candidates.size) return;
      // Adoption and retirement must see the same committed graph. Another
      // connection may have linked a new tag just before this transaction.
      db.transaction(() => {
        const live = db.prepare('SELECT 1 FROM nodes WHERE id = ? AND archived = 0 AND is_superseded = 0');
        const protectedIds = new Set<string>();
        const neighbors = new Map<string, string[]>();
        for (const id of candidates) {
          const peers: string[] = [];
          for (const link of getLinksForNode(db, id)) {
            const other = link.from_id === id ? link.to_id : link.from_id;
            if (candidates.has(other)) peers.push(other);
            else if (live.get(other)) protectedIds.add(id);
          }
          neighbors.set(id, peers);
        }
        // A Set iterator also visits entries added during iteration, so
        // propagate through shared hierarchies without re-querying each level.
        for (const id of protectedIds) {
          for (const other of neighbors.get(id)!) protectedIds.add(other);
        }
        for (const id of candidates) {
          if (!protectedIds.has(id)) retireNodeWithoutReplacement(db, id);
        }
      }).immediate();
      for (const id of candidates) records.delete(id);
    },
  };
  return scope;
}

function adoptScopedTag(db: Database.Database, id: string, scope?: TagNodeScope): string {
  const record = scopedTags.get(db)?.get(id);
  if (record) {
    if (scope) scope.track(id);
    else record.adopted = true;
  }
  return id;
}

/**
 * 清除 tag 节点缓存
 *
 * 每次同步周期开始前调用，防止缓存指向已被删除/superseded 的 tag 节点。
 */
export function clearTagNodeCache(): void {
  tagNodeCache = new WeakMap();
}

export function getOrCreateTagNode(
  db: Database.Database,
  tagName: string,
  source: string = 'brain',
  created?: string,
  scope?: TagNodeScope,
): Promise<string> {
  const name = tagName.replace(/[\r\n]+/g, ' ').trim().slice(0, 100).trimEnd();
  return resolveTag(db, name, { source, created, context: `属性值节点: ${name}` }, scope);
}

/** Wiki titles use the same tag identity, without the property length limit. */
export function getOrCreateReferenceTag(db: Database.Database, name: string, scope: TagNodeScope): Promise<string> {
  return resolveTag(db, name, { source: 'obsidian', title: name, context: `Obsidian 悬空引用 tag: ${name}` }, scope);
}

interface TagOrigin { source: string; created?: string; title?: string; context: string }

async function resolveTag(db: Database.Database, name: string, origin: TagOrigin, scope?: TagNodeScope): Promise<string> {
  if (!tagNodeCache.has(db)) tagNodeCache.set(db, new Map());
  const cache = tagNodeCache.get(db)!;
  const cached = cache.get(name);
  // Verify a cache hit by primary key. A user may have renamed or archived
  // this tag while a different file was being processed.
  const match = 'is_tag = 1 AND archived = 0 AND is_superseded = 0 AND (content = ? OR title = ?)';
  if (cached && db.prepare(`SELECT 1 FROM nodes WHERE id = ? AND ${match}`).get(cached, name, name)) {
    return adoptScopedTag(db, cached, scope);
  }

  if (!tagNodeInflight.has(db)) tagNodeInflight.set(db, new Map());
  const pending = tagNodeInflight.get(db)!;
  let task = pending.get(name);
  if (!task) {
    const existing = db.prepare(`SELECT id FROM nodes WHERE ${match} LIMIT 1`).pluck().get(name, name) as string | undefined;
    if (existing) {
      cache.set(name, existing);
      return adoptScopedTag(db, existing, scope);
    }
    task = createTagNode(db, name, origin, scope)
      .then(id => { cache.set(name, id); return id; })
      .finally(() => { pending.delete(name); });
    pending.set(name, task);
  }
  return adoptScopedTag(db, await task, scope);
}

async function createTagNode(db: Database.Database, name: string, origin: TagOrigin, scope?: TagNodeScope): Promise<string> {
  const result = await digest(new SqliteRepository(db), {
    content: name,
    title: origin.title,
    source: { tool: origin.source },
    context: origin.context,
    tags: [name],
    created: origin.created,
    async: false,
    skipDedupMerge: true,
  }, { isTag: true });
  const nodeId = result.created_nodes?.[0]?.id;
  if (!nodeId) throw new Error(`创建 tag 节点失败: ${name}`);
  if (scope) {
    if (!scopedTags.has(db)) scopedTags.set(db, new Map());
    scopedTags.get(db)!.set(nodeId, { scopes: new Set(), adopted: false });
    scope.track(nodeId);
  }
  return nodeId;
}

/**
 * 判断属性值是否适合提升为 tag 节点
 */
export function shouldPromotePropertyValue(
  key: string,
  value: string,
  systemProperties: string[],
): boolean {
  if (!value || value.trim().length === 0) return false;

  // 系统属性的值不提升
  if (systemProperties.includes(key)) return false;

  const trimmed = value.trim();

  // 纯数字
  if (/^\d+(\.\d+)?$/.test(trimmed)) return false;

  // 布尔值
  if (/^(true|false)$/i.test(trimmed)) return false;

  // URL
  if (/^https?:\/\//.test(trimmed)) return false;

  // 日期格式
  if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed)) return false;

  // 超长字符串（大概率是描述文本）
  if (trimmed.length > 50) return false;

  // Templater / 模板值
  if (trimmed.includes('<%') || trimmed.includes('{{')) return false;

  // 已经是 [[wikilink]] 引用（走 pageRef 路径，不重复处理）
  if (/^\[\[.*\]\]$/.test(trimmed)) return false;

  return true;
}

/**
 * 将属性值提升为 tag 节点并建立链接
 */
export async function promotePropertyValues(
  db: Database.Database,
  properties: Record<string, string>,
  nodeIds: string[],
  source: string,
  systemProperties: string[],
  created?: string,
  scope?: TagNodeScope,
  // Queue importers commit links with the checkpoint, especially if the
  // first segment was reused and is already visible to other readers.
  deferLink: (create: () => void) => void = create => create(),
): Promise<void> {
  if (nodeIds.length === 0) return;

  const firstNodeId = nodeIds[0];

  for (const [key, value] of Object.entries(properties)) {
    if (scope?.isStopped()) return;
    if (!shouldPromotePropertyValue(key, value, systemProperties)) continue;

    try {
      const tagNodeId = await getOrCreateTagNode(db, value, source, created, scope);
      if (scope?.isStopped()) return;
      if (tagNodeId === firstNodeId) continue;
      deferLink(() => {
        if (linkExists(db, firstNodeId, tagNodeId)) return;
        createLink(db, {
          from_id: firstNodeId,
          to_id: tagNodeId,
          relation: [{ type: 'tagged', confidence: 0.6 }],
          strength: 0.7,
          note: `${source} frontmatter: ${key}`,
          auto: true,
          status: 'pending',
        });
      });
    } catch (err) {
      log.debug(`属性值提升失败 ${key}=${value}: ${(err as Error).message}`);
    }
  }
}
