// Copies static assets into dist/ after tsup. Replaces the POSIX mkdir/cp
// chain in build:server so the build works on Windows (cmd.exe) too.
import { cpSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

function copyFiltered(src, dest, ext) {
  mkdirSync(dest, { recursive: true })
  for (const f of readdirSync(src)) {
    if (f.endsWith(ext)) cpSync(join(src, f), join(dest, f))
  }
}

copyFiltered('src/server/commands/defaults', 'dist/command-defaults', '.md')
cpSync('src/server/skills/defaults', 'dist/skill-defaults', { recursive: true })
copyFiltered('src/server/agents/defaults', 'dist/agent-defaults', '.md')
copyFiltered('src/server/workflows/defaults', 'dist/workflow-defaults', '.json')
cpSync('src/server/lsp/languages.json', 'dist/languages.json')
cpSync('CHANGELOG.md', 'dist/CHANGELOG.md')
cpSync('package.json', 'dist/package.json')
cpSync('plugins-registry.json', 'dist/plugins-registry.json')
cpSync('src/server/public', 'dist/server/public', { recursive: true })

// Fix dynamic import paths for orchestrator and session-utils modules
// tsup generates incorrect paths "../chat/orchestrator.js" and "../utils/session-utils.js"
// The correct paths are the chunk files where the functions are exported
// Find the serve file dynamically
const fs = await import('node:fs/promises')
const files = readdirSync('dist').filter((f) => f.startsWith('serve-') && f.endsWith('.js'))
if (files.length === 0) {
  console.error('No serve file found in dist/')
  process.exit(1)
}
const serveFile = 'dist/' + files[0]
let content = await fs.readFile(serveFile, 'utf8')

// Find the chunk files that export the functions
const chunkFiles = readdirSync('dist').filter((f) => f.startsWith('chunk-') && f.endsWith('.js'))

const runChatTurnChunk = await Promise.all(
  chunkFiles.map(async (f) => {
    const chunkContent = await fs.readFile(`dist/${f}`, 'utf8')
    return { name: f, content: chunkContent }
  }),
).then((results) => {
  return results.find((r) => r.content.includes('export {') && r.content.includes('runChatTurn,'))?.name
})

const buildRunChatTurnParamsChunk = await Promise.all(
  chunkFiles.map(async (f) => {
    const chunkContent = await fs.readFile(`dist/${f}`, 'utf8')
    return { name: f, content: chunkContent }
  }),
).then((results) => {
  return results.find((r) => r.content.includes('export {') && r.content.includes('buildRunChatTurnParams,'))?.name
})

if (runChatTurnChunk && buildRunChatTurnParamsChunk) {
  content = content.replace('../chat/orchestrator.js', `./${runChatTurnChunk}`)
  content = content.replace('../utils/session-utils.js', `./${buildRunChatTurnParamsChunk}`)
  await fs.writeFile(serveFile, content)
  console.log(
    `Fixed dynamic imports: orchestrator.js -> ./${runChatTurnChunk}, session-utils.js -> ./${buildRunChatTurnParamsChunk}`,
  )
} else {
  console.error('Could not find chunk files containing the exported functions')
  process.exit(1)
}
