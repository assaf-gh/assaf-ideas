/* طبقة الربط: تشغّل النظام على Supabase بدل بيئة Claude */
(() => {
const C = window.APP_CONFIG || {};
const sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY, { auth:{ flowType:"implicit", persistSession:true, detectSessionInUrl:true } });
window.__sb = sb;
const T = "docs";
const rid = () => { const a="abcdefghijklmnopqrstuvwxyz0123456789"; let s=""; const r=crypto.getRandomValues(new Uint8Array(20)); for(const x of r) s+=a[x%36]; return s; };
const parentOf = p => p.split("/").slice(0,-1).join("/");
const lastSeg = p => p.split("/").pop();
const clone = v => v==null ? v : JSON.parse(JSON.stringify(v));
const fail = (e) => { const err = new Error(e?.message || String(e)); err.code = e?.code==="42501" || /row-level security|permission/i.test(e?.message||"") ? "invalid_argument" : (e?.code || "unavailable"); return err; };
function deepMerge(a, b){
  const o = {...(a||{})};
  for(const k of Object.keys(b)){
    const v = b[k];
    if(v && typeof v==="object" && !Array.isArray(v) && o[k] && typeof o[k]==="object" && !Array.isArray(o[k])) o[k] = deepMerge(o[k], v);
    else o[k] = v;
  }
  return o;
}

// ---- local listeners (refresh after our own writes + realtime) ----
const colListeners = new Map(), docListeners = new Map();
function addL(map, key, fn){ if(!map.has(key)) map.set(key, new Set()); map.get(key).add(fn); return () => map.get(key)?.delete(fn); }
function touched(path){
  docListeners.get(path)?.forEach(f=>f());
  colListeners.get(parentOf(path))?.forEach(f=>f());
}
let channel = null;
function ensureChannel(){
  if(channel) return;
  channel = sb.channel("docs-all").on("postgres_changes", {event:"*", schema:"public", table:T}, payload => {
    const p = payload.new?.path || payload.old?.path; if(p) touched(p);
  }).subscribe();
}

function snapDoc(path, row){ return { id:lastSeg(path), exists:!!row, data:()=>row?clone(row.data):undefined, metadata:{} }; }
function docRef(path){
  return {
    id:lastSeg(path), path,
    async get(){ const {data,error} = await sb.from(T).select("data").eq("path",path).maybeSingle(); if(error) throw fail(error); return snapDoc(path,data); },
    async set(d){ const {error} = await sb.from(T).upsert({path, parent:parentOf(path), id:lastSeg(path), data:clone(d), updated_at:new Date().toISOString()}); if(error) throw fail(error); touched(path); },
    async update(d){
      const {data:row,error:e1} = await sb.from(T).select("data").eq("path",path).maybeSingle(); if(e1) throw fail(e1);
      if(!row){ const e=new Error("document does not exist"); e.code="invalid_argument"; throw e; }
      const {data:upd,error} = await sb.from(T).update({data:deepMerge(row.data,clone(d)), updated_at:new Date().toISOString()}).eq("path",path).select("path");
      if(error) throw fail(error); if(!upd?.length){ const e=new Error("not permitted"); e.code="invalid_argument"; throw e; }
      touched(path);
    },
    async delete(){ const {error} = await sb.from(T).delete().eq("path",path); if(error) throw fail(error); touched(path); },
    onSnapshot(next, err){
      ensureChannel(); let alive = true, busy = false, again = false;
      const run = async () => { if(busy){ again=true; return; } busy=true;
        try{ const {data,error} = await sb.from(T).select("data").eq("path",path).maybeSingle(); if(error) throw fail(error); if(alive) next(snapDoc(path,data)); }
        catch(e){ err && err(e); } busy=false; if(again){ again=false; run(); } };
      const off = addL(docListeners, path, run); run();
      return () => { alive=false; off(); };
    },
    collection(sub){ return colRef(path+"/"+sub); }
  };
}
function colRef(path){
  return {
    path,
    doc(id){ return docRef(path+"/"+(id||rid())); },
    async add(d){ const r = docRef(path+"/"+rid()); await r.set(d); return r; },
    onSnapshot(next, err){
      ensureChannel(); let alive = true, busy = false, again = false;
      const run = async () => { if(busy){ again=true; return; } busy=true;
        try{
          let rows = [], from = 0;
          for(;;){ const {data,error} = await sb.from(T).select("id,data").eq("parent",path).range(from, from+999); if(error) throw fail(error); rows = rows.concat(data||[]); if(!data || data.length<1000) break; from += 1000; }
          if(alive) next({ docs: rows.map(r=>({id:r.id, data:()=>clone(r.data)})) });
        }catch(e){ err && err(e); }
        busy=false; if(again){ again=false; run(); } };
      const off = addL(colListeners, path, run); run();
      return () => { alive=false; off(); };
    }
  };
}
const db = { doc:docRef, collection:colRef };

// ---- assets: Supabase Storage (bucket "media") ----
const extOf = b => ({"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif","application/pdf":"pdf"})[b.type] || (b.name?.split(".").pop() || "bin");
let ME = null;
const assets = {
  async upload(blob){
    const path = `${ME.id}/${Date.now()}-${rid().slice(0,8)}.${extOf(blob)}`;
    const {error} = await sb.storage.from("media").upload(path, blob, {contentType: blob.type || undefined, upsert:false});
    if(error) throw fail(error);
    const url = sb.storage.from("media").getPublicUrl(path).data.publicUrl;
    return { id:path, url, sizeBytes:blob.size, contentType:blob.type };
  },
  async delete(id){ const {error} = await sb.storage.from("media").remove([id]); if(error) throw fail(error); },
  async list(){ return {assets:[], usage:{}}; }
};
const downloads = {
  async save({filename, data}){
    const blob = data instanceof Blob ? data : new Blob([data]);
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
  }
};

// ---- user ----
let names = {};
const user = {
  async me(){ return ME; },
  async isOwner(){ return !!ME?.isOwner; },
  async canEdit(){ return !!ME?.canEdit; },
  async can(){ return null; },
  async id(){ return ME?.id || null; },
  async profiles(ids){
    const list = [].concat(ids).filter(Boolean);
    if(list.length){
      const {data} = await sb.from(T).select("id,data").in("path", list.map(i=>"seen/"+i));
      (data||[]).forEach(r => names[r.id] = r.data?.name || r.data?.email || "");
    }
    return Object.fromEntries(list.map(i => [i, {id:i, name:names[i]||"", isMe:i===ME?.id}]));
  }
};

// ---- login gate ----
const ready = (async () => {
  let { data:{ session } } = await sb.auth.getSession();
  if(!session){ showLogin(); await new Promise(res => sb.auth.onAuthStateChange((ev, s) => { if(s){ session = s; res(); } })); hideLogin(); }
  const role = (await sb.rpc("claim_role")).data || "pending";
  const email = (session.user.email || "").toLowerCase();
  const nm = session.user.user_metadata?.full_name || session.user.user_metadata?.name || "";
  ME = { id:session.user.id, email, name:nm, avatarUrl:"", color:"#1f4e79",
         isOwner: role==="owner" || email===(C.OWNER_EMAIL||"").toLowerCase(), canEdit:true };
  names[ME.id] = nm || email;
  window.__appRole = role;
  showUserBar(email);
  sb.auth.onAuthStateChange((ev) => { if(ev==="SIGNED_OUT") location.reload(); });
})();

window.claude = { use: async (name) => {
  await ready;
  return ({ db, assets, user, downloads })[name] ?? null;
}};

// ---- UI: login screen + user bar ----
function el(html){ const d=document.createElement("div"); d.innerHTML=html.trim(); return d.firstChild; }
function showLogin(){
  const invite = new URLSearchParams(location.search).get("invite") || "";
  const box = el(`<div id="loginGate" dir="rtl" lang="ar" style="position:fixed;inset:0;z-index:100;background:var(--bg,#f3f5f7);display:grid;place-items:center;padding:16px">
    <form style="background:var(--surface,#fff);border:1px solid var(--line,#d5dce3);border-radius:12px;padding:24px;width:min(420px,100%);display:grid;gap:14px">
      <h1 style="margin:0;font-size:1.4rem">راصد</h1>
      <p style="margin:0;color:var(--muted,#5b6875)">سجّل دخولك بإيميل العمل اللي وصلتك عليه الدعوة.</p>
      ${C.GOOGLE_LOGIN?`<button type="button" class="btn" id="lgGoogle" style="min-height:44px">الدخول بحساب Google</button><div style="text-align:center;color:var(--muted,#5b6875);font-size:.85rem">أو</div>`:""}
      <label class="field">الإيميل<input type="email" id="lgEmail" dir="ltr" required value="" style="min-height:44px"></label>
      <button class="btn primary" id="lgSend" style="min-height:44px">أرسل لي رابط الدخول</button>
      <div id="lgCodeBox" hidden style="display:grid;gap:10px">
        <label class="field">أو اكتب الرمز اللي وصلك على الإيميل<input type="text" id="lgCode" dir="ltr" inputmode="numeric" autocomplete="one-time-code" style="min-height:44px"></label>
        <button type="button" class="btn" id="lgVerify">دخول بالرمز</button>
      </div>
      <div id="lgMsg" class="status"></div>
    </form></div>`);
  document.body.appendChild(box);
  const em = box.querySelector("#lgEmail"); em.value = invite;
  const msg = (t, err) => { const m = box.querySelector("#lgMsg"); m.textContent = t; m.className = "status" + (err?" err":""); };
  box.querySelector("form").addEventListener("submit", async e => {
    e.preventDefault(); const email = em.value.trim().toLowerCase(); if(!email) return;
    box.querySelector("#lgSend").disabled = true;
    const { error } = await sb.auth.signInWithOtp({ email, options:{ emailRedirectTo: location.origin + location.pathname, shouldCreateUser:true } });
    box.querySelector("#lgSend").disabled = false;
    if(error) return msg("تعذّر الإرسال: " + error.message, true);
    msg("تم ✓ افتح إيميلك واضغط رابط الدخول، أو اكتب الرمز هنا.");
    box.querySelector("#lgCodeBox").hidden = false;
  });
  box.querySelector("#lgVerify").addEventListener("click", async () => {
    const { error } = await sb.auth.verifyOtp({ email: em.value.trim().toLowerCase(), token: box.querySelector("#lgCode").value.trim(), type:"email" });
    if(error) msg("الرمز غير صحيح أو منتهي.", true);
  });
  box.querySelector("#lgGoogle")?.addEventListener("click", () => sb.auth.signInWithOAuth({ provider:"google", options:{ redirectTo: location.origin + location.pathname } }));
}
function hideLogin(){ document.getElementById("loginGate")?.remove(); if(location.search.includes("invite=")) history.replaceState(null, "", location.pathname); }
function showUserBar(email){
  const bar = el(`<div dir="rtl" style="display:flex;justify-content:flex-end;align-items:center;gap:10px;font-size:.82rem;color:var(--muted,#5b6875);max-width:1120px;margin:8px auto 0;padding:0 16px">
    <span dir="ltr"></span><button class="btn sm" type="button">تسجيل خروج</button></div>`);
  bar.querySelector("span").textContent = email;
  bar.querySelector("button").addEventListener("click", () => sb.auth.signOut());
  document.body.prepend(bar);
}
window.APP_SIGN_IN_LINK = email => `${location.origin}${location.pathname}?invite=${encodeURIComponent(email)}`;
window.APP_SEND_INVITE = async email => {
  const { error } = await sb.auth.signInWithOtp({ email, options:{ emailRedirectTo: location.origin + location.pathname, shouldCreateUser:true } });
  if(error) throw error;
};
})();
