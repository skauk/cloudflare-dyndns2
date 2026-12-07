/**
 * cloudflare-dyndns2
 */
import { env } from 'cloudflare:workers'
import { isIP } from 'node:net'

const CF_API_BASEURL = 'https://api.cloudflare.com/client/v4/'
// Maximum number of hostnames per request, as defined by dyndns2
const MAX_HOSTNAMES = 20

const FQDN_REGEX = /(?=^.{4,253}$)(^((?!-)[a-zA-Z0-9-]{0,62}[a-zA-Z0-9]\.)+[a-zA-Z]{2,63}$)/;

/**
 * Cloudflare API access of one request.
 * @typedef {Object} Api
 * @property {string} token Cloudflare API token
 * @property {boolean} passThrough True when the token is the password sent by the client
 * @property {Object<string, Promise<string>>} zones Zone IDs by zone name, cached per request
 */

/**
 * Comment stored on records changed by this Worker (limited to 100 characters on the Free plan).
 * @returns {string}
 */
function recordComment() {
  return 'Updated by cloudflare-dyndns2 at ' + new Date().toISOString().slice(0, 19) + 'Z'
}

/**
 * Response that is never cached by default. Non-string bodies are serialized as JSON.
 * Entries in headers override the default headers (case-insensitive).
 * @param {string|Object} body
 * @param {number} [status]
 * @param {Object|Headers} [headers]
 * @param {string} [contentType]
 * @returns {Response}
 */
function respond(body, status = 200, headers = {}, contentType = 'text/plain') {
  const merged = new Headers({ 'Content-Type': contentType + ';charset=UTF-8', 'Cache-Control': 'no-store' })
  new Headers(headers).forEach((value, name) => merged.set(name, value))
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: merged })
}

/**
 * Error that is turned into a JSON error response by the fetch handler.
 */
class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} statusText
   * @param {string} reason
   */
  constructor(status, statusText, reason) {
    super(reason)
    this.status = status
    this.statusText = statusText
    this.reason = { success: false, errors: reason, messages: [] }
  }
}

/**
 * Receives a HTTP request and replies with a response.
 * @param {Request} request
 * @returns {Promise<Response>}
 */
async function handleRequest(request) {
  const url = new URL(request.url)
  const jsonResponse = url.searchParams.get('json')

  // Only GET requests are supported
  if (request.method !== 'GET') {
    return respond('badrequest')
  }

  if (url.pathname === '/') {
    return Response.redirect('https://github.com/jayme-github/cloudflare-dyndns2', 301)
  }

  // In the case of a "Basic" authentication, the exchange
  // MUST happen over an HTTPS (TLS) connection to be secure.
  if ('https:' !== url.protocol || 'https' !== request.headers.get('x-forwarded-proto')) {
    throw new HttpError(400, 'Bad Request', 'Please use a HTTPS connection.')
  }

  // The "Authorization" header is sent when authenticated.
  if (!request.headers.has('Authorization')) {
    // Prompts the user for credentials.
    const headers = { 'WWW-Authenticate': 'Basic realm="cloudflare-dyndns2", charset="UTF-8"' }
    return jsonResponse
      ? respond({ success: false, errors: ['Authentication required'], messages: [] }, 401, headers, 'application/json')
      : respond('badauth', 401, headers)
  }
  // Throws exception when authorization fails.
  const { user, pass } = basicAuthentication(request)
  // With a CF_API_TOKEN the client logs in with USERNAME/PASSWORD. Without one, the password the client
  // sends is the Cloudflare API token itself, and the Cloudflare API rejects it if it is not valid.
  const passThrough = !env.CF_API_TOKEN
  if (passThrough) {
    if (!pass) {
      throw new HttpError(401, 'Unauthorized', 'Invalid API token.')
    }
  } else {
    await verifyCredentials(user, pass)
  }
  const api = { token: passThrough ? pass : env.CF_API_TOKEN, passThrough, zones: {} }

  // Any path is an update request. Clients use /nic/update (legacy) or /v3/update.
  const hostnames = url.searchParams.get('hostname')
  if (hostnames === null) {
    return respond('notfqdn')
  }

  const hostList = hostnames.split(',')
  if (hostList.length > MAX_HOSTNAMES) {
    return jsonResponse
      ? respond({ success: false, errors: ['Too many hostnames (max ' + MAX_HOSTNAMES + ')'], messages: [] }, 200, {}, 'application/json')
      : respond('numhost')
  }

  const newIPs = parseNewIPs(url, request.headers)
  console.log('New IPv4: ' + newIPs.A + ', New IPv6: ' + newIPs.AAAA)

  // Hosts are updated in parallel, results stay in order of appearance in the hostname parameter
  const results = await Promise.all(
    hostList.map(hostname => updateHost(hostname, newIPs, api))
  )

  if (jsonResponse) {
    // Speaking messages with some additional context
    const errors = results.flatMap(r => r.errors)
    return respond({ success: errors.length === 0, errors, messages: results.flatMap(r => r.messages) }, 200, {}, 'application/json')
  }
  // dyndns2 compatible text messages (https://help.dyn.com/remote-access-api/return-codes/)
  return respond(results.map(r => r.status).join('\n'))
}

