import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from './doubao-profile.ts'

/** Bounded stage metadata only. Never include attachment data, prompts or credentials. */
export function createVisionTrace() {
  const started = Date.now()
  return (stage: string, value?: number): void => {
    if (process.env.DSH_DOUBAO_VISION_TRACE === '0') return
    try {
      const path = join(homeDir(), '.dsh', 'doubao-vision.log')
      const line = JSON.stringify({ started, ms: Date.now() - started, stage, value }) + '\n'
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 128 * 1024) writeFileSync(path, line)
      else appendFileSync(path, line, { mode: 0o600 })
    } catch { /* A diagnostic failure must not interrupt an upload. */ }
  }
}
