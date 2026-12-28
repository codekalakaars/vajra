import { spawn } from 'node:child_process'
import { createServer } from 'node:http'

// Plays the model for the check in check.ts, inside the brain's sandbox, in front of the real `codex app-server`. The prompt is the list of calls to make; the closing message is the list of what came back.

interface Call { name: string; arguments?: unknown }
interface Item { type?: string; output?: unknown; content?: { text?: string }[] }

const MARK = 'VAJRA-CHECK '

const server = createServer((req, res) => {
  const parts: Buffer[] = []
  req.on('data', (chunk: Buffer) => { parts.push(chunk) }).on('end', () => {
    if (req.url?.endsWith('/responses') !== true) { res.writeHead(404).end('{}'); return }
    const asked = JSON.parse(Buffer.concat(parts).toString('utf-8')) as { input: Item[]; tools?: unknown }
    const prompt = asked.input.flatMap(item => (Array.isArray(item.content) ? item.content : [])).map(part => part.text ?? '').find(text => text.startsWith(MARK)) ?? `${MARK}[]`
    const calls = JSON.parse(prompt.slice(MARK.length)) as Call[]
    const outputs = asked.input.filter(item => item.type?.endsWith('_output') === true).map(item => item.output)
    const call = calls[outputs.length]
    const id = `c${outputs.length}`
    const item = call !== undefined
      ? { type: 'function_call', id: `f${id}`, call_id: id, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) }
      : { type: 'message', id: `m${id}`, role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ outputs, tools: JSON.stringify([asked.tools ?? [], asked.input[0]]) }) }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type: string, more: Record<string, unknown>): void => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`) }
    send('response.created', { response: { id: `r${id}` } })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { id: `r${id}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
    res.end()
  })
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const provider = `{name="stand-in",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",requires_openai_auth=false}`
  const child = spawn(process.argv[2] ?? '', ['app-server', '-c', 'model_provider="stand-in"', '-c', `model_providers.stand-in=${provider}`], { stdio: 'inherit' })
  child.on('error', () => process.exit(127))
  child.on('exit', code => process.exit(code ?? 1))
})
