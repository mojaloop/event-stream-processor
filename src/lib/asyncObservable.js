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

const Rx = require('rxjs')

/**
 * @function asyncObservable
 *
 * @description Creates an Observable from an async subscribe function. RxJS 7 treats whatever a subscribe function
 * returns as its teardown, and an async function returns a Promise, so every complete() or error() then fails to
 * unsubscribe and throws an UnsubscriptionError as an unhandled rejection, which ends the process under
 * Util.startingProcess. This keeps the Promise away from RxJS and sends a rejection to the subscriber instead.
 *
 * @param {(observer: Rx.Subscriber) => Promise<void>} subscribe - the async subscribe function
 * @returns {Rx.Observable}
 */
const asyncObservable = (subscribe) => new Rx.Observable(observer => {
  subscribe(observer).catch(err => observer.error(err))
})

module.exports = {
  asyncObservable
}
