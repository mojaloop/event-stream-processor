/*****
 License
 --------------
 Copyright © 2020-2026 Mojaloop Foundation
 The Mojaloop files are made available by the Mojaloop Foundation under the Apache License, Version 2.0 (the "License") and you may not use these files except in compliance with the License. You may obtain a copy of the License at

 http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, the Mojaloop files are distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

 Contributors
 --------------
 This is the official list of the Mojaloop project contributors for this file.
 Names of the original copyright holders (individuals or organizations)
 should be listed with a '*' in the first column. People who have
 contributed from an organization can be listed under the organization
 that actually holds the copyright for their contributions (see the
 Mojaloop Foundation for an example). Those individuals should have
 their names indented and be marked with a '-'. Email address can be added
 optionally within square brackets <email>.

 * Mojaloop Foundation
 - Juan Correa <code@juancorrea.io>
 --------------
 * Mojaloop Foundation
 - Juan Correa <code@juancorrea.io>
 --------------
 ******/

'use strict'

const test = require('tape')
const sinon = require('sinon')
const proxyquire = require('proxyquire').noCallThru()
const { EventEmitter } = require('node:events')

const createSetup = ({ registerFails = false, serverStopFails = false, cacheStopFails = false, commitError = null, autoCommitCheckError = null, elasticError = null } = {}) => {
  const consumer = new EventEmitter()
  consumer.commitMessageSync = commitError ? sinon.stub().throws(commitError) : sinon.stub()
  const Consumer = {
    createHandler: registerFails ? sinon.stub().rejects(new Error('kafka down')) : sinon.stub().resolves(),
    getConsumer: sinon.stub().returns(consumer),
    isConsumerAutoCommitEnabled: autoCommitCheckError ? sinon.stub().throws(autoCommitCheckError) : sinon.stub().returns(false),
    disconnectAll: sinon.stub().resolves()
  }
  const server = { stop: serverStopFails ? sinon.stub().rejects(new Error('server stop failed')) : sinon.stub().resolves() }
  const createHealthCheckServer = sinon.stub().resolves(server)
  const Rx = require('rxjs')
  const TraceObservable = {
    initializeCache: sinon.stub().resolves(true),
    stopCache: cacheStopFails ? sinon.stub().rejects(new Error('cache stop failed')) : sinon.stub().resolves(),
    extractContextObservable: sinon.stub().returns(Rx.EMPTY)
  }
  const ElasticSearchClient = { close: sinon.stub() }
  const apmAgent = { flush: sinon.stub().callsFake(cb => cb()) }
  const Logger = { debug: sinon.stub(), error: sinon.stub() }
  const elasticsearchClientObservable = elasticError ? sinon.stub().throws(elasticError) : sinon.stub().returns(Rx.EMPTY)

  const { setup, stop } = proxyquire('../../src/setup', {
    '@mojaloop/central-services-shared': {
      Util: {
        Kafka: {
          transformGeneralTopicName: sinon.stub().returns('topic-event'),
          getKafkaConfig: sinon.stub().returns({ rdkafkaConf: {} })
        }
      },
      Enum: { Events: { Event: { Action: { EVENT: 'event' }, Type: { EVENT: 'event' } } }, Kafka: { Config: { CONSUMER: 'CONSUMER' } } },
      HealthCheck: { HealthCheck: sinon.stub() }
    },
    '@mojaloop/central-services-stream': { Util: { Consumer } },
    '@mojaloop/central-services-logger': Logger,
    '@mojaloop/central-services-health': { createHealthCheckServer, defaultHealthHandler: sinon.stub() },
    './lib/config': {
      PORT: 3082,
      CACHE_CONFIG: {},
      KAFKA_CONFIG: { TOPIC_TEMPLATES: { GENERAL_TOPIC_TEMPLATE: { TEMPLATE: 'topic-{{functionality}}' } } }
    },
    './lib/healthCheck/subServiceHealth': { getSubServiceHealthBroker: sinon.stub() },
    './observables': { TraceObservable, elasticsearchClientObservable },
    './lib/efk': { ElasticSearchClient },
    './lib/tracer': { agent: apmAgent }
  })

  return { setup, stop, consumer, Consumer, server, createHealthCheckServer, TraceObservable, ElasticSearchClient, apmAgent, elasticsearchClientObservable, Logger }
}

