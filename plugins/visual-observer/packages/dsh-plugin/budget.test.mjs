import {test} from 'node:test'
import assert from 'node:assert/strict'
import {applyVisualBudget,images,freeze} from './budget.mjs'
test('visual budget shadows old pictures without mutating audit history or losing tool result pairing',()=>{
  const original=Array.from({length:5},(_,i)=>freeze({seq:i,type:'tool/result',data:{message:{id:'m'+i,role:'user',source:{kind:'tool',callId:'c'+i},content:[{type:'tool-result',toolCallId:'c'+i,content:[{type:'text',text:'frame '+i},{type:'image',attachment:{attachmentId:'a'+i,name:'frame-'+i}}]}]}}}))
  const events=[...original],nodes=original.map(e=>e.seq),session={events,surface:{nodes},append(type,data,meta){const seq=events.length;events.push({seq,type,data,...meta});nodes[nodes.indexOf(meta.surfaceOp.start)]=seq}}
  const pending=applyVisualBudget(session,[],{recent:2,pinned:['a1']})
  assert.equal(pending.length,0)
  assert.equal(original.flatMap(e=>images(e.data.message.content)).length,5)
  const current=nodes.map(seq=>events[seq]);assert.equal(current.flatMap(e=>images(e.data.message.content)).length,3)
  for(let i=0;i<5;i++)assert.equal(current[i].data.message.content[0].toolCallId,'c'+i)
  assert.ok(events.length>5)
})

test('native v4 user messages and duplicate images obey the same four-image projection',()=>{
  const picture=id=>({type:'image',attachment:{attachmentId:id,name:id+'.jpg'}})
  const original=[
    {seq:0,type:'user/message',data:{id:'initial',role:'user',content:[picture('initial')]}},
    ...Array.from({length:7},(_,i)=>({seq:i+1,type:'tool/result',data:{turn:1,step:i+1,message:{id:'tool'+i,role:'tool',toolCallId:'c'+i,content:[picture('a'+i)]}}})),
  ].map(freeze)
  const events=[...original],nodes=original.map(e=>e.seq)
  const session={snapshotEvents:()=>[...events],surface:{nodes},append(type,data,meta){const seq=events.length;events.push({seq,type,data,...meta});nodes[nodes.indexOf(meta.surfaceOp.startSeq)]=seq}}
  const pending=applyVisualBudget(session,[{id:'duplicate',role:'user',content:[picture('a1')]}],{pinned:['a1','a2']})
  const projected=[...nodes.map(seq=>events[seq]).map(e=>e.type==='user/message'?e.data:e.data.message),...pending]
  assert.equal(projected.flatMap(m=>images(m.content)).length,3)
  assert.equal(projected[0].content[0].type,'text','initial birdseye image must also be trimmed')
  assert.equal(original[0].data.content[0].type,'image','original log must remain replayable')
  assert.ok(events.filter(e=>e.surfaceOp?.op==='replace').every(e=>e.sourceEventSeqs.length===1))
  for(let i=0;i<5;i++)applyVisualBudget(session,[],{pinned:['a1','a2']})
  assert.ok(nodes.map(seq=>events[seq]).flatMap(e=>images((e.type==='user/message'?e.data:e.data.message).content)).length<=4)
})
