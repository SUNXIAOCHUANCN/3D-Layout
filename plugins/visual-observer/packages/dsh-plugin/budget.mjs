/** Keep history replayable: only append model-surface replacements, never edit original events. */
export function freeze(value) { if(value && typeof value==='object'){Object.freeze(value);for(const v of Object.values(value))freeze(v)}return value }
export function images(content) {return content.flatMap(b=>b.type==='image'?[b.attachment]:b.type==='tool-result'?images(b.content):[])}
function trim(content,retain) {return content.map(block=>{
  if(block.type==='image' && !retain())return {type:'text',text:`[早期导航图已移出视觉输入；原图仍归档：${block.attachment.name??block.attachment.attachmentId}]`}
  return block.type==='tool-result'?{...block,content:trim(block.content,retain)}:block
})}
export function applyVisualBudget(session,pending,{recent=2,pinned=[]}={}) {
  const events=session.snapshotEvents?session.snapshotEvents():session.events
  // DSH v4 stores user/message directly in data; other message events wrap it.
  const messageOf=event=>event.type==='user/message' && event.data?.content?event.data:event.data?.message
  const nodes=[...session.surface.nodes].map(seq=>events[seq]).filter(e=>messageOf(e))
  const all=[...nodes.map(messageOf),...pending],refs=all.flatMap(message=>images(message.content))
  // Count actual occurrences, including duplicated attachment references.
  const keep=new Set(Array.from({length:Math.min(recent,refs.length)},(_,i)=>refs.length-1-i))
  for(const attachmentId of pinned.slice(-2)){const index=refs.findLastIndex(ref=>ref.attachmentId===attachmentId);if(index>=0)keep.add(index)}
  let ordinal=0
  const trimmed=all.map(message=>freeze({...message,content:trim(message.content,()=>keep.has(ordinal++))}))
  nodes.forEach((event,index)=>{
    const original=messageOf(event),replacement=trimmed[index]
    if(images(original.content).length===images(replacement.content).length)return
    const data=event.type==='user/message' && event.data.content?replacement:{...event.data,message:replacement}
    session.append(event.type,data,{surfaceOp:session.snapshotEvents?{op:'replace',startSeq:event.seq,endSeq:event.seq}:{op:'replace',start:event.seq,end:event.seq},sourceEventSeqs:[event.seq]})
  })
  return trimmed.slice(nodes.length)
}
