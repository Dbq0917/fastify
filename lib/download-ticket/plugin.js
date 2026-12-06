'use strict'

const { DownloadTicketService } = require('./index')

function reasonStatus (reason) {
  switch (reason) {
    case 'expired':
      return 410
    case 'bad-signature':
    case 'unknown-key':
      return 403
    case 'malformed':
      return 400
    default:
      return 404
  }
}

async function downloadTicketPlugin (fastify, options = {}) {
  const service = options.service || new DownloadTicketService(options)
  await service.init()

  const prefix = options.prefix || '/downloads'

  fastify.decorate('downloadTickets', service)

  fastify.post(`${prefix}/tickets`, async (request, reply) => {
    const body = request.body || {}

    let result
    try {
      result = await service.issueOnce(body, {
        expiresAt: body.expiresAt,
        ticketTtlMs: options.ticketTtlMs
      })
    } catch (error) {
      reply.code(400)
      return { ok: false, reason: 'invalid-request', message: error.message }
    }

    if (!result.ok) {
      reply.code(409)
      return result
    }

    reply.code(result.reused ? 200 : 201)
    return {
      ok: true,
      ticket: result.ticket,
      orderId: result.orderId,
      display: result.display,
      reused: result.reused
    }
  })

  fastify.get(`${prefix}/tickets/*`, async (request, reply) => {
    const ticket = request.params['*']
    const result = await service.verify(ticket)
    if (!result.ok) {
      reply.code(reasonStatus(result.reason))
      return {
        ok: false,
        reason: result.reason,
        display: result.display
      }
    }

    return {
      ok: true,
      orderId: result.payload.orderId,
      display: result.display,
      keyId: result.keyId,
      legacy: result.legacy
    }
  })

  fastify.post(`${prefix}/tickets/verify`, async (request, reply) => {
    const ticket = request.body && request.body.ticket
    if (typeof ticket !== 'string' || ticket === '') {
      reply.code(400)
      return { ok: false, reason: 'invalid-request' }
    }

    const result = await service.verify(ticket)
    if (!result.ok) {
      reply.code(reasonStatus(result.reason))
      return {
        ok: false,
        reason: result.reason,
        display: result.display
      }
    }

    return {
      ok: true,
      orderId: result.payload.orderId,
      display: result.display,
      legacy: result.legacy
    }
  })

  return service
}

module.exports = downloadTicketPlugin
module.exports.downloadTicketPlugin = downloadTicketPlugin
