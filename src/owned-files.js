const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/** The guard is adjacent to the actual attachment IO, after all awaited selectors. */
export async function attachFiles(page,files,{guard=()=>{},wait=sleep,now=Date.now,sendSelector}={}){
  const any=page.locator('input[type="file"][multiple]:not([accept])').first();
  const input=(await any.count())?any:page.locator('input[type="file"]').last();
  await guard();await input.setInputFiles(files);
  const send=page.locator(sendSelector).first();await wait(1000);
  for(const end=now()+120000;now()<end;await wait(500)){
    await guard();const ready=await send.evaluate(button=>!(button.disabled||button.getAttribute('aria-disabled')==='true')).catch(()=>false);if(ready)return;
  }
  throw Error('file upload did not finish within 120s');
}
