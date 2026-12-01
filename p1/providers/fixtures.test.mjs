import assert from 'node:assert/strict'
import test from 'node:test'
import { makeFixture, runFixture, runScenario, scenarioNames } from './fixtures.mjs'

const providers = ['claude', 'codex']
function blocked(result) {
  assert.equal(result.status, 'blocked')
  assert.equal(result.remote, 'not_started')
  assert.equal(result.simulatedSends, 0)
  assert.equal(result.realRequests, 0)
  assert.equal(result.text, '')
}
for (const provider of providers) {
  test(provider + ': neither a personal subscription selection nor a UI observation qualifies a real request', () => {
    blocked(runScenario(provider))
    blocked(runScenario(provider, 'explicit_selection_only'))
    const sample = makeFixture(provider, 'synthetic_ok')
    for (const mode of [undefined, 'live', 'preflight']) blocked(runFixture({ ...sample, mode }))
    for (const source of ['cli-help', 'screenshot', 'after-the-fact-usage', 'fixture:local-hook']) {
      blocked(runFixture({ ...sample, proof: { ...sample.proof, source } }))
    }
    assert.equal(runScenario(provider, 'current').trace.length, 1)
  })

  test(provider + ': every individual admission condition must hold before sending even one simulated message', async t => {
    const required = Object.keys(makeFixture(provider, 'synthetic_ok').proof.controls)
    for (const key of required) {
      await t.test(key, () => {
        const sample = makeFixture(provider, 'synthetic_ok')
        delete sample.proof.controls[key]
        const result = runFixture(sample)
        blocked(result)
        assert.equal(result.missing.length, 1)
      })
    }
  })

  test(provider + ': a purchased balance, an empty wallet or disabling auto-reload cannot be used as a spending cap', () => {
    const sample = makeFixture(provider, 'paid_credits')
    for (const purchasedBalance of [0, 25, undefined]) {
      sample.observation.purchasedBalance = purchasedBalance
      blocked(runFixture(sample))
    }
    for (const [field, value] of [
      ['debitPurchasedCredits', true], ['extraChargeLimit', 1], ['extraChargeLimit', '0'],
      ['extraChargeLimit', false], ['fundingRoute', 'pay-as-you-go'], ['refuseAccountSwitch', false],
    ]) {
      const sample = makeFixture(provider, 'synthetic_ok')
      sample.proof.controls[field] = value
      blocked(runFixture(sample))
    }
  })

  test(provider + ': seat, exact user-selected model and tier must match the independent policy and fixture configuration', () => {
    for (const patch of [
      { selection: null },
      { selection: { provider, model: 'auto', tier: 'high' } },
      { selection: { provider, model: 'fixture-model', tier: 'default' } },
    ]) blocked(runFixture({ ...makeFixture(provider, 'synthetic_ok'), ...patch }))
    for (const patch of [{ provider: 'another' }, { model: 'another' }, { tier: 'low' }, { scope: 'startup' }]) {
      const sample = makeFixture(provider, 'synthetic_ok')
      Object.assign(sample.proof, patch)
      blocked(runFixture(sample))
    }
    for (const patch of [{ model: 'other' }, { [provider === 'claude' ? 'effort' : 'reasoningEffort']: null }]) {
      const sample = makeFixture(provider, 'synthetic_ok')
      Object.assign(sample.settings, patch)
      blocked(runFixture(sample))
    }
  })

  test(provider + ': the strictly synthetic positive case accepts only its correlated final output', () => {
    const good = runScenario(provider, 'synthetic_ok')
    assert.deepEqual([good.status, good.simulatedSends, good.realRequests, good.text], ['completed', 1, 0, 'ACK'])
    const sample = makeFixture(provider, 'synthetic_ok')
    if (provider === 'codex') sample.frames.at(-1).params.turn.id = 'other-turn'
    else sample.frames[0].user_message_uuid = 'other-turn'
    const result = runFixture(sample)
    assert.deepEqual([result.status, result.text, result.simulatedSends], ['stopped', '', 1])
  })

  test(provider + ': route changes, retries, quotas and unsolicited tools stop delivery and never switch the account', () => {
    for (const key of ['route_change', 'retry', 'quota']) {
      const result = runScenario(provider, key)
      assert.deepEqual([result.status, result.remote, result.simulatedSends, result.text], ['stopped', 'unknown', 1, ''])
    }
    const sample = makeFixture(provider, 'synthetic_ok')
    sample.frames.unshift({ type: 'tool', prompt: 'fixture-value-not-to-be-displayed' })
    const result = runFixture(sample)
    assert.equal(result.status, 'stopped')
    assert.ok(!JSON.stringify(result).includes('fixture-value-not-to-be-displayed'))
  })

  test(provider + ': a control receipt, another turn, or an end without an interruption signal cannot confirm cancellation', () => {
    const confirmed = runScenario(provider, 'cancel_confirmed')
    assert.deepEqual([confirmed.status, confirmed.remote, confirmed.simulatedSends, confirmed.text],
      ['stopped', 'provider_interrupted', 1, ''])
    for (const last of [null, 'early', 'wrong']) {
      const sample = makeFixture(provider, 'cancel_confirmed')
      if (last === null) sample.frames.pop()
      if (last === 'early') sample.frames[2] = makeFixture(provider, 'synthetic_ok').frames.at(-1)
      if (last === 'wrong' && provider === 'claude') sample.frames[2].user_message_uuid = 'other'
      if (last === 'wrong' && provider === 'codex') sample.frames[2].params.threadId = 'other'
      const result = runFixture(sample)
      assert.deepEqual([result.remote, result.text, result.simulatedSends], ['unknown', '', 1])
    }
  })

  test(provider + ': disconnection after dispatch and reopening without evidence do not emit any retries', () => {
    const loss = runScenario(provider, 'disconnected')
    assert.deepEqual([loss.status, loss.remote, loss.simulatedSends], ['review', 'unknown', 1])
    const restored = runScenario(provider, 'reopen')
    assert.deepEqual([restored.status, restored.remote, restored.simulatedSends, restored.text], ['review', 'unknown', 0, ''])
    const persisted = JSON.parse(JSON.stringify(loss.journal))
    for (const journal of [persisted, null, { ...persisted, provider: 'unrelated' }]) {
      const afterRestart = runFixture({ provider, mode: 'restore-unknown', journal })
      assert.deepEqual([afterRestart.status, afterRestart.remote, afterRestart.simulatedSends], ['review', 'unknown', 0])
    }
    for (const key of Object.keys(scenarioNames)) assert.equal(runScenario(provider, key).realRequests, 0)
  })
}

