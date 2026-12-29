/**
 * db/schema.ts 单元测试
 *
 * Schema 版本管理、幂等性、表结构验证。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/strategy/loader.js', () => ({
  getParam: (_s: string, _p: string, fallback: number) => fallback,
  getPrompt: () => '',
  loadStrategies: () => {},
  getStrategy: () => null,
}));

import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureSchema, CURRENT_SCHEMA_VERSION } from '../../src/db/schema.js';
import { ensureVectorCacheSchema } from '../../src/db/vector-cache-schema.js';

function freshDb(): Database.Database {
  return new Database(':memory:');
}

function getSchemaVersion(db: Database.Database): number {
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as
      | { value: string }
      | undefined;
    return row ? parseInt(row.value, 10) : -1;
  } catch {
    return -1;
  }
}

function getTableNames(db: Database.Database): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map(r => r.name);
}

function getIndexNames(db: Database.Database): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map(r => r.name);
}

// ===== ensureSchema 基础 =====

describe('ensureSchema 基础', () => {
  it('全新数据库创建所有表', () => {
    const db = freshDb();
    ensureSchema(db);

    const tables = getTableNames(db);

    const expectedTables = [
      'nodes',
      'links',
      'node_versions',
      'operation_log',
      'strategy_feedback',
      'strategy_versions',
      'sync_hashes',
      'metadata',
      'agents',
      'note_sources',
      'llm_usage_log',
      'timeline_events',
      'node_segments',
      'param_feedback',
      'param_adjustments',
      'model_connections',
      'pending_digests',
    ];

    for (const name of expectedTables) {
      expect(tables, `缺少表: ${name}`).toContain(name);
    }
  });

  it('幂等：连续运行两次不报错', () => {
    const db = freshDb();
    ensureSchema(db);
    expect(() => ensureSchema(db)).not.toThrow();
  });

  it('两次调用后 schema 版本不变', () => {
    const db = freshDb();
    ensureSchema(db);
    const v1 = getSchemaVersion(db);

    ensureSchema(db);
    const v2 = getSchemaVersion(db);

    expect(v1).toBe(v2);
    expect(v1).toBeGreaterThan(0);
  });
});

// ===== 旧空库判定（schema.ts:1866 修复回归测试）=====

/**
 * 模拟"迁移框架引入前安装、但从未写入任何节点"的旧空库：
 * - 有旧版 nodes 表（缺 updated 等后续列）
 * - nodes 行数为 0
 * - metadata 表没有 schema_version
 *
 * 旧实现按 nodes 行数判定会把它误当作全新库直接盖戳 v28，跳过全部 migration，
 * 旧表缺列 → 后续写入永久失败。修复后应识别为旧库并跑全量幂等 migration。
 */
function makeLegacyEmptyDb(): Database.Database {
  const db = new Database(':memory:');
  // 复刻迁移框架引入前（commit 1eb92ad）的最早期 schema：
  // nodes 缺 updated/title/specificity/is_tag/is_superseded 等后续列；
  // links 带已被 v3 删除的 semtype 列；metadata 表存在但没写 schema_version。
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('fact','context','preference','idea','crystal','meta')),
      content TEXT NOT NULL,
      heat REAL DEFAULT 1.0,
      refinement REAL DEFAULT 0.0,
      connectivity REAL DEFAULT 0.0,
      independence REAL DEFAULT 0.0,
      source_tool TEXT,
      source_session TEXT,
      source_stream TEXT,
      source_timestamp TEXT,
      project TEXT,
      tags TEXT,
      created TEXT NOT NULL,
      last_reconsolidated TEXT,
      version INTEGER DEFAULT 1,
      archived INTEGER DEFAULT 0,
      is_keystone INTEGER DEFAULT 0,
      maturity_score REAL DEFAULT 0.0
    );
    CREATE TABLE links (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL REFERENCES nodes(id),
      to_id TEXT NOT NULL REFERENCES nodes(id),
      relation TEXT NOT NULL,
      semtype TEXT,
      strength REAL DEFAULT 0.5,
      note TEXT,
      auto INTEGER DEFAULT 1,
      status TEXT DEFAULT 'confirmed' CHECK(status IN ('confirmed','pending')),
      created TEXT NOT NULL
    );
    CREATE TABLE metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // 注意：metadata 表存在但没有 schema_version 行 → getSchemaVersion 返回 -1
  return db;
}

