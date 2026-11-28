const $ = (id) => document.getElementById(id);
const state = { model: "model not connected", busy: false, reader: null };
const views = ["chat","agents","memory","models","recovery","activity","settings","resources"];
function setView(name) {
  views.forEach(view => $(view + "-view").classList.toggle("hidden", view !== name));
  document.querySelectorAll("[data-view]").forEach(button => button.classList.toggle("active", button.dataset.view === name));
  const labels = {models: "Model workshop", recovery: "Review tasks"};
  $("page-name").textContent = labels[name] || name[0].toUpperCase() + name.slice(1);
  $("sidebar").classList.remove("open");
  if (name === "agents") checkAgentHealth();
  if (name === "memory") loadMemories();
  window.dispatchEvent(new CustomEvent("pocket-view-change", { detail: name }));
}
function appendMessage(role,text,attribution){const row=document.createElement("article");row.className="message "+role;const label=document.createElement("div");label.className="message-label";label.textContent=role==="user"?"YOU":(attribution || "POCKET AI LAB · MODEL RESPONSE");const body=document.createElement("div");body.className="message-body";body.textContent=text;row.append(label,body);$("messages").append(row);row.scrollIntoView({block:"nearest"});return body;}
function setConnection(ready,label){$("connection").classList.toggle("ready",ready);$("connection").lastChild.textContent=label;if(!state.reader)$("model-pill").textContent=ready?state.model+" · configured chat model":"Configured chat model · unavailable";}
async function health(){try{const r=await fetch("/api/health");const j=await r.json();state.model=j.model||"local model";const hint=document.querySelector(".privacy-hint");if(j.reachable&&j.loopback){setConnection(true,"Local model ready");if(hint)hint.textContent="◉ Prompts stay on this device";}else if(j.reachable){setConnection(false,"Remote model reachable");if(hint)hint.textContent="◉ Remote model — prompts leave this device";}else if(j.configured){setConnection(false,"Model configured but unreachable");if(hint)hint.textContent="◉ Local model is not reachable";}else{setConnection(false,"Model not connected");if(hint)hint.textContent="◉ Private when using local inference";}}catch{setConnection(false,"Server unavailable");}}
let agentController=null;
async function checkAgentHealth(){
 const status=$("agent-status");
 if(!status)return;
 status.textContent="Checking local llama-server…";
 try{
  const response=await fetch("/api/agent-health");
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||"Local model unavailable");
  status.textContent="Connected · "+data.baseUrl+" · "+data.api;
 }catch(error){status.textContent="Local model unavailable. Start llama-server on 127.0.0.1:8080. "+error.message;}
}
function appendAgentEvent(event){
 if(event.type==="stage")$("agent-status").textContent="Running stage: "+event.stage;
 if(event.type==="message"){
  const item=document.createElement("li");
  const heading=document.createElement("strong");
  heading.textContent=event.message.role+" · "+event.message.stage;
  const payload=document.createElement("pre");
  payload.textContent=JSON.stringify(event.message.payload,null,2);
  item.append(heading,payload);
  $("agent-transcript").append(item);
 }
 if(event.type==="error")$("agent-status").textContent="Run stopped: "+event.message;
 if(event.type==="done"){
  const result=event.result;
  $("agent-result").classList.remove("hidden");
  $("agent-result").textContent=(result.synthesis||"No final synthesis was produced.")+"\n\nAuthorized: "+String(result.authorized)+" · Memory verified: "+String(result.memoryVerified)+"\n"+result.disclaimer;
  $("agent-status").textContent=result.error?"Run ended with an error: "+result.error.message:result.messages.length+" real model messages completed.";
 }
}
$("agent-form").addEventListener("submit",async event=>{
 event.preventDefault();
 const objective=$("agent-objective").value.trim();
 if(!objective||agentController)return;
 agentController=new AbortController();
 $("agent-run").disabled=true;$("agent-stop").disabled=false;
 $("agent-transcript").replaceChildren();$("agent-result").classList.add("hidden");
 $("agent-status").textContent="Starting local agent team…";
 try{
  const response=await fetch("/api/agent-tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({objective}),signal:agentController.signal});
  if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||"Could not start the agent run.");}
  if(!response.body)throw new Error("Streaming is not supported by this browser.");
  const reader=response.body.getReader(),decoder=new TextDecoder();let buffer="";
  while(true){
   const chunk=await reader.read();if(chunk.done)break;
   buffer+=decoder.decode(chunk.value,{stream:true});
   let boundary;
   while((boundary=buffer.indexOf("\n\n"))>=0){
    const block=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
    const line=block.split("\n").find(value=>value.startsWith("data: "));
    if(line)appendAgentEvent(JSON.parse(line.slice(6)));
   }
  }
 }catch(error){if(error.name!=="AbortError")$("agent-status").textContent=error.message;}
 finally{agentController=null;$("agent-run").disabled=false;$("agent-stop").disabled=true;}
});
$("agent-stop").addEventListener("click",()=>agentController?.abort());

