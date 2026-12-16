import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const req = createRequire(process.env.DSH_INSTALL_DIR + '/package.json')
const { parse } = req('yaml')
const { applyEntryPatches } = req('@deepseek-ai/cordis-plugin-include')
const root = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/'
const ids = ['standard', 'chat', 'ptc', 'minimal', 'cordis']
const parseYaml = text => parse(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __jsExpr: value }) }] })
const base = ids.flatMap(id => parseYaml(readFileSync(root + id + '.patch.yml', 'utf8')))
const patch = parseYaml(readFileSync(new URL('./cordis.patch.yml', import.meta.url), 'utf8'))
const warnings = []
const { data } = applyEntryPatches([], [...base, ...patch], (...args) => warnings.push(args))
assert.deepEqual(warnings, [])
const originals = applyEntryPatches([], base).data
for (const original of originals) {
  const actual = structuredClone(data.find(row => row.id === original.id))
  const strip = rows => {
    for (const row of rows) {
      if (row.id === 'compaction' && row.isolate?.compaction) row.config = row.config.filter(child => child.name !== 'dsh-xingchi-auto-compact')
      if (row.group) strip(row.config)
    }
  }
  strip(actual.config.plugins)
  assert.deepEqual(actual, original, 'preserve every shipped preset field except recovery wiring')
}
let groups = 0
const visit = rows => {
  for (const row of rows) {
    if (row.id === 'compaction' && row.isolate?.compaction) {
      groups++
      assert.ok(row.config.some(x => x.name === 'dsh-xingchi-auto-compact'), 'isolated Basic group missing recovery')
      assert.ok(row.config.some(x => x.name === '@deepseek-ai/dsh-compaction-basic'), 'Basic must remain mounted')
    }
    if (row.group) visit(row.config)
    if (row.name === '@deepseek-ai/dsh-agent-preset') visit(row.config.plugins)
  }
}
visit(data)
assert.ok(groups > 0)
assert.ok(!data.some(row => row.id === 'compaction'), 'must not insert malformed Host compaction row')
console.log(`PASS real Loader composition: ${ids.length} shipped presets, ${groups} isolated compaction groups wired`)
