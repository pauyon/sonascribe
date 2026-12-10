import { app } from 'electron'
import { pathToFileURL } from 'node:url'

try {
  await import(pathToFileURL(process.env.SONASCRIBE_BUNDLE_TEST_RUNNER).href)
} catch (error) {
  console.error('Bundle restore runner failed before startup:', error)
  app.exit(1)
}