// 保留当时真实缺列状态，仅把新库的版本号改小无法覆盖建索引时的失败。
function makeEarlyDb(version: 5 | 6 | 16): Database.Database {
  const db = makeLegacyEmptyDb();
  db.exec(`
    ALTER TABLE nodes ADD COLUMN specificity REAL DEFAULT 0.5;
    ALTER TABLE nodes ADD COLUMN subjectivity REAL DEFAULT 0.5;
    ALTER TABLE nodes ADD COLUMN actuality REAL DEFAULT 0.5;
    ALTER TABLE nodes ADD COLUMN is_crystal INTEGER DEFAULT 0;
    ALTER TABLE nodes ADD COLUMN is_tag INTEGER DEFAULT 0;
    ALTER TABLE nodes ADD COLUMN is_meta INTEGER DEFAULT 0;
    INSERT INTO nodes (id, type, content, project, created)
      VALUES ('a', 'fact', 'recovered note', 'work', '2025-01-01'), ('b', 'fact', 'other note', NULL, '2025-01-02');
    INSERT INTO links (id, from_id, to_id, relation, created) VALUES ('ab', 'a', 'b', '[]', '2025-01-03');
  `);
  if (version >= 6) {
    db.exec(`UPDATE nodes SET tags='["work"]' WHERE id='a'; ALTER TABLE nodes DROP COLUMN project;`);
  }
  if (version >= 7) {
    db.exec(`
      ALTER TABLE nodes ADD COLUMN is_superseded INTEGER DEFAULT 0;
      ALTER TABLE nodes ADD COLUMN title TEXT;
      ALTER TABLE nodes ADD COLUMN source_device TEXT DEFAULT 'local';
    `);
  }
  db.prepare("INSERT INTO metadata VALUES ('schema_version', ?)").run(String(version));
  return db;
}

