#!/usr/bin/env node
// Fires one of a room's webhook triggers from a script on this Mac (a git hook, a build script, a Shortcut):
//
//   node trigger.mjs <secret>                 fire it
//   node trigger.mjs <secret> "what happened" fire it with a line of text for the seats
//   some-command | node trigger.mjs <secret> - the text comes from standard input (up to 8 KB)
//
// The secret is the one the room shows for the trigger. AI Room has to be running: the address of the running
// room is looked up in its state folder (the port changes with every start). Exit code 0: fired; 1: AI Room
// is not running; 2: the room refused (unknown or disabled trigger, or fired again within 5 seconds).
import { fileURLToPath } from 'node:url'
import { runningRoom } from './running.mjs'

const [secret, given] = process.argv.slice(2)
if (!secret || !/^[A-Za-z0-9_-]{24,64}$/.test(secret)) { console.error('用法：node trigger.mjs <触发的密钥> [文字 | -]'); process.exit(2) }
const directory = process.env.AIROOM_STATE || fileURLToPath(new URL('./state/', import.meta.url))
const running = runningRoom(directory)
if (!running) { console.error('AI Room 没有在运行。'); process.exit(1) }
let text = given ?? ''
if (given === '-') { text = ''; process.stdin.setEncoding('utf8'); for await (const chunk of process.stdin) { text += chunk; if (text.length > 16384) break } }
try {
  const reply = await fetch(new URL(running.entry).origin + '/hook/' + secret, { method: 'POST', body: text.slice(0, 8000), headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  if (reply.ok) { console.log('已触发。'); process.exit(0) }
  let reason = ''
  try { reason = (await reply.json()).error } catch {}
  console.error('没有触发：' + (reason || 'HTTP ' + reply.status))
  process.exit(2)
} catch { console.error('连不上正在运行的 AI Room。'); process.exit(1) }
