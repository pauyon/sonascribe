import test from 'node:test'
import assert from 'node:assert/strict'
import { validateArchiveListing } from '../archive-safety.mjs'

function listing(entries) {
  const names = entries.map(([name]) => name).join('\n') + '\n'
  const details = entries.map(([name, kind, target]) =>
    `${kind}rwxr-xr-x owner 0 Jan 1 00:00 ${name}${target ? ` -> ${target}` : ''}`
  ).join('\n') + '\n'
  return [names, details]
}

test('local library aliases may point through another alias to a regular archived file', () => {
  const archive = listing([
    ['bin/', 'd'],
    ['bin/libvoice.so', 'l', 'libvoice.so.1'],
    ['bin/libvoice.so.1', 'l', 'libvoice.so.1.2'],
    ['bin/libvoice.so.1.2', '-']
  ])
  assert.doesNotThrow(() => validateArchiveListing(...archive, true))
  assert.throws(() => validateArchiveListing(...archive), /link or special/)
})

test('archive validation rejects escaping, missing, cyclic and special-file links', () => {
  const cases = [
    listing([['bin/libvoice.so', 'l', '../outside']]),
    listing([['bin/libvoice.so', 'l', '/outside']]),
    listing([['bin/libvoice.so', 'l', 'missing.so']]),
    listing([['bin/libvoice.so', 'l', 'other'], ['bin/other', 'd']]),
    listing([['bin/a.so', 'l', 'b.so'], ['bin/b.so', 'l', 'a.so']]),
    listing([['bin/device', 'c']]),
    listing([['../outside', '-']]),
    listing([['bin/voice', '-'], ['bin/voice', '-']])
  ]
  for (const archive of cases) assert.throws(() => validateArchiveListing(...archive, true))
})
