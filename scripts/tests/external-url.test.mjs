import test from 'node:test'
import assert from 'node:assert/strict'
import { isAllowedExternalUrl } from '../../src/main/external-url.ts'

test('only plain HTTPS links may open outside Electron', () => {
  assert.equal(isAllowedExternalUrl('https://example.com/docs'), true)
  for (const value of [
    'http://example.com',
    'file:///C:/private.txt',
    'javascript:alert(1)',
    'mailto:person@example.com',
    'shell:open',
    'https://user:password@example.com',
    'not a URL'
  ]) assert.equal(isAllowedExternalUrl(value), false, value)
})
