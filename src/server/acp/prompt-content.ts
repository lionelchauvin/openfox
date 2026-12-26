import type { Attachment } from '../../shared/types.js'
import { isTextMime } from '../../shared/constants.js'

export interface ParsedPromptContent {
  content: string
  attachments: Attachment[]
}

interface PromptContentBlock {
  type?: unknown
  text?: unknown
  uri?: unknown
  name?: unknown
  description?: unknown
  data?: unknown
  mimeType?: unknown
  resource?: unknown
}

interface EmbeddedResourcePayload {
  uri?: unknown
  mimeType?: unknown
  text?: unknown
  blob?: unknown
}

const BINARY_MIME_PREFIXES = ['image/', 'audio/']

function isBinaryMime(mimeType: string): boolean {
  return BINARY_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix)) || mimeType === 'application/pdf'
}

function baseName(uri: string): string | undefined {
  const path = uri.split('#')[0] ?? ''
  const name = path.split('/').pop()
  return name ? name : undefined
}

function attachmentFilename(mimeType: string, uri: unknown): string {
  if (typeof uri === 'string') {
    const name = baseName(uri)
    if (name) return name
  }
  const subtype = mimeType.split('/')[1]
  return subtype ? `file.${subtype}` : 'file'
}

function toAttachment(mimeType: string, base64Data: string, uri: unknown): Attachment {
  return {
    id: crypto.randomUUID(),
    filename: attachmentFilename(mimeType, uri),
    mimeType,
    size: Buffer.from(base64Data, 'base64').length,
    data: `data:${mimeType};base64,${base64Data}`,
  }
}

export function extractPromptContent(prompt: unknown): ParsedPromptContent {
  const parts: string[] = []
  const attachments: Attachment[] = []
  if (!Array.isArray(prompt)) {
    return { content: '', attachments }
  }
  for (const entry of prompt) {
    if (entry === null || typeof entry !== 'object') {
      continue
    }
    const block = entry as PromptContentBlock
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (block.type === 'resource_link' && typeof block.uri === 'string') {
      const name = typeof block.name === 'string' && block.name ? block.name : block.uri
      let reference = `[${name}](${block.uri})`
      if (typeof block.description === 'string' && block.description) {
        reference += `: ${block.description}`
      }
      parts.push(reference)
      continue
    }
    if (block.type === 'image' || block.type === 'audio') {
      if (typeof block.data === 'string' && typeof block.mimeType === 'string') {
        attachments.push(toAttachment(block.mimeType, block.data, block.uri))
      }
      continue
    }
    if (block.type === 'resource') {
      const resource = block.resource
      if (resource === null || typeof resource !== 'object') {
        continue
      }
      const payload = resource as EmbeddedResourcePayload
      const uri = typeof payload.uri === 'string' ? payload.uri : undefined
      const mimeType = typeof payload.mimeType === 'string' ? payload.mimeType : undefined
      const header = uri ? `[resource: ${uri}${mimeType ? ` (${mimeType})` : ''}]` : '[resource]'
      if (typeof payload.text === 'string') {
        parts.push(`${header}\n${payload.text}`)
        continue
      }
      if (typeof payload.blob === 'string' && mimeType) {
        if (isTextMime(mimeType)) {
          parts.push(`${header}\n${Buffer.from(payload.blob, 'base64').toString('utf8')}`)
        } else if (isBinaryMime(mimeType)) {
          attachments.push(toAttachment(mimeType, payload.blob, uri))
        }
      }
    }
  }
  return { content: parts.join('\n'), attachments }
}
