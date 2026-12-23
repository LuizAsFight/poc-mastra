import { Writable } from 'node:stream'
import { PinoLogger } from '@mastra/loggers'
import { expect, test, vi } from 'vitest'
import { LOG_REDACT } from '../src/config'

const capture = () => {
  let out = ''
  const stream = new Writable({ write: (c, _e, cb) => ((out += c), cb()) })
  const logger = new PinoLogger({ redact: LOG_REDACT, overrideDefaultTransports: true, transports: { default: stream as any } })
  return { logger, out: () => out }
}

test('logs carry the run id and mask secrets, nested and top level', () => {
  const { logger, out } = capture()
  logger.child({ triageId: 'abc' }).info('x', {
    headers: { authorization: 'Bearer s3cr3t' }, auth: { token: 't0k3n' }, req: { headers: { authorization: 'n3st3d' } },
    cfg: { env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'p4t' }, openrouterApiKey: 'k3y' },
  })
  logger.info('y', { token: 'top-t0k', githubWriteToken: 'top-wr1te', githubReadToken: 'top-r3ad', apiKey: 'top-k3y' })
  expect(out()).toContain('"triageId":"abc"')
  for (const s of ['s3cr3t', 't0k3n', 'n3st3d', 'p4t', 'k3y', 'top-t0k', 'top-wr1te', 'top-r3ad', 'top-k3y']) expect(out()).not.toContain(s)
})

test('the Mastra instance does not export log records (only redacted stdout)', async () => {
  const attach = vi.spyOn(PinoLogger.prototype as any, '__attachObservability')
  vi.resetModules()
  await import('../src/mastra/index')
  expect(attach).toHaveBeenCalled()
  expect(attach.mock.calls.every(([ctx]: any) => ctx.options.export === false)).toBe(true)
})
