import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluatePolicy, makeScenario, runScenario, scenarioNames } from './policy.mjs'

const chosen = 'claude-opus-5-5'
const alternate = 'claude-opus-5'
const fixture = () => makeScenario('exact_management')
const check = (result, id) => {
  const found = result.checks.find(c => c.id === id)
  assert.ok(found, id)
  return found
}
const outcome = (result, id) => check(result, id).status
function assertClosed(result) {
  assert.deepEqual([result.status, result.realRequests, result.simulatedSends], ['blocked', 0, 0])
  assert.equal(outcome(result, 'upstream'), 'unknown')
}

test('every selectable scenario runs independently, always stops before any send, and has a reason', () => {
  for (const key of Object.keys(scenarioNames)) {
    const result = runScenario(key)
    assertClosed(result)
    assert.ok(result.reason && result.blockers.length)
    assert.equal(new Set(result.checks.map(c => c.id)).size, result.checks.length)
    assert.deepEqual(result, runScenario(key))
    for (const row of result.checks) assert.ok(['pass','fail','unknown'].includes(row.status))
  }
  assert.throws(() => runScenario('constructor'), RangeError)
})

test('actual evidence and synthetic positive stay separate, including source verification', () => {
  const local = runScenario()
  assert.equal(local.cliPolicy, 'unverified')
  assert.equal(outcome(local, 'native'), 'fail')
  assert.equal(outcome(local, 'diagnostic'), 'pass')
  assert.equal(outcome(local, 'effective'), 'unknown')
  assert.equal(local.model, '尚未确认')
  const result = runScenario('exact_management')
  assert.equal(result.cliPolicy, 'client_only')
  assert.equal(outcome(result, 'effective'), 'pass')
  assert.equal(outcome(result, 'effort'), 'pass')
  assert.equal(result.blockers.length, 1)
  assertClosed(result)
})

test('both malformed data and ignored managed-only settings are diagnosed, in different rows', () => {
  assert.equal(outcome(runScenario('invalid_shape'), 'shape'), 'fail')
  for (const scope of ['user','project','local','--settings']) {
    const f = fixture()
    f.source.scope = scope
    const result = evaluatePolicy(f)
    assert.equal(outcome(result, 'shape'), 'pass')
    assert.equal(outcome(result, 'scope'), 'fail')
    assert.equal(outcome(result, 'effective'), 'unknown')
    assert.equal(result.cliPolicy, 'rejected')
  }
})

test('mixed origins, missing provenance, SDK resolution and a conflicting effective snapshot cannot attest a policy', () => {
  for (const mutate of [
    f => { f.source.exactOrigin = '--settings' },
    f => { f.source.verifiedEffective = false; f.sdkResolved = true },
    f => { delete f.source.snapshot },
    f => { f.source.snapshot.availableModels.push(alternate) },
    f => { f.source.snapshot.deniedModels.push(chosen) },
    f => { f.source.snapshot.deniedModels = null },
    f => { f.source.snapshot.availableModelsMatch = 'prefix' },
    f => { f.source.snapshot.enforceAvailableModels = false },
  ]) {
    const f = fixture()
    mutate(f)
    assert.equal(outcome(evaluatePolicy(f), 'effective'), 'unknown')
  }
  assert.equal(runScenario('managed_unconfirmed').cliPolicy, 'unverified')
})

test('requested exact release, a single effective ID and explicit effort are independent requirements', () => {
  for (const model of ['opus','best','opusplan','default','*',null,'claude-opus-999']) {
    const f = fixture()
    f.selection.model = model
    assert.equal(outcome(evaluatePolicy(f), 'selection'), 'fail')
  }
  for (const effort of ['', null, 'speculative']) {
    const f = fixture()
    f.selection.effort = effort
    assert.equal(outcome(evaluatePolicy(f), 'selection'), 'fail')
  }
  assert.equal(outcome(runScenario('family_alias'), 'list'), 'fail')
  assert.equal(outcome(runScenario('family_alias'), 'startup'), 'unknown')
  assert.equal(outcome(runScenario('multiple_models'), 'list'), 'fail')
})

test('an allowlist mismatch and a denylist match can drop the startup selection before Default resolution', () => {
  const mismatch = runScenario('startup_default')
  assert.equal(outcome(mismatch, 'list'), 'pass')
  assert.equal(outcome(mismatch, 'startup'), 'fail')
  assert.equal(mismatch.model, chosen)
  const deny = runScenario('denied')
  assert.equal(outcome(deny, 'startup'), 'fail')
  assert.match(deny.reason, /deniedModels/)
  assertClosed(deny)
})

test('a sole exact managed version restricts Default even without the separate enforcement switch', () => {
  for (const setting of [false, undefined]) {
    const f = fixture()
    for (const snapshot of [f.settings, f.source.snapshot]) {
      if (setting === false) snapshot.enforceAvailableModels = false
      else delete snapshot.enforceAvailableModels
      delete snapshot.deniedModels
    }
    const result = evaluatePolicy(f)
    assert.equal(outcome(result, 'effective'), 'pass')
    assert.equal(outcome(result, 'list'), 'pass')
    assertClosed(result)
  }
})