function displayChatReader(reader, question, passage) {
  state.reader = reader;
  $("composer").classList.toggle("reader-mode", Boolean(reader));
  $("chat-reader-context").hidden = !reader;
  const host = reader?.location === "host";
  $("chat-reader-label").textContent = reader ? reader.label + (host ? " · local training host" : " · local document reader") +
    (reader.importedFamily ? " · imported model family" : "") : "";
  $("chat-source-label").hidden = host;
  $("chat-reader-source").hidden = host;
  $("chat-reader-status").textContent = "";
  if (reader) {
    if (!$("prompt").value && typeof question === "string") $("prompt").value = question;
    if (passage) $("chat-reader-source").value = passage;
  }
}
$("chat-choose-reader").addEventListener("click", () => document.querySelector('[data-view="models"]').click());
$("chat-use-default").addEventListener("click", () => selectChatReader(null));

function readerLineage(reader) {
  const run = reader.run;
  if (!run) return reader.parents ? "Base ID: " + reader.parents.base + "\nTeacher ID: " + reader.parents.teacher : "";
  function parent(role, ref) {
    return role + ": " + ref.label + "\n" + role + " ID: " + ref.id + "\n" + role + " weights: " + ref.hash;
  }
  const lines = [];
  if (reader.importedFamily) {
    lines.push("Imported model family. The file declares the " + run.recipe + " recipe and these parents. Historical training and authorship are unverified.");
  }
  lines.push(parent("Base", run.base));
  if (run.teacher) lines.push(parent("Teacher", run.teacher));
  if (run.second) lines.push(parent("Second", run.second), "Second model share: " + run.rightPercent + "%");
  if (Number.isInteger(run.editedParameters)) lines.push("Manually changed parameters: " + run.editedParameters);
  return lines.join("\n");
}

function offerReaderMemory(output, reader, result) {
  const review = memoryElement("button", "secondary-button reader-review", "Review in Memory");
  review.type = "button";
  const notice = memoryElement("span", "status-text", "");
  notice.setAttribute("role", "status");
  review.addEventListener("click", () => {
    if ($("memory-content").value.trim() || $("memory-source").value.trim()) {
      notice.textContent = "A Memory draft is open. Save or clear it before preparing another.";
      return;
    }
    const lineage = readerLineage(reader);
    $("memory-content").value = "Question: " + result.question + "\nModel output: " + result.answer +
      "\nModel: " + reader.name + "\nModel ID: " + reader.id + (lineage ? "\n" + lineage : "");
    $("memory-source").value = reader.location === "host"
      ? "Prompt SHA-256 " + result.sourceHash + " · host model SHA-256 " + reader.hash
      : "Passage SHA-256 " + result.sourceHash + " · " +
      (result.index < 0 ? "abstained" : "sentence " + (result.index + 1)) + " · reader weights SHA-256 " + reader.hash;
    setView("memory");
    $("memory-content").focus();
  });
  output.after(review, notice);
}

let reviewSources = new WeakMap();
let reviewAccountGeneration = 0;
window.addEventListener("pocket-review-clear-sources", () => {
  reviewAccountGeneration++;
  reviewSources = new WeakMap();
  for (const button of $("messages").querySelectorAll(".reader-source-review")) button.remove();
});

async function openReaderReview(event) {
  const button = event.currentTarget;
  const draft = reviewSources.get(button);
  if (!draft) return;
  try {
    const { reviewChatSource } = await import("/recovery/ui.js");
    if (reviewSources.get(button) !== draft) return;
    workspaceController?.captureReviewOrigin();
    setView("recovery");
    reviewChatSource(draft);
  } catch {
    $("chat-reader-status").textContent = "Review tasks could not open. Reload the app and try again.";
  }
}

function offerSourceReview(output, reader, result, passage, question) {
  if (reader.location === "host" || !Number.isInteger(result.index) || result.index < 0) return;
  const quote = result.answer;
  const offset = passage.indexOf(quote);
  if (!quote || offset < 0 || passage.indexOf(quote, offset + 1) >= 0) return;
  const bytes = new TextEncoder();
  if (bytes.encode(passage).length > 16384 || bytes.encode(quote).length > 4096) return;
  const chars = Array.from(question.trim());
  const title = chars.length > 40 ? chars.slice(0, 39).join("") + "…" : chars.join("");
  const button = memoryElement("button", "secondary-button reader-review reader-source-review", "Review source excerpt");
  button.type = "button";
  reviewSources.set(button, { title, source: passage, quote });
  button.addEventListener("click", openReaderReview);
  output.after(button);
}

