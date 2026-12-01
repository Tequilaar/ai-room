import {serveRoom} from './host.mjs'
import {spawn} from 'node:child_process'
try {
  const server = await serveRoom()
  console.log('在本机浏览器打开以下地址。关闭此终端会停止房间。\n'+server.entry)
  if (process.argv[2]==='--open' && process.platform==='darwin') {
    const opener = spawn('/usr/bin/open',[server.entry],{stdio:'ignore',shell:false})
    opener.on('error',()=>console.error('请在浏览器打开上方本机地址。'))
  }
  let stopping = false
  const stop = async()=>{if(stopping)return;stopping=true;await server.close()}
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
} catch(e) {
  console.error(e.code==='EPERM' || e.code==='EACCES' ?
    '当前环境禁止监听本机回环地址。本次未启动房间。可使用同目录的 terminal.mjs 打开同一本地账本。' :
    '无法打开房间。请检查是否已有窗口持有本地账本。')
  process.exitCode=1
}