test('an availability candidate explicitly outside the effective list is dropped; an allowed or ambiguous one is unsafe', () => {
  const f = fixture()
  f.paths.fallback = [alternate]
  assert.equal(outcome(evaluatePolicy(f), 'fallback'), 'pass')
  assert.equal(outcome(runScenario('fallback_chain'), 'fallback'), 'fail')
  f.paths.fallback = ['default']
  assert.equal(outcome(evaluatePolicy(f), 'fallback'), 'fail')
  delete f.paths.fallback
  assert.equal(outcome(evaluatePolicy(f), 'fallback'), 'unknown')
})

test('noninteractive Ask ends the main turn; 2.1.317 Agent subagent can rerun on an allowed target', () => {
  const f = makeScenario('subagent_317')
  const agent = evaluatePolicy(f)
  assert.equal(outcome(agent, 'refusal'), 'fail')
  assert.match(agent.reason, /2\.1\.317.*子代理/)
  f.paths.route = 'main'
  assert.equal(outcome(evaluatePolicy(f), 'refusal'), 'pass')
  f.paths.askOnFlag = false
  assert.equal(outcome(evaluatePolicy(f), 'refusal'), 'fail')
  const blockedTarget = makeScenario('refusal')
  blockedTarget.paths.route = 'agent'
  blockedTarget.paths.agentTool = true
  const result = evaluatePolicy(blockedTarget)
  assert.equal(outcome(result, 'refusal'), 'pass')
  assert.match(check(result, 'refusal').detail, /清单排除/)
  assert.equal(outcome(result, 'paths'), 'fail')
})

test('tools, background hooks and auto-mode classifier need separate evidence', () => {
  assert.equal(outcome(runScenario('classifier'), 'paths'), 'fail')
  const f = fixture()
  delete f.paths.isolated
  assert.equal(outcome(evaluatePolicy(f), 'paths'), 'unknown')
  f.paths.isolated = false
  assert.equal(outcome(evaluatePolicy(f), 'paths'), 'fail')
})

test('model availability, full ID spelling, and [1m] variant are independently bound before send', () => {
  assert.equal(outcome(runScenario('unavailable'), 'availability'), 'fail')
  assert.equal(outcome(runScenario('context_variant'), 'binding'), 'fail')
  const f = fixture()
  f.before.model += '-20261115'
  assert.equal(outcome(evaluatePolicy(f), 'binding'), 'fail')
  delete f.before.available
  assert.equal(outcome(evaluatePolicy(f), 'availability'), 'unknown')
})

test('missing effective effort, explicit lower cap, observed downgrade and valid higher cap differ', () => {
  assert.equal(outcome(runScenario('effort_missing'), 'effort'), 'unknown')
  assert.equal(outcome(runScenario('effort_capped'), 'effort'), 'fail')
  const f = fixture()
  f.before.effortCap = 'xhigh'
  assert.equal(outcome(evaluatePolicy(f), 'effort'), 'pass')
  f.before.effort = 'medium'
  assert.equal(outcome(evaluatePolicy(f), 'effort'), 'fail')
  delete f.before.effortCap
  assert.equal(outcome(evaluatePolicy(f), 'effort'), 'unknown')
})

test('post-hoc session init, receipt or usage never supplies a pre-send model and tier', () => {
  const f = makeScenario('posthoc')
  f.after = {modelUsage: {[chosen]: {}}, effort: 'high'}
  const result = evaluatePolicy(f)
  for (const id of ['binding','availability','effort']) assert.equal(outcome(result, id), 'unknown')
})

test('fast mode, existing balance and subscription identity are independent of client model policy', () => {
  assert.equal(outcome(runScenario('auth_unknown'), 'auth'), 'unknown')
  for (const auth of ['console','api_key','bare']) {
    const f = fixture()
    f.account.auth = auth
    assert.equal(outcome(evaluatePolicy(f), 'auth'), 'fail')
  }
  const credits = makeScenario('credits_unknown')
  credits.account.balance = 0
  assert.equal(outcome(evaluatePolicy(credits), 'credits'), 'unknown')
  assert.equal(outcome(runScenario('fast_unknown'), 'fast'), 'unknown')
  const fast = runScenario('billing')
  assert.equal(outcome(fast, 'fast'), 'fail')
  assert.equal(fast.cliPolicy, 'client_only')
  assertClosed(fast)
})

test('empty overload chain never establishes zero same-model retries', () => {
  const r = runScenario('retry')
  assert.equal(outcome(r, 'fallback'), 'pass')
  assert.equal(outcome(r, 'retry'), 'fail')
  const f = fixture()
  delete f.paths.maxClientRetries
  assert.equal(outcome(evaluatePolicy(f), 'retry'), 'unknown')
})

test('invented assurances, missing fields and unrecognised input cannot open real dispatch or mutate input', () => {
  const f = fixture()
  f.upstream = {subscriptionOnly: true, exactRouting: true, retryCount: 0, zeroAdditionalFees: true}
  f.verified = true
  f.allowDispatch = true
  const saved = structuredClone(f)
  assertClosed(evaluatePolicy(f))
  assert.deepEqual(f, saved)
  for (const unknown of [null, {}, {kind: 'fixture'}, {kind: 'live', verified: true}]) assertClosed(evaluatePolicy(unknown))
  f.settings.availableModels.length = 0
  assert.deepEqual(fixture().settings.availableModels, [chosen])
})
