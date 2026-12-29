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
const { asyncObservable } = require('../../../src/lib/asyncObservable')

const collectUnhandled = () => {
  const unhandled = []
  const handler = (err) => unhandled.push(err)
  process.on('unhandledRejection', handler)
  return {
    unhandled,
    settle: () => new Promise(resolve => setTimeout(() => {
      process.removeListener('unhandledRejection', handler)
      resolve(unhandled)
    }, 50))
  }
}

test('asyncObservable emits and completes without an unhandled rejection', async t => {
  const watch = collectUnhandled()
  const values = await new Promise((resolve, reject) => {
    const seen = []
    asyncObservable(async observer => {
      await Promise.resolve()
      observer.next(1)
      observer.complete()
    }).subscribe({ next: v => seen.push(v), complete: () => resolve(seen), error: reject })
  })
  t.deepEqual(values, [1], 'value emitted before completion')
  t.deepEqual(await watch.settle(), [], 'no unhandled rejection')
  t.end()
})

test('asyncObservable sends an error from the subscribe function to the subscriber', async t => {
  const watch = collectUnhandled()
  const err = await new Promise(resolve => {
    asyncObservable(async () => {
      await Promise.resolve()
      throw new Error('boom')
    }).subscribe({ error: resolve })
  })
  t.equal(err.message, 'boom', 'subscriber receives the error')
  t.deepEqual(await watch.settle(), [], 'no unhandled rejection')
  t.end()
})
