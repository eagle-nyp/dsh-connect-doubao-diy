import { describe, expect, it } from 'vitest'
import { buildChatBody } from '../src/doubao-upstream.ts'
import {
  imagesOfContent,
  lastUserImages,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_TURN,
  MAX_INBOUND_BODY_BYTES,
} from '../src/doubao-image-input.ts'
import { supportsImageInput, discoverDoubaoModels } from '../src/doubao-catalog.ts'

/** Smallest valid 1x1 PNG, so the data URLs in these cases are real images. */
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const dataUrl = (mime = 'image/png') => `data:${mime};base64,${PNG_1X1}`

/** The blocks of the first message, for readability below. */
function blocks(body: ReturnType<typeof buildChatBody>): Array<Record<string, unknown>> {
  return (body.messages[0] as unknown as { content_block: Array<Record<string, unknown>> }).content_block
}

describe('image attachments in the request body', () => {
  it('keeps task-only GLM 5.4 on work mode without a discovered menu', () => {
    const images = [{ uri: 'bucket/test.png' }]
    const body = buildChatBody('read', { modelKey: 'person-glm-5-4', images })
    expect(body.option).toMatchObject({ agent_mode: 1, conversation_mode: 2,
      conversation_init_ext: { model_item_key: 'person-glm-5-4', mode_id: '3' } })
    expect(blocks(body).map(block => block.block_type)).toEqual([10000, 10052])
    expect(buildChatBody('read', { modelKey: '0', images }).option.agent_mode).toBe(2)
  })

  it('keeps the imageGen skill when sending a reference attachment', async () => {
    const { requestOptions } = await import('../src/doubao-shim.ts')
    const options = requestOptions({ model: 'image-gen' })
    expect(options.skill).toBe('imageGen')
    const { buildImagePrompt } = await import('../src/doubao-prompt.ts')
    const prompt = buildImagePrompt([{ role: 'user', content: [
      { type: 'text', text: 'Image "a.png" (check); request preview 640x240px. Metadata.' },
      { type: 'image_url', image_url: { url: dataUrl() } }, { type: 'text', text: '画成水彩' },
    ] }], [])
    expect(prompt).toBe('画成水彩')
    const body = buildChatBody(prompt, { ...options, images: [{ uri: 'bucket/reference.png' }] })
    expect(blocks(body).map(block => block.block_type)).toEqual([10000, 10052])
    expect(JSON.parse(body.ext.input_skill!)).toMatchObject({ skill_type: 3 })
  })

  it('sends no attachment block at all when the turn carries no image', () => {
    const body = buildChatBody('hello')
    expect(blocks(body).every(block => block.block_type !== 10052)).toBe(true)
    expect(blocks(body).length).toBe(1)
  })

  it('sends an empty list as no block, not as an empty block', () => {
    const body = buildChatBody('hello', { images: [] })
    expect(blocks(body).every(block => block.block_type !== 10052)).toBe(true)
  })

  it('places the attachment BESIDE the text block, never inside it', () => {
    const body = buildChatBody('这张图是什么颜色', {
      images: [{ uri: 'tos-cn-i-a9rns2rl98/abc.png', name: 'a.png', width: 64, height: 64, format: 'png' }],
    })
    const list = blocks(body)
    expect(list.map(block => block.block_type)).toEqual([10000, 10052])
    // The text block must stay byte-identical to a text-only turn's.
    const text = list[0].content as { text_block: { text: string } }
    expect(text.text_block.text).toBe('这张图是什么颜色')
    const attachment = list[1].content as { attachment_block: { attachments: Array<Record<string, unknown>> } }
    const [one] = attachment.attachment_block.attachments
    expect(one.type).toBe(1)
    expect(one.parse_state).toBe(0)
    expect(one.review_state).toBe(1)
    expect(one.upload_status).toBe(1)
    expect(one.progress).toBe(100)
    expect((one.image as { uri: string }).uri).toBe('tos-cn-i-a9rns2rl98/abc.png')
  })

  it('gives each attachment its own identifier', () => {
    const body = buildChatBody('two', {
      images: [
        { uri: 'tos-cn-i-a9rns2rl98/a.png' },
        { uri: 'tos-cn-i-a9rns2rl98/b.png' },
      ],
    })
    const attachment = blocks(body)[1].content as { attachment_block: { attachments: Array<{ identifier: string }> } }
    const ids = attachment.attachment_block.attachments.map(one => one.identifier)
    expect(new Set(ids).size).toBe(2)
  })
})

describe('reading images out of an inbound turn', () => {
  it('decodes the data-URL shape pi-ai actually sends', () => {
    const found = imagesOfContent([{ type: 'text', text: 'x' }, { type: 'image', image: dataUrl() }])
    expect(found.length).toBe(1)
    expect(found[0].format).toBe('png')
    expect(found[0].bytes.length).toBeGreaterThan(0)
  })

  it('decodes the nested base64 source shape too', () => {
    const found = imagesOfContent([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG_1X1 } }])
    expect(found.length).toBe(1)
    expect(found[0].format).toBe('jpeg')
  })

  it('ignores a remote URL instead of fetching it', () => {
    expect(imagesOfContent([{ type: 'image', image_url: 'https://example.com/a.png' }]).length).toBe(0)
  })

  it('ignores non-image parts and junk', () => {
    expect(imagesOfContent('not an array').length).toBe(0)
    expect(imagesOfContent([null, 3, { type: 'text', text: 'x' }]).length).toBe(0)
    expect(imagesOfContent([{ type: 'image', image: 'data:image/png,not-base64' }]).length).toBe(0)
  })

  it('caps how many images one turn may carry', () => {
    const many = Array.from({ length: MAX_IMAGES_PER_TURN + 4 }, () => ({ type: 'image', image: dataUrl() }))
    expect(imagesOfContent(many).length).toBe(MAX_IMAGES_PER_TURN)
  })

  it('takes the newest user message and never an older one', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'old' }, { type: 'image', image: dataUrl() }] },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: 'plain follow-up' },
    ]
    expect(lastUserImages(messages).length).toBe(0)
  })

  it('never crosses a real follow-up, assistant reply or tool result to recover an old image', () => {
    const old = { role: 'user', content: [{ type: 'image', image: dataUrl() }] }
    const reminder = { role: 'user', content: '<system-reminder>runtime</system-reminder>' }
    for (const role of ['user', 'assistant', 'tool']) {
      expect(lastUserImages([old, { role, content: 'next' }, reminder])).toEqual([])
    }
    expect(lastUserImages([old, reminder])).toHaveLength(1)
  })

  it('finds the image when the newest user message is the one carrying it', () => {
    const messages = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: [{ type: 'text', text: 'this one' }, { type: 'image', image: dataUrl() }] },
    ]
    expect(lastUserImages(messages).length).toBe(1)
  })
})

