import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sanitizeEdgeState } from './edge-state.mjs'

function bridgeDirectory() {
  return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'OpenCode', 'GeminiBalance')
}

export async function readBillingAccount(directory = bridgeDirectory()) {
  try {
    const source = await readFile(join(directory, 'settings.json'), 'utf8')
    const id = JSON.parse(source.replace(/^\uFEFF/, ''))?.billingAccountId
    return typeof id === 'string' && /^[A-F0-9]{6}(?:-[A-F0-9]{6}){2}$/.test(id) ? id : null
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    return null
  }
}

export async function readEdgeState(directory = bridgeDirectory()) {
  try {
    const source = await readFile(join(directory, 'state.json'), 'utf8')
    return sanitizeEdgeState(JSON.parse(source.replace(/^\uFEFF/, '')))
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    return sanitizeEdgeState(null)
  }
}

export async function createRefreshRequest(directory = bridgeDirectory()) {
  await mkdir(directory, { recursive: true })
  const id = randomUUID()
  const destination = join(directory, `request-${id}.json`)
  const draft = `${destination}.tmp`
  await writeFile(draft, JSON.stringify({ id, createdAt: new Date().toISOString() }), { encoding: 'utf8', flag: 'wx' })
  try {
    await rename(draft, destination)
  } catch (error) {
    await unlink(draft).catch(() => {})
    throw error
  }
  return id
}
