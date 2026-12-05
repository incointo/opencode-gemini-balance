import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'

const host = process.env.GEMINI_BALANCE_TEST_HOST
if (!host) throw new Error('Set GEMINI_BALANCE_TEST_HOST to the compiled native host.')

function send(stream, value) {
  const body = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  stream.write(Buffer.concat([header, body]))
}

async function poll(read) {
  const until = Date.now() + 8000
  do {
    const result = await read()
    if (result) return result
    await pause(75)
  } while (Date.now() < until)
  throw new Error('Timed out waiting for the native host.')
}

test('native messaging updates once and preserves known balance after failed refresh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gemini-native-test-'))
  const child = spawn(host, { env: { ...process.env, GEMINI_BALANCE_TEST_ROOT: root }, windowsHide: true })
  const exited = once(child, 'exit')
  exited.catch(() => {})
  let buffered = Buffer.alloc(0)
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdout.on('data', (chunk) => { buffered = Buffer.concat([buffered, chunk]) })
  const next = () => poll(() => {
    if (child.exitCode !== null) throw new Error(stderr || 'Native host stopped.')
    if (buffered.length < 4) return null
    const end = 4 + buffered.readUInt32LE()
    if (buffered.length < end) return null
    const frame = JSON.parse(buffered.subarray(4, end))
    buffered = buffered.subarray(end)
    return frame
  })
  const state = async () => {
    try { return JSON.parse(await readFile(join(root, 'state.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  try {
    const first = await next()
    assert.equal(first.type, 'refresh')
    const snapshot = { promo: 1507, prepaid: 640, checkedAt: new Date().toISOString() }
    send(child.stdin, { type: 'result', id: first.id, ok: true, ...snapshot })
    const saved = await poll(async () => {
      const value = await state()
      return value?.attempt?.status === 'ok' && value
    })
    assert.deepEqual(saved.snapshot, snapshot)
    assert.ok(saved.heartbeat)

    const id = randomUUID()
    await writeFile(join(root, `request-${id}.json`), JSON.stringify({ id, createdAt: new Date().toISOString() }))
    assert.deepEqual(await next(), { type: 'refresh', id })
    send(child.stdin, { type: 'result', id: randomUUID(), ok: true, promo: 0, prepaid: 0, checkedAt: snapshot.checkedAt })
    send(child.stdin, { type: 'result', id, ok: false, error: 'login' })
    const failed = await poll(async () => {
      const value = await state()
      return value?.attempt?.id === id && value.attempt.status === 'error' && value
    })
    assert.equal(failed.attempt.error, 'login')
    assert.deepEqual(failed.snapshot, snapshot)
    child.stdin.end()
    assert.deepEqual(await exited, [0, null])
    assert.equal((await state()).heartbeat, undefined)
  } finally {
    child.kill()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
