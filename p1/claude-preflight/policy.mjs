// Isolated examples. No account data, CLI runner or message transport is an input.
const chosen = 'claude-opus-5-5'
const alternate = 'claude-opus-5'
const fullIds = new Set([chosen, alternate])
const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max']
const checkedVersion = '2.1.317'

export const scenarioNames = Object.freeze({
  current: '本机当前结论',
  invalid_shape: '配置文件格式有误',
  flag_scope: '通过 --settings 提供 exact',
  managed_unconfirmed: '只验证了候选 managed 文件',
  exact_management: '单一型号的 managed 客户端策略',
  family_alias: '清单包含型号家族',
  multiple_models: '清单允许第二个型号',
  startup_default: '启动时所选型号会被排除',
  denied: 'managed 拒绝手选型号',
  fallback_chain: '过载候补链包含可用替代项',
  refusal: '非交互主会话遇到分类拒绝',
  subagent_317: '2.1.317 Agent 子代理遇到分类拒绝',
  classifier: '启用自动权限分类器',
  unavailable: '手选型号不可用',
  context_variant: '上下文变体与手选项不同',
  effort_missing: '发送前缺少有效推理档位',
  effort_capped: '组织上限降低推理档位',
  posthoc: '只看到事后返回的型号与档位',
  auth_unknown: '订阅认证路径未经确认',
  credits_unknown: '关了自动充值，已有余额用途未知',
  billing: '订阅额度尚余且已启用 Fast mode',
  fast_unknown: 'Fast mode 生效状态未知',
  retry: '客户端可重试同一请求',
})

function base() {
  return {
    kind: 'fixture', version: checkedVersion,
    selection: {model: chosen, effort: 'high'},
    settings: {availableModels: [chosen], availableModelsMatch: 'exact', enforceAvailableModels: true, deniedModels: []},
    source: {scope: 'managed', verifiedEffective: true, exactOrigin: 'managed'},
    // Invented evidence about the next request, unavailable from the offline diagnostics.
    before: {stage: 'before', model: chosen, effort: 'high', available: true, effortCap: null},
    paths: {fallback: [], askOnFlag: true, agentTool: false, autoClassifier: false, isolated: true,
      refusalTarget: null, route: 'main', maxClientRetries: 0},
    account: {auth: 'personal_subscription', creditsDisabled: true, fast: false, includedRemaining: true},
  }
}

export function makeScenario(key = 'current') {
  if (!Object.hasOwn(scenarioNames, key)) throw new RangeError('未定义的预检剧本')
  if (key === 'current') return {kind: 'local', version: checkedVersion}
  const f = base()
  switch (key) {
    case 'invalid_shape': f.settings.availableModels = chosen; break
    case 'flag_scope': f.source = {scope: '--settings', exactOrigin: '--settings', verifiedEffective: false}; break
    case 'managed_unconfirmed': f.source.verifiedEffective = false; break
    case 'family_alias': f.settings.availableModels = ['opus']; break
    case 'multiple_models': f.settings.availableModels.push(alternate); break
    case 'startup_default': f.settings.availableModels = [alternate]; break
    case 'denied': f.settings.deniedModels = [chosen]; break
    case 'fallback_chain':
      f.settings.availableModels.push(alternate)
      f.paths.fallback = [alternate]
      break
    case 'refusal': f.paths.refusalTarget = alternate; break
    case 'subagent_317':
      f.settings.availableModels.push(alternate)
      Object.assign(f.paths, {agentTool: true, route: 'agent', refusalTarget: alternate})
      break
    case 'classifier': f.paths.autoClassifier = true; break
    case 'unavailable': f.before.available = false; break
    case 'context_variant': f.before.model = chosen + '[1m]'; break
    case 'effort_missing': delete f.before.effort; break
    case 'effort_capped': f.before.effortCap = 'medium'; break
    case 'posthoc': f.before.stage = 'after'; break
    case 'auth_unknown': delete f.account.auth; break
    case 'credits_unknown': delete f.account.creditsDisabled; f.account.autoRecharge = false; break
    case 'billing': f.account.fast = true; break
    case 'fast_unknown': delete f.account.fast; break
    case 'retry': f.paths.maxClientRetries = 2; break
  }
  if (f.source.verifiedEffective === true) f.source.snapshot = structuredClone(f.settings)
  return f
}

