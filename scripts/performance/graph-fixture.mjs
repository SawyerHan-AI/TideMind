/** Deterministic synthetic vault. No external notes, production database or model. */
export function seedGraph(db, count = 10_000) {
  const tagCount = 500
  let state = 42
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 0x100000000)
  const stamp = i => new Date(Date.UTC(2026, 11, 1) - i * 600000).toISOString()
  const noteId = i => 'note-' + String(i).padStart(6, '0')
  const tagId = i => 'tag-' + String(i).padStart(4, '0')
  // Zipf distribution: a small number of common tags, many less frequent tags.
  const weights = []
  let total = 0
  for (let i = 0; i < tagCount; i++) weights.push(total += 1 / (i + 1))
  function tag() {
    const p = random() * total
    return weights.findIndex(x => p < x)
  }
  const insert = db.prepare(`
    INSERT INTO nodes(id,type,title,content,heat,refinement,connectivity,independence,tags,created,updated,is_tag,is_keystone)
    VALUES(?,'fact',?,?,?,?,?,?,?,?,?,?,?)`)
  const edge = db.prepare(`
    INSERT INTO links(id,from_id,to_id,relation,strength,status,created,updated)
    VALUES(?,?,?,?,0.8,'confirmed',?,?)`)
  const log = db.prepare(`
    INSERT INTO operation_log(operation,input_summary,output_node_ids,tool,created)
    VALUES('recall',?,?,'test',?)`)
  let links = 0
  db.transaction(() => {
    for (let i = 0; i < tagCount; i++) {
      insert.run(tagId(i), 'Category ' + i, 'Category ' + i, 0.45, 0.7, 0.7, 0.1, null, stamp(i), stamp(i), 1, 0)
    }
    for (let i = 0; i < count; i++) {
      const tags = new Set()
      while (tags.size < 3) tags.add(tag())
      const id = noteId(i)
      const ts = stamp(i)
      const content = `Synthetic memory ${i} ${i % 3 ? 'workshop' : 'project'} engineering notes. Area ${i % 40} signoff, discussions and follow-up. `
        + `Observation ${i % 257} in category ${i % 29} and work item ${i % 31}. `.repeat(3)
      insert.run(id, 'Notes ' + i, content, 0.1 + random() * 0.9, 0.7, random(), 0.3,
        JSON.stringify([...tags].map(x => 'Category ' + x)), ts, ts, 0, i % 500 === 0 ? 1 : 0)
      for (const t of tags) {
        edge.run('link-' + links++, id, tagId(t), '[{"type":"tagged","confidence":1}]', ts, ts)
      }
      if (i) edge.run('link-' + links++, id, noteId(Math.floor(random() * i)), '[{"type":"supports","confidence":0.8}]', ts, ts)
      for (let j = 0; j < 2; j++) log.run('test ' + i, JSON.stringify([id]), ts)
    }
  })()
  return { seed: 42, notes: count, tags: tagCount, links }
}
