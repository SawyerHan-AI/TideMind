import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import type {AppConfig} from '../../src/types.js';
const context=vi.hoisted(()=>({config:null as AppConfig|null}));
vi.mock('../../src/config.js',()=>({getConfig:()=>context.config,loadConfig:()=>context.config,reloadConfig:()=>{},getLoadedConfigSourcePath:()=>undefined,getDataDir:()=>'/synthetic'}));
vi.mock('../../src/llm/embedding.js',()=>({EMBEDDING_RECALL_TIMEOUT_MS:3000,getEmbedding:vi.fn(),getEmbeddingCredentialSignal:()=> 'fixture',clearEmbeddingTokenCache:()=>{}}));
import {getEmbedding} from '../../src/llm/embedding.js';
import {ensureSchema} from '../../src/db/schema.js';
import {activateVectorRuntime,commitVectorBundle,localEmbeddingInstanceId} from '../../src/db/vector-cache-store.js';
import {createVectorBundle} from '../../src/embedding/bundle-contract.js';
import {segmentForEmbedding} from '../../src/embedding/input-contract.js';
import {selectEmbeddingProfile} from '../../src/embedding/profile.js';
import {stampVector,vectorSpace} from '../../src/embedding/vector-space.js';
import {getVectorForNode,searchVectors,hasVectors,insertVector} from '../../src/db/vectors.js';
import {getQueryEmbedding} from '../../src/db/vector-query.js';
import {SqliteRepository} from '../../src/db/sqlite-repository.js';
import {searchVector} from '../../src/search/vector.js';
function setup(){
 const db=new Database(':memory:');ensureSchema(db);db.loadExtension(sqliteVec.getLoadablePath());
 const config={embedding:{provider:'gemini',model:'gemini-embedding-001',dimensions:3},gemini:{api_key:'synthetic'},vertex:{project_id:'fixture',region:'us-central1'},ollama:{url:'http://localhost:11434'},metabolism:{background_enabled:true},cloud:{sync_enabled:false}} as unknown as AppConfig;
 context.config=config;
 const state=activateVectorRuntime(db,{selection:selectEmbeddingProfile(config,localEmbeddingInstanceId(db)),accountId:null,syncEnabled:false,backgroundBuilder:true});
 const add=(id:string,vector: Float32Array = new Float32Array([0,1,0]))=>{
  const node={id,content:`Synthetic ${id}`,title:null};
  db.prepare("INSERT INTO nodes(id,type,content,heat,created,updated) VALUES (?,'fact',?,1,datetime('now'),datetime('now'))").run(id,node.content);
  const bundle=createVectorBundle(node,state.selection.profile,[vector]);commitVectorBundle(db,bundle,state,false);return node;
 };
 return {db,config,state,add};
}
beforeEach(()=>vi.mocked(getEmbedding).mockReset().mockResolvedValue(new Float32Array([1,0,0])));
describe('profile-bound semantic retrieval',()=>{
 it('filters unknown, stale and hidden nearest vectors before KNN limit',()=>{
  const {db,state,add}=setup();try{
   add('good');
   for(let i=0;i<12;i++){
    const id=`bad-${i}`;add(id,new Float32Array([1,0,0]));
    if(i%4===0)db.prepare('DELETE FROM vector_bundles WHERE node_id=?').run(id);
    if(i%4===1)db.prepare('UPDATE nodes SET content=? WHERE id=?').run('changed input',id);
    if(i%4===2)db.prepare('UPDATE nodes SET archived=1 WHERE id=?').run(id);
    if(i%4===3)db.prepare("UPDATE metadata SET value='different-profile' WHERE key=?").run(`vector.profile:${id}`);
   }
   const query=stampVector(new Float32Array([1,0,0]),state);
   expect(searchVectors(db,query,1).map(row=>row.id)).toEqual(['good']);
   expect(hasVectors(db)).toBe(true);expect(getVectorForNode(db,'bad-0')).toBeNull();expect(getVectorForNode(db,'bad-1')).toBeNull();
  }finally{db.close();}
 });
 it('returns a verified first segment with its vector-space stamp and rejects unbound queries',()=>{
  const {db,state,add}=setup();try{
   add('good',new Float32Array([1,0,0]));const stored=getVectorForNode(db,'good')!;
   expect(Array.from(stored)).toEqual([1,0,0]);expect(vectorSpace(stored)).toMatchObject({profileId:state.selection.id,epoch:state.epoch,nodeId:'good'});
   expect(searchVectors(db,new Float32Array([1,0,0]),1)).toEqual([]);
   expect(searchVectors(db,stored,1).map(row=>row.id)).toEqual(['good']);
  }finally{db.close();}
 });
 it('rejects a stored source vector after its node changes or becomes hidden',()=>{
  const {db,add}=setup();try{
   add('source',new Float32Array([1,0,0]));add('target');const old=getVectorForNode(db,'source')!;
   db.prepare('UPDATE nodes SET content=? WHERE id=?').run('edited source','source');
   expect(searchVectors(db,old,10)).toEqual([]);
  }finally{db.close();}
 });
 it('does not let a legacy raw write inherit the verified bundle projection stamp',()=>{
  const {db,add}=setup();try{
   add('good');expect(getVectorForNode(db,'good')).not.toBeNull();
   insertVector(db,'good',new Float32Array([1,0,0]));
   expect(getVectorForNode(db,'good')).toBeNull();expect(hasVectors(db)).toBe(false);
  }finally{db.close();}
 });
 it('discards a query result if the model space changes while the provider runs',async()=>{
  const {db,config,state,add}=setup();try{
   add('good');vi.mocked(getEmbedding).mockImplementationOnce(async()=>{
    config.embedding.provider='vertex';activateVectorRuntime(db,{...state,selection:selectEmbeddingProfile(config,localEmbeddingInstanceId(db))});
    return new Float32Array([1,0,0]);
   });
   expect(await getQueryEmbedding(db,'synthetic query')).toBeNull();
  }finally{db.close();}
 });
 it('keeps a query bound to its snapshot and rejects an old stamp after same-dimension switching',async()=>{
  const {db,config,state,add}=setup();try{
   add('good');const query=await getQueryEmbedding(db,'synthetic query');expect(query).not.toBeNull();
   config.embedding.provider='vertex';activateVectorRuntime(db,{...state,selection:selectEmbeddingProfile(config,localEmbeddingInstanceId(db))});
   expect(searchVectors(db,query!,10)).toEqual([]);expect(getVectorForNode(db,'good',vectorSpace(query!))).toBeNull();
  }finally{db.close();}
 });
 it('does not read a closed database when a query provider finishes late',async()=>{
  const {db,add}=setup();let release!:(vector:Float32Array)=>void;
  try{
   add('good');vi.mocked(getEmbedding).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
   const pending=getQueryEmbedding(db,'synthetic');db.close();
   const prepare=vi.spyOn(db,'prepare');release(new Float32Array([1,0,0]));expect(await pending).toBeNull();
   expect(prepare).not.toHaveBeenCalled();prepare.mockRestore();
  }finally{if(db.open)db.close();}
 });
 it('fails closed on an old schema without opening or migrating it',async()=>{
  const db=new Database(':memory:');try{
   db.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT); INSERT INTO metadata VALUES ('schema_version','47')");
   expect(getVectorForNode(db,'old')).toBeNull();expect(hasVectors(db)).toBe(false);
   expect(searchVectors(db,new Float32Array([1,0,0]),1)).toEqual([]);
   expect(await getQueryEmbedding(db,'synthetic')).toBeNull();expect(getEmbedding).not.toHaveBeenCalled();
   expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{name:'metadata'}]);
  }finally{db.close();}
 });
 it('performs an initialized query without preparing any write statement',async()=>{
  const {db,add}=setup();try{
   add('good');const original=db.prepare.bind(db);
   const prepare=vi.spyOn(db,'prepare').mockImplementation((sql:string)=>{
    expect(sql.trim()).not.toMatch(/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/i);
    return original(sql);
   });
   expect(await new SqliteRepository(db).vectors.embedQuery('synthetic')).not.toBeNull();prepare.mockRestore();
  }finally{db.close();}
 });
 it('does not call a model when no compatible projected data can be searched',async()=>{
  const {db}=setup();try{const repo=new SqliteRepository(db);expect(await repo.vectors.embedQuery('synthetic')).toBeNull();expect(getEmbedding).not.toHaveBeenCalled();}finally{db.close();}
 });
});

