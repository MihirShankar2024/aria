/// <reference types="node" />
import Anthropic from '@anthropic-ai/sdk'
import type { VercelRequest, VercelResponse } from '@vercel/node'

// Stateless relay for the client-orchestrated agent loop. The score, reducer, and the editing
// command layer live in the browser, so tool EXECUTION happens client-side; this endpoint only
// proxies `messages.create` (the API key must stay server-side) and returns the raw content
// blocks (including `tool_use`) so the client can run its own loop.
//
// The client sends an already-shaped request: model, system (cacheable blocks), the full message
// history (incl. tool_result blocks), and the tool definitions. We forward verbatim and hand back
// content + stop_reason + usage. No server-side tool loop, no thinking (kept off for a simpler
// client loop — adaptive thinking can be added later with block echo-back).
interface RelayRequest {
  model?: string
  max_tokens?: number
  system?: Anthropic.Messages.TextBlockParam[] | string
  messages: Anthropic.Messages.MessageParam[]
  tools?: Anthropic.Messages.Tool[]
  thinking?: Anthropic.Messages.ThinkingConfigParam
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed')
    return
  }

  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    res.status(500).send('ANTHROPIC_API_KEY not set')
    return
  }

  // Server-Sent Events: forward text deltas as the model generates them so the chat can render
  // live (perceived latency), then emit a terminal `done` frame carrying the full structured
  // message the client's agent loop needs (tool_use / thinking blocks, stop_reason, usage).
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`)

  try {
    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as RelayRequest
    const { model, max_tokens, system, messages, tools, thinking } = body

    const client = new Anthropic({ apiKey })
    // The client picks model + thinking per turn (Sonnet + disabled for edits, Opus + adaptive for
    // hard reasoning). We forward whatever it sends; adaptive thinking blocks are echoed back
    // unchanged by the client, so multi-turn replay stays valid.
    const stream = client.messages.stream({
      model: model ?? 'claude-opus-4-8',
      max_tokens: max_tokens ?? 8000,
      ...(thinking ? { thinking } : {}),
      ...(system ? { system } : {}),
      ...(tools && tools.length ? { tools } : {}),
      messages,
    })
    // Only surface visible text to the UI (not thinking deltas), matching prior behavior.
    stream.on('text', (delta: string) => send({ type: 'text', text: delta }))
    // The client aborts this request when the user hits Stop. Nothing is listening once that happens,
    // so stop the upstream generation too — otherwise it runs to completion and bills for output no
    // one will ever see. `close` also fires on the normal path (right after res.end()), hence the
    // flag: only a close BEFORE the message is done means the client actually went away.
    let finished = false
    res.on('close', () => { if (!finished) stream.abort() })
    const response = await stream.finalMessage()
    finished = true

    send({
      type: 'done',
      content: response.content,
      stop_reason: response.stop_reason,
      usage: response.usage,
      model: response.model,
    })
    res.end()
  } catch (err) {
    // A client-side Stop aborts the stream, which lands here. The socket is already gone and the user
    // knows they cancelled — writing to it would only risk an EPIPE on a dead connection.
    if (req.destroyed) return
    const message = err instanceof Error ? err.message : 'Unknown error'
    // If headers are already flushed we can't change the status; deliver the error on the stream.
    if (res.headersSent) send({ type: 'error', error: message })
    else res.status(500).json({ error: message })
    res.end()
  }
}
