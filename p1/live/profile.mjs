// What every room in a state folder shares: the seats' display names and pictures, the saved scenes and the
// named model sets. Kept in profile.json beside the rooms (pictures in avatars/); the default pictures ship
// with the page. Changing a name or picture changes it everywhere; nothing here is per room.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinScenes, consensusScene, normalizeCombo, normalizeScene } from './scenes.mjs'

const seats = ['neon', 'claude', 'codex']
export const defaultNames = Object.freeze({ neon: '基米氖', claude: 'Claude', codex: 'Codex' })
const defaultPictures = fileURLToPath(new URL('./web/avatars/', import.meta.url))
const pictureTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const error = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status })
const validName = name => typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 20 && !/[\x00-\x1f\x7f@＠\s]/.test(name.trim())

export function openProfile(directory, rolePresets) {
  const file = join(directory, 'profile.json')
  const pictures = join(directory, 'avatars')
  let data = { names: {}, scenes: builtinScenes(rolePresets), combos: [], seeded: [consensusScene.id] }
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    data = {
      names: Object.fromEntries(Object.entries(saved.names ?? {}).filter(([seat, name]) => seats.includes(seat) && validName(name))),
      scenes: Array.isArray(saved.scenes) ? saved.scenes.map(normalizeScene).filter(Boolean) : data.scenes,
      combos: Array.isArray(saved.combos) ? saved.combos.map(normalizeCombo).filter(Boolean) : [],
      seeded: Array.isArray(saved.seeded) ? saved.seeded.filter(id => typeof id === 'string') : [],
    }
    // A built-in scene added after this folder was first set up is offered once (and stays deleted if Yan deletes it).
    if (!data.seeded.includes(consensusScene.id)) {
      data.seeded.push(consensusScene.id)
      if (!data.scenes.some(scene => scene.id === consensusScene.id) && data.scenes.length < 40) {
        data.scenes.push(normalizeScene({ ...consensusScene, key: data.scenes.some(scene => scene.key === consensusScene.key) ? '' : consensusScene.key }))
      }
    }
  }
  const save = () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(file + '.tmp', JSON.stringify(data, null, 1) + '\n', { mode: 0o600 })
    renameSync(file + '.tmp', file)
  }
  const pictureOf = seat => {
    try { const own = readdirSync(pictures).find(name => name.startsWith(seat + '.')); if (own) return { path: join(pictures, own), own: true } } catch {}
    return { path: join(defaultPictures, seat + '.webp'), own: false }
  }
  return {
    names: () => ({ ...defaultNames, ...data.names }),
    view: () => ({
      names: { ...defaultNames, ...data.names },
      pictures: Object.fromEntries(seats.map(seat => [seat, pictureOf(seat).own])),
      scenes: structuredClone(data.scenes), combos: structuredClone(data.combos),
    }),
    scene: id => structuredClone(data.scenes.find(scene => scene.id === id) ?? null),
    sceneByKey: key => structuredClone(data.scenes.find(scene => scene.key === key) ?? null),
    rename(seat, name) {
      if (!seats.includes(seat)) throw error('请选择席位。')
      if (name === '') delete data.names[seat]
      else if (!validName(name)) throw error('名字需要 1 到 20 个字，不能有空格或 @。')
      else {
        const taken = seats.some(other => other !== seat && ({ ...defaultNames, ...data.names })[other] === name.trim())
        if (taken) throw error('这个名字已经被别的席位用了。')
        data.names[seat] = name.trim()
      }
      save()
    },
    saveScene(scene) {
      const clean = normalizeScene(scene)
      if (!clean) throw error('情景设置不完整或格式不对。')
      if (clean.key && data.scenes.some(other => other.id !== clean.id && other.key === clean.key)) throw error('序号 ' + clean.key.toUpperCase() + ' 已经被别的情景用了。')
      const index = data.scenes.findIndex(other => other.id === clean.id)
      if (index >= 0) data.scenes[index] = clean
      else if (data.scenes.length >= 40) throw error('情景最多存 40 个。')
      else data.scenes.push(clean)
      save()
      return clean
    },
    deleteScene(id) {
      const index = data.scenes.findIndex(scene => scene.id === id)
      if (index < 0) throw error('找不到这个情景。', 404)
      data.scenes.splice(index, 1)
      save()
    },
    saveCombo(combo) {
      const clean = normalizeCombo(combo)
      if (!clean) throw error('型号组合不完整或格式不对。')
      const index = data.combos.findIndex(other => other.id === clean.id)
      if (index >= 0) data.combos[index] = clean
      else if (data.combos.length >= 40) throw error('型号组合最多存 40 组。')
      else data.combos.push(clean)
      save()
      return clean
    },
    deleteCombo(id) {
      const index = data.combos.findIndex(combo => combo.id === id)
      if (index < 0) throw error('找不到这个型号组合。', 404)
      data.combos.splice(index, 1)
      save()
    },
    // Pictures: PNG, JPEG or WebP up to 3 MB, checked by their first bytes as well as the stated type.
    setPicture(seat, type, bytes) {
      if (!seats.includes(seat)) throw error('请选择席位。')
      const ext = pictureTypes[type]
      const magic = bytes.subarray(0, 12)
      const looks = ext === 'png' ? magic.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        : ext === 'jpg' ? magic[0] === 0xff && magic[1] === 0xd8
          : ext === 'webp' ? magic.subarray(0, 4).toString('latin1') === 'RIFF' && magic.subarray(8, 12).toString('latin1') === 'WEBP' : false
      if (!ext || !looks) throw error('头像只能是 PNG、JPEG 或 WebP 图片。')
      if (bytes.length > 3 * 1024 * 1024) throw error('头像不能超过 3 MB。')
      mkdirSync(pictures, { recursive: true, mode: 0o700 })
      for (const old of readdirSync(pictures)) if (old.startsWith(seat + '.')) rmSync(join(pictures, old), { force: true })
      writeFileSync(join(pictures, seat + '.' + ext), bytes, { mode: 0o600 })
    },
    resetPicture(seat) {
      if (!seats.includes(seat)) throw error('请选择席位。')
      try { for (const old of readdirSync(pictures)) if (old.startsWith(seat + '.')) rmSync(join(pictures, old), { force: true }) } catch {}
    },
    picture: pictureOf,
  }
}