/**
 * Update the A/AAAA records of one host, missing records are created.
 *
 * Returns one dyndns2 status per host (https://help.dyn.com/return-codes/), in format:
 * <status> <list of IPs>
 * IPs separated by comma (in order of appearance in myip parameter).
 * If at least one error was encountered, the status is "dnserr".
 * Else, if at least one record of a host was updated, the status is "good".
 * If we just encounter noops for a host, the status is "nochg".
 * @param {string} hostname
 * @param {{A: ?string, AAAA: ?string, ipList: string}} newIPs
 * @param {Api} api
 * @returns {Promise<{status: string, messages: string[], errors: string[]}>}
 */
async function updateHost(hostname, newIPs, api) {
  if (!FQDN_REGEX.test(hostname)) {
    return { status: 'notfqdn', messages: [], errors: ['Hostname is not a valid FQDN: ' + hostname] }
  }
  console.log('Update for host ' + hostname)

  let zoneID
  try {
    zoneID = await findZoneID(hostname, api)
  } catch (err) {
    rejectInvalidToken(err, api)
    console.log('Error fetching zoneID: ' + err.message)
    // Return nohost if zone not found
    return { status: 'nohost', messages: [], errors: ['Error fetching zone for ' + hostname + ': ' + err.message] }
  }

  // Fetch the existing records of the types we have a new IP for
  const types = ['A', 'AAAA'].filter(type => newIPs[type] !== null)
  let lists
  try {
    lists = await Promise.all(
      types.map(type => cf('zones/' + zoneID + '/dns_records', { token: api.token, query: { name: hostname, type } }))
    )
  } catch (err) {
    rejectInvalidToken(err, api)
    console.log('Error fetching records: ' + err.message)
    // Return internal error on cfAPI error
    return { status: '911', messages: [], errors: ['Error fetching records for ' + hostname + ': ' + err.message] }
  }

  // Update existing records and create missing ones, all in parallel, but report in record order
  const outcomes = await Promise.all(types.flatMap((type, i) => {
    const newIP = newIPs[type]
    const label = type + ' record ' + hostname
    if (lists[i].length === 0) {
      // Create the record, TTL is automatic and the record is not proxied
      return [cf('zones/' + zoneID + '/dns_records', {
        token: api.token,
        method: 'POST',
        body: { type, name: hostname, content: newIP, ttl: 1, proxied: false, comment: recordComment() },
      }).then(
        () => ({ good: true, message: label + ' created with: ' + newIP }),
        err => {
          rejectInvalidToken(err, api)
          console.log('Error creating ' + label + ': ' + err.message)
          return { error: 'Error creating ' + type + ' ' + hostname + ': ' + err.message }
        },
      )]
    }
    return lists[i].map(async record => {
      if (record.content === newIP) {
        return { nochg: true, message: label + ' is up to date since ' + record.modified_on }
      }
      try {
        await cf('zones/' + zoneID + '/dns_records/' + record.id, {
          token: api.token,
          method: 'PATCH',
          body: { content: newIP, comment: recordComment() },
        })
        return { good: true, message: label + ' updated with: ' + newIP }
      } catch (err) {
        rejectInvalidToken(err, api)
        console.log('Error updating ' + label + ': ' + err.message)
        return { error: 'Error updating ' + type + ' ' + hostname + ': ' + err.message }
      }
    })
  }))

  const messages = outcomes.filter(o => o.message).map(o => o.message)
  const errors = outcomes.filter(o => o.error).map(o => o.error)
  const status = errors.length > 0 ? 'dnserr'
    : outcomes.some(o => o.good) ? 'good'
    : outcomes.some(o => o.nochg) ? 'nochg'
    : '911'
  return { status: status + ' ' + newIPs.ipList, messages, errors }
}

