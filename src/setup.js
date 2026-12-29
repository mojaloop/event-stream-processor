/*****
 License
 --------------
 Copyright © 2020-2025 Mojaloop Foundation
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
 - Name Surname <name.surname@mojaloop.io>
 * Valentin Genev <valentin.genev@modusbox.com>
 * Deon Botha <deon.botha@modusbox.com>
 --------------
 ******/

'use strict'

/**
 * @module src/setup
 */

const Kafka = require('@mojaloop/central-services-shared').Util.Kafka
const Util = require('@mojaloop/central-services-stream').Util
const Consumer = Util.Consumer
const Enum = require('@mojaloop/central-services-shared').Enum
const Logger = require('@mojaloop/central-services-logger')
const Rx = require('rxjs')
const { share, filter, flatMap, catchError } = require('rxjs/operators')
const Config = require('./lib/config')
const HealthCheck = require('@mojaloop/central-services-shared').HealthCheck.HealthCheck
const { createHealthCheckServer, defaultHealthHandler } = require('@mojaloop/central-services-health')
const packageJson = require('../package.json')
const { getSubServiceHealthBroker } = require('./lib/healthCheck/subServiceHealth')
const Observables = require('./observables')
const { initializeCache, stopCache } = Observables.TraceObservable
const { ElasticSearchClient } = require('./lib/efk')
const { agent: apmAgent } = require('./lib/tracer')

// How long the health check server waits for open requests when the service stops
const SERVER_STOP_TIMEOUT_MS = 5000

// What setup() opened, so that stop() can close it
let healthCheckServer = null
let subscriptions = []
let consumerRegistered = false

const setup = async () => {
  Rx.config.onUnhandledError = (err) => {
    console.warn(err)
  }
  Rx.config.useDeprecatedNextContext = true
  consumerRegistered = true
  await registerEventHandler()
  await initializeCache(Config.CACHE_CONFIG)
  const topicName = Kafka.transformGeneralTopicName(Config.KAFKA_CONFIG.TOPIC_TEMPLATES.GENERAL_TOPIC_TEMPLATE.TEMPLATE, Enum.Events.Event.Action.EVENT)
  const consumer = Consumer.getConsumer(topicName)
  const healthCheck = new HealthCheck(packageJson, [
    getSubServiceHealthBroker
  ])
  healthCheckServer = await createHealthCheckServer(Config.PORT, defaultHealthHandler(healthCheck))

  const topicObservable = Rx.Observable.create((observer) => {
    // Nothing awaits this listener: an error thrown here would be an unhandled rejection, which ends the process under
    // startingProcess. Processing and commit failures (e.g. a commit during a rebalance) are logged instead.
    const onMessage = async (message) => {
      try {
        Logger.debug(`Central-Event-Processor :: Topic ${topicName} :: Payload: \n${JSON.stringify(message.value, null, 2)}`)
        observer.next({ message })
      } catch (err) {
        Logger.error(`Event Stream Processor: processing failed on ${topicName}`, err)
      }
      try {
        if (!Consumer.isConsumerAutoCommitEnabled(topicName)) {
          consumer.commitMessageSync(message)
        }
      } catch (err) {
        Logger.error(`Event Stream Processor: commit failed on ${topicName}`, err)
      }
    }
    consumer.on('message', onMessage)
    // Teardown: when the last subscriber unsubscribes (stop(), or share() resetting before a resubscribe), remove the
    // listener, so that a later subscription does not add a second one and no message is committed after unsubscribing
    return () => consumer.removeListener('message', onMessage)
  })

  const sharedMessageObservable = topicObservable.pipe(share(), catchError(e => { return Rx.onErrorResumeNext(sharedMessageObservable) }))

  subscriptions.push(sharedMessageObservable.subscribe(props => {
    try {
      Observables.elasticsearchClientObservable(props).subscribe({
        next: v => Logger.debug(v),
        error: (e) => Logger.error(e.stack),
        completed: () => Logger.debug('elastic API log completed')
      })
    } catch (err) {
      Logger.error('Event Stream Processor: Elasticsearch logging failed', err)
    }
  }))

  const tracingObservable = sharedMessageObservable.pipe(
    filter(props => props.message.value.metadata.event.type === 'trace'),
    flatMap(Observables.TraceObservable.extractContextObservable),
    flatMap(Observables.TraceObservable.cacheSpanContextObservable),
    flatMap(Observables.TraceObservable.findLastSpanObservable),
    flatMap(Observables.TraceObservable.recreateTraceObservable),
    flatMap(Observables.TraceObservable.sendTraceToApmObservable),
    catchError(e => { return Rx.onErrorResumeNext(tracingObservable) }))

  subscriptions.push(tracingObservable.subscribe({
    next: traceId => {
      Logger.debug(`traceId ${traceId} sent to APM`)
    },
    error: (e) => Logger.error(e.stack),
    completed: () => Logger.debug('trace info sent')
  }))
}

/**
 * @function stop
 *
 * @description Closes what setup() opened. The health check server goes first, then the Kafka consumer, so that no
 * message is committed after the pipelines stop processing. Then the pipelines are unsubscribed, the spans already
 * handed to the APM agent are flushed, and the trace cache (with its stale-trace timers) and the Elasticsearch client
 * are closed. Every step runs even if an earlier one fails; the failures are thrown together at the end as an
 * AggregateError. It is safe to call more than once, and after a setup() that failed part way.
 *
 * @returns {Promise<void>}
 * @throws {AggregateError} - if any step failed
 */
const stop = async () => {
  const steps = [
    async () => {
      const server = healthCheckServer
      healthCheckServer = null
      if (server) await server.stop({ timeout: SERVER_STOP_TIMEOUT_MS })
    },
    async () => {
      if (!consumerRegistered) return
      consumerRegistered = false
      await Consumer.disconnectAll()
    },
    async () => {
      const openSubscriptions = subscriptions
      subscriptions = []
      openSubscriptions.forEach(subscription => subscription.unsubscribe())
    },
    () => new Promise(resolve => apmAgent.flush(() => resolve())),
    () => stopCache(),
    async () => ElasticSearchClient.close()
  ]
  const failures = []
  for (const step of steps) {
    try {
      await step()
    } catch (err) {
      failures.push(err)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'stop failed')
}

/**
 * @function registerEventHandler
 *
 * @description This is used to register the handler for the Event topic according to a specified Kafka congfiguration
 *
 * @returns true
 * @throws {Error} - if handler failed to create
 */
const registerEventHandler = async () => {
  try {
    const EventHandler = {
      topicName: Kafka.transformGeneralTopicName(Config.KAFKA_CONFIG.TOPIC_TEMPLATES.GENERAL_TOPIC_TEMPLATE.TEMPLATE, Enum.Events.Event.Action.EVENT),
      config: Kafka.getKafkaConfig(Config.KAFKA_CONFIG, Enum.Kafka.Config.CONSUMER, Enum.Events.Event.Type.EVENT.toUpperCase())

    }
    EventHandler.config.rdkafkaConf['client.id'] = EventHandler.topicName
    await Consumer.createHandler(EventHandler.topicName, EventHandler.config)
    return true
  } catch (e) {
    Logger.error(e.stack)
    throw e
  }
}

module.exports = {
  setup,
  stop
}