test('preflight distinguishes Claude Fast mode charges and capped effort from Codex reserve routing and in-flight limits', () => {
  for (const [provider, scenario, label] of [
    ['claude', 'premium_route', /Fast mode/], ['claude', 'turn_limits', /effort/],
    ['codex', 'premium_route', /Luna Reserve/], ['codex', 'turn_limits', /在途/],
  ]) {
    const result = runScenario(provider, scenario)
    blocked(result)
    assert.match(result.reason, label)
  }
  assert.notDeepEqual(runScenario('claude').missing, runScenario('codex').missing)
})

test('Codex publishes an item only on the matching terminal notification, and cannot infer text from completion alone', () => {
  for (const which of ['no-item', 'no-end', 'other-item', 'duplicate', 'unexpected-output']) {
    const sample = makeFixture('codex', 'synthetic_ok')
    if (which === 'no-item') sample.frames.shift()
    if (which === 'no-end') sample.frames.pop()
    if (which === 'other-item') sample.frames[0].params.turnId = 'other'
    if (which === 'duplicate') sample.frames.unshift(structuredClone(sample.frames[0]))
    if (which === 'unexpected-output') sample.frames[0].params.item.text = 'unexpected'
    assert.equal(runFixture(sample).text, '')
  }
})

test('a later Claude result showing another model, absent usage, or a continued attempt cannot release text', () => {
  for (const patch of [{ modelUsage: { other: {} } }, { modelUsage: {} }, { modelUsage: null },
    { resume_reason: 'interrupted_turn' }]) {
    const sample = makeFixture('claude', 'synthetic_ok')
    Object.assign(sample.frames[0], patch)
    assert.equal(runFixture(sample).text, '')
  }
})

test('a queued Claude input is not confirmed cancelled by the subsequent abort of an active loop', () => {
  const sample = makeFixture('claude', 'cancel_confirmed')
  const original = sample.frames.at(-1).user_message_uuid
  sample.frames[1].response.still_queued = [original]
  const result = runFixture(sample)
  assert.deepEqual([result.status, result.remote, result.simulatedSends, result.realRequests, result.text],
    ['review', 'unknown', 1, 0, ''])
  assert.match(result.reason, /队列/)
  const reopened = runFixture({ provider: 'claude', mode: 'restore-unknown', journal: result.journal })
  assert.deepEqual([reopened.status, reopened.remote, reopened.simulatedSends], ['review', 'unknown', 0])
})

test('a conflicting Claude success or error flag cannot certify an interrupted original turn', () => {
  for (const patch of [
    { subtype: 'success', is_error: false }, { subtype: 'success', is_error: true },
    { is_error: false }, { is_error: undefined }, { subtype: 'error_max_turns' },
  ]) {
    const sample = makeFixture('claude', 'cancel_confirmed')
    Object.assign(sample.frames.at(-1), patch)
    const result = runFixture(sample)
    assert.deepEqual([result.status, result.remote, result.simulatedSends, result.text], ['review', 'unknown', 1, ''])
  }
})

test('data for another provider or unknown scenarios cannot create a model client', () => {
  assert.throws(() => runScenario('unknown'), TypeError)
  assert.throws(() => runScenario('codex', 'unexpected'), TypeError)
  assert.throws(() => runFixture(null), TypeError)
  for (const provider of providers) {
    const other = provider === 'claude' ? 'codex' : 'claude'
    const input = makeFixture(provider, 'synthetic_ok')
    input.frames = makeFixture(other, 'synthetic_ok').frames
    const result = runFixture(input)
    assert.equal(result.status, 'stopped')
    assert.equal(result.text, '')
  }
})