let workspaceController;
let workspaceReady;
function selectChatReader(reader, question, passage) {
  if (!workspaceController || $("workspace-shell").dataset.ready !== "true") {
    const message = "Saved chats are still opening. Choose this model again when the workspace is ready.";
    workspaceError(Error(message));
    $("reader-status").textContent = message;
    return Promise.resolve();
  }
  return workspaceController.selectReader(reader, question, passage).catch(workspaceError);
}
async function sendMessage(text) {
  // A startup submission must not wait and later inherit a different chat.
  // Leave its text as a draft until the workspace is ready for a fresh send.
  if (!workspaceController || $("workspace-shell").dataset.ready !== "true") return;
  try { return await workspaceController.send(text); }
  catch (error) { workspaceError(error); }
}
function workspaceError(error) {
  if (workspaceController) return workspaceController.reportError(error);
  const status = $("workspace-ready-status");
  if (status) status.textContent = error.message || "Saved workspace is unavailable. Reload to try again.";
}
$("composer").addEventListener("submit",e=>{e.preventDefault();sendMessage($("prompt").value);});
$("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("composer").requestSubmit();}});
document.querySelectorAll("[data-prompt]").forEach(b=>b.addEventListener("click",()=>sendMessage(b.dataset.prompt)));
document.querySelectorAll("[data-view]").forEach(b=>b.addEventListener("click",()=>setView(b.dataset.view)));
$("settings-shortcut").addEventListener("click",()=>setView("settings"));
$("new-chat").addEventListener("click",()=>{
  if (workspaceController && $("workspace-shell").dataset.ready === "true") workspaceController.newConversation().catch(workspaceError);
});
$("mobile-menu").addEventListener("click",()=>$("sidebar").classList.toggle("open"));
$("settings-form").addEventListener("submit",e=>{e.preventDefault();$("settings-status").textContent="The server endpoint is controlled by the app host. Nothing was saved in this browser.";});
$("test-connection").addEventListener("click",async()=>{await health();$("settings-status").textContent=$("connection").classList.contains("ready")?"Local llama-server responded to a health check.":"The model is not a reachable local llama-server. No simulated status was saved.";});
function memoryElement(tag,className,text){
 const node=document.createElement(tag);
 if(className)node.className=className;
 if(text!==undefined)node.textContent=text;
 return node;
}
function renderMemories(entries){
 const list=$("memory-list");
 list.replaceChildren();
 if(!entries.length){
  const empty=memoryElement("div","empty-state");
  empty.append(memoryElement("h3","","No saved memories yet"),memoryElement("p","","Use the form above to save something intentionally. Nothing from Chat is saved automatically."));
  list.append(empty);
  return;
 }
 for(const entry of entries){
  const card=memoryElement("article","memory-entry");
  const header=memoryElement("div","memory-entry-header");
  const type=memoryElement("strong","memory-type",String(entry.layer||"memory").toUpperCase());
  const date=memoryElement("time","memory-date",entry.createdAt?new Date(entry.createdAt).toLocaleString():"Date unavailable");
  header.append(type,date);
  const content=memoryElement("p","memory-entry-content",entry.content||"");
  const meta=memoryElement("div","memory-entry-meta");
  meta.append(memoryElement("span","memory-provenance","Saved by "+(entry.provenance?.agentId||"unknown")));
  meta.append(memoryElement("span",entry.provenance?.verified?"memory-verified":"memory-unverified",entry.provenance?.verified?"Verified separately":"Unverified · not independently checked"));
  if(Array.isArray(entry.provenance?.sourceRefs)&&entry.provenance.sourceRefs.length){
   const source=memoryElement("p","memory-source","Source: "+entry.provenance.sourceRefs.join(", "));
   card.append(header,content,meta,source);
  }else card.append(header,content,meta);
  const actions=memoryElement("div","memory-entry-actions");
  const edit=memoryElement("button","secondary-button","Edit");
  edit.type="button";
  edit.addEventListener("click",()=>{
   const editor=memoryElement("form","memory-editor");
   const contentLabel=memoryElement("label","","Memory content");
   const contentInput=memoryElement("textarea");
   contentInput.rows=4;
   contentInput.maxLength=12000;
   contentInput.required=true;
   contentInput.value=entry.content||"";
   contentLabel.append(contentInput);
   const sourceLabel=memoryElement("label","","Source reference (optional)");
   const sourceInput=memoryElement("input");
   sourceInput.type="text";
   sourceInput.maxLength=500;
   sourceInput.value=Array.isArray(entry.provenance?.sourceRefs)?entry.provenance.sourceRefs.join(", "):"";
   sourceLabel.append(sourceInput);
   const controls=memoryElement("div","memory-editor-actions");
   const save=memoryElement("button","primary-button","Save changes");
   save.type="submit";
   const cancel=memoryElement("button","secondary-button","Cancel");
   cancel.type="button";
   cancel.addEventListener("click",loadMemories);
   controls.append(cancel,save);
   editor.append(contentLabel,sourceLabel,controls);
   editor.addEventListener("submit",async event=>{
    event.preventDefault();
    const value=contentInput.value.trim();
    if(!value)return;
    save.disabled=true;
    $( "memory-status" ).textContent="Updating memory…";
    try{
     const response=await fetch("/api/memory/"+encodeURIComponent(entry.id),{
      method:"PUT",
      headers:{"content-type":"application/json"},
      body:JSON.stringify({content:value,source:sourceInput.value.trim()})
     });
     const data=await response.json().catch(()=>({}));
     if(!response.ok)throw new Error(data.error||"Memory could not be updated.");
     $( "memory-status" ).textContent="Updated. This memory is now unverified until independently checked.";
     await loadMemories();
    }catch(error){
     $( "memory-status" ).textContent=error.message;
     save.disabled=false;
    }
   });
   card.replaceChildren(header,editor);
   contentInput.focus();
  });
  const remove=memoryElement("button","secondary-button","Delete");
  remove.type="button";
  remove.addEventListener("click",async()=>{
   if(!window.confirm("Delete this saved memory? This cannot be undone."))return;
   remove.disabled=true;
   try{
    const response=await fetch("/api/memory/"+encodeURIComponent(entry.id),{method:"DELETE"});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.error||"Could not delete memory.");
    $("memory-status").textContent="Memory deleted.";
    await loadMemories();
   }catch(error){$("memory-status").textContent=error.message;remove.disabled=false;}
  });
  actions.append(edit,remove);
  card.append(actions);
  list.append(card);
 }
}
async function loadMemories(){
 const status=$("memory-status");
 const list=$("memory-list");
 if(!list)return;
 status.textContent="Loading saved memories…";
 try{
  const response=await fetch("/api/memory");
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||"Memory storage is unavailable.");
  const entries=Array.isArray(data.entries)?data.entries:[];
  entries.sort((a,b)=>String(b.createdAt||"").localeCompare(String(a.createdAt||"")));
  renderMemories(entries);
  status.textContent=entries.length+" saved memor"+(entries.length===1?"y":"ies")+". New entries remain unverified.";
 }catch(error){
  list.replaceChildren();
  list.append(memoryElement("div","empty-state",error.message));
  status.textContent="Memory could not be loaded.";
 }
}
$("memory-form").addEventListener("submit",async event=>{
 event.preventDefault();
 const content=$("memory-content").value.trim();
 if(!content)return;
 const button=$("memory-save");
 button.disabled=true;
 $("memory-status").textContent="Saving memory…";
 try{
  const response=await fetch("/api/memory",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({content,layer:$("memory-layer").value,source:$("memory-source").value.trim()})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||"Memory could not be saved.");
  $("memory-content").value="";
  $("memory-source").value="";
  $("memory-status").textContent="Saved. This memory is unverified until independently checked.";
  await loadMemories();
 }catch(error){$("memory-status").textContent=error.message;}
 finally{button.disabled=false;}
});
$("memory-refresh").addEventListener("click",loadMemories);
if("serviceWorker" in navigator)window.addEventListener("load",()=>navigator.serviceWorker.register("/sw.js").catch(()=>{}));
health();

