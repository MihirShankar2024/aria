import type { AiRelayRequest, AiRelayResponse } from '../types/api'

/**
 * POST one turn to the relay and read its SSE stream. `onText` fires for each visible text delta
 * as the model generates it (live chat rendering); the returned promise resolves from the terminal
 * `done` frame, which carries the full structured message (tool_use/thinking blocks, stop_reason,
 * usage) the caller's agent loop needs. The caller owns the loop (tool execution + re-posting).
 *
 * `signal` aborts the request mid-generation — without it, a caller that wants to stop can only set
 * a flag and wait out the rest of the hop (many seconds on a long message), so the Stop button reads
 * as broken. Aborting also closes the connection, which lets the relay stop the upstream generation.
 */
export async function fetchClaude(
  request: AiRelayRequest,
  onText?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<AiRelayResponse> {
  const res = await fetch('/api/claude', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  })
  if (!res.ok || !res.body) {
    const text = await res.text()
    throw new Error(`Claude API error ${res.status}: ${text}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done: AiRelayResponse | null = null

  const handleFrame = (payload: string) => {
    if (!payload) return
    const evt = JSON.parse(payload) as
      | { type: 'text'; text: string }
      | { type: 'error'; error: string }
      | ({ type: 'done' } & AiRelayResponse)
    if (evt.type === 'text') onText?.(evt.text)
    else if (evt.type === 'error') throw new Error(evt.error)
    else if (evt.type === 'done') done = evt
  }

  for (;;) {
    const { value, done: streamDone } = await reader.read()
    if (streamDone) break
    buffer += decoder.decode(value, { stream: true })
    // SSE frames are separated by a blank line; each frame's payload lives on `data:` lines.
    let sep: number
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep)
      buffer = buffer.slice(sep + 2)
      const data = frame
        .split('\n')
        .filter(l => l.startsWith('data:'))
        .map(l => l.slice(5).trim())
        .join('')
      handleFrame(data)
    }
  }

  if (!done) throw new Error('Claude API stream ended without a result')
  return done
}
