import {mkdirSync,writeFileSync,existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
const root=fileURLToPath(new URL('../../../',import.meta.url)),sceneRoot=resolve(root,'.data','visual-observer-demo')
if(!existsSync(resolve(sceneRoot,'.data','visual-observer','control-token')))throw new Error('请先运行 npm run test:browser，等待 LIVE_SCENE_READY')
const provider=process.env.DSH_TEST_PROVIDER??'zai-coding-cn',model=process.env.DSH_TEST_MODEL??'glm-4.6v'
const keyNames={'zai-coding-cn':'ZAI_CODING_CN_API_KEY','opencode-go':'OPENCODE_GO_API_KEY'}
if(!keyNames[provider])throw new Error('此复现配置仅使用已有的 zai-coding-cn 或 opencode-go 路由，拒绝官方 DeepSeek 付费路由')
const patches=[{id:'llm-pi-ai',config:{providers:{[provider]:{apiKeyEnv:keyNames[provider]}}}},{id:'agent-default-model',config:{provider,model}},{id:'session-title-llm',disabled:true},{insert:[
  {id:'layout-observer',name:pathToFileURL(resolve(root,'plugins/visual-observer/packages/dsh-plugin/index.mjs')).href,config:{layoutRoot:sceneRoot,workspaceRoot:root,sceneUrl:'http://127.0.0.1:5183',autoAttach:false}},
  {id:'layout-test-driver',name:pathToFileURL(resolve(root,'plugins/visual-observer/tests/dsh-driver.mjs')).href,config:{layoutRoot:root,port:3091}},
]}]
// Raw test agents do not select the Web UI's standard preset, which normally
// supplies scoped filesystem tools. Mount the shipped tools for this probe only.
if(process.env.DSH_TEST_HOST_TOOLS==='1')patches.push({id:'tool-fs',disabled:false})
const directory=resolve(root,'artifacts','visual-observer');mkdirSync(directory,{recursive:true})
const filename=resolve(directory,'dsh-test.patch.json');writeFileSync(filename,JSON.stringify(patches,null,2))
console.log(JSON.stringify({patch:filename,provider,model,port:3090,note:'直接使用本机 DSH 启动器：--profile web --patch 上述文件 --port 3090 --no-open；然后 npm run test:dsh。不启动模型直到 test:dsh 提交任务。'},null,2))