it('keeps the same prefiltered ranking for ties, missing rows and mixed profiles', async () => {
  const { ELIGIBLE_VECTOR_SEGMENTS_SQL } = await import('../../src/db/vector-query.js');
  const { db, state, add } = setup();
  try {
    for (let i = 0; i < 75; i++) add('equal-' + i, new Float32Array([1, 0, 0]));
    const query = stampVector(new Float32Array([1, 0, 0]), state);
    const compare = () => {
      const actual = searchVectors(db, query, 8);
      const reference = db.prepare(`
        SELECT id, distance FROM nodes_vec WHERE embedding MATCH ?
          AND id IN (${ELIGIBLE_VECTOR_SEGMENTS_SQL}) ORDER BY distance LIMIT 24
      `).all(Buffer.from(query.buffer), state.selection.id) as { id: string; distance: number }[];
      const expected = reference.slice(0, 8).map(({ id, distance }) => ({ id: id.slice(0, -2), distance }));
      expect(actual).toEqual(expected);
      expect(searchVectors(db, query, 8)).toEqual(expected);
    };
    compare();
    db.exec("DELETE FROM nodes_vec WHERE id='equal-0#0'");
    db.prepare('INSERT INTO nodes_vec(id,embedding) VALUES(?,?)').run('unverified#0', Buffer.from(query.buffer));
    db.exec("UPDATE metadata SET value='other-profile' WHERE key='vector.profile:equal-1'");
    db.exec("UPDATE nodes SET content='changed' WHERE id='equal-2'");
    compare();
    db.exec('UPDATE nodes SET archived=1');
    expect(searchVectors(db, query, 8)).toEqual([]);
    expect(hasVectors(db)).toBe(false);
  } finally { db.close(); }
}, 30_000);

