import { execFileSync } from 'node:child_process'
import { commitSchema } from './publish.js'

export function git(root: string, args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function currentHead(root: string) {
  try { return commitSchema.parse(git(root, ['rev-parse', 'HEAD']).trim()) } catch { return 'working-tree' }
}

export function assertCheckout(root: string, head: string) {
  if (currentHead(root) !== commitSchema.parse(head) || git(root, ['status', '--porcelain', '--untracked-files=normal']).trim()) {
    throw new Error('Use a clean checkout at the approved head commit')
  }
}

export function changedPaths(root: string, base: string, head: string) {
  return git(root, ['diff', '--no-renames', '--name-only', '-z', `${commitSchema.parse(base)}...${commitSchema.parse(head)}`, '--'])
    .split('\0').filter(Boolean)
}