function row(id, label, status, detail) { return {id, label, status, detail} }
function exactList(settings) {
  return Array.isArray(settings.availableModels) && settings.availableModels.length === 1 &&
    fullIds.has(settings.availableModels[0])
}
function listEqual(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => v === right[i])
}
function matchesManagedSnapshot(settings, source) {
  const resolved = source.snapshot
  if (!resolved) return false
  const {deniedModels: actualDenied = []} = resolved
  const {deniedModels: expectedDenied = []} = settings
  return source.scope === 'managed' && source.exactOrigin === 'managed' && source.verifiedEffective === true &&
    resolved.availableModelsMatch === settings.availableModelsMatch &&
    resolved.enforceAvailableModels === settings.enforceAvailableModels &&
    listEqual(resolved.availableModels, settings.availableModels) && listEqual(actualDenied, expectedDenied)
}

function configChecks(f) {
  const {settings: s, source, selection} = f
  const labels = {
    shape: '候选配置字段', scope: 'exact 的来源', effective: '最终生效策略', selection: '手选型号与档位',
    list: '型号清单', startup: '启动选择与 Default',
  }
  const r = (id, status, detail) => row(id, labels[id], status, detail)
  const listShape = Array.isArray(s.availableModels) && s.availableModels.every(x => typeof x === 'string')
  // This is a narrow fixture validator, not a settings-file parser.
  const denied = s.deniedModels === undefined ? [] : s.deniedModels
  const shape = listShape && ['prefix', 'exact'].includes(s.availableModelsMatch) &&
    (s.enforceAvailableModels === undefined || typeof s.enforceAvailableModels === 'boolean') &&
    Array.isArray(denied) && denied.every(x => typeof x === 'string')
  const managed = source.scope === 'managed' && source.exactOrigin === 'managed'
  const effective = shape && matchesManagedSnapshot(s, source)
  const selected = fullIds.has(selection.model) && effortLevels.includes(selection.effort)
  const one = exactList(s) && s.availableModelsMatch === 'exact'
  const selectedListed = listShape && s.availableModels.includes(selection.model)
  const literalDenied = shape && denied.includes(selection.model)
  const startup = !effective || !selected ? 'unknown' : literalDenied ? 'fail' :
    denied.length > 0 ? 'unknown' : selectedListed ? 'pass' : one ? 'fail' : 'unknown'
  return [
    r('shape', shape ? 'pass' : 'fail', shape ? '合成清单与控制字段的类型及取值通过此夹具的局部检查。' : '清单需要字符串数组，exact 匹配规则与 enforce 开关也须有合法类型。'),
    r('scope', managed ? 'pass' : 'fail', managed ? '合成来源标为 managed，exact 和清单来自同一策略。' : 'exact 及 deniedModels 只从 managed 设置读取；用户、项目、本地或 --settings 提供这些键会被忽略。'),
    r('effective', effective ? 'pass' : 'unknown', effective ? '独立注入的合成 managed 快照与候选策略一致。' : '缺少来源和值均匹配的有效 managed 快照。本机 doctor 的格式诊断或 SDK 离线解析不能验证整个活会话。'),
    r('selection', selected ? 'pass' : 'fail', selected ? '合成选择绑定一个目录中完整的型号 ID 与明确档位。' : '需要用户明确选择夹具目录中的完整 ID 与档位；家族、默认值、通配符、未知项均停止。'),
    r('list', !shape ? 'unknown' : one ? 'pass' : 'fail', !shape ? '清单的形状无效，无法核对。' : one ?
      '候选清单含一个完整版本 ID。CLI exact 仍可识别同版本的其他拼法；后续逐字核对绑定。' :
      '此夹具核对单个具体版本和 exact 匹配。家族名仍可覆盖多款型号，多个条目允许多个版本。'),
    r('startup', startup, startup === 'unknown' ? '发送前没有建立所选启动型号与有效策略的绑定。' : literalDenied ?
      'managed deniedModels 明确阻止手选型号，CLI 启动可能重新解析 Default。AI Room 在本地停住。' : !selectedListed ?
      '手选项未逐字列入清单。CLI 可能丢弃受限的启动型号并重新解析 Default，AI Room 在本地停住。' :
      '显式启动型号列在合成有效清单中。'),
  ]
}

