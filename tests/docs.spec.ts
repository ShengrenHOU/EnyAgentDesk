import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NUMBERED = /^(\d{3})-[a-z0-9-]+\.md$/
const numbered = readdirSync(join(ROOT, 'docs')).filter(name => NUMBERED.test(name)).sort()
const entries = ['README.md', 'SETUP.md']
const documents = [...entries, ...readdirSync(join(ROOT, 'docs')).filter(name => name.endsWith('.md')).map(name => `docs/${name}`)]
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
function links(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!.split('#')[0]!).filter(target => target && !/^[a-z]+:/.test(target))
}
const files = (directory: string): string[] => readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
/**
 * Extract repo-relative file paths from the first column of a table under `## <heading>` in `docs/007-architecture.md`.
 * Bare filenames inherit the directory of the preceding path in the same cell.
 */
function listed(heading: string): string[] {
  const lines = read('docs/007-architecture.md').split(/\r?\n/)
  const start = lines.indexOf(`## ${heading}`)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  // The first two rows are the header and its separator.
  const rows = lines.slice(start, end < 0 ? undefined : end).filter(line => line.startsWith('| ')).slice(2)
  return rows.flatMap(row => {
    let directory = ''
    return [...row.split('|')[1]!.matchAll(/`([^`]+)`/g)].map(([, name]) => {
      if (!name!.includes('/')) return join(directory, name!).replaceAll('\\', '/')
      directory = dirname(name!)
      return name!
    })
  })
}

describe('documentation', () => {
  it('numbers documents consecutively from 000', () => {
    expect(numbered.map(name => name.slice(0, 3))).toEqual(numbered.map((_, index) => String(index).padStart(3, '0')))
  })
  it('links numbered documents only to earlier numbered documents', () => {
    const violations = numbered.flatMap(name => links(join(ROOT, 'docs', name)).flatMap(target => {
      const linked = resolve(ROOT, 'docs', target)
      if (!linked.endsWith('.md')) return []
      const number = NUMBERED.exec(basename(linked))?.[1]
      return dirname(linked) === join(ROOT, 'docs') && number !== undefined && number < name.slice(0, 3) ? [] : [`${name} → ${target}`]
    }))
    expect(violations).toEqual([])
  })
  it('resolves every local link', () => {
    const files = [...entries.map(name => join(ROOT, name)), ...numbered.map(name => join(ROOT, 'docs', name))]
    const missing = files.flatMap(file => links(file).filter(target => !existsSync(resolve(dirname(file), target))).map(target => `${file.slice(ROOT.length + 1)} → ${target}`))
    expect(missing).toEqual([])
  })
  it('leaves no merge conflict markers in any document', () => {
    expect(documents.filter(path => /^(<{7}|>{7}) /m.test(read(path)))).toEqual([])
  })
  it('lists every module of src in the module table of 007 Architecture, and only files that exist', () => {
    const modules = listed('Modules')
    expect(files('src').filter(path => !modules.includes(path))).toEqual([])
    expect(modules.filter(path => !existsSync(join(ROOT, path)))).toEqual([])
  })
  it('lists every test in the test table of 007 Architecture, and only files that exist', () => {
    const tests = listed('Tests')
    expect(files('tests').filter(path => /(?:\.spec\.tsx?$|^tests\/test_.*\.py$)/.test(path) && !tests.includes(path))).toEqual([])
    expect(tests.filter(path => !existsSync(join(ROOT, path)))).toEqual([])
  })
  it('documents every registered Source kind in 001 Domain and every Effect kind in 007 Architecture', async () => {
    const domain = read('docs/001-domain.md')
    const sourceKinds: string[] = []
    for (const path of files('src/sources')) {
      if (!/Kind\b/.test(read(path))) continue
      const mod = await import(pathToFileURL(join(ROOT, path)).href) as Record<string, unknown>
      for (const [key, entry] of Object.entries(mod)) {
        const value = typeof entry === 'function' && /Kind$/.test(key) ? (entry as (arg?: unknown) => unknown)({}) : entry
        if (value && typeof value === 'object' && 'kind' in value && 'title' in value && 'schema' in value && 'health' in value && typeof value.kind === 'string') {
          sourceKinds.push(value.kind)
        }
      }
    }
    const uniqueSources = [...new Set(sourceKinds)].sort()
    expect(uniqueSources).toEqual(['activity', 'calendar', 'feishu', 'github', 'mail', 'task', 'workbench'])
    expect(uniqueSources.filter(kind => !domain.includes(`\`${kind}\``))).toEqual([])

    const effectsSource = read('src/app/effects.ts')
    const block = /export interface EffectPayloads \{([\s\S]*?)\n\}/.exec(effectsSource)?.[1] ?? ''
    const effectKinds = [...block.matchAll(/^\s{2}([a-zA-Z]+):/gm)].map(match => match[1]!)
    expect(effectKinds.length).toBeGreaterThanOrEqual(20)
    const arch = read('docs/007-architecture.md')
    const effectsStart = arch.indexOf('### Effects')
    const effectsEnd = arch.indexOf('### Sources', effectsStart)
    const effectsSection = arch.slice(effectsStart, effectsEnd)
    expect(effectKinds.filter(kind => !effectsSection.includes(`\`${kind}\``))).toEqual([])
  })
})
