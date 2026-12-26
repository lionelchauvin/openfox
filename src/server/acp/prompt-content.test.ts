import { describe, it, expect } from 'vitest'
import { extractPromptContent } from './prompt-content.js'

describe('extractPromptContent', () => {
  it('extracts text blocks', () => {
    expect(extractPromptContent([{ type: 'text', text: 'Hello' }]).content).toBe('Hello')
  })

  it('joins multiple text blocks with newlines', () => {
    expect(
      extractPromptContent([
        { type: 'text', text: 'First' },
        { type: 'text', text: 'Second' },
      ]).content,
    ).toBe('First\nSecond')
  })

  it('converts resource_link blocks to markdown references', () => {
    expect(
      extractPromptContent([{ type: 'resource_link', uri: 'file:///home/user/doc.pdf', name: 'doc.pdf' }]).content,
    ).toBe('[doc.pdf](file:///home/user/doc.pdf)')
  })

  it('includes description in resource_link references', () => {
    expect(
      extractPromptContent([{ type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt', description: 'notes' }])
        .content,
    ).toBe('[a.txt](file:///a.txt): notes')
  })

  it('falls back to uri when name is missing', () => {
    expect(extractPromptContent([{ type: 'resource_link', uri: 'file:///b.txt' }]).content).toBe(
      '[file:///b.txt](file:///b.txt)',
    )
  })

  it('skips resource_link blocks without uri', () => {
    expect(extractPromptContent([{ type: 'resource_link' }]).content).toBe('')
  })

  it('mixes text and resource_link blocks in order', () => {
    expect(
      extractPromptContent([
        { type: 'text', text: 'Look at this:' },
        { type: 'resource_link', uri: 'file:///c.txt', name: 'c.txt' },
      ]).content,
    ).toBe('Look at this:\n[c.txt](file:///c.txt)')
  })

  it('returns empty content and attachments for non-array or empty input', () => {
    expect(extractPromptContent(undefined)).toEqual({ content: '', attachments: [] })
    expect(extractPromptContent([])).toEqual({ content: '', attachments: [] })
    expect(extractPromptContent('not an array')).toEqual({ content: '', attachments: [] })
  })

  it('skips malformed entries', () => {
    expect(extractPromptContent([null, 'string', { type: 'text' }, { type: 'text', text: 42 }]).content).toBe('')
  })

  it('inlines resource blocks with text payload under a uri header', () => {
    expect(
      extractPromptContent([
        { type: 'text', text: 'Context:' },
        { type: 'resource', resource: { uri: 'file:///d.txt', mimeType: 'text/plain', text: 'x' } },
      ]).content,
    ).toBe('Context:\n[resource: file:///d.txt (text/plain)]\nx')
  })

  it('omits the mime type in the resource header when absent', () => {
    expect(extractPromptContent([{ type: 'resource', resource: { uri: 'file:///e.txt', text: 'y' } }]).content).toBe(
      '[resource: file:///e.txt]\ny',
    )
  })

  it('decodes text-like resource blobs and inlines them', () => {
    const blob = Buffer.from('hello blob').toString('base64')
    expect(
      extractPromptContent([{ type: 'resource', resource: { uri: 'file:///f.txt', mimeType: 'text/plain', blob } }])
        .content,
    ).toBe('[resource: file:///f.txt (text/plain)]\nhello blob')
  })

  it('collects image resource blobs as attachments', () => {
    const blob = Buffer.from('png-bytes').toString('base64')
    const result = extractPromptContent([
      { type: 'resource', resource: { uri: 'file:///img.png', mimeType: 'image/png', blob } },
    ])
    expect(result.content).toBe('')
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]).toMatchObject({
      filename: 'img.png',
      mimeType: 'image/png',
      data: `data:image/png;base64,${blob}`,
      size: Buffer.from('png-bytes').length,
    })
    expect(result.attachments[0]?.id).toBeTruthy()
  })

  it('collects audio resource blobs as attachments', () => {
    const blob = Buffer.from('mp3-bytes').toString('base64')
    const result = extractPromptContent([
      { type: 'resource', resource: { uri: 'file:///clip.mp3', mimeType: 'audio/mpeg', blob } },
    ])
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]).toMatchObject({ filename: 'clip.mp3', mimeType: 'audio/mpeg' })
  })

  it('skips resource blobs with unsupported mime types', () => {
    const blob = Buffer.from('zip-bytes').toString('base64')
    const result = extractPromptContent([
      { type: 'resource', resource: { uri: 'file:///a.zip', mimeType: 'application/zip', blob } },
    ])
    expect(result).toEqual({ content: '', attachments: [] })
  })

  it('skips resource blocks without a resource payload', () => {
    expect(extractPromptContent([{ type: 'resource' }, { type: 'resource', resource: null }])).toEqual({
      content: '',
      attachments: [],
    })
  })

  it('collects image blocks as attachments with data URLs', () => {
    const data = Buffer.from('image-bytes').toString('base64')
    const result = extractPromptContent([{ type: 'image', mimeType: 'image/png', data }])
    expect(result.content).toBe('')
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]).toMatchObject({
      filename: 'file.png',
      mimeType: 'image/png',
      data: `data:image/png;base64,${data}`,
      size: Buffer.from('image-bytes').length,
    })
  })

  it('derives the image attachment filename from the uri when present', () => {
    const data = Buffer.from('image-bytes').toString('base64')
    const result = extractPromptContent([{ type: 'image', mimeType: 'image/jpeg', data, uri: 'file:///a/b/photo.jpg' }])
    expect(result.attachments[0]?.filename).toBe('photo.jpg')
  })

  it('skips image blocks without data or mimeType', () => {
    expect(
      extractPromptContent([
        { type: 'image', mimeType: 'image/png' },
        { type: 'image', data: 'abc' },
      ]),
    ).toEqual({
      content: '',
      attachments: [],
    })
  })

  it('collects audio blocks as attachments', () => {
    const data = Buffer.from('audio-bytes').toString('base64')
    const result = extractPromptContent([{ type: 'audio', mimeType: 'audio/wav', data, uri: 'file:///note.wav' }])
    expect(result.content).toBe('')
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]).toMatchObject({
      filename: 'note.wav',
      mimeType: 'audio/wav',
      data: `data:audio/wav;base64,${data}`,
    })
  })

  it('mixes text, resource, image and audio blocks keeping order', () => {
    const imageData = Buffer.from('img').toString('base64')
    const audioData = Buffer.from('aud').toString('base64')
    const result = extractPromptContent([
      { type: 'text', text: 'Look:' },
      { type: 'image', mimeType: 'image/png', data: imageData },
      { type: 'audio', mimeType: 'audio/wav', data: audioData },
      { type: 'resource', resource: { uri: 'file:///g.txt', mimeType: 'text/plain', text: 'tail' } },
    ])
    expect(result.content).toBe('Look:\n[resource: file:///g.txt (text/plain)]\ntail')
    expect(result.attachments.map((attachment) => attachment.mimeType)).toEqual(['image/png', 'audio/wav'])
  })
})
