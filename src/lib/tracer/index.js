const Agent = require('@mojaloop/elastic-apm-node')
const Tracer = require('@mojaloop/elastic-apm-node-opentracing')
const Config = require('../config')

const agent = (function () {
  // Util.startingProcess owns uncaught exceptions; the agent's own handler would exit the process with code 1 as soon
  // as it has reported the error, racing the service's stop
  const self = Agent.start({ ...Config.APM, captureExceptions: false })
  this.agent = self
  self.captureError()
  return this
})()

const tracer = (function () {
  const self = new Tracer(agent.agent)
  this.tracer = self
  return this
})()

module.exports = {
  agent: agent.agent,
  tracer: tracer.tracer
}
