import { request } from 'node:http'

// Tests talk to a session's control socket the way the dashboard does: HTTP over the private Unix
// socket, with no token (the socket file's 0600 mode in its 0700 directory is the authority). The
// returned object mimics the parts of a fetch Response the migrated panel tests use.

function fakeResponse(status, headers, text) {
  const headerMap = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const item of value) headerMap.append(name, item)
    else if (value !== undefined) headerMap.set(name, value)
  }
  return {
    status,
    headers: headerMap,
    async text() { return text },
    async json() { return JSON.parse(text) },
    clone() { return fakeResponse(status, headers, text) },
  }
}

export function controlCall(socketPath, path, { method = 'GET', body, rawBody, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const hasBody = body !== undefined || rawBody !== undefined
    const req = request({
      socketPath,
      path,
      method,
      headers: {
        ...(hasBody && !Object.keys(headers).some(name => name.toLowerCase() === 'content-type') ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve(fakeResponse(res.statusCode ?? 0, res.headers, Buffer.concat(chunks).toString('utf-8'))))
    })
    req.on('error', reject)
    if (rawBody !== undefined) req.write(rawBody)
    else if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
}