workspaceReady = import("/workspace/ui.js").then(module => module.initializeWorkspace({
  setView,
  appendMessage,
  displayReader(reader) {
    displayChatReader(reader);
    $("model-pill").textContent = reader ? reader.label : "Configured chat model";
  },
  clearReader() {
    state.reader = null;
    $("composer").classList.remove("reader-mode");
    $("chat-reader-context").hidden = true;
    $("model-pill").textContent = "Configured chat model";
  },
  readerExtras(output, reader, result, passage, question, generation) {
    offerReaderMemory(output, reader, result);
    if (reader.importedFamily || Number.isInteger(reader.run?.editedParameters)) {
      const lineage = memoryElement("details", "reader-lineage");
      lineage.append(memoryElement("summary", "", "Parent models"), memoryElement("p", "", readerLineage(reader)));
      output.after(lineage);
    }
    if (generation === reviewAccountGeneration) offerSourceReview(output, reader, result, passage, question);
  },
  reviewGeneration: () => reviewAccountGeneration
})).then(controller => { workspaceController = controller; $("new-chat").disabled = false; return controller; });
workspaceReady.catch(error => {
  workspaceError(error);
  $("send").disabled = true;
  $("workspace-ready-status").parentElement?.classList.add("error");
});
$("recovery-back-to-chat").addEventListener("click",()=>workspaceController?.returnToReviewOrigin().catch(workspaceError));
$("chat-run-team").addEventListener("click",()=>workspaceController?.runTeam($("prompt").value).catch(workspaceError));
