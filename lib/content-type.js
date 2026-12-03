'use strict'

const { FifoMap: Fifo } = require('toad-cache')

/**
 * keyValuePairsReg matches a single `parameter-name "=" parameter-value`
 * at a parameter boundary, following RFC 9110 §5.6.6 grammar:
 *
 *   parameter       = parameter-name "=" parameter-value
 *   parameter-name  = token
 *   parameter-value = ( token / quoted-string )
 *   quoted-string   = DQUOTE *( qdtext / quoted-pair ) DQUOTE
 *   qdtext          = HTAB / SP / %x21 / %x23-5B / %x5D-7E / obs-text
 *   quoted-pair     = "\" ( HTAB / SP / VCHAR / obs-text )
 *   obs-text        = %x80-FF
 *
 * The value alternative accepts either a bare token or a full quoted-string
 * whose content matches the qdtext / quoted-pair character ranges. Because
 * the quoted-string branch is aware of `\"` as an escape, embedded `"` and
 * `;` characters inside a quoted value do not terminate the value.
 *
 * @see https://httpwg.org/specs/rfc9110.html#parameter
 * @type {RegExp}
 */
const keyValuePairsReg = /(?:^|;)\s*([\w!#$%&'*+.^`|~-]+)=("(?:[\t\u0020\u0021\u0023-\u005b\u005d-\u007e\u0080-\u00ff]|\\[\t\u0020-\u00ff])*"|[\w!#$%&'*+.^`|~-]+)/gu

/**
 * quotedPairReg matches a quoted-pair (a backslash followed by a single
 * quoted-pair-allowed octet) inside a quoted-string value. Per RFC 9110
 * §5.6.4, recipients that process the value of a quoted-string MUST handle
 * a quoted-pair as if it were replaced by the octet following the backslash.
 *
 * @see https://httpwg.org/specs/rfc9110.html#quoted.string
 * @type {RegExp}
 */
const quotedPairReg = /\\([\t\u0020-\u00ff])/gu

/**
 * typeNameReg is used to validate that the first part of the media-type
 * does not use disallowed characters. Types must consist solely of
 * characters that match the specified character class. It must terminate
 * with a matching character.
 *
 * @see https://httpwg.org/specs/rfc9110.html#rule.token.separators
 * @type {RegExp}
 */
const typeNameReg = /^[\w!#$%&'*+.^`|~-]+$/

/**
 * subtypeNameReg is used to validate that the second part of the media-type
 * does not use disallowed characters. Subtypes must consist solely of
 * characters that match the specified character class, and optionally
 * terminated with any amount of whitespace characters. Without the terminating
 * anchor (`$`), the regular expression will match the leading portion of a
 * string instead of the whole string.
 *
 * @see https://httpwg.org/specs/rfc9110.html#rule.token.separators
 * @type {RegExp}
 */
const subtypeNameReg = /^[\w!#$%&'*+.^`|~-]+\s*$/

/**
 * Content-Type internal shared cache
 * @type {Fifo<ContentType>}
 */
const cache = new Fifo(100)

/**
 * ContentType parses and represents the value of the content-type header.
 *
 * @see https://httpwg.org/specs/rfc9110.html#media.type
 * @see https://httpwg.org/specs/rfc9110.html#parameter
 */
class ContentType {
  #valid = false
  #empty = true
  #type = ''
  #subtype = ''
  #parameters = new Map()
  #string

  /**
   * The shared cache of ContentType instances. The cache is used to avoid
   * creating multiple instances of ContentType for the same header value.
   * @type {Fifo<ContentType>}
   */
  static get cache () { return cache }

  /**
   * Create a ContentType instance from a header value. If the value has been
   * previously parsed, the cached instance will be returned.
   * @param {string} headerValue
   * @returns {ContentType | undefined}
   */
  static from (headerValue) {
    let contentType = cache.get(headerValue)
    if (contentType !== undefined) return contentType
    contentType = new ContentType(headerValue)
    cache.set(headerValue, contentType)
    return contentType
  }

  constructor (headerValue) {
    if (headerValue == null || headerValue === '' || headerValue === 'undefined') {
      return
    }

    let sepIdx = headerValue.indexOf(';')
    if (sepIdx === -1) {
      // The value is the simplest `type/subtype` variant.
      sepIdx = headerValue.indexOf('/')
      if (sepIdx === -1) {
        // Got a string without the correct `type/subtype` format.
        return
      }

      const type = headerValue.slice(0, sepIdx).trimStart().toLowerCase()
      const subtype = headerValue.slice(sepIdx + 1).trimEnd().toLowerCase()

      if (
        typeNameReg.test(type) === true &&
        subtypeNameReg.test(subtype) === true
      ) {
        this.#valid = true
        this.#empty = false
        this.#type = type
        this.#subtype = subtype
      }

      return
    }

    // We have a `type/subtype; params=list...` header value.
    const mediaType = headerValue.slice(0, sepIdx).toLowerCase()
    const paramsList = headerValue.slice(sepIdx + 1).trim()

    sepIdx = mediaType.indexOf('/')
    if (sepIdx === -1) {
      // We got an invalid string like `something; params=list...`.
      return
    }
    const type = mediaType.slice(0, sepIdx).trimStart()
    const subtype = mediaType.slice(sepIdx + 1).trimEnd()

    if (
      typeNameReg.test(type) === false ||
      subtypeNameReg.test(subtype) === false
    ) {
      // Some portion of the media-type is using invalid characters. Therefore,
      // the content-type header is invalid.
      return
    }
    this.#type = type
    this.#subtype = subtype
    this.#valid = true
    this.#empty = false

    let matches = keyValuePairsReg.exec(paramsList)
    while (matches) {
      // https://httpwg.org/specs/rfc9110.html#parameter
      // Parameter names are case-insensitive.
      const key = matches[1].toLowerCase()
      // Parameter values might or might not be case-sensitive,
      // depending on the semantics of the parameter name.
      let value = matches[2]
      if (value.charCodeAt(0) === 0x22 /* " */) {
        // Strip the surrounding DQUOTEs and unescape quoted-pairs per
        // RFC 9110 §5.6.4. The regex guarantees the value starts and ends
        // with `"` and only contains permitted qdtext / quoted-pair octets.
        value = value.slice(1, -1)
        if (value.indexOf('\\') !== -1) {
          value = value.replace(quotedPairReg, '$1')
        }
      }
      this.#parameters.set(key, value)
      matches = keyValuePairsReg.exec(paramsList)
    }
  }

  get [Symbol.toStringTag] () { return 'ContentType' }

  get isEmpty () { return this.#empty }

  get isValid () { return this.#valid }

  get mediaType () {
    if (this.#valid === false) return undefined
    return `${this.#type}/${this.#subtype}`
  }

  get type () { return this.#type }

  get subtype () { return this.#subtype }

  get parameters () { return this.#parameters }

  toString () {
    /* c8 ignore next: we don't need to verify the cache */
    if (this.#string) return this.#string
    const parameters = []
    for (const [key, value] of this.#parameters.entries()) {
      parameters.push(`${key}="${value}"`)
    }
    const result = [this.#type, '/', this.#subtype]
    if (parameters.length > 0) {
      result.push('; ')
      result.push(parameters.join('; '))
    }
    this.#string = result.join('')
    return this.#string
  }
}

/**
 * Match tiers for a declared media-type key against the concrete media type
 * of a response. A lower rank takes precedence.
 *
 * The ordering follows the media-range precedence of RFC 9110 §12.5.1:
 * a concrete `type/subtype` declaration wins over a `type/*` range, which
 * in turn wins over the full `*`/`*` wildcard.
 */
const MEDIA_MATCH_EXACT = 0
const MEDIA_MATCH_TYPE_RANGE = 1
const MEDIA_MATCH_WILDCARD = 2

function asContentType (value) {
  if (value instanceof ContentType) {
    return value.isValid === true ? value : undefined
  }
  if (typeof value !== 'string') {
    return undefined
  }
  const parsed = ContentType.from(value)
  return parsed.isValid === true ? parsed : undefined
}

/**
 * Compute how a single declared media-type key covers a concrete media type.
 *
 * Parameters do not participate in type identity: a parameterised declared
 * key such as `application/vnd.partner+json; version=1` selects the same
 * `application/vnd.partner+json` response structure as the bare type, and a
 * concrete response carrying parameters (for example `application/json;
 * charset=utf-8`) still matches a bare `application/json` declaration.
 *
 * @param {string} declaredKey the media-type key declared in a `content` map
 * @param {ContentType} actual the parsed concrete response media type
 * @param {string} [rawContentType] the original lookup value, used for the
 *   legacy exact-string fallback on non-media-type keys
 * @returns {number | undefined} the match tier, or `undefined` when the key
 *   does not cover the concrete type
 */
function mediaMatchTier (declaredKey, actual, rawContentType) {
  const pattern = asContentType(declaredKey)
  if (pattern === undefined) {
    // Keep the historical exact-string lookup for keys/values that are not
    // parseable media types (for example a caller-provided ad-hoc key).
    return typeof rawContentType === 'string' && declaredKey === rawContentType
      ? MEDIA_MATCH_EXACT
      : undefined
  }

  if (pattern.type === '*' && pattern.subtype === '*') {
    return MEDIA_MATCH_WILDCARD
  }

  if (pattern.subtype === '*') {
    return pattern.type === actual.type ? MEDIA_MATCH_TYPE_RANGE : undefined
  }

  if (pattern.type === actual.type && pattern.subtype === actual.subtype) {
    return MEDIA_MATCH_EXACT
  }

  return undefined
}

/**
 * Resolve the compiled serializer stored in a per-media-type `content` map
 * for a concrete response content type.
 *
 * This is the single matching rule shared by response serialization, error
 * serialization and the public `reply.getSerializationFunction` /
 * `reply.serializeInput` lookups. Selection order is:
 *
 *   1. exact `type/subtype` declaration
 *   2. type range (`type/*`, for example `application/*`)
 *   3. full wildcard (`*`/`*`)
 *
 * The compiled cache is the two-cell `statusCode -> mediaType -> serializer`
 * table built from `schema.response`. When a hit goes through a range, a
 * wildcard or a parameterised declaration, the resolved function is backfilled
 * into the map under the first concrete media type that was matched, so
 * later requests for that concrete type resolve through the exact cell. The
 * original declared pattern entries are retained and undeclared concrete
 * types still resolve to `undefined` (callers enforce rejection or fallback).
 *
 * @param {Record<string, Function>} contentMap the compiled media-type map
 * @param {string | ContentType} contentType the concrete response content type
 * @returns {Function | undefined} the matching serializer, or `undefined`
 */
function resolveContentSerializer (contentMap, contentType) {
  if (contentMap === null || typeof contentMap !== 'object') {
    return undefined
  }

  const actual = asContentType(contentType)
  if (actual === undefined) {
    // Unparseable lookup value: fall back to the legacy direct key read.
    if (typeof contentType === 'string' && typeof contentMap[contentType] === 'function') {
      return contentMap[contentType]
    }
    return undefined
  }

  const rawContentType = typeof contentType === 'string' ? contentType : contentType.toString()

  let bestKey
  let bestValue
  let bestTier

  const declaredKeys = Object.keys(contentMap)
  for (let i = 0; i < declaredKeys.length; i++) {
    const key = declaredKeys[i]
    const serializer = contentMap[key]
    if (typeof serializer !== 'function') {
      continue
    }

    const tier = mediaMatchTier(key, actual, rawContentType)
    if (tier === undefined) {
      continue
    }

    // Strictly lower tier wins; the first declaration at the best tier is
    // kept, which makes duplicate parameter variants deterministic.
    if (bestTier === undefined || tier < bestTier) {
      bestKey = key
      bestValue = serializer
      bestTier = tier
    }
  }

  if (bestValue === undefined) {
    return undefined
  }

  const concreteMediaType = actual.mediaType
  if (bestKey !== concreteMediaType && contentMap[concreteMediaType] === undefined) {
    contentMap[concreteMediaType] = bestValue
  }

  return bestValue
}

ContentType.MEDIA_MATCH_EXACT = MEDIA_MATCH_EXACT
ContentType.MEDIA_MATCH_TYPE_RANGE = MEDIA_MATCH_TYPE_RANGE
ContentType.MEDIA_MATCH_WILDCARD = MEDIA_MATCH_WILDCARD
ContentType.resolveContentSerializer = resolveContentSerializer
ContentType.mediaMatchTier = mediaMatchTier

module.exports = ContentType