// Collects the unhandled rejections raised while a test runs (they would end the service under startingProcess)
const trackUnhandledRejections = (t) => {
  const reasons = []
  const handler = (reason) => reasons.push(reason)
  process.on('unhandledRejection', handler)
  t.teardown(() => process.removeListener('unhandledRejection', handler))
  return reasons
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('setup starts the consumer, the cache and the health check server, and processes messages', async t => {
  const ctx = createSetup()
  await ctx.setup()

  t.ok(ctx.Consumer.createHandler.calledOnce, 'consumer handler created')
  t.ok(ctx.TraceObservable.initializeCache.calledOnce, 'cache initialised')
  t.ok(ctx.createHealthCheckServer.calledOnceWith(3082), 'health check server started')

  const message = { value: { metadata: { event: { type: 'log' } } } }
  ctx.consumer.emit('message', message)
  await new Promise(resolve => setImmediate(resolve))
  t.ok(ctx.elasticsearchClientObservable.calledOnceWith({ message }), 'message sent to Elasticsearch')
  t.ok(ctx.consumer.commitMessageSync.calledOnceWith(message), 'message committed')

  await ctx.stop()
  t.end()
})

test('stop closes what setup opened, once, health check server first', async t => {
  const ctx = createSetup()
  await ctx.setup()

  await ctx.stop()
  await ctx.stop()

  t.ok(ctx.server.stop.calledOnceWith({ timeout: 5000 }), 'health check server stopped once')
  t.ok(ctx.Consumer.disconnectAll.calledOnce, 'Kafka consumer disconnected once')
  t.ok(ctx.server.stop.calledBefore(ctx.Consumer.disconnectAll), 'server stopped before the consumer')
  t.ok(ctx.Consumer.disconnectAll.calledBefore(ctx.apmAgent.flush), 'consumer disconnected before the APM flush')
  t.ok(ctx.TraceObservable.stopCache.called, 'trace cache stopped')
  t.ok(ctx.ElasticSearchClient.close.called, 'Elasticsearch client closed')

  ctx.consumer.emit('message', { value: { metadata: { event: { type: 'log' } } } })
  await new Promise(resolve => setImmediate(resolve))
  t.ok(ctx.elasticsearchClientObservable.notCalled, 'no message processed after stop')
  t.end()
})

test('stop after a failed setup closes the consumer and skips the server it never started', async t => {
  const ctx = createSetup({ registerFails: true })
  try {
    await ctx.setup()
    t.fail('setup should reject')
  } catch (err) {
    t.equal(err.message, 'kafka down', 'setup rejects')
  }

  await ctx.stop()
  t.ok(ctx.createHealthCheckServer.notCalled, 'health check server never started')
  t.ok(ctx.server.stop.notCalled, 'no server to stop')
  t.ok(ctx.Consumer.disconnectAll.calledOnce, 'consumer disconnected')
  t.ok(ctx.TraceObservable.stopCache.calledOnce, 'trace cache stopped')
  t.end()
})

test('stop runs every step when some fail and throws their errors together', async t => {
  const ctx = createSetup({ serverStopFails: true, cacheStopFails: true })
  await ctx.setup()

  try {
    await ctx.stop()
    t.fail('stop should reject')
  } catch (err) {
    t.ok(err instanceof AggregateError, 'rejects with an AggregateError')
    t.equal(err.message, 'stop failed', 'AggregateError message')
    t.deepEqual(err.errors.map(e => e.message), ['server stop failed', 'cache stop failed'], 'both failures reported, in step order')
  }
  t.ok(ctx.Consumer.disconnectAll.calledOnce, 'consumer disconnected after the server stop failed')
  t.ok(ctx.apmAgent.flush.calledOnce, 'APM agent flushed')
  t.ok(ctx.ElasticSearchClient.close.calledOnce, 'Elasticsearch client closed after the cache stop failed')

  ctx.consumer.emit('message', { value: { metadata: { event: { type: 'log' } } } })
  await new Promise(resolve => setImmediate(resolve))
  t.ok(ctx.elasticsearchClientObservable.notCalled, 'pipelines unsubscribed')

  ctx.TraceObservable.stopCache.resolves()
  await ctx.stop()
  t.ok(ctx.server.stop.calledOnce, 'a second stop does not retry the server')
  t.ok(ctx.Consumer.disconnectAll.calledOnce, 'a second stop does not disconnect again')
  t.end()
})

test('a failed commit is logged and does not become an unhandled rejection', async t => {
  const unhandled = trackUnhandledRejections(t)
  const commitError = Object.assign(new Error('Local: Erroneous state'), { code: -172 })
  const ctx = createSetup({ commitError })
  await ctx.setup()

  const message = { value: { metadata: { event: { type: 'log' } } } }
  ctx.consumer.emit('message', message)
  ctx.consumer.emit('message', message)
  await flush()

  t.ok(ctx.consumer.commitMessageSync.calledTwice, 'commit attempted for each message')
  t.ok(ctx.Logger.error.calledWith('Event Stream Processor: commit failed on topic-event', commitError), 'commit failure logged')
  t.ok(ctx.elasticsearchClientObservable.calledTwice, 'messages still processed after a failed commit')
  t.deepEqual(unhandled, [], 'no unhandled rejection')

  await ctx.stop()
  t.end()
})

test('a failed auto-commit check is logged and does not become an unhandled rejection', async t => {
  const unhandled = trackUnhandledRejections(t)
  const autoCommitCheckError = new Error('No consumer found for topic topic-event')
  const ctx = createSetup({ autoCommitCheckError })
  await ctx.setup()

  ctx.consumer.emit('message', { value: { metadata: { event: { type: 'log' } } } })
  await flush()

  t.ok(ctx.Logger.error.calledWith('Event Stream Processor: commit failed on topic-event', autoCommitCheckError), 'failure logged')
  t.ok(ctx.consumer.commitMessageSync.notCalled, 'no commit attempted')
  t.deepEqual(unhandled, [], 'no unhandled rejection')

  await ctx.stop()
  t.end()
})

test('a message that fails before it reaches the pipelines is logged, committed, and does not become an unhandled rejection', async t => {
  const unhandled = trackUnhandledRejections(t)
  const ctx = createSetup()
  await ctx.setup()

  // JSON.stringify throws on a BigInt
  const message = { value: { amount: 1n } }
  ctx.consumer.emit('message', message)
  await flush()

  t.ok(ctx.Logger.error.calledWith('Event Stream Processor: processing failed on topic-event', sinon.match.instanceOf(TypeError)), 'failure logged')
  t.ok(ctx.consumer.commitMessageSync.calledOnceWith(message), 'message still committed')
  t.deepEqual(unhandled, [], 'no unhandled rejection')

  await ctx.stop()
  t.end()
})

test('a failure starting the Elasticsearch log is logged and does not become an unhandled rejection', async t => {
  const unhandled = trackUnhandledRejections(t)
  const elasticError = new Error('elasticsearch observable failed')
  const ctx = createSetup({ elasticError })
  await ctx.setup()

  const message = { value: { metadata: { event: { type: 'log' } } } }
  ctx.consumer.emit('message', message)
  await flush()

  t.ok(ctx.Logger.error.calledWith('Event Stream Processor: Elasticsearch logging failed', elasticError), 'failure logged')
  t.ok(ctx.consumer.commitMessageSync.calledOnceWith(message), 'message committed')
  t.deepEqual(unhandled, [], 'no unhandled rejection')

  await ctx.stop()
  t.end()
})

test('the tracing pipeline resubscribes after an error without adding another message listener', async t => {
  const unhandled = trackUnhandledRejections(t)
  const ctx = createSetup()
  await ctx.setup()
  t.equal(ctx.consumer.listenerCount('message'), 1, 'one message listener after setup')

  // A message without metadata makes the tracing filter throw, and catchError resubscribes the pipeline
  for (let i = 0; i < 3; i++) {
    ctx.consumer.emit('message', { value: {} })
    await flush()
    t.equal(ctx.consumer.listenerCount('message'), 1, `still one message listener after pipeline error ${i + 1}`)
  }

  const traceMessage = { value: { metadata: { event: { type: 'trace' } } } }
  ctx.consumer.emit('message', traceMessage)
  await flush()
  t.ok(ctx.TraceObservable.extractContextObservable.calledOnceWith({ message: traceMessage }), 'resubscribed pipeline processes the next trace message once')
  t.equal(ctx.consumer.commitMessageSync.callCount, 4, 'each message committed once')
  t.deepEqual(unhandled, [], 'no unhandled rejection')

  await ctx.stop()
  t.end()
})

test('stop removes the message listener, so a later message is neither processed nor committed', async t => {
  const ctx = createSetup()
  await ctx.setup()

  await ctx.stop()
  t.equal(ctx.consumer.listenerCount('message'), 0, 'message listener removed')

  ctx.consumer.emit('message', { value: { metadata: { event: { type: 'log' } } } })
  await flush()
  t.ok(ctx.elasticsearchClientObservable.notCalled, 'message not processed')
  t.ok(ctx.consumer.commitMessageSync.notCalled, 'message not committed')
  t.end()
})
