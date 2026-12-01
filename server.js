// Simple proxy browser. Requires Node 18+. No dependencies.
// Run:  node server.js     then open http://localhost:8080
const http = require("http");
const { URL } = require("url");

const PORT = process.env.PORT || 8080;

const UI = `<!doctype html>
<html><head><meta charset="utf-8"><title>Proxy Browser</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,sans-serif;background:#16181d;color:#eee;display:flex;flex-direction:column;height:100vh}
  #bar{display:flex;gap:6px;padding:8px;background:#22252c}
  button{background:#343944;color:#eee;border:0;border-radius:6px;padding:8px 12px;cursor:pointer}
  button:hover{background:#444b59}
  #url{flex:1;padding:8px 12px;border-radius:6px;border:0;background:#0f1115;color:#eee;font-size:14px}
  #frame{flex:1;border:0;background:#fff;width:100%}
  #home{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:#8a92a3}
</style></head><body>
<div id="bar">
  <button id="back">◀</button><button id="fwd">▶</button><button id="reload">⟳</button>
  <input id="url" placeholder="Enter a URL or search term" autofocus>
  <button id="go">Go</button>
</div>
<div id="home"><h1 style="margin:0">Proxy Browser</h1><div>Type a URL or search above</div></div>
<iframe id="frame" style="display:none"></iframe>
<script>
const f=document.getElementById("frame"), u=document.getElementById("url"), home=document.getElementById("home");
function norm(v){
  v=v.trim(); if(!v) return "";
  if(/^https?:\\/\\//i.test(v)) return v;
  if(/^[\\w-]+(\\.[\\w-]+)+(\\/.*)?$/.test(v)) return "https://"+v;
  return "https://duckduckgo.com/html/?q="+encodeURIComponent(v);
}
function go(){
  const t=norm(u.value); if(!t) return;
  u.value=t; home.style.display="none"; f.style.display="block";
  f.src="/proxy?url="+encodeURIComponent(t);
}
document.getElementById("go").onclick=go;
u.onkeydown=e=>{if(e.key==="Enter")go()};
document.getElementById("back").onclick=()=>{try{f.contentWindow.history.back()}catch(e){}};
document.getElementById("fwd").onclick=()=>{try{f.contentWindow.history.forward()}catch(e){}};
document.getElementById("reload").onclick=()=>{try{f.contentWindow.location.reload()}catch(e){}};
// keep the address bar in sync with the proxied page
f.onload=()=>{
  try{
    const p=new URL(f.contentWindow.location.href).searchParams.get("url");
    if(p) u.value=p;
  }catch(e){}
};
</script></body></html>`;

function proxify(abs) {
  return "/proxy?url=" + encodeURIComponent(abs);
}

function resolve(base, ref) {
  try {
    if (!ref || /^(data:|javascript:|mailto:|tel:|#|blob:)/i.test(ref)) return null;
    return new URL(ref, base).href;
  } catch { return null; }
}

function rewriteHtml(html, base) {
  // href / src / action attributes
  html = html.replace(/\b(href|src|action|poster)=("([^"]*)"|'([^']*)')/gi, (m, attr, q, dq, sq) => {
    const val = dq !== undefined ? dq : sq;
    const abs = resolve(base, val);
    if (!abs) return m;
    return `${attr}="${proxify(abs)}"`;
  });
  // srcset
  html = html.replace(/\bsrcset=("([^"]*)"|'([^']*)')/gi, (m, q, dq, sq) => {
    const val = dq !== undefined ? dq : sq;
    const out = val.split(",").map(part => {
      const [u, ...rest] = part.trim().split(/\s+/);
      const abs = resolve(base, u);
      return abs ? [proxify(abs), ...rest].join(" ") : part;
    }).join(", ");
    return `srcset="${out}"`;
  });
  // inline style / <style> url(...)
  html = rewriteCss(html, base);
  // remove meta CSP and integrity checks (they'd block rewritten resources)
  html = html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, "");
  html = html.replace(/\sintegrity=("[^"]*"|'[^']*')/gi, "");
  // client-side shim: route fetch/XHR/location through the proxy
  const shim = `<script>(function(){
    var B=${JSON.stringify(base)};
    function P(u){try{var a=new URL(u,B).href;if(a.indexOf(location.origin+"/proxy")===0)return u;
      if(/^https?:/i.test(a))return "/proxy?url="+encodeURIComponent(a);}catch(e){}return u;}
    var of=window.fetch;window.fetch=function(i,o){
      if(typeof i==="string")i=P(i);else if(i&&i.url)i=new Request(P(i.url),i);return of.call(this,i,o)};
    var ox=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){
      arguments[1]=P(u);return ox.apply(this,arguments)};
    var ow=window.open;window.open=function(u){return ow.call(window,u?P(u):u)};
    document.addEventListener("submit",function(e){
      var f=e.target;if(f.method&&f.method.toLowerCase()==="get"&&f.action){
        e.preventDefault();var u=new URL(f.action,B);
        new FormData(f).forEach(function(v,k){if(typeof v==="string")u.searchParams.set(k,v)});
        location.href=P(u.href);}},true);
  })();</script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + shim);
  return shim + html;
}

function rewriteCss(css, base) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, val) => {
    const abs = resolve(base, val);
    return abs ? `url("${proxify(abs)}")` : m;
  }).replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, val) => {
    const abs = resolve(base, val);
    return abs ? `@import "${proxify(abs)}"` : m;
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  if (reqUrl.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(UI);
  }

  if (reqUrl.pathname === "/proxy") {
    const target = reqUrl.searchParams.get("url");
    if (!target || !/^https?:\/\//i.test(target)) {
      res.writeHead(400); return res.end("Bad or missing url");
    }
    try {
      const headers = {
        "user-agent": req.headers["user-agent"] || "Mozilla/5.0",
        "accept": req.headers["accept"] || "*/*",
        "accept-language": req.headers["accept-language"] || "en-US,en;q=0.9",
      };
      const init = { method: req.method, headers, redirect: "follow" };
      if (!["GET", "HEAD"].includes(req.method)) {
        init.body = await readBody(req);
        if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
      }
      const upstream = await fetch(target, init);
      const finalUrl = upstream.url || target;
      const type = upstream.headers.get("content-type") || "";
      const out = {
        "content-type": type,
        "access-control-allow-origin": "*",
      };

      if (/text\/html/i.test(type)) {
        const text = await upstream.text();
        res.writeHead(upstream.status, out);
        return res.end(rewriteHtml(text, finalUrl));
      }
      if (/text\/css/i.test(type)) {
        const text = await upstream.text();
        res.writeHead(upstream.status, out);
        return res.end(rewriteCss(text, finalUrl));
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, out);
      return res.end(buf);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain" });
      return res.end("Proxy error: " + err.message);
    }
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => console.log(`Proxy browser running at http://localhost:${PORT}`));
