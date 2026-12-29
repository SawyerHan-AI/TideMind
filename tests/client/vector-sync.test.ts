import { captureVectorParentSync, PARENT_CONFIRMED_READY } from '../../src/db/vector-parent-sync.js'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../client/electron/cloud/auth-client.js',()=>({getCloudAuth:()=>null,getCloudBaseUrl:()=> 'https://fixture.invalid',refreshTokenIfNeeded:async()=>null}))
vi.mock('../../src/llm/embedding.js',()=>({getEmbedding:vi.fn(),getEmbeddingCredentialSignal:()=> 'fixture',clearEmbeddingTokenCache:()=>{}}))
import { getEmbedding } from '../../src/llm/embedding.js'
import { DesktopVectorSync, type VectorSyncDependencies } from '../../client/electron/cloud/vector-sync.js'
import { refreshDesktopVectorRuntime } from '../../client/electron/cloud/vector-runtime.js'
import { applyCloudNodeRow } from '../../client/electron/cloud/local-apply.js'
import { ensureSchema } from '../../src/db/schema.js'
import { createVectorBundle, type VectorBundle } from '../../src/embedding/bundle-contract.js'
import { acknowledgeVectorUpload, commitVectorBundle, readCompatibleVectorBundle, readVectorRuntime, type VectorRuntimeState } from '../../src/db/vector-cache-store.js'
import type { AppConfig } from '../../src/types.js'
import { VectorCacheTransportError, type PendingVectorUpload, type VectorCacheKey } from '../../client/electron/cloud/vector-cache-client.js'
const node={id:'a',content:'Synthetic shared memory.',title:null}
const key=(b:VectorBundle)=>({nodeId:b.nodeId,inputHash:b.inputHash,profileId:b.profileId})
function setup(builder:boolean,remote=new Map<string,VectorBundle>()){
 const db=new Database(':memory:');db.pragma('foreign_keys=ON');ensureSchema(db);db.loadExtension(sqliteVec.getLoadablePath())
 db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(node.id,node.content)
 const config={embedding:{provider:'gemini',model:'ignored-alias',dimensions:3},gemini:{api_key:'synthetic'},vertex:{region:'us-central1'},ollama:{url:'http://localhost:11434'},cloud:{sync_enabled:true},metabolism:{background_enabled:builder}} as unknown as AppConfig
 const clients:Array<{lookup:ReturnType<typeof vi.fn>;download:ReturnType<typeof vi.fn>;uploadPending:ReturnType<typeof vi.fn>;dispose:ReturnType<typeof vi.fn>}> = []
 const deps:VectorSyncDependencies={config:()=>config,accountId:()=> 'account-a',allowGeneration:()=>true,client:()=>{
  const client={
   lookup:vi.fn(async(keys:VectorCacheKey[])=>keys.flatMap(k=>{const b=remote.get(k.nodeId);return b&&b.inputHash===k.inputHash&&b.profileId===k.profileId?[{...key(b),checksum:b.checksum}]:[]})),
   download:vi.fn(async(k:VectorCacheKey)=>{const b=remote.get(k.nodeId);return b&&b.inputHash===k.inputHash&&b.profileId===k.profileId?b:null}),
   uploadPending:vi.fn(async(sent:PendingVectorUpload,state:VectorRuntimeState)=>{
    const local=JSON.parse(sent.payloadJson) as VectorBundle
    const authority=remote.get(sent.nodeId)??local;remote.set(sent.nodeId,authority)
    return authority.checksum===sent.checksum?acknowledgeVectorUpload(db,state,sent):commitVectorBundle(db,authority,state,false,sent)
   }),dispose:vi.fn(),
  };clients.push(client);return client
 }}
 const owner=new DesktopVectorSync(db,deps)
 return {db,owner,deps,config,remote,clients}
}
beforeEach(()=>{vi.mocked(getEmbedding).mockReset().mockResolvedValue(new Float32Array([1,0,0]))})
describe('desktop vector sync owner',()=>{
 it.each([400,404,409])('defers an HTTP %i on the exact item while delivering the next eligible snapshot',async status=>{
  const s=setup(true)
  try{
   const state=(await s.owner.prepare())!
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact',?,datetime('now'),datetime('now'))").run(node.content)
   for(const id of [node.id,'z'])commitVectorBundle(s.db,createVectorBundle({...node,id},state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   s.clients[0].uploadPending.mockRejectedValueOnce(new VectorCacheTransportError('http',status))
   await s.owner.runBatch()
   expect(s.remote.has('z')).toBe(true)
   expect(s.db.prepare('SELECT node_id,attempts FROM vector_upload_queue').all()).toEqual([{node_id:node.id,attempts:1}])
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it.each([401,429,503,'offline'] as const)('backs off the whole vector transport across rescans and restart after %s',async status=>{
  const s=setup(false);vi.useFakeTimers()
  const next=new DesktopVectorSync(s.db,s.deps)
  try{
   const state=(await s.owner.prepare())!
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact',?,datetime('now'),datetime('now'))").run(node.content)
   for(const id of [node.id,'z'])commitVectorBundle(s.db,createVectorBundle({...node,id},state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   s.clients[0].uploadPending.mockRejectedValueOnce(status==='offline'?new Error('synthetic offline'):new VectorCacheTransportError('http',status))
   await s.owner.runBatch()
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(1)
   expect(s.clients[0].lookup).not.toHaveBeenCalled()
   s.owner.dispose();next.kick(true)
   await vi.advanceTimersByTimeAsync(59_999)
   expect(s.clients[1].uploadPending).not.toHaveBeenCalled()
   expect(s.clients[1].lookup).not.toHaveBeenCalled()
   await vi.advanceTimersByTimeAsync(100)
   expect(s.remote.size).toBe(2)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();next.dispose();s.db.close();vi.useRealTimers()}
 })
 it('bounds persistent local failures across a day without discarding the original payload',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const bundle=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,bundle,state,true)
   s.clients[0].uploadPending.mockRejectedValue(new VectorCacheTransportError('http',404))
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(24*60*60_000-1)
   const count=s.clients[0].uploadPending.mock.calls.length
   expect(count).toBeGreaterThan(2);expect(count).toBeLessThanOrEqual(12)
   expect(s.db.prepare('SELECT attempts,payload_json FROM vector_upload_queue').get()).toEqual({attempts:count,payload_json:JSON.stringify(bundle)})
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it.each(['eligible', 'legacy', 'no-method'] as const)('avoids starving existing healthy rows throughout a rejected queue (%s)', async mode => {
  const s = setup(false)
  vi.useFakeTimers()
  try {
   const state = (await s.owner.prepare())!
   const add = s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))")
   const badCount = mode === 'eligible' ? 410 : 100
   const healthy = [Math.floor(badCount / 2), badCount + 1].map(i => 'row-' + i)
   for (let i = 0; i < badCount + 2; i++) {
    const row = { ...node, id: 'row-' + i }
    add.run(row.id, row.content)
    commitVectorBundle(s.db, createVectorBundle(row, state.selection.profile, [new Float32Array([1, 0, 0])]), state, true)
   }
   const parents = vi.fn(async (keys: VectorCacheKey[]) => mode === 'legacy' ? null : keys.map(k => healthy.includes(k.nodeId)))
   if (mode !== 'no-method') Object.assign(s.clients[0], { parents })
   s.clients[0].uploadPending.mockImplementation(async (sent: PendingVectorUpload, current: VectorRuntimeState) => {
    if (!healthy.includes(sent.nodeId)) throw new VectorCacheTransportError('http', 404)
    s.remote.set(sent.nodeId, JSON.parse(sent.payloadJson) as VectorBundle)
    return acknowledgeVectorUpload(s.db, current, sent)
   })
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(mode === 'eligible' ? 5_000 : 110 * 60_000)
   expect([...s.remote.keys()]).toEqual(healthy)
   expect(s.db.prepare('SELECT COUNT(*) FROM vector_upload_queue').pluck().get()).toBe(badCount)
   if (mode === 'eligible') {
    expect(parents).toHaveBeenCalledTimes(3)
    expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(4)
   } else expect(parents).toHaveBeenCalledTimes(mode === 'legacy' ? 1 : 0)
   expect(getEmbedding).not.toHaveBeenCalled()
  } finally { s.owner.dispose(); s.db.close(); vi.useRealTimers() }
 })

 it('lets confirmed or newly queued snapshots bypass a backlog of rejected uploads',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const enqueue=(id:string)=>{
    const n={...node,id}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
    return n
   }
   for(let i=0;i<100;i++)enqueue('rejected-'+i)
   Object.assign(s.clients[0], { parents: async (keys: VectorCacheKey[]) => keys.map(() => false) })
   const confirmed=enqueue('confirmed')
   const before=enqueue('confirmed-first')
   captureVectorParentSync(s.db)!([before])
   s.clients[0].uploadPending.mockImplementation(async(sent:PendingVectorUpload,state:VectorRuntimeState)=>{
    if(sent.nodeId.startsWith('rejected-'))throw new VectorCacheTransportError('http',404)
    s.remote.set(sent.nodeId,JSON.parse(sent.payloadJson) as VectorBundle)
    return acknowledgeVectorUpload(s.db,state,sent)
   })
   s.owner.kick();await vi.advanceTimersByTimeAsync(1_000)
   expect([...s.remote.keys()]).toEqual(['confirmed-first'])
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(3)
   captureVectorParentSync(s.db)!([{...confirmed,archived:'0',is_superseded:'false'}])
   enqueue('fresh')
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(1_000)
   expect([...s.remote.keys()]).toEqual(['confirmed-first','confirmed','fresh'])
   await vi.advanceTimersByTimeAsync(59*60_000)
   expect(s.clients[0].uploadPending.mock.calls.length).toBeLessThan(25)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(100)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('bounds retries even if every parent was confirmed but every vector is rejected',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const rows=Array.from({length:100},(_,i)=>({...node,id:'queued-'+i}))
   const insert=s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))")
   for(const row of rows){
    insert.run(row.id,row.content)
    commitVectorBundle(s.db,createVectorBundle(row,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   captureVectorParentSync(s.db)!(rows)
   s.clients[0].uploadPending.mockRejectedValue(new VectorCacheTransportError('http',400))
   s.owner.kick();await vi.advanceTimersByTimeAsync(59_999)
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(2)
   await vi.advanceTimersByTimeAsync(59*60_000)
   // Keep the burst limit even when every row is marked as priority.
   // Untried rows still get their first opportunity at the old rate.
   expect(s.clients[0].uploadPending.mock.calls.length).toBe(60)
   expect(s.db.prepare('SELECT MAX(attempts) FROM vector_upload_queue').pluck().get()).toBe(1)
   await vi.advanceTimersByTimeAsync(40*60_000)
   expect(s.db.prepare('SELECT MIN(attempts) FROM vector_upload_queue').pluck().get()).toBe(1)
   s.clients[0].uploadPending.mockClear()
   await vi.advanceTimersByTimeAsync(60*60_000)
   expect(s.clients[0].uploadPending.mock.calls.length).toBeLessThan(25)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(100)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it.each([true, null, 'existing'] as const)('does not starve a valid quota replacement (hint=%s)', async hint => {
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   for(let i=0;i<101;i++){
    const n={...node,id:i===100?'good':'bad-'+String(i).padStart(3,'0')}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   Object.assign(s.clients[0], { parents: vi.fn(async (keys: VectorCacheKey[], _state, _signal, existing) => {
    expect(existing).toBe(true)
    return keys.map(k => hint === 'existing' ? k.nodeId === 'good' : hint)
   }) })
   s.clients[0].uploadPending.mockImplementation(async(sent:PendingVectorUpload,current:VectorRuntimeState)=>{
    if(sent.nodeId.startsWith('bad-'))throw new VectorCacheTransportError('http',409)
    s.remote.set(sent.nodeId,JSON.parse(sent.payloadJson) as VectorBundle)
    return acknowledgeVectorUpload(s.db,current,sent)
   })
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(hint === 'existing' ? 1_000 : 120 * 60_000)
   expect(s.remote.has('good')).toBe(true)
   if (hint === 'existing') expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(3)
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it.each([true, false])('rechecks the backlog on a change of probe mode (quota first=%s)', async first => {
  const s = setup(false)
  vi.useFakeTimers()
  try {
   const state = (await s.owner.prepare())!
   const insert = s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))")
   for (let i = 0; i <= 100; i++) {
    const n = { ...node, id: i === 100 ? 'good' : 'bad-' + i }
    insert.run(n.id, n.content)
    commitVectorBundle(s.db, createVectorBundle(n, state.selection.profile, [new Float32Array([1,0,0])]), state, true)
   }
   const parents = vi.fn(async (keys: VectorCacheKey[], _state: unknown, _signal: unknown, existing: boolean) =>
    keys.map(k => existing !== first && k.nodeId === 'good'))
   Object.assign(s.clients[0], { parents })
   s.clients[0].uploadPending.mockImplementation(async (sent: PendingVectorUpload, current: VectorRuntimeState) => {
    if (sent.nodeId !== 'good') {
     const firstPair = sent.nodeId === 'bad-0' || sent.nodeId === 'bad-1'
     throw new VectorCacheTransportError('http', firstPair === first ? 409 : 404)
    }
    s.remote.set(sent.nodeId, JSON.parse(sent.payloadJson) as VectorBundle)
    return acknowledgeVectorUpload(s.db, current, sent)
   })
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(3 * 60_000)
   expect(parents.mock.calls.map(call => call[3])).toEqual([first, !first])
   expect(s.remote.has('good')).toBe(true)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(100)
  } finally { s.owner.dispose(); s.db.close(); vi.useRealTimers() }
 })

 it('does not requeue authority bytes after the old page saw a miss before a later slice adopted the cloud first writer',async()=>{
  const s=setup(false)
  try{
   const state=(await s.owner.prepare())!
   const target={...node,id:'z'}
   for(let i=0;i<11;i++){
    const n=i===10?target:{...node,id:'b'+String(i).padStart(2,'0')}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   await s.owner.runBatch()
   const authority=createVectorBundle(target,state.selection.profile,[new Float32Array([0,1,0])])
   s.remote.set(target.id,authority)
   await s.owner.runBatch()
   expect(readCompatibleVectorBundle(s.db,target.id,state)?.checksum).toBe(authority.checksum)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(0)
  }finally{s.owner.dispose();s.db.close()}
 })
 it.each(['account','model','shutdown'])('ignores a late parents result after %s change',async change=>{
  const s=setup(false)
  let entered!:()=>void;let release!:(v:(boolean|null)[])=>void
  const ready=new Promise<void>(resolve=>{entered=resolve})
  try{
   const state=(await s.owner.prepare())!
   for(let i=0;i<5;i++){
    const n={...node,id:'queued-'+i}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   s.clients[0].uploadPending.mockRejectedValue(new VectorCacheTransportError('http',404))
   Object.assign(s.clients[0],{parents:vi.fn(()=>new Promise<(boolean|null)[]>(resolve=>{release=resolve;entered()}))})
   const work=s.owner.runBatch();await ready
   const before=s.db.prepare('SELECT * FROM vector_upload_queue').all()
   if(change==='account'){s.deps.accountId=()=> 'account-b';await s.owner.prepare()}
   if(change==='model'){s.config.embedding.provider='vertex';await s.owner.prepare()}
   if(change==='shutdown'){
    s.owner.dispose();s.db.close()
    const prepare=vi.spyOn(s.db,'prepare')
    try{release([true,true,true]);await work;expect(prepare).not.toHaveBeenCalled()}finally{prepare.mockRestore()}
   }else{
    release([true,true,true]);await work
    expect(s.db.prepare('SELECT * FROM vector_upload_queue').all()).toEqual(before)
   }
  }finally{s.owner.dispose();if(s.db.open)s.db.close()}
 })

 it('parks only explicitly rejected inputs even after dirty is cleared and resumes on a matching parent receipt',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const bundle=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,bundle,state,true)
   s.db.exec('DELETE FROM cloud_dirty')
   captureVectorParentSync(s.db)!([node],[{id:node.id,reason:'quota_exhausted'}])
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(30*60_000)
   expect(s.clients[0].uploadPending).not.toHaveBeenCalled()
   expect(s.clients[0].lookup).not.toHaveBeenCalled()
   expect(s.db.prepare('SELECT checksum FROM vector_upload_queue').get()).toEqual({checksum:bundle.checksum})
   captureVectorParentSync(s.db)!([{...node,content:'older input'}])
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[0].uploadPending).not.toHaveBeenCalled()
   captureVectorParentSync(s.db)!([node])
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.remote.get(node.id)).toEqual(bundle)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('does not let a parked head hide a later valid upload and releases it after registration',async()=>{
  const s=setup(false)
  try{
   const state=(await s.owner.prepare())!
   for(let i=0;i<11;i++){
    const n={...node,id:'n'+i}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    if(i<10)s.db.prepare("INSERT INTO cloud_sync_excluded VALUES('nodes',?,'device_not_registered',datetime('now'))").run(n.id)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   await s.owner.runBatch()
   expect([...s.remote.keys()]).toEqual(['n10'])
   s.db.prepare("DELETE FROM cloud_sync_excluded WHERE id='n0'").run()
   captureVectorParentSync(s.db)!([{...node,id:'n0'}])
   await s.owner.runBatch()
   expect([...s.remote.keys()]).toEqual(['n10','n0'])
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(9)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('ignores a parent response captured before a sign-out and return to the same account',async()=>{
  const s=setup(false)
  try{
   const state=(await s.owner.prepare())!
   commitVectorBundle(s.db,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   const old=captureVectorParentSync(s.db)!
   old([node],[{id:node.id,reason:'server_newer'}])
   await s.owner.runBatch()
   const waiting=s.db.prepare('SELECT retry_after FROM vector_upload_queue').pluck().get()
   expect(waiting).toBeGreaterThan(Date.now())
   s.deps.accountId=()=> 'account-b';await s.owner.prepare()
   s.deps.accountId=()=> 'account-a';await s.owner.prepare()
   old([node])
   expect(s.db.prepare('SELECT retry_after FROM vector_upload_queue').pluck().get()).toBe(waiting)
   captureVectorParentSync(s.db)!([node])
   expect(s.db.prepare('SELECT retry_after FROM vector_upload_queue').pluck().get()).toBe(PARENT_CONFIRMED_READY)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('keeps the parent write intact on missing schema, invalid runtime and failed vector bookkeeping',async()=>{
  const db=new Database(':memory:')
  try{
   expect(captureVectorParentSync(db)).toBeUndefined()
   db.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT); INSERT INTO metadata VALUES ('vector.runtime.v1','broken')")
   expect(captureVectorParentSync(db)).toBeUndefined()
  }finally{db.close()}
  const s=setup(false)
  try{
   const state=(await s.owner.prepare())!
   commitVectorBundle(s.db,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   const finish=captureVectorParentSync(s.db)!
   finish([node],[{id:node.id,reason:'server_newer'}]);await s.owner.runBatch()
   s.db.exec("CREATE TRIGGER fail_retry BEFORE UPDATE ON vector_upload_queue BEGIN SELECT RAISE(ABORT,'fixture'); END")
   s.db.transaction(()=>{
    s.db.exec("UPDATE nodes SET heat=0.5 WHERE id='a'")
    finish([node])
   })()
   expect(s.db.prepare("SELECT heat FROM nodes WHERE id='a'").pluck().get()).toBe(0.5)
   expect(s.db.prepare('SELECT retry_after FROM vector_upload_queue').pluck().get()).toBeGreaterThan(Date.now())
   s.db.exec('DROP TRIGGER fail_retry')
   finish([node])
   expect(s.db.prepare('SELECT retry_after FROM vector_upload_queue').pluck().get()).toBe(PARENT_CONFIRMED_READY)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('allows one early retry after a confirmed parent, not one per replay of the same echo',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   commitVectorBundle(s.db,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   const finish=captureVectorParentSync(s.db)!
   s.clients[0].uploadPending.mockRejectedValue(new VectorCacheTransportError('http',404))
   await s.owner.runBatch()
   finish([node]);await s.owner.runBatch()
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(2)
   const delayed=s.db.prepare('SELECT attempts,retry_after FROM vector_upload_queue').get()
   for(let i=0;i<5;i++){finish([node]);await s.owner.runBatch()}
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(2)
   expect(s.db.prepare('SELECT attempts,retry_after FROM vector_upload_queue').get()).toEqual(delayed)
   s.db.prepare('UPDATE nodes SET edit_seq=edit_seq+1 WHERE id=?').run(node.id)
   finish([node]);await s.owner.runBatch()
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(3)
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('does no parent bookkeeping when signed out or when the successful batch has no queued vectors',async()=>{
  const s=setup(false)
  try{
   await s.owner.prepare()
   const transaction=vi.spyOn(s.db,'transaction')
   try{captureVectorParentSync(s.db)!([node]);expect(transaction).not.toHaveBeenCalled()}finally{transaction.mockRestore()}
   s.deps.accountId=()=>null;await s.owner.prepare()
   expect(captureVectorParentSync(s.db)).toBeUndefined()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('respects an account rate limit across model switches but keeps another account independent',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   commitVectorBundle(s.db,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   const deadline=Date.now()+900_000
   s.clients[0].uploadPending.mockRejectedValueOnce(new VectorCacheTransportError('http',429,deadline))
   await s.owner.runBatch()
   s.deps.accountId=()=> 'account-b';await s.owner.runBatch()
   expect(s.clients[1].lookup).toHaveBeenCalledTimes(1)
   s.deps.accountId=()=> 'account-a';s.config.embedding.provider='vertex';await s.owner.runBatch()
   expect(s.clients[2].lookup).not.toHaveBeenCalled()
   s.config.embedding.provider='gemini';vi.setSystemTime(deadline-1);await s.owner.runBatch()
   expect(s.clients[3].uploadPending).not.toHaveBeenCalled()
   vi.setSystemTime(deadline);await s.owner.runBatch()
   expect(s.clients[3].uploadPending).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT account_id FROM vector_upload_queue').all()).toEqual([{account_id:'account-b'}])
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('uses a fresh matching lookup to clear a lost upload response but never reuses a cached receipt to acknowledge',async()=>{
  const s=setup(false)
  try{
   const state=(await s.owner.prepare())!
   const bundle=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   s.remote.set(node.id,bundle)
   const enqueue=()=>{
    commitVectorBundle(s.db,bundle,state,true)
    s.db.prepare('UPDATE vector_upload_queue SET attempts=1,retry_after=?').run(Date.now()+60_000)
   }
   enqueue();await s.owner.runBatch();await s.owner.runBatch()
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(0)
   enqueue();s.owner.kick(true);await new Promise(resolve=>setImmediate(resolve))
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(1)
   expect(s.clients[0].uploadPending).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('checks whether an ambiguous upload reached the server before transmitting its bytes again',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const bundle=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,bundle,state,true)
   s.clients[0].uploadPending.mockImplementationOnce(async()=>{
    s.remote.set(node.id,bundle)
    throw new VectorCacheTransportError('http',503)
   })
   s.owner.kick();await vi.advanceTimersByTimeAsync(60_100)
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(1)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(0)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('waits between non-builder misses across restart but checks a changed input immediately',async()=>{
  const s=setup(false);vi.useFakeTimers()
  const next=new DesktopVectorSync(s.db,s.deps)
  try{
   s.owner.setAvailabilityWatch(true);next.setAvailabilityWatch(true)
   const state=(await s.owner.prepare())!
   s.owner.kick();await vi.advanceTimersByTimeAsync(60*60_000-1)
   expect(s.clients[0].lookup.mock.calls.length).toBeLessThanOrEqual(6)
   s.owner.dispose();next.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[1].lookup).not.toHaveBeenCalled()
   const fresh={...node,content:'Newly edited'}
   const bundle=createVectorBundle(fresh,state.selection.profile,[new Float32Array([1,0,0])])
   s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run(fresh.content,node.id);s.remote.set(node.id,bundle)
   next.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[1].lookup).toHaveBeenCalledTimes(1)
   expect(readCompatibleVectorBundle(s.db,node.id,readVectorRuntime(s.db)!)).toEqual(bundle)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();next.dispose();s.db.close();vi.useRealTimers()}
 })
 it('keeps one-minute fallback polling by default and resumes it on watch expiry without postponing a nearer timer',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   s.owner.kick();await vi.advanceTimersByTimeAsync(120_100)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(3)
   s.owner.setAvailabilityWatch(true);s.owner.kick(true)
   await vi.advanceTimersByTimeAsync(200_000)
   const count=s.clients[0].lookup.mock.calls.length
   expect(count).toBe(6)
   s.owner.setAvailabilityWatch(false);await vi.advanceTimersByTimeAsync(39_000)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(count)
   await vi.advanceTimersByTimeAsync(1_200)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(count+1)
   await vi.advanceTimersByTimeAsync(60_100)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(count+2)
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('coalesces availability hints and downloads the newly published vector without a model call',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   s.owner.setAvailabilityWatch(true)
   s.owner.kick();await vi.advanceTimersByTimeAsync(100)
   for(let i=0;i<100;i++)s.owner.notifyAvailable()
   await vi.advanceTimersByTimeAsync(14_999)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(2)
   const bundle=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   s.remote.set(node.id,bundle);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(3)
   expect(s.clients[0].download).toHaveBeenCalledTimes(1)
   expect(readCompatibleVectorBundle(s.db,node.id,state)).toEqual(bundle)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('does not let a late miss overwrite an availability hint received during the same lookup',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const b=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   s.owner.setAvailabilityWatch(true)
   s.clients[0].lookup.mockImplementationOnce(async()=>{s.remote.set(node.id,b);s.owner.notifyAvailable();return []})
   s.owner.kick();await vi.advanceTimersByTimeAsync(100)
   expect(readCompatibleVectorBundle(s.db,node.id,state)).toEqual(b)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(2)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('honors a pre-start availability hint but preserves other scopes and a server throttle',async()=>{
  const s=setup(false);vi.useFakeTimers()
  const next=new DesktopVectorSync(s.db,s.deps)
  try{
   s.owner.setAvailabilityWatch(true);s.owner.kick()
   await vi.advanceTimersByTimeAsync(100);s.owner.dispose()
   const other='vector.lookup_retry:["other","account-b","other"]:n'
   s.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(other,'{}')
   const state=(await next.prepare())!
   next.setAvailabilityWatch(true)
   s.clients[1].lookup.mockRejectedValueOnce(new VectorCacheTransportError('http',429,Date.now()+600_000))
   next.notifyAvailable();next.kick()
   await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[1].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT value FROM metadata WHERE key=?').pluck().get(other)).toBe('{}')
   s.remote.set(node.id,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]))
   next.notifyAvailable();await vi.advanceTimersByTimeAsync(599_000)
   expect(s.clients[1].lookup).toHaveBeenCalledTimes(1)
   await vi.advanceTimersByTimeAsync(1_100)
   expect(s.clients[1].download).toHaveBeenCalledTimes(1)
  }finally{next.dispose();s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('generates on the builder and transfers to a non-builder without a second model call',async()=>{
  const a=setup(true);const b=setup(false,a.remote)
  try{
   await a.owner.runBatch();expect(getEmbedding).toHaveBeenCalledTimes(1)
   await a.owner.runBatch();expect(a.remote.size).toBe(1)
   await b.owner.runBatch();expect(getEmbedding).toHaveBeenCalledTimes(1)
   expect(readCompatibleVectorBundle(b.db,node.id,readVectorRuntime(b.db)!)).toEqual(a.remote.get(node.id))
  }finally{a.owner.dispose();b.owner.dispose();a.db.close();b.db.close()}
 })
 it('advances past a non-builder cache miss rather than starving later nodes',async()=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact','Later synthetic',datetime('now'),datetime('now'))").run()
   const later=createVectorBundle({id:'z',content:'Later synthetic',title:null},state.selection.profile,[new Float32Array([0,1,0])])
   s.remote.set('z',later);await s.owner.runBatch()
   expect(getEmbedding).not.toHaveBeenCalled();expect(readCompatibleVectorBundle(s.db,'z',readVectorRuntime(s.db)!)).toEqual(later)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('keeps transferring later nodes when one download repeatedly fails and retries it after backoff',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const later={...node,id:'z'}
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(later.id,later.content)
   for(const n of [node,later])s.remote.set(n.id,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]))
   let failing=true
   s.clients[0].download.mockImplementation(async(k:VectorCacheKey)=>{
    if(k.nodeId===node.id&&failing)throw new Error('Synthetic unavailable bundle')
    return s.remote.get(k.nodeId)
   })
   s.owner.kick()
   await vi.advanceTimersByTimeAsync(60_100)
   expect(readCompatibleVectorBundle(s.db,later.id,state)).toEqual(s.remote.get(later.id))
   expect(readCompatibleVectorBundle(s.db,node.id,state)).toBeNull()
   failing=false
   await vi.advanceTimersByTimeAsync(60_100)
   expect(readCompatibleVectorBundle(s.db,node.id,state)).toEqual(s.remote.get(node.id))
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('restores projections before an interrupted cursor when switching back to the previous model',async()=>{
  const s=setup(false);try{
   const first=(await s.owner.prepare())!
   s.remote.set(node.id,createVectorBundle(node,first.selection.profile,[new Float32Array([1,0,0])]))
   await s.owner.runBatch()
   expect(s.db.prepare('SELECT node_id FROM node_segments').get()).toEqual({node_id:node.id})
   s.config.embedding.provider='vertex';await s.owner.prepare()
   expect(s.db.prepare('SELECT node_id FROM node_segments').get()).toBeUndefined()
   s.config.embedding.provider='gemini'
   for(let i=0;i<3;i++)if(!await s.owner.runBatch())break
   expect(s.db.prepare('SELECT node_id FROM node_segments').get()).toEqual({node_id:node.id})
   expect(s.clients.at(-1)!.download).not.toHaveBeenCalled()
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('restores saved projections during account throttling and still looks up unverified nodes when it expires',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const first=(await s.owner.prepare())!
   const cached=createVectorBundle(node,first.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,cached,first,true)
   const other={...node,id:'z',content:'Remote only'}
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(other.id,other.content)
   const remote=createVectorBundle(other,first.selection.profile,[new Float32Array([0,1,0])])
   s.remote.set(other.id,remote)
   const deadline=Date.now()+900_000
   s.clients[0].uploadPending.mockRejectedValueOnce(new VectorCacheTransportError('http',429,deadline))
   await s.owner.runBatch()
   const queue=s.db.prepare('SELECT * FROM vector_upload_queue').all()
   s.config.embedding.provider='vertex';await s.owner.runBatch()
   expect(s.db.prepare('SELECT count(*) FROM node_segments').pluck().get()).toBe(0)
   s.config.embedding.provider='gemini'
   for(let i=0;i<3;i++)await s.owner.runBatch()
   expect(readCompatibleVectorBundle(s.db,node.id,readVectorRuntime(s.db)!)).toEqual(cached)
   expect(s.db.prepare('SELECT node_id FROM node_segments').all()).toEqual([{node_id:node.id}])
   expect(s.db.prepare('SELECT id FROM nodes_vec').pluck().get()).toBe(node.id+'#0')
   expect(s.db.prepare('SELECT * FROM vector_upload_queue').all()).toEqual(queue)
   expect(s.db.prepare("SELECT count(*) FROM metadata WHERE key GLOB 'vector.remote_receipt:*' OR key GLOB 'vector.scan:*'").pluck().get()).toBe(0)
   for(const client of s.clients.slice(1)){
    expect(client.uploadPending).not.toHaveBeenCalled()
    expect(client.lookup).not.toHaveBeenCalled()
    expect(client.download).not.toHaveBeenCalled()
   }
   expect(getEmbedding).not.toHaveBeenCalled()
   vi.setSystemTime(deadline);await s.owner.runBatch()
   expect(s.clients[2].uploadPending).toHaveBeenCalledTimes(1)
   expect(s.clients[2].lookup.mock.calls[0][0]).toEqual([key(remote)])
   expect(readCompatibleVectorBundle(s.db,other.id,readVectorRuntime(s.db)!)).toEqual(remote)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('repairs a missing segment in the unchanged profile only once per wait using bounded local slices',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   for(let i=0;i<12;i++){
    const n={...node,id:'saved-'+i}
    s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))").run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,i===0)
   }
   s.db.exec("DELETE FROM nodes_vec; UPDATE nodes SET content='Changed' WHERE id='saved-9'")
   s.clients[0].uploadPending.mockRejectedValueOnce(new VectorCacheTransportError('http',429,Date.now()+900_000))
   s.owner.kick();await vi.advanceTimersByTimeAsync(1)
   expect(s.db.prepare('SELECT count(*) FROM nodes_vec').pluck().get()).toBe(10)
   await vi.advanceTimersByTimeAsync(100)
   expect(s.db.prepare('SELECT count(*) FROM nodes_vec').pluck().get()).toBe(11)
   expect(s.db.prepare("SELECT id FROM nodes_vec WHERE id='saved-9#0'").get()).toBeUndefined()
   const prepare=vi.spyOn(s.db,'prepare')
   try{
    s.owner.kick(true);await vi.advanceTimersByTimeAsync(300_000)
    expect(prepare.mock.calls.some(([sql])=>sql.includes('SELECT bundle_json FROM vector_bundles'))).toBe(false)
    expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(1)
    expect(s.clients[0].lookup).not.toHaveBeenCalled()
    expect(s.clients[0].download).not.toHaveBeenCalled()
    expect(getEmbedding).not.toHaveBeenCalled()
    s.owner.dispose();s.db.close();prepare.mockClear()
    await vi.advanceTimersByTimeAsync(900_000)
    expect(prepare).not.toHaveBeenCalled()
   }finally{prepare.mockRestore()}
  }finally{s.owner.dispose();if(s.db.open)s.db.close();vi.useRealTimers()}
 })
 it('repairs local bytes before the next network retry when lookup itself starts the throttle',async()=>{
  const s=setup(true);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const cached=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,cached,state,false);s.db.exec('DELETE FROM nodes_vec')
   s.remote.set(node.id,cached)
   s.clients[0].lookup.mockRejectedValueOnce(new VectorCacheTransportError('http',429))
   s.owner.kick();await vi.advanceTimersByTimeAsync(100)
   expect(s.db.prepare('SELECT id FROM nodes_vec').pluck().get()).toBe(node.id+'#0')
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT count(*) FROM vector_upload_queue').pluck().get()).toBe(0)
   await vi.advanceTimersByTimeAsync(60_000)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(2)
   expect(s.clients[0].download).not.toHaveBeenCalled()
   expect(s.clients[0].uploadPending).not.toHaveBeenCalled()
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it.each(['finishing','idle'])('drains ready uploads in bounded batches while the scan is %s',async stage=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!
   s.remote.set(node.id,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]))
   await s.owner.runBatch()
   if(stage==='idle')await s.owner.runBatch()
   const insert=s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))")
   for(let i=10;i>=0;i--){
    const n={...node,id:String(i)};insert.run(n.id,n.content)
    commitVectorBundle(s.db,createVectorBundle(n,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   }
   const more=await s.owner.runBatch()
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(10)
   expect(more).toBe(true)
   expect(s.db.prepare('SELECT node_id FROM vector_upload_queue').all()).toEqual([{node_id:'0'}])
   await s.owner.runBatch()
   expect(s.db.prepare('SELECT COUNT(*) AS n FROM vector_upload_queue').get()).toEqual({n:0})
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('scans once for an idle change and preserves another change arriving during lookup',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   s.owner.setAvailabilityWatch(true)
   const insert=s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES (?,'fact',?,datetime('now'),datetime('now'))")
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
   insert.run('b','Idle change')
   s.clients[0].lookup.mockImplementationOnce(async()=>{insert.run('0','Before the active cursor');s.owner.kick(true);return []})
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(3)
   expect(s.clients[0].lookup.mock.calls[2][0]).toEqual([expect.objectContaining({nodeId:'0'})])
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('does not treat an edit during generation as a provider failure or stall unrelated nodes',async()=>{
  const s=setup(true);try{
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact','Later synthetic',datetime('now'),datetime('now'))").run()
   vi.mocked(getEmbedding).mockImplementationOnce(async()=>{
    s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run('Changed during generation',node.id)
    return new Float32Array([1,0,0])
   })
   await s.owner.runBatch()
   expect(s.db.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key GLOB 'vector.generate_retry:*'").get()).toEqual({n:0})
   expect(readCompatibleVectorBundle(s.db,'z',readVectorRuntime(s.db)!)).not.toBeNull()
   expect(readCompatibleVectorBundle(s.db,node.id,readVectorRuntime(s.db)!)).toBeNull()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('does not apply an old model failure cooldown to the newly selected model',async()=>{
  const s=setup(true);try{
   vi.mocked(getEmbedding).mockResolvedValueOnce(null)
   await s.owner.runBatch()
   s.config.embedding.provider='vertex'
   await s.owner.runBatch()
   expect(readCompatibleVectorBundle(s.db,node.id,readVectorRuntime(s.db)!)).not.toBeNull()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('keeps an intact pending projection during backoff and still repairs a missing segment',async()=>{
  const s=setup(false);vi.useFakeTimers()
  try{
   const state=(await s.owner.prepare())!
   const local=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   commitVectorBundle(s.db,local,state,true)
   const retryAfter=Date.now()+60_000
   s.clients[0].uploadPending.mockRejectedValueOnce(new VectorCacheTransportError('http',409))
   s.db.exec("CREATE TABLE fixture_writes(n INTEGER); INSERT INTO fixture_writes VALUES(0); CREATE TRIGGER count_bundle_write AFTER UPDATE ON vector_bundles BEGIN UPDATE fixture_writes SET n=n+1; END")
   await s.owner.runBatch();await s.owner.runBatch()
   expect(s.db.prepare('SELECT n FROM fixture_writes').get()).toEqual({n:0})
   s.db.prepare('DELETE FROM nodes_vec WHERE id=?').run(node.id+'#0')
   s.owner.kick(true);await vi.advanceTimersByTimeAsync(100)
   expect(s.db.prepare('SELECT n FROM fixture_writes').get()).toEqual({n:1})
   expect(s.db.prepare('SELECT id FROM nodes_vec').get()).toEqual({id:node.id+'#0'})
   expect(s.db.prepare('SELECT attempts,retry_after FROM vector_upload_queue').get()).toEqual({attempts:1,retry_after:retryAfter})
   expect(s.clients[0].uploadPending).toHaveBeenCalledTimes(1)
   await vi.advanceTimersByTimeAsync(60_000)
   expect(s.remote.get(node.id)).toEqual(local)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close();vi.useRealTimers()}
 })
 it('does not throttle the current upload queue when a pending snapshot was replaced during token refresh',async()=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!
   const next=createVectorBundle(node,state.selection.profile,[new Float32Array([0,1,0])])
   commitVectorBundle(s.db,createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]),state,true)
   s.clients[0].uploadPending.mockImplementationOnce(async()=>{
    commitVectorBundle(s.db,next,state,true)
    throw new VectorCacheTransportError('stale')
   })
   await s.owner.runBatch()
   expect(s.db.prepare('SELECT checksum,attempts,retry_after FROM vector_upload_queue').get()).toEqual({checksum:next.checksum,attempts:0,retry_after:0})
   await s.owner.runBatch()
   expect(s.remote.get(node.id)).toEqual(next)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('does not clear a newer pending upload with an older lookup response',async()=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!
   const old=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])])
   const authority=createVectorBundle(node,state.selection.profile,[new Float32Array([0,1,0])])
   const newer=createVectorBundle(node,state.selection.profile,[new Float32Array([0,0,1])])
   commitVectorBundle(s.db,old,state,true);s.db.prepare('UPDATE vector_upload_queue SET retry_after=?').run(Date.now()+60_000)
   s.remote.set(node.id,authority)
   s.clients[0].download.mockImplementationOnce(async()=>{commitVectorBundle(s.db,newer,state,true);return authority})
   await s.owner.runBatch()
   expect(s.db.prepare('SELECT checksum FROM vector_upload_queue').get()).toEqual({checksum:newer.checksum})
   expect(readCompatibleVectorBundle(s.db,node.id,state)).toEqual(newer)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('an older owner cannot invalidate the replacement owner during disposal',async()=>{
  const s=setup(false);const next=new DesktopVectorSync(s.db,s.deps)
  try{
   const first=(await s.owner.prepare())!;const second=(await next.prepare())!
   expect(first.epoch).not.toBe(second.epoch);s.owner.dispose()
   expect(readVectorRuntime(s.db)?.epoch).toBe(second.epoch)
   await next.runBatch();expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();next.dispose();s.db.close()}
 })
 it('stops before touching SQLite after a late download and database close',async()=>{
  const s=setup(false);let release!:(value:VectorBundle)=>void;let entered!:()=>void
  const ready=new Promise<void>(resolve=>{entered=resolve})
  try{
   const state=(await s.owner.prepare())!;const remote=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,remote)
   s.clients[0].download.mockImplementationOnce(()=>new Promise<VectorBundle>(resolve=>{release=resolve;entered()}))
   const work=s.owner.runBatch();await ready;s.owner.dispose();s.db.close()
   const prepare=vi.spyOn(s.db,'prepare');release(remote);await work;expect(prepare).not.toHaveBeenCalled();prepare.mockRestore()
  }finally{s.owner.dispose();if(s.db.open)s.db.close()}
 })
 it('drops old work after a configuration epoch change during generation',async()=>{
  const s=setup(true);try{
   vi.mocked(getEmbedding).mockImplementationOnce(async()=>{s.config.embedding.dimensions=4;await refreshDesktopVectorRuntime(s.db,s.deps);return new Float32Array([1,0,0])})
   await s.owner.runBatch()
   expect(s.db.prepare('SELECT COUNT(*) AS n FROM vector_bundles').get()).toEqual({n:0})
  }finally{s.owner.dispose();s.db.close()}
 })
 it('keeps requested cloud mode waiting when authentication is unavailable',async()=>{
  const s=setup(false);s.deps.accountId=()=>null
  try{
   const state=await s.owner.prepare()
   expect(state).toMatchObject({syncEnabled:false,awaitingDesktopAuth:true,accountId:null})
   await s.owner.runBatch();expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('generates an unshareable local profile without creating a cloud client',async()=>{
  const s=setup(false);s.config.embedding.provider='ollama';s.config.embedding.model='synthetic-local'
  try{
   await s.owner.runBatch()
   expect(s.clients).toHaveLength(0);expect(getEmbedding).toHaveBeenCalledTimes(1)
   expect(readCompatibleVectorBundle(s.db,node.id,readVectorRuntime(s.db)!)).not.toBeNull()
   expect(s.db.prepare('SELECT COUNT(*) AS n FROM vector_upload_queue').get()).toEqual({n:0})
  }finally{s.owner.dispose();s.db.close()}
 })
 it('continues to a valid node after an oversized first node',async()=>{
  const s=setup(true);try{
   s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run('x'.repeat(60_000),node.id)
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact','Valid synthetic',datetime('now'),datetime('now'))").run()
   await s.owner.runBatch()
   expect(getEmbedding).toHaveBeenCalledTimes(1)
   expect(readCompatibleVectorBundle(s.db,'z',readVectorRuntime(s.db)!)).not.toBeNull()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('node-level retry stops a repeatedly failing first node from starving later nodes',async()=>{
  const s=setup(true);let now=Date.now();const clock=vi.spyOn(Date,'now').mockImplementation(()=>now)
  try{
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact','Valid synthetic',datetime('now'),datetime('now'))").run()
   vi.mocked(getEmbedding).mockImplementation(async text=>text===node.content?null:new Float32Array([1,0,0]))
   await s.owner.runBatch();await s.owner.runBatch();now+=61_000;await s.owner.runBatch()
   expect(readCompatibleVectorBundle(s.db,'z',readVectorRuntime(s.db)!)).not.toBeNull()
  }finally{clock.mockRestore();s.owner.dispose();s.db.close()}
 })
 it('allows foreground local Ollama generation while cloud authentication is absent',async()=>{
  const s=setup(false);s.config.embedding.provider='ollama';s.config.embedding.model='synthetic-local';s.deps.accountId=()=>null
  try{
   const state=await s.owner.prepare();expect(state?.awaitingDesktopAuth).toBe(false)
   const {generateNodeVectorBundle}=await import('../../src/embedding/generate-node.js')
   expect(await generateNodeVectorBundle(s.db,node.id,s.config,{foreground:true})).toBe(1)
   expect(s.clients).toHaveLength(0)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('rotates past a node whose provider output throws bundle validation',async()=>{
  const s=setup(true);let now=Date.now();const clock=vi.spyOn(Date,'now').mockImplementation(()=>now)
  try{
   s.db.prepare("INSERT INTO nodes(id,type,content,created,updated) VALUES ('z','fact','Valid synthetic',datetime('now'),datetime('now'))").run()
   vi.mocked(getEmbedding).mockImplementation(async text=>text===node.content?new Float32Array([0,0,0]):new Float32Array([1,0,0]))
   await s.owner.runBatch();await s.owner.runBatch();now+=61_000;await s.owner.runBatch()
   expect(readCompatibleVectorBundle(s.db,'z',readVectorRuntime(s.db)!)).not.toBeNull()
  }finally{clock.mockRestore();s.owner.dispose();s.db.close()}
 })
 it('reuses checked remote availability without rewriting a ready index or extending its proof',async()=>{
  const s=setup(false);let clock:ReturnType<typeof vi.spyOn>|undefined
  try{
   const state=(await s.owner.prepare())!;const b=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,b)
   await s.owner.runBatch();await s.owner.runBatch()
   const proof=s.db.prepare("SELECT value FROM metadata WHERE key LIKE 'vector.remote_receipt:%'").get()
   s.db.exec('CREATE TABLE fixture_writes(n INTEGER); INSERT INTO fixture_writes VALUES(0); CREATE TRIGGER count_bundle_write AFTER UPDATE ON vector_bundles BEGIN UPDATE fixture_writes SET n=n+1; END')
   clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+60_000)
   s.owner.kick(true);await new Promise(resolve=>setImmediate(resolve))
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT n FROM fixture_writes').get()).toEqual({n:0})
   expect(s.db.prepare("SELECT value FROM metadata WHERE key LIKE 'vector.remote_receipt:%'").get()).toEqual(proof)
  }finally{clock?.mockRestore();s.owner.dispose();s.db.close()}
 })
 it('invalidates a checked receipt after a newer cloud content version even when text returns to the same value',async()=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!;const b=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,b)
   await s.owner.runBatch();await s.owner.runBatch()
   applyCloudNodeRow(s.db,{...node,type:'fact',edit_seq:2,updated:'2099-01-01T00:00:00Z',created:'2026-01-01T00:00:00Z'})
   expect(s.db.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'vector.remote_receipt:%'").get()).toEqual({n:0})
   s.remote.delete(node.id);s.owner.kick(true);await new Promise(resolve=>setImmediate(resolve))
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(2)
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it('does not reuse old endpoint receipts and recreates transport when the endpoint changes',async()=>{
  const s=setup(false);try{
   const first=(await s.owner.prepare())!;const b=createVectorBundle(node,first.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,b)
   await s.owner.runBatch();await s.owner.runBatch()
   s.config.cloud!.server_url='https://changed-fixture.invalid';s.remote.clear()
   const next=(await s.owner.prepare())!;expect(next.epoch).not.toBe(first.epoch);expect(next.endpointId).not.toBe(first.endpointId)
   await s.owner.runBatch()
   expect(s.clients).toHaveLength(2);expect(s.clients[0].dispose).toHaveBeenCalledTimes(1);expect(s.clients[1].lookup).toHaveBeenCalledTimes(1)
   expect(s.db.prepare('SELECT endpoint_id FROM vector_upload_queue').get()).toEqual({endpoint_id:next.endpointId})
   expect(getEmbedding).not.toHaveBeenCalled()
  }finally{s.owner.dispose();s.db.close()}
 })
 it.each(['lookup','download'] as const)('does not recreate a proof from a late %s after a local A-to-B-to-A change',async stage=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!;const b=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,b)
   const change=()=>{s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run('intermediate',node.id);s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run(node.content,node.id)}
   if(stage==='lookup')s.clients[0].lookup.mockImplementationOnce(async()=>{change();return[{...key(b),checksum:b.checksum}]})
   else s.clients[0].download.mockImplementationOnce(async()=>{change();return b})
   await s.owner.runBatch()
   expect(s.db.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key GLOB 'vector.remote_receipt:*'").get()).toEqual({n:0})
   expect(s.db.prepare('SELECT COUNT(*) AS n FROM vector_bundles').get()).toEqual({n:0})
  }finally{s.owner.dispose();s.db.close()}
 })
 it('invalidates local A-to-B-to-A proofs even if the later cloud echo exactly matches local version',async()=>{
  const s=setup(false);try{
   const state=(await s.owner.prepare())!;const b=createVectorBundle(node,state.selection.profile,[new Float32Array([1,0,0])]);s.remote.set(node.id,b)
   await s.owner.runBatch();await s.owner.runBatch()
   s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run('intermediate',node.id)
   s.db.prepare('UPDATE nodes SET content=? WHERE id=?').run(node.content,node.id)
   const echo=s.db.prepare('SELECT * FROM nodes WHERE id=?').get(node.id) as Record<string,unknown>;applyCloudNodeRow(s.db,echo)
   expect(s.db.prepare("SELECT COUNT(*) AS n FROM metadata WHERE key GLOB 'vector.remote_receipt:*'").get()).toEqual({n:0})
   s.remote.clear();s.owner.kick(true);await new Promise(resolve=>setImmediate(resolve))
   expect(s.clients[0].lookup).toHaveBeenCalledTimes(2)
  }finally{s.owner.dispose();s.db.close()}
 })
 it('revokes the latest published epoch on dispose even before the owner prepares it',async()=>{
  const s=setup(true);let release!:(v:Float32Array)=>void;let entered!:()=>void
  const ready=new Promise<void>(resolve=>{entered=resolve})
  try{
   const first=(await s.owner.prepare())!;s.config.metabolism.background_enabled=false
   const published=(await refreshDesktopVectorRuntime(s.db,s.deps))!;expect(published.epoch).not.toBe(first.epoch)
   const {generateNodeVectorBundle}=await import('../../src/embedding/generate-node.js')
   vi.mocked(getEmbedding).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;entered()}))
   const generation=generateNodeVectorBundle(s.db,node.id,s.config,{foreground:true,fetchCached:async()=>null})
   await ready;s.owner.dispose();release(new Float32Array([1,0,0]));expect(await generation).toBe(0)
   expect(s.db.prepare('SELECT COUNT(*) AS n FROM vector_bundles').get()).toEqual({n:0})
  }finally{s.owner.dispose();s.db.close()}
 })
 it('bootstrap downloads remain enabled but missing data does not invoke a model',async()=>{
  const s=setup(true);s.deps.allowGeneration=()=>false
  try{await s.owner.runBatch();expect(getEmbedding).not.toHaveBeenCalled()}
  finally{s.owner.dispose();s.db.close()}
 })
})