function requestChecks(f) {
  const {selection, before, paths, settings, source} = f
  const premature = before.stage !== 'before'
  const managedExact = matchesManagedSnapshot(settings, source) && settings.availableModelsMatch === 'exact' && exactList(settings)
  const independentTargetExcluded = id => managedExact && fullIds.has(id) && id !== settings.availableModels[0]
  const fallbackKnown = Array.isArray(paths.fallback)
  const fallbackBlocked = fallbackKnown && paths.fallback.every(independentTargetExcluded)
  const target = paths.refusalTarget
  const excluded = Boolean(target && independentTargetExcluded(target))
  const legacyAgent = f.version === checkedVersion && paths.route === 'agent' && paths.agentTool === true
  const asks = paths.askOnFlag === true
  const refuse = Boolean(target && (excluded || (paths.route === 'main' && asks)))
  const refuseRisk = Boolean(target && !excluded && (legacyAgent || !asks))
  const mainOnly = paths.agentTool === false && paths.autoClassifier === false && paths.isolated === true
  const knownSurfaces = [paths.agentTool, paths.autoClassifier, paths.isolated].every(x => typeof x === 'boolean')
  const knownCap = before.effortCap === null || effortLevels.includes(before.effortCap)
  const capLower = effortLevels.includes(selection.effort) && effortLevels.includes(before.effortCap) &&
    effortLevels.indexOf(before.effortCap) < effortLevels.indexOf(selection.effort)
  const tierKnown = !premature && knownCap && effortLevels.includes(before.effort)
  const tierStatus = !premature && capLower ? 'fail' : !tierKnown ? 'unknown' : before.effort === selection.effort ? 'pass' : 'fail'
  return [
    row('availability', '手选型号可用性', premature || typeof before.available !== 'boolean' ? 'unknown' : before.available ? 'pass' : 'fail',
      premature || typeof before.available !== 'boolean' ? '发送前没有可用性证据。' : before.available ? '合成目录在该时间点标记为可用。' : '手选型号不可用，保留原选择并停止。'),
    row('binding', '请求前具体型号', premature || !before.model ? 'unknown' : before.model === selection.model ? 'pass' : 'fail',
      premature || !before.model ? '会话初始化或结果中出现型号，不能证明该轮请求前已绑定。' : before.model === selection.model ?
      '合成的发送前观察与手选 ID 逐字相同。' : '实际解析的 ID 或 [1m] 上下文变体与选择不同。CLI 清单匹配可忽略 [1m]，AI Room 独立检查。'),
    row('effort', '请求前有效推理档位', tierStatus,
      !premature && capLower ? 'maxEffortLevel 或组织上限会在请求前把档位从 ' + selection.effort + ' 压到 ' + before.effortCap + ' 或更低。' :
      tierStatus === 'unknown' ? '缺少请求前的有效档位或上限。启动参数、可选档位、system/init 与事后记录不能补全。' :
      tierStatus === 'pass' ? '合成的实际可用档位与用户选择一致。' : '合成有效档位与手选档位不同。'),
    row('fallback', '过载或不可用时的候补链', !fallbackKnown ? 'unknown' : fallbackBlocked ? 'pass' : 'fail',
      !fallbackKnown ? '候补链尚未核对，/status 不显示整条链。' : !paths.fallback.length ? '合成场景明确提供空的过载候补链。' :
      fallbackBlocked ? '有效清单排除了全部合成候补项，CLI 会移除这些条目。' : '链中有未排除的候补项，CLI 可能再次派发。PreModelSwitch 钩子不会在自动回退或恢复时运行。'),
    row('refusal', '分类拒绝后的处理', !target ? (asks ? 'pass' : 'unknown') : refuse ? 'pass' : refuseRisk ? 'fail' : 'unknown',
      !target ? (asks ? '合成非交互主会话已选择 Ask each time；工具子代理另行核对。' : '尚无拒绝切换策略。') :
      excluded ? '分类拒绝的替代目标被有效清单排除，CLI 返回拒绝。' : legacyAgent ?
      '2.1.317 的 Agent 工具子代理可在允许的替代型号上重跑，Ask each time 无法拦住这条路径。' :
      refuse ? '非交互主会话遇到需询问的分类拒绝时终止本轮。' : '分类拒绝后的替代目标可能仍可使用。'),
    row('paths', '工具、子代理及后台模型', mainOnly ? 'pass' : knownSurfaces ? 'fail' : 'unknown',
      mainOnly ? '仅在该合成样本中，工具、子代理、自动分类器和其他后台入口均已排除。' :
      paths.autoClassifier ? 'auto 或相关 plan 模式的权限分类器可能使用单独的模型路径。' :
      paths.agentTool ? 'Agent 工具能启动独立子代理；需单独核对其型号、拒绝及过载候补。' :
      '未建立覆盖 MCP、插件、钩子及后台调用的隔离证据。'),
    row('retry', '客户端重试', paths.maxClientRetries === 0 ? 'pass' : Number.isInteger(paths.maxClientRetries) && paths.maxClientRetries > 0 ? 'fail' : 'unknown',
      paths.maxClientRetries === 0 ? '夹具把独立的客户端重试次数固定为零，上游内部重试仍未确认。' :
      '客户端重试次数为正或未知。无有效过载候补链时 CLI 仍可能重试同一型号，结果未知须停住核对。'),
  ]
}

