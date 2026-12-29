#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import yaml from 'js-yaml'
import { releaseMacArchitectures } from './release.mjs'

const releaseDir = path.resolve(process.argv[2] ?? 'client/release')
const armMetadata = yaml.load(fs.readFileSync(path.join(releaseDir, 'latest-mac-arm64.yml'), 'utf8'))
const architectures = releaseMacArchitectures(armMetadata?.version)
const documents = ['x64', 'arm64'].filter(arch => architectures.includes(arch)).map((arch) => {
  const file = path.join(releaseDir, `latest-mac-${arch}.yml`)
  const document = arch === 'arm64' ? armMetadata : yaml.load(fs.readFileSync(file, 'utf8'))
  if (typeof document?.version !== 'string' || !document.version || !Array.isArray(document.files)) {
    throw new Error(`invalid update metadata ${file}`)
  }
  for (const entry of document.files) {
    if (!entry || typeof entry.url !== 'string' || entry.url !== path.basename(entry.url)) {
      throw new Error(`update metadata URL must be a basename: ${entry?.url}`)
    }
  }
  // Match electron-builder's artifactName. A stale ZIP with a valid digest
  // must not become the primary update just because its suffix matches.
  for (const extension of ['zip', 'dmg']) {
    const expected = `Tide.Mind-${document.version}-${arch}.${extension}`
    if (!document.files.some(entry => entry.url === expected)) {
      throw new Error(`${file} does not contain the ${arch} ${extension.toUpperCase()} for ${document.version}: ${expected}`)
    }
  }
  if (document.files.length !== 2) throw new Error(`unexpected update assets for ${arch} ${document.version}`)
  return { arch, document }
})

const versions = new Set(documents.map(({ document }) => document.version))
if (versions.size !== 1) throw new Error('arm64/x64 update metadata version mismatch')
const files = documents.flatMap(({ document }) => document.files)
const urls = files.map((entry) => entry.url)
if (new Set(urls).size !== urls.length) throw new Error('duplicate update metadata URL')
for (const entry of files) {
  if (typeof entry.sha512 !== 'string' || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    throw new Error('invalid update metadata file entry')
  }
  const artifact = path.join(releaseDir, entry.url)
  const stat = fs.statSync(artifact, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error(`update metadata artifact is missing: ${entry.url}`)
  const actualSize = stat.size
  if (actualSize !== entry.size) {
    throw new Error(`update metadata size mismatch for ${entry.url}: ${entry.size} != ${actualSize}`)
  }
  const hash = crypto.createHash('sha512')
  for await (const chunk of fs.createReadStream(artifact)) hash.update(chunk)
  if (hash.digest('base64') !== entry.sha512) {
    throw new Error(`update metadata sha512 mismatch for ${entry.url}`)
  }
}

const primaryZip = files.find((entry) => entry.url.endsWith(`-${architectures.includes('x64') ? 'x64' : 'arm64'}.zip`))
const releaseDates = documents.map(({ document }) => document.releaseDate).filter(Boolean).sort()
const merged = {
  version: documents[0].document.version,
  files,
  path: primaryZip.url,
  sha512: primaryZip.sha512,
  releaseDate: releaseDates.at(-1),
}
fs.writeFileSync(path.join(releaseDir, 'latest-mac.yml'), yaml.dump(merged, { lineWidth: -1, noRefs: true }))
process.stdout.write(`merged macOS update metadata for ${merged.version}: ${files.length} files\n`)
