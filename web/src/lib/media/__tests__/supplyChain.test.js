import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const root = new URL('../../../../../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

test('CI action pins, permissions and script/context separation cannot silently regress', async () => {
  for (const path of ['.github/workflows/build-and-release.yml', '.github/workflows/codeql.yml']) {
    const source = await read(path)
    assert.match(source, /^permissions: \{\}$/m, path)
    assert.doesNotMatch(source, /pull_request_target|write-all|persist-credentials:\s*true/, path)
    const uses = [...source.matchAll(/\buses:\s*([^\s]+)([^\n]*)/g)]
    assert.ok(uses.length > 0)
    for (const [, action, comment] of uses) {
      assert.match(action, /^[\w-]+\/[\w./-]+@[a-f0-9]{40}$/, path)
      assert.match(comment, /# v\d/, 'keep the version visible beside the SHA')
    }
    const jobs = source.split('\njobs:\n')[1].split(/^  [a-z][\w-]*:\s*$/m).slice(1)
    for (const job of jobs) assert.match(job, /^    permissions:\n(?:      [\w-]+: (?:read|write)\n)+/m, 'every job has explicit permissions')
    const lines = source.split('\n')
    let runIndent = null
    for (const line of lines) {
      if (!line.trim()) continue
      const indent = line.length - line.trimStart().length
      if (runIndent !== null && indent <= runIndent) runIndent = null
      if (runIndent !== null) assert.doesNotMatch(line, /\$\{\{/, 'context expressions must be passed as env, never shell source')
      if (/^\s+run:\s*[|>]/.test(line)) runIndent = indent
    }
    assert.equal((source.match(/uses: actions\/checkout@/g) || []).length,
      (source.match(/persist-credentials: false/g) || []).length, 'checkout never retains token credentials')
  }
  const build = await read('.github/workflows/build-and-release.yml')
  assert.equal((build.match(/npm audit --audit-level=low/g) || []).length, 2)
  assert.match(build, /npm test -- --workers=2/)
  assert.match(build, /needs: \[test, web, container\]/)
  const codeql = await read('.github/workflows/codeql.yml')
  assert.match(codeql, /security-events: write/)
  assert.match(codeql, /languages: javascript-typescript/)
  const dependabot = await read('.github/dependabot.yml')
  assert.equal((dependabot.match(/interval: weekly/g) || []).length, 3)
  for (const directory of ['/server', '/web', '/']) assert.ok(dependabot.split('\n').some(line => line.trim() === `directory: ${directory}`))
})

test('lockfiles have registry integrity and the server does not restore vulnerable Multer 1.x', async () => {
  for (const directory of ['server', 'web']) {
    const manifest = JSON.parse(await read(`${directory}/package.json`))
    const lock = JSON.parse(await read(`${directory}/package-lock.json`))
    assert.equal(lock.lockfileVersion, 3)
    assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies)
    for (const [name, entry] of Object.entries(lock.packages)) {
      if (!name) continue
      assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, `${directory}/${name}`)
      assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/=]+$/, `${directory}/${name}`)
    }
    if (directory === 'server') {
      const [major, minor] = lock.packages['node_modules/multer'].version.split('.').map(Number)
      assert.ok(major >= 2 && (major > 2 || minor >= 5), 'Multer <2.5.0 has published multipart DoS advisories even if npm audit misses them')
    }
  }
})
