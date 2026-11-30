import {readFileSync,writeFileSync,existsSync,copyFileSync,mkdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {resolve,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
const args=process.argv.slice(2),option=(name,fallback)=>{const i=args.indexOf(name);return i<0?fallback:args[i+1]}
const root=resolve(option('--layout-root',fileURLToPath(new URL('../../../',import.meta.url)))),profile=option('--profile','desktop')
if(!/^[a-zA-Z0-9_-]+$/.test(profile))throw new Error('无效 DSH profile')
const dshHome=resolve(option('--dsh-home',join(homedir(),'.dsh'))),directory=join(dshHome,'profiles',profile),patch=join(directory,'cordis.patch.yml')
if(!existsSync(directory))throw new Error('DSH profile 不存在，请先用本机 DSH 初始化该 profile')
const sceneUrl=option('--scene-url','http://127.0.0.1:5173'),endpoint=new URL(sceneUrl)
if(!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname))throw new Error('首版只接入本机场景服务')
const begin='# BEGIN 3d-layout visual observers',end='# END 3d-layout visual observers'
const original=existsSync(patch)?readFileSync(patch,'utf8'):'[]\n'
const start=original.indexOf(begin),finish=original.indexOf(end)
if(start>=0 && finish<start)throw new Error('已有插件配置标记不完整，未修改配置')
const outside=start>=0?original.slice(0,start)+original.slice(finish+end.length):original.trim()==='[]'?'':original
const pluginUrl=pathToFileURL(resolve(root,'plugins/visual-observer/packages/dsh-plugin/index.mjs'))
// A new module URL prevents a live profile reload from reusing the previous ESM implementation.
pluginUrl.searchParams.set('revision',String(Date.now()))
const block=`${begin}\n- insert:\n    - id: layout-visual-observer\n      name: ${JSON.stringify(pluginUrl.href)}\n      config:\n        layoutRoot: ${JSON.stringify(root)}\n        sceneUrl: ${JSON.stringify(sceneUrl)}\n        autoAttach: false\n        restore: true\n${end}\n`
mkdirSync(directory,{recursive:true})
if(existsSync(patch))copyFileSync(patch,patch+'.layout-backup-'+new Date().toISOString().replace(/[:.]/g,'-'))
writeFileSync(patch,outside.trimEnd()+'\n'+block)
console.log(JSON.stringify({installed:true,profile,patch,sceneUrl,command:'/layout 检查场景并按需部署视觉观察者',note:'DSH 若未自动加载新增配置，请在保存现有工作后重启对应 profile。'},null,2))