it('invalidates the eligible set on concurrent edits and never reuses an uncommitted projection', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-'));
  const { db: fixture, state, add } = setup();
  try {
    add('near', new Float32Array([1, 0, 0]));
    add('far', new Float32Array([0, 1, 0]));
    const file = path.join(dir, 'fixture.sqlite');
    fs.writeFileSync(file, fixture.serialize());
    const db = new Database(file);
    const writer = new Database(file);
    try {
      db.loadExtension(sqliteVec.getLoadablePath());
      const query = stampVector(new Float32Array([1, 0, 0]), state);
      const ids = () => searchVectors(db, query, 2).map(x => x.id);
      expect(ids()).toEqual(['near', 'far']);
      writer.exec("UPDATE nodes SET archived=1 WHERE id='near'");
      expect(ids()).toEqual(['far']);
      db.exec("BEGIN; UPDATE nodes SET archived=0 WHERE id='near'");
      expect(ids()).toEqual(['near', 'far']);
      db.exec('ROLLBACK');
      expect(ids()).toEqual(['far']);
      writer.exec("UPDATE nodes SET archived=0 WHERE id='near'");
      expect(ids()).toEqual(['near', 'far']);
      db.exec("UPDATE nodes SET is_superseded=1 WHERE id='near'");
      expect(ids()).toEqual(['far']);
      writer.exec("UPDATE metadata SET value='obsolete' WHERE key='vector.projection_checksum:far'");
      expect(ids()).toEqual([]);
      expect(hasVectors(db)).toBe(false);
    } finally { writer.close(); db.close(); }
  } finally { fixture.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

it('fills the requested node count even when one long note owns all the closest segments', () => {
  const { db, state, add } = setup();
  try {
    const query = stampVector(new Float32Array([1, 0, 0]), state);
    const note = { id: 'long#note', content: 'a'.repeat(15_000) };
    add('other', new Float32Array([0.6, 0.8, 0]));
    add('far');
    add('hidden', query);
    db.exec("UPDATE nodes SET archived=1 WHERE id='hidden'");
    db.prepare("INSERT INTO nodes(id,type,content,heat,created,updated) VALUES (?,'fact',?,1,datetime('now'),datetime('now'))")
      .run(note.id, note.content);
    const segments = segmentForEmbedding(note.content).map(() => query);
    const bundle = createVectorBundle(note, state.selection.profile, segments);
    expect(commitVectorBundle(db, bundle, state, false)).toBe(true);
    const ids = () => searchVectors(db, query, 3).map(row => row.id);
    expect(ids()).toEqual([note.id, 'other', 'far']);
    expect(db.transaction(ids)()).toEqual(ids());
    db.exec("UPDATE nodes SET archived=0 WHERE id='hidden'");
    expect(new Set(ids())).toEqual(new Set([note.id, 'hidden', 'other']));
  } finally { db.close(); }
});

it('never attributes a mismatched segment to a different verified note', () => {
  const { db, state, add } = setup();
  try {
    const query = stampVector(new Float32Array([1, 0, 0]), state);
    add('near', query);
    add('far');
    db.exec("UPDATE nodes SET archived=1 WHERE id='near'");
    db.exec("UPDATE node_segments SET node_id='far',segment_index=1 WHERE segment_id='near#0'");
    const result = searchVectors(db, query, 1);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('far');
    expect(result[0].distance).toBeCloseTo(Math.SQRT2);
  } finally { db.close(); }
});

it('can fill the result after vec0 reaches its maximum K of 4096', () => {
  const { db, state, add } = setup();
  try {
    const query = stampVector(new Float32Array([1, 0, 0]), state);
    const content = 'x'.repeat(57_600);
    const segments = segmentForEmbedding(content).map(() => query);
    expect(segments).toHaveLength(128);
    const insert = db.prepare("INSERT INTO nodes(id,type,content,heat,created,updated) VALUES (?,'fact',?,1,datetime('now'),datetime('now'))");
    db.transaction(() => {
      for (let i = 0; i < 32; i++) {
        const id = 'long-' + i;
        insert.run(id, content);
        commitVectorBundle(db, createVectorBundle({ id, content }, state.selection.profile, segments), state, false);
      }
    })();
    add('other');
    add('hidden', new Float32Array([0.6, 0.8, 0]));
    db.exec("UPDATE nodes SET heat=0.01 WHERE id='hidden'");
    const results = searchVectors(db, query, 33);
    expect(new Set(results.map(row => row.id)).size).toBe(33);
    expect(results.at(-1)?.id).toBe('other');
    expect(results.at(-1)?.distance).toBeCloseTo(Math.SQRT2);
  } finally { db.close(); }
}, 30_000);

it('applies caller filters before KNN and never reuses a different filter for the same snapshot', async () => {
  const { db, add, state } = setup();
  try {
    const query = stampVector(new Float32Array([1, 0, 0]), state);
    add('eligible');
    for (const id of ['wrong-type', 'meta', 'old', 'new', 'other-tags', 'other-source']) add(id, query);
    db.exec(`
      UPDATE nodes SET created='2026-04-02', tags='["tag","second"]', source_tool='agent-a';
      UPDATE nodes SET type='idea' WHERE id='wrong-type';
      UPDATE nodes SET is_meta=1 WHERE id='meta';
      UPDATE nodes SET created='2026-03-01' WHERE id='old';
      UPDATE nodes SET created='2026-05-01' WHERE id='new';
      UPDATE nodes SET tags='["tag","second-extra"]' WHERE id='other-tags';
      UPDATE nodes SET source_tool='agent-b' WHERE id='other-source';
    `);
    const repo = new SqliteRepository(db);
    const filter = { type: 'fact' as const, createdAfter: '2026-04-01', createdBefore: '2026-04-30',
      tags: ['tag', 'second'], fromAgents: ['agent-a'] };
    const options = { ...filter, limit: 1, excludeMeta: true };
    const ids = async (overrides = {}) => (await searchVector(repo, 'synthetic', { ...options, ...overrides })).map(r => r.node.id);
    expect(await ids()).toEqual(['eligible']);
    expect(await ids({ type: 'idea' })).toEqual(['wrong-type']);
    expect(await ids({ fromAgents: ['agent-b'] })).toEqual(['other-source']);
    expect(await ids({ tags: ['absent'] })).toEqual([]);
    expect(await ids()).toEqual(['eligible']);
    const nested = db.transaction(() => searchVectors(db, query, 2, { ...filter, is_meta: false }));
    expect(nested().map(row => row.id)).toEqual(['eligible']);
  } finally { db.close(); }
});