/**
 * Call the Cloudflare API and return its result.
 * @param {string} uri Path below the API base URL, e.g. 'zones'
 * @param {Object} options
 * @param {string} options.token Cloudflare API token
 * @param {Object} [options.query] Query parameters
 * @param {string} [options.method] HTTP method (default GET)
 * @param {Object} [options.body] Request body, sent as JSON
 * @returns {Promise<any>}
 * @throws {Error} with the API errors (JSON) as message, authFailed is set when the token was rejected
 */
async function cf(uri, { token, query, method, body }) {
  const path = CF_API_BASEURL + uri + (query ? '?' + new URLSearchParams(query) : '')
  let response, result
  try {
    response = await fetch(path, {
      method,
      body: body && JSON.stringify(body),
      headers: {
        'content-type': 'application/json;charset=UTF-8',
        'authorization': 'Bearer ' + token,
      },
    })
    result = await response.json()
  } catch (exception) {
    throw new Error(JSON.stringify([exception.toString()]))
  }
  if (!result.success) {
    const err = new Error(JSON.stringify(result.errors))
    // 403/9109: invalid token, 400/6003: malformed token, 10000: authentication error
    err.authFailed = response.status === 401 || response.status === 403 ||
      result.errors.some(e => [6003, 9109, 10000].includes(e.code))
    throw err
  }
  return result.result
}

/**
 * When the client's password is used as the Cloudflare API token, a token rejected by Cloudflare
 * is an authentication failure of the client. Otherwise the error is left to the caller.
 * @param {Error} err
 * @param {Api} api
 * @throws {HttpError}
 */
function rejectInvalidToken(err, api) {
  if (api.passThrough && err.authFailed) {
    throw new HttpError(401, 'Unauthorized', 'Invalid API token.')
  }
}

/**
 * Find the ID of the zone a hostname belongs to.
 * The first label is the record and the rest is the zone (ddns.example.co.uk -> example.co.uk).
 * Lookups are cached (as promises) per request in api.zones.
 * @param {string} hostname
 * @param {Api} api
 * @returns {Promise<string>}
 * @throws {Error} when the zone does not exist or the API call fails
 */
function findZoneID(hostname, api) {
  const zoneName = hostname.substring(hostname.indexOf('.') + 1)
  api.zones[zoneName] ??= cf('zones', { token: api.token, query: { name: zoneName } }).then(zones => {
    if (zones.length === 0) {
      throw new Error('Zone not found.')
    }
    // Just use the first zone found
    return zones[0].id
  })
  return api.zones[zoneName]
}

/**
 * Parse the desired new IPv4 and/or IPv6 IP.
 * ipList is returned to keep track of the order of usable IPs for the dyndns2 response
 * @param {URL} url
 * @param {Headers} headers
 * @returns {{ A: ?string, AAAA: ?string, ipList: string }}
 * @throws {HttpError}
 */