describe('multimodal inbound budget', () => {
  it('admits the declared six 10 MiB images after base64 expansion plus text', () => {
    const encodedImages = MAX_IMAGES_PER_TURN * 4 * Math.ceil(MAX_IMAGE_BYTES / 3)
    const textAndImages = 4 * 1024 * 1024 + encodedImages
    expect(MAX_INBOUND_BODY_BYTES).toBeGreaterThan(textAndImages)
    // The allowance remains bounded: framing overhead is only 64 KiB.
    expect(MAX_INBOUND_BODY_BYTES).toBe(textAndImages + 64 * 1024)
  })
})

describe('vision capability is declared per model', () => {
  it('accepts images for every static and future model, including Seedream', () => {
    for (const id of ['person-kimi-k3-1-pro-261111', 'person-glm-5-4', 'future-model', 'image-gen']) {
      expect(supportsImageInput(id)).toBe(true)
    }
    expect(supportsImageInput(undefined)).toBe(false)
    expect(supportsImageInput(' ')).toBe(false)
    for (const model of discoverDoubaoModels()) expect(model.inputModalities).toEqual(['text', 'image'])
  })
})

describe('the adapter hands an attached image to the shim', () => {
  const imageMessage = (attachmentId: string) => ({
    role: 'user' as const,
    content: [
      { type: 'text', text: '这张图是什么颜色' },
      { type: 'image', attachment: { attachmentId, mediaType: 'image/png', name: 'dot.png' } },
    ],
  })

  /** Drives one request through the adapter to the loopback shim, without Doubao. */
  async function streamToShim(options: { resolveAttachments?: () => unknown; attachmentId: string }) {
    const { createDoubaoAdapter } = await import('../src/doubao-adapter.ts')
    const received: string[] = []
    const { createServer } = await import('node:http')
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const request = JSON.parse(body)
      received.push(request.model, ...lastUserImages(request.messages).map(image => Buffer.from(image.bytes).toString('base64')))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener unavailable')
    const origin = `http://127.0.0.1:${address.port}`
    const shim = { baseUrlSync: () => origin, baseUrl: async () => origin, token: () => 'test' }
    const { adapter } = createDoubaoAdapter({
      shim: shim as never,
      enabledModelIds: undefined,
      // The static catalog has no third-party entry, so the discovered shape
      // stands in for the live menu that lists GLM 5.4.
      modelsProvider: () => [{ id: 'person-glm-5-4', name: 'GLM 5.4', reasoning: true }],
      ...options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments },
    })
    const chunks: Array<Record<string, unknown>> = []
    let failure: unknown
    try {
      for await (const chunk of adapter.stream({
        provider: 'doubao',
        model: 'person-glm-5-4',
        messages: [
          imageMessage(options.attachmentId),
          ...['<system-reminder>\nThe following information describes your current session.\n</system-reminder>',
            '<system-reminder>\nA skill is a reusable set of task-specific instructions.\n</system-reminder>',
            'Time sampled while preparing turn 1, step 1: 2026-12-12T17:15:07+08:00[Asia/Shanghai]. Interpret otherwise-unqualified dates and times in this zone.\nElapsed since the preceding model-visible message: unavailable.',
          ].map(text => ({ role: 'user', content: [{ type: 'text', text }] })),
        ],
        signal: new AbortController().signal,
      } as never)) {
        chunks.push(chunk as Record<string, unknown>)
      }
    } catch (error) {
      failure = error
    }
    server.close()
    server.closeAllConnections()
    return { chunks, failure, received }
  }

  it('carries the picture once the attachment service is supplied', async () => {
    const seen: string[] = []
    const { failure, received } = await streamToShim({
      attachmentId: 'att-1',
      resolveAttachments: () => ({
        async readImageRequest() {
          seen.push('read')
          const data = Buffer.from(PNG_1X1, 'base64')
          return { data, bytes: data.length, width: 1, height: 1, mediaType: 'image/png' }
        },
      }),
    })
    // The request must clear dsh-llm-pi-ai's image admission: the failure that
    // this suite exists to prevent is the host refusing the picture with
    // "requires the durable attachment service", before the shim sees it.
    expect(failure).toBeUndefined()
    expect(received).toEqual(['person-glm-5-4', PNG_1X1])
    expect(seen).toEqual(['read'])
  })

  it('still refuses the picture when no attachment service exists', async () => {
    const { failure } = await streamToShim({ attachmentId: 'att-2' })
    expect(String((failure as Error | undefined)?.message ?? '')).toContain('durable attachment service')
  })
})