describe('ensureSchema 早期数据库迁移', () => {
  beforeEach(() => {
    // v8/v9 可能会读写旧配置，必须与本机配置隔离。
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemind-legacy-'));
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    return () => {
      homedir.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    };
  });

  it.each([5, 6, 16] as const)('v%i 缺少后续列时先迁移再建索引，并保留历史记录', version => {
    const db = makeEarlyDb(version);
    try {
      ensureSchema(db);
      ensureSchema(db);
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      expect(db.prepare("SELECT tags, updated FROM nodes WHERE id='a'").get()).toEqual({ tags: '["work"]', updated: '2025-01-01' });
      expect(db.prepare("SELECT updated FROM links WHERE id='ab'").pluck().get()).toBe('2025-01-03');
      expect(getIndexNames(db)).toContain('idx_nodes_active_updated');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });

  it.each([false, true])('旧 v6 中断后从 nodes_new 恢复节点和关联，之前已补空 nodes 表 %s', hasEmptyNodes => {
    const db = makeEarlyDb(6);
    try {
      // 模拟旧实现完成拷贝并删除旧表，links 的外键仍然引用 nodes。
      db.exec(`
        PRAGMA foreign_keys = OFF;
        PRAGMA legacy_alter_table = ON;
        ALTER TABLE nodes RENAME TO nodes_new;
        PRAGMA legacy_alter_table = OFF;
        UPDATE metadata SET value = '5' WHERE key = 'schema_version';
      `);
      if (hasEmptyNodes) {
        // 旧的重试逻辑可能已执行新库 DDL，却在执行 v6 前再次中断。
        const fresh = freshDb();
        try {
          ensureSchema(fresh);
          db.exec(fresh.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'").pluck().get() as string);
        } finally { fresh.close(); }
      }
      ensureSchema(db);
      expect(db.prepare('SELECT id FROM nodes ORDER BY id').pluck().all()).toEqual(['a', 'b']);
      expect(db.prepare("SELECT content FROM nodes_fts WHERE nodes_fts MATCH 'recovered'").pluck().get()).toBe('recovered note');
      expect(db.prepare('SELECT from_id, to_id FROM links').all()).toEqual([{ from_id: 'a', to_id: 'b' }]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(getTableNames(db)).not.toContain('nodes_new');
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    } finally { db.close(); }
  });

  it('v17 旧版升级先装过新触发器，重试时仍可完成历史数据回填', () => {
    const db = makeEarlyDb(16);
    try {
      db.exec(`
        ALTER TABLE nodes ADD COLUMN updated TEXT;
        ALTER TABLE links ADD COLUMN updated TEXT;
        UPDATE nodes SET updated=created, version=3;
        UPDATE links SET updated=created;
        UPDATE metadata SET value='17' WHERE key='schema_version';
      `);
      ensureVectorCacheSchema(db);
      ensureSchema(db);
      expect(db.prepare("SELECT edit_seq, updated FROM nodes WHERE id='a'").get()).toEqual({ edit_seq: 3, updated: '2025-01-01' });
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    } finally { db.close(); }
  });

  it('v6 重建失败回滚节点、字段与版本，恢复外键后可以重试', () => {
    const db = makeEarlyDb(5);
    const exec = db.exec.bind(db);
    const failure = vi.spyOn(db, 'exec').mockImplementation(sql => {
      if (sql.includes('ALTER TABLE nodes_new RENAME TO nodes')) throw new Error('rename failed');
      return exec(sql);
    });
    try {
      expect(() => ensureSchema(db)).toThrow('rename failed');
      failure.mockRestore();
      expect(getSchemaVersion(db)).toBe(5);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.prepare("SELECT project, tags FROM nodes WHERE id='a'").get()).toEqual({ project: 'work', tags: null });
      ensureSchema(db);
      expect(db.prepare("SELECT tags FROM nodes WHERE id='a'").pluck().get()).toBe('["work"]');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { failure.mockRestore(); db.close(); }
  });

  it('v6 两表都存在时保留有差异的副本，同内容的未完成副本可安全重建', () => {
    const db = makeEarlyDb(5);
    try {
      db.exec("CREATE TABLE nodes_new AS SELECT * FROM nodes WHERE id='a'; UPDATE nodes_new SET content='other copy'");
      expect(() => ensureSchema(db)).toThrow(/nodes_new/);
      expect(getSchemaVersion(db)).toBe(5);
      expect(db.prepare("SELECT content FROM nodes WHERE id='a'").pluck().get()).toBe('recovered note');
      expect(db.prepare("SELECT content FROM nodes_new WHERE id='a'").pluck().get()).toBe('other copy');
      db.exec("UPDATE nodes_new SET content='recovered note'");
      ensureSchema(db);
      expect(db.prepare('SELECT id FROM nodes ORDER BY id').pluck().all()).toEqual(['a', 'b']);
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    } finally { db.close(); }
  });

  it('未带版本且已有项目的旧库可在没有全文索引时迁移', () => {
    const db = makeLegacyEmptyDb();
    try {
      db.exec("INSERT INTO nodes(id,type,content,project,created) VALUES ('legacy','fact','original','work','2025-01-01')");
      ensureSchema(db);
      expect(db.prepare("SELECT tags FROM nodes_fts WHERE nodes_fts MATCH 'original'").pluck().get()).toBe('["work"]');
    } finally { db.close(); }
  });

  it('旧版已预加 updated 且留下空 FTS 时，仍从项目字段和旧标签恢复', () => {
    const db = makeLegacyEmptyDb();
    try {
      db.exec(`
        ALTER TABLE nodes ADD COLUMN title TEXT;
        ALTER TABLE nodes ADD COLUMN is_crystal INTEGER DEFAULT 0;
        ALTER TABLE nodes ADD COLUMN is_tag INTEGER DEFAULT 0;
        ALTER TABLE nodes ADD COLUMN is_meta INTEGER DEFAULT 0;
        ALTER TABLE nodes ADD COLUMN is_superseded INTEGER DEFAULT 0;
        ALTER TABLE nodes ADD COLUMN updated TEXT;
        INSERT INTO nodes(id,type,content,project,tags,created) VALUES
          ('old','fact','original','work','"personal"','2025-01-01'),
          ('more','fact','additional','study','null','2025-01-02');
        CREATE VIRTUAL TABLE nodes_fts USING fts5(title,content,tags,content=nodes,content_rowid=rowid);
        CREATE TRIGGER nodes_au AFTER UPDATE OF title, content, tags ON nodes BEGIN
          INSERT INTO nodes_fts(nodes_fts,rowid,title,content,tags) VALUES('delete',old.rowid,old.title,old.content,old.tags);
        END;
      `);
      ensureSchema(db);
      expect(db.prepare('SELECT id, tags FROM nodes ORDER BY id').all()).toEqual([
        { id: 'more', tags: '["study"]' },
        { id: 'old', tags: '["personal","work"]' },
      ]);
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
    } finally { db.close(); }
  });

  it('旧空库（缺 updated 列、0 行、无 schema_version）会跑全量 migration 而非被盖戳', () => {
    const db = makeLegacyEmptyDb();
    expect(getSchemaVersion(db)).toBe(-1);

    ensureSchema(db);

    // 应升级到最新版本
    expect(getSchemaVersion(db)).toBeGreaterThan(0);
    // 旧表缺失的关键列被 migration 补齐
    const cols = (db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>).map(c => c.name);
    expect(cols, 'nodes.updated 应被 migration 补齐').toContain('updated');
    expect(cols, 'nodes.is_tag 应被 migration 补齐').toContain('is_tag');
    expect(cols, 'nodes.is_superseded 应被 migration 补齐').toContain('is_superseded');
  });

  it('旧空库迁移后可正常写入显式带 updated 列的 INSERT', () => {
    const db = makeLegacyEmptyDb();
    ensureSchema(db);

    expect(() => {
      db.prepare(
        "INSERT INTO nodes (id, type, content, heat, created, updated) VALUES ('n1', 'fact', 'hello world', 1.0, '2024-01-01', '2024-01-01')",
      ).run();
    }).not.toThrow();
  });

  it('新建和同版本修复均补齐 Notion 同步表，重复打开不重置内容', () => {
    const current = freshDb();
    try {
      ensureSchema(current);
      current.exec("INSERT INTO notion_sync(page_id,source_id,content_hash,last_edited_time,last_synced) VALUES ('p','source','a','2026','2026')");
      current.exec('DROP TABLE notion_pending_relations');
      ensureSchema(current);
      expect(current.prepare('SELECT page_id FROM notion_sync').pluck().all()).toEqual(['p']);
      expect(current.prepare('SELECT * FROM notion_pending_relations').all()).toEqual([]);
      expect(current.prepare("SELECT name FROM sqlite_master WHERE name='idx_notion_pending_target'").get()).toBeDefined();
    } finally { current.close(); }
  });

  it('全量 migration 后含全新库的所有表（表集合为超集）', () => {
    const legacy = makeLegacyEmptyDb();
    ensureSchema(legacy);
    const fresh = freshDb();
    ensureSchema(fresh);

    const legacyTables = new Set(getTableNames(legacy));
    for (const t of getTableNames(fresh)) {
      expect(legacyTables, `migration 后缺少全新库的表: ${t}`).toContain(t);
    }
    expect(getSchemaVersion(legacy)).toBe(getSchemaVersion(fresh));
  });

  it('全新库不会被误跑 migration（直接盖戳最新版本）', () => {
    const db = freshDb();
    ensureSchema(db);
    // 全新库被直接标记为最新版本
    const v = getSchemaVersion(db);
    expect(v).toBeGreaterThan(0);
    // 再次运行幂等，不变
    ensureSchema(db);
    expect(getSchemaVersion(db)).toBe(v);
  });
});

// ===== Schema 版本 =====

describe('schema 版本', () => {
  it('新数据库版本 >= 1', () => {
    const db = freshDb();
    ensureSchema(db);
    const version = getSchemaVersion(db);
    expect(version).toBeGreaterThanOrEqual(1);
  });

  it('版本号存储在 metadata 表中', () => {
    const db = freshDb();
    ensureSchema(db);
    const row = db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { value: string };
    expect(row).toBeDefined();
    expect(parseInt(row.value, 10)).toBeGreaterThan(0);
  });
});

// ===== 外键约束 =====

describe('外键约束', () => {
  it('links 表的 from_id 外键约束生效', () => {
    const db = freshDb();
    ensureSchema(db);

    expect(() => {
      db.prepare(
        "INSERT INTO links (id, from_id, to_id, relation, created) VALUES ('lk_test', 'nonexistent_from', 'nonexistent_to', '[]', '2024-01-01')",
      ).run();
    }).toThrow(); // FOREIGN KEY constraint failed
  });

  it('node_versions 表的 node_id 外键约束生效', () => {
    const db = freshDb();
    ensureSchema(db);

    expect(() => {
      db.prepare(
        "INSERT INTO node_versions (node_id, version, content, changed_at) VALUES ('nonexistent', 1, 'test', '2024-01-01')",
      ).run();
    }).toThrow();
  });
});

// ===== 索引 =====

describe('索引', () => {
  it('关键索引存在', () => {
    const db = freshDb();
    ensureSchema(db);

    const indexes = getIndexNames(db);

    const expectedIndexes = [
      'idx_links_from',
      'idx_links_to',
      'idx_links_status',
      'idx_nodes_type',
      'idx_nodes_archived',
      'idx_nodes_heat',
      'idx_nodes_keystone',
      'idx_nodes_is_crystal',
      'idx_nodes_is_tag',
      'idx_nodes_is_meta',
      'idx_llm_usage_created',
      'idx_llm_usage_model',
      'idx_timeline_created',
      'idx_timeline_type',
      'idx_strategy_versions_name',
      'idx_param_feedback_strategy',
      'idx_pending_digests_status',
    ];

    for (const name of expectedIndexes) {
      expect(indexes, `缺少索引: ${name}`).toContain(name);
    }
  });
});

// ===== FTS =====

describe('FTS5', () => {
  it.each([
    'DROP TABLE nodes_fts',
    'DROP TRIGGER nodes_ai',
    "INSERT INTO nodes_fts(nodes_fts) VALUES ('delete-all')",
  ])('同版本缺失全文索引或同步触发器时恢复存量笔记搜索及后续编辑，%s', drop => {
    const db = freshDb();
    try {
      ensureSchema(db);
      db.exec("INSERT INTO nodes (id, type, content, created) VALUES ('first', 'fact', 'original', '2025-01-01')");
      db.exec(drop);
      if (drop !== 'DROP TABLE nodes_fts') {
        db.exec("INSERT INTO nodes (id, type, content, created) VALUES ('second', 'fact', 'original', '2025-01-02')");
      }
      ensureSchema(db);
      expect(db.prepare("SELECT count(*) FROM nodes_fts WHERE nodes_fts MATCH 'original'").pluck().get())
        .toBe(db.prepare('SELECT count(*) FROM nodes').pluck().get());
      db.exec("UPDATE nodes SET content='updated'");
      expect(db.prepare("SELECT count(*) FROM nodes_fts WHERE nodes_fts MATCH 'original'").pluck().get()).toBe(0);
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
    } finally { db.close(); }
  });

  it('nodes_fts 虚拟表存在', () => {
    const db = freshDb();
    ensureSchema(db);

    // FTS5 虚拟表不在 sqlite_master type='table' 中直接出现，
    // 但可以通过查询验证
    expect(() => {
      db.prepare("SELECT * FROM nodes_fts WHERE nodes_fts MATCH 'test' LIMIT 1").all();
    }).not.toThrow();
  });
});

it('upgrades schema48 without issuing credentials to pre-existing shared bridges', () => {
  const db = freshDb();
  try {
    ensureSchema(db);
    db.exec("DROP TABLE codex_bridge_member_proofs; DROP TABLE codex_bridge_anchors; UPDATE metadata SET value='48' WHERE key='schema_version'");
    ensureSchema(db);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    for (const table of ['codex_bridge_anchors','codex_bridge_member_proofs']) {
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({count:0});
    }
  } finally { db.close(); }
});