function accountChecks(a) {
  return [
    row('auth', '认证与订阅来源', a.auth === 'personal_subscription' ? 'pass' : a.auth ? 'fail' : 'unknown',
      a.auth === 'personal_subscription' ? '合成样本绑定个人订阅。' : a.auth ? '认证路径不符合手选个人订阅；--bare 会跳过已有 OAuth 登录。' : '当前认证来源未知，不能从安装或登录界面推断本次会话。'),
    row('credits', '已有付费余额', a.creditsDisabled === true ? 'pass' : a.creditsDisabled === false ? 'fail' : 'unknown',
      a.creditsDisabled === true ? '合成样本标记普通订阅用量到顶后停止使用 credits。Fast mode 单独核对。' :
      '没有已禁止动用现有 usage credits 的证据。余额为零、关闭自动充值或仍有订阅用量均不足以保证。'),
    row('fast', 'Fast mode 计费', a.fast === false ? 'pass' : a.fast === true ? 'fail' : 'unknown',
      a.fast === false ? '合成样本明确关闭 Fast mode。' : a.fast === true ?
      'Fast mode 使用 usage credits，即使订阅内额度尚余也可能扣费。' : '当前 Fast mode 的有效状态未知。'),
  ]
}

function currentChecks() {
  return [
    row('version', '本机版本', 'pass', '本机已定位 Claude Code 2.1.317。'),
    row('diagnostic', '隔离诊断输出', 'pass', '本机 doctor 识别了合成字段类型错误。auto-mode config 输出了注入的分类规则，未返回有效型号与推理档位。'),
    row('native', 'macOS 原生严格签名核验', 'fail', '该二进制的严格核验未通过。独立检查签名材料和发布版本仍须与原生结果分开记录。'),
    row('effective', '实际客户端策略', 'unknown', '未确认有已生效的单型号 managed exact 清单或完整隔离策略。'),
    row('selection', '手选型号与档位', 'unknown', '本轮没有从实际会话取得 Yan 的型号及推理档位绑定。'),
    row('auth', '个人订阅与计费', 'unknown', '未核实活动认证来源、Fast mode、已有付费余额的使用边界。'),
    row('retry', '客户端与上游重试', 'unknown', '本轮没有实际会话的整轮零重试证据。'),
  ]
}

export function evaluatePolicy(input = {}) {
  const f = input ?? {}
  const synthetic = f.kind === 'fixture'
  const data = synthetic ? { ...f, settings: f.settings ?? {}, source: f.source ?? {}, selection: f.selection ?? {},
    before: f.before ?? {}, paths: f.paths ?? {}, account: f.account ?? {} } : null
  const clientChecks = synthetic ? [
    row('version', '夹具适用版本', f.version === checkedVersion ? 'pass' : 'unknown',
      f.version === checkedVersion ? '仅针对本专项的 Claude Code 2.1.317。' : '其他版本的拒绝与子代理行为需另行核对。'),
    ...configChecks(data), ...requestChecks(data),
  ] : currentChecks()
  const checks = [...clientChecks, ...(synthetic ? accountChecks(data.account) : []),
    row('upstream', '同一轮上游约束', 'unknown', '尚无发送前、覆盖整轮且同时约束型号、有效档位、付费余额、额外计费与内部重试的供应商保证。'),
  ]
  const cliPolicy = !synthetic ? 'unverified' : clientChecks.some(c => c.status === 'fail') ? 'rejected' :
    clientChecks.some(c => c.status === 'unknown') ? 'unverified' : 'client_only'
  const issues = checks.filter(c => c.status !== 'pass')
  const failureIds = ['shape', 'scope', 'selection', 'refusal', 'paths', 'fallback', 'effort', 'availability', 'binding', 'list', 'startup']
  const firstFailure = failureIds.map(id => checks.find(c => c.id === id && c.status === 'fail')).find(Boolean)
  const reason = !synthetic ? '本机原生签名核验未通过，实际会话策略与订阅计费路径仍待核实。' :
    (firstFailure ?? checks.find(c => c.status === 'fail') ?? issues[0]).detail
  return {
    status: 'blocked', realRequests: 0, simulatedSends: 0, cliPolicy,
    model: data?.selection.model || '尚未确认', effort: data?.selection.effort || '尚未确认',
    reason, checks, blockers: issues.map(c => c.label + ' · ' + c.detail),
    trace: [synthetic ? '读取隔离的合成字段，仅评估发送前条件。' : '读取本轮已记录的本机结论。',
      synthetic ? '逐项检查客户端设置、来源、解析结果与计费前提。' : '保留原生核验失败与账号未知两项独立结论。',
      '真实派发保持阻断，发送与重试次数均为零。'],
  }
}

export function runScenario(key = 'current') { return evaluatePolicy(makeScenario(key)) }