function parseNewIPs(url, headers) {
  const newIPs = { A: null, AAAA: null }
  const ipList = []
  const add = ip => {
    const type = { 4: 'A', 6: 'AAAA' }[isIP(ip)]
    if (type && newIPs[type] === null) {
      newIPs[type] = ip
      ipList.push(ip)
    }
  }

  // myip might contain an IPv4 and an IPv6 IP, separated by comma
  // (https://help.dyn.com/perform-update.html). The spec does not cover multiple IPs of the
  // same type (updating a round robin is not allowed), so only the first IP of each type is used.
  for (const ip of (url.searchParams.get('myip') ?? '').split(',')) {
    add(ip)
  }
  if (ipList.length === 0) {
    // The myip parameter did not provide a usable IP.
    // Try to determine a IP from the Cloudflare header (which might be v4 or v6).
    console.log('Got no valid IP from myip, trying header')
    add(headers.get('CF-Connecting-IP') ?? '')
  }
  if (ipList.length === 0) {
    throw new HttpError(500, 'Internal Server Error', 'Unable to get IP from parameter "myip" or CF-Connecting-IP header.')
  }
  return { ...newIPs, ipList: ipList.join(',') }
}

/**
 * Constant-time string comparison (both values are hashed first so the length does not leak).
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
async function safeEqual(a, b) {
  const encoder = new TextEncoder()
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ])
  return crypto.subtle.timingSafeEqual(hashA, hashB)
}

/**
 * Verifies the credentials against the USERNAME variable and the PASSWORD secret.
 * Throws exception on verification failure.
 * @param {string} user
 * @param {string} pass
 * @throws {HttpError}
 */
async function verifyCredentials(user, pass) {
  // Reject unconfigured or empty credentials
  if (!env.USERNAME || !env.PASSWORD) {
    console.log('USERNAME or PASSWORD is not configured')
    throw new HttpError(401, 'Unauthorized', 'Invalid username/password.')
  }
  // Always compare both values so timing does not reveal which one was wrong
  const userOK = await safeEqual(user, env.USERNAME)
  const passOK = await safeEqual(pass, env.PASSWORD)
  if (!userOK || !passOK) {
    console.log(`User: ${user} failed authentication`)
    throw new HttpError(401, 'Unauthorized', 'Invalid username/password.')
  }
  console.log(`User: ${user} authenticated`)
}

/**
 * Parse HTTP Basic Authorization value.
 * @param {Request} request
 * @throws {HttpError}
 * @returns {{ user: string, pass: string }}
 */
function basicAuthentication(request) {
  const Authorization = request.headers.get('Authorization')

  const [scheme, encoded] = Authorization.split(' ')

  // The Authorization header must start with "Basic", followed by a space.
  if (!encoded || scheme !== 'Basic') {
    throw new HttpError(400, 'Bad Request', 'Malformed authorization header.')
  }

  // Decodes the base64 value and performs unicode normalization.
  // @see https://datatracker.ietf.org/doc/html/rfc7613#section-3.3.2 (and #section-4.2.2)
  // @see https://dev.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/String/normalize
  const buffer = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
  const decoded = new TextDecoder().decode(buffer).normalize()

  // The username & password are split by the first colon.
  //=> example: "username:password"
  const index = decoded.indexOf(':')

  // The user & password are split by the first colon and MUST NOT contain control characters.
  // @see https://tools.ietf.org/html/rfc5234#appendix-B.1 (=> "CTL = %x00-1F / %x7F")
  if (index === -1 || /[\0-\x1F\x7F]/.test(decoded)) {
    throw new HttpError(400, 'Bad Request', 'Invalid authorization value.')
  }

  return {
    user: decoded.substring(0, index),
    pass: decoded.substring(index + 1),
  }
}

export default {
  async fetch(request) {
    try {
      return await handleRequest(request)
    } catch (err) {
      console.log('handleRequest failed:', err.reason)
      // Same shape as before: the reason object is wrapped in the errors array
      return respond(
        { success: false, errors: [err.reason || 'Unknown Error'], messages: [] },
        err.status || 500,
        {},
        'application/json',
      )
    }
  },
}
