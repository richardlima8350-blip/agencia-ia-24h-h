const express = require("express");
const crypto = require("crypto");

const app = express();

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({limit:"2mb"}));

const PORT = process.env.PORT || 3000;

const limits = new Map();

app.use("/api", (req,res,next)=>{
  const now = Date.now();
  const id = req.ip;
  let item = limits.get(id);

  if(!item || now > item.until){
    item = {count:0,until:now+60000};
  }

  item.count++;
  limits.set(id,item);

  if(item.count > 50){
    return res.status(429).json({
      error:"Muitas solicitações. Aguarde um minuto."
    });
  }

  res.setHeader("Cache-Control","no-store");
  next();
});

setInterval(()=>{
  for(const [id,item] of limits){
    if(Date.now()>item.until) limits.delete(id);
  }
},60000).unref();

const mediaModels = {
  flux:"black-forest-labs/flux-schnell",
  fluxdev:"black-forest-labs/flux-dev",
  veo:"google/veo-3-fast"
};

async function requestJSON(url,options={}){
  const response = await fetch(url,{
    ...options,
    signal:AbortSignal.timeout(110000)
  });

  const data = await response.json();

  if(!response.ok){
    throw new Error(
      data.error?.message ||
      data.detail ||
      "O provedor recusou a solicitação. Confira a chave e o saldo."
    );
  }

  return data;
}

let modelsCache = [];
let modelsTime = 0;

app.get("/api/models",async(req,res)=>{
  try{
    if(Date.now()-modelsTime > 1800000 || !modelsCache.length){
      const data = await requestJSON(
        "https://openrouter.ai/api/v1/models"
      );

      modelsCache = (data.data || [])
        .filter(m=>
          m.architecture?.output_modalities?.includes("text")
        )
        .map(m=>({
          id:m.id,
          name:m.name || m.id,
          provider:"openrouter",
          free:Number(m.pricing?.prompt)===0 &&
               Number(m.pricing?.completion)===0
        }));

      modelsTime = Date.now();
    }

    res.json({models:modelsCache});
  }catch{
    res.json({models:modelsCache});
  }
});

app.post("/api/create",async(req,res)=>{
  try{
    const {
      mode,
      model,
      provider,
      prompt,
      key,
      previous
    } = req.body;

    if(typeof prompt!=="string" ||
       !prompt.trim() ||
       prompt.length>20000){
      return res.status(400).json({
        error:"Escreva uma ideia válida."
      });
    }

    if(typeof key!=="string" ||
       key.trim().length<10 ||
       key.length>500){
      return res.status(400).json({
        error:"Conecte sua chave em Configurações → APIs."
      });
    }

    if(typeof model!=="string" ||
       !/^[a-zA-Z0-9._:/-]+$/.test(model)){
      return res.status(400).json({
        error:"Modelo inválido."
      });
    }

    const apiKey = key.trim();

    if(mode==="image" || mode==="video"){
      const selected = mediaModels[model];

      if(!selected ||
         (mode==="video" && model!=="veo") ||
         (mode==="image" && model==="veo")){
        return res.status(400).json({
          error:"Modelo de mídia incompatível."
        });
      }

      const result = await requestJSON(
        "https://api.replicate.com/v1/models/"+
        selected+"/predictions",
        {
          method:"POST",
          headers:{
            "Authorization":"Bearer "+apiKey,
            "Content-Type":"application/json"
          },
          body:JSON.stringify({
            input:{prompt:prompt.trim()}
          })
        }
      );

      return res.json({
        task:result.id,
        status:result.status,
        output:result.output
      });
    }

    if(!["site","game","chat"].includes(mode)){
      return res.status(400).json({
        error:"Modo inválido."
      });
    }

    let instruction =
      "Você é NCS Core, assistente especializado em criação digital. "+
      "Responda em português brasileiro.";

    if(mode==="site"){
      instruction =
        "Crie um site profissional completo e responsivo. "+
        "Use HTML, CSS e JavaScript incorporados no mesmo arquivo. "+
        "Design original, tipografia elegante, boa hierarquia visual, "+
        "acessibilidade e interações funcionais. "+
        "Não utilize dependências externas. "+
        "Retorne somente o HTML completo, sem markdown.";
    }

    if(mode==="game"){
      instruction =
        "Crie um jogo original completo em HTML5 Canvas e JavaScript. "+
        "Inclua controles por toque para celular, teclado, "+
        "pontuação, início, instruções e reiniciar. "+
        "Use um único HTML autocontido, sem dependências externas. "+
        "Retorne somente o HTML completo, sem markdown.";
    }

    const content =
      (typeof previous==="string" && previous.length>0 ?
      "Projeto anterior para modificar:\n"+
      previous.slice(0,100000)+"\n\n" : "")+
      "Pedido do usuário:\n"+prompt;

    let text = "";

    if(provider==="gemini"){
      if(!/^gemini-[a-zA-Z0-9._-]+$/.test(model)){
        throw new Error("Modelo Gemini inválido.");
      }

      const data = await requestJSON(
        "https://generativelanguage.googleapis.com/v1beta/models/"+
        model+":generateContent",
        {
          method:"POST",
          headers:{
            "Content-Type":"application/json",
            "x-goog-api-key":apiKey
          },
          body:JSON.stringify({
            system_instruction:{
              parts:[{text:instruction}]
            },
            contents:[{
              role:"user",
              parts:[{text:content}]
            }]
          })
        }
      );

      text = (data.candidates?.[0]?.content?.parts || [])
        .map(p=>p.text || "").join("");
    }else{
      const endpoints = {
        openai:"https://api.openai.com/v1/chat/completions",
        openrouter:"https://openrouter.ai/api/v1/chat/completions",
        groq:"https://api.groq.com/openai/v1/chat/completions"
      };

      if(!Object.hasOwn(endpoints,provider)){
        throw new Error("Provedor inválido.");
      }

      const data = await requestJSON(
        endpoints[provider],
        {
          method:"POST",
          headers:{
            "Content-Type":"application/json",
            "Authorization":"Bearer "+apiKey
          },
          body:JSON.stringify({
            model,
            messages:[
              {role:"system",content:instruction},
              {role:"user",content}
            ]
          })
        }
      );

      text = data.choices?.[0]?.message?.content || "";
    }

    if(typeof text!=="string" || !text.trim()){
      throw new Error(
        "O modelo não retornou conteúdo. Tente outro modelo."
      );
    }

    if(mode!=="chat"){
      text = text.trim()
        .replace(/^```(?:html)?\s*/i,"")
        .replace(/```\s*$/,"")
        .trim();

      if(!/<html[\s>]/i.test(text)){
        throw new Error(
          "O modelo não entregou um HTML completo. Tente novamente."
        );
      }
    }

    res.json({text});

  }catch(error){
    const message = String(error.message || "Falha na geração.");

    res.status(502).json({
      error:message.slice(0,350)
    });
  }
});

app.post("/api/task",async(req,res)=>{
  try{
    const {task,key} = req.body;

    if(typeof task!=="string" ||
       !/^[a-zA-Z0-9_-]{5,100}$/.test(task) ||
       typeof key!=="string"){
      return res.status(400).json({error:"Tarefa inválida."});
    }

    const data = await requestJSON(
      "https://api.replicate.com/v1/predictions/"+task,
      {
        headers:{
          "Authorization":"Bearer "+key.trim()
        }
      }
    );

    res.json({
      status:data.status,
      output:data.output,
      error:data.error
    });
  }catch{
    res.status(502).json({
      error:"Não foi possível consultar a geração."
    });
  }
});

app.get("/auth/google",(req,res)=>{
  res.redirect("/?login=off");
});

app.get("/auth/apple",(req,res)=>{
  res.redirect("/");
});

app.get("/",(req,res)=>{

res.setHeader("Cache-Control","no-store");
res.setHeader("X-Content-Type-Options","nosniff");
res.setHeader("Referrer-Policy","no-referrer");

res.send(String.raw`<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport"
content="width=device-width, initial-scale=1, viewport-fit=cover">

<meta name="theme-color" content="#070908">
<title>NCS — Creative Intelligence</title>

<style>
:root{
  --bg:#070908;
  --panel:#101311;
  --line:#ffffff16;
  --muted:#929b96;
  --green:#68ffab;
  --white:#f0f3f1;
}

*{
  box-sizing:border-box;
  -webkit-tap-highlight-color:transparent;
}

body{
  margin:0;
  background:var(--bg);
  color:var(--white);
  font-family:Arial,Helvetica,sans-serif;
  min-height:100dvh;
  background-image:
  radial-gradient(ellipse at 50% 18%,
  #12432930,transparent 48%);
}

button,input,textarea,select{
  font:inherit;
}

button{
  cursor:pointer;
  color:inherit;
  background:none;
  border:0;
  transition:.25s;
}

button:active{transform:scale(.96)}
button:disabled{opacity:.5}
button:focus-visible{outline:2px solid var(--green)}

header{
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:20px;
  max-width:1200px;
  margin:auto;
  gap:12px;
}

.brand{
  font-size:22px;
  font-weight:900;
  letter-spacing:5px;
  font-style:italic;
}

.brand small{
  color:var(--green);
  font-size:10px;
  letter-spacing:1px;
}

.row{
  display:flex;
  align-items:center;
  gap:10px;
}

.circle{
  width:42px;
  height:42px;
  border:1px solid var(--line);
  border-radius:50%;
  background:#ffffff06;
  font-size:19px;
}

.credit{
  padding:10px 15px;
  border:1px solid #68ffab33;
  color:var(--green);
  border-radius:50px;
  background:#68ffab08;
  font-size:12px;
  font-weight:600;
}

main{
  max-width:850px;
  margin:auto;
  padding:0 18px 125px;
}

.hero{
  text-align:center;
  padding:26px 0 20px;
}

.orbit{
  position:relative;
  width:104px;
  height:104px;
  margin:0 auto 24px;
  display:grid;
  place-items:center;
}

.orbit:before{
  content:"";
  position:absolute;
  inset:5px;
  background:#33ff8620;
  filter:blur(28px);
  border-radius:50%;
}

.orbit i{
  position:absolute;
  width:95px;
  height:53px;
  border:2px solid #aab8af;
  border-radius:100%;
  animation:orbit 10s linear infinite;
  box-shadow:0 0 10px #77ffad22;
}

.orbit i:nth-child(2){
  animation-delay:-3.33s;
  border-color:var(--green);
}

.orbit i:nth-child(3){
  animation-delay:-6.66s;
  border-color:#ffffff88;
}

.orbit b{
  font-size:15px;
  font-style:italic;
  letter-spacing:2px;
  z-index:2;
}

@keyframes orbit{
  from{transform:rotate(0deg)}
  to{transform:rotate(360deg)}
}

.eyebrow{
  color:#82988b;
  letter-spacing:3px;
  font-size:9px;
  text-transform:uppercase;
}

h1{
  font-family:Georgia,serif;
  font-weight:400;
  font-size:clamp(40px,7vw,72px);
  line-height:1.06;
  letter-spacing:-1.8px;
  margin:16px 0;
}

h1 em{
  color:#a0b7a9;
  font-weight:400;
}

.sub{
  font-size:13px;
  color:var(--muted);
  line-height:1.7;
}

.modes{
  display:flex;
  gap:7px;
  overflow:auto;
  scrollbar-width:none;
  margin:13px 0 16px;
}

.modes button{
  border:1px solid var(--line);
  padding:12px 17px;
  border-radius:30px;
  white-space:nowrap;
  color:#a6afa9;
  font-size:13px;
}

.modes .active{
  background:#eaf3ed;
  color:#101512;
}

.composer{
  background:linear-gradient(145deg,#171c19,#0d100e);
  padding:17px;
  border:1px solid #ffffff21;
  border-radius:26px;
  box-shadow:0 25px 80px #0005;
}

.composer:focus-within{
  border-color:#68ffab66;
}

textarea{
  resize:vertical;
  outline:none;
  background:none;
  border:0;
  color:white;
  width:100%;
  font-size:16px;
  line-height:1.6;
}

#prompt{
  min-height:105px;
  padding:4px;
}

textarea::placeholder,input::placeholder{
  color:#77817b;
}

.tools{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  margin-top:12px;
}

.pill{
  display:flex;
  align-items:center;
  gap:7px;
  padding:11px 13px;
  border:1px solid var(--line);
  border-radius:30px;
  font-size:12px;
  max-width:70%;
  background:#ffffff05;
}

#modelName{
  overflow:hidden;
  white-space:nowrap;
  text-overflow:ellipsis;
}

.dot{
  width:7px;
  height:7px;
  border-radius:50%;
  background:#e7aa47;
  flex-shrink:0;
}

.send{
  width:46px;
  height:46px;
  border-radius:50%;
  color:#062214;
  background:var(--green);
  font-size:25px;
  font-weight:bold;
  box-shadow:0 0 24px #68ffab22;
}

.hint{
  text-align:center;
  color:var(--muted);
  font-size:11px;
  margin:13px 0;
  line-height:1.6;
}

.sectionTitle{
  display:flex;
  justify-content:space-between;
  align-items:center;
  margin:32px 0 16px;
}

h2{
  font-size:17px;
  font-weight:500;
  margin:0;
}

.grid{
  display:grid;
  grid-template-columns:repeat(2,minmax(0,1fr));
  gap:12px;
}

.studio{
  min-height:155px;
  padding:18px;
  border-radius:22px;
  text-align:left;
  border:1px solid var(--line);
  overflow:hidden;
  position:relative;
  background:linear-gradient(140deg,#151b17,#0c0f0d);
}

.studio:before{
  content:"";
  position:absolute;
  width:105px;
  height:105px;
  border-radius:50%;
  right:-25px;
  top:-25px;
  opacity:.6;
  border:1px solid #73ffad44;
  box-shadow:
  0 0 0 12px #73ffad08,
  0 0 0 24px #73ffad06;
}

.studio:nth-child(2):before{
  border-radius:25px;
  transform:rotate(35deg);
  border-color:#afaaff66;
}

.studio:nth-child(3):before{
  background:radial-gradient(circle at 30% 20%,
  #ffffff77,transparent 35%,#ffffff20);
  border-color:#ffffff77;
}

.studio:nth-child(4):before{
  border-radius:45% 60% 30% 60%;
  border-color:#f1c99577;
  transform:rotate(25deg);
}

.studio small{
  color:#94a399;
  font-size:10px;
  letter-spacing:2px;
}

.studio strong{
  position:relative;
  display:block;
  font-size:19px;
  margin-top:36px;
  font-family:Georgia,serif;
  font-weight:400;
}

.studio span{
  display:block;
  color:var(--muted);
  font-size:11px;
  margin-top:8px;
}

nav{
  position:fixed;
  left:50%;
  transform:translateX(-50%);
  bottom:14px;
  width:min(94%,520px);
  display:flex;
  justify-content:space-around;
  align-items:center;
  border:1px solid #ffffff19;
  border-radius:28px;
  background:#111613ef;
  backdrop-filter:blur(22px);
  padding:10px 5px;
  z-index:10;
  box-shadow:0 8px 45px #0008;
}

nav button{
  display:grid;
  gap:4px;
  justify-items:center;
  font-size:10px;
  color:#a7b0aa;
}

nav b{
  font-size:21px;
  font-weight:400;
}

nav .new{
  background:var(--green);
  color:#0a2315;
  width:45px;
  height:45px;
  border-radius:50%;
  display:grid;
  place-items:center;
  font-size:25px;
}

dialog{
  color:white;
  background:#101311;
  border:1px solid #ffffff22;
  width:min(100%,680px);
  margin:auto auto 0;
  max-height:88dvh;
  border-radius:30px 30px 0 0;
  padding:22px;
  overflow:auto;
}

dialog::backdrop{
  background:#000b;
  backdrop-filter:blur(5px);
}

.dialogHead{
  display:flex;
  justify-content:space-between;
  align-items:center;
  margin-bottom:20px;
}

input,select{
  background:#080b09;
  color:white;
  width:100%;
  padding:15px;
  border:1px solid var(--line);
  border-radius:16px;
  outline:none;
  font-size:16px;
  margin:8px 0 14px;
}

label{
  display:block;
  font-size:12px;
  color:#b6bfb9;
}

.action{
  background:var(--green);
  color:#092015;
  font-weight:bold;
  padding:14px 18px;
  border-radius:16px;
}

.outline{
  border:1px solid var(--line);
  padding:12px;
  border-radius:15px;
  font-size:12px;
}

.modelGrid{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:10px;
  margin:12px 0;
}

.modelCard{
  padding:14px 5px;
  border:1px solid var(--line);
  border-radius:18px;
  min-height:125px;
  font-size:11px;
  overflow-wrap:anywhere;
  background:#ffffff03;
}

.modelCard:hover{
  border-color:var(--green);
}

.modelIcon{
  display:grid;
  place-items:center;
  width:46px;
  height:46px;
  margin:0 auto 10px;
  background:#e9eeeb;
  color:#101512;
  border-radius:15px;
  font-weight:900;
  font-size:16px;
}

.modelCard small{
  display:block;
  color:var(--muted);
  margin-top:7px;
}

.plan,.project{
  border:1px solid var(--line);
  background:#ffffff04;
  border-radius:18px;
  padding:16px;
  margin:10px 0;
}

.plan strong{
  color:var(--green);
  font-size:22px;
}

.project{
  display:block;
  width:100%;
  text-align:left;
  overflow-wrap:anywhere;
}

#result{
  display:none;
  margin-top:22px;
  border:1px solid var(--line);
  border-radius:22px;
  overflow:hidden;
  background:#0e110f;
}

#resultTools{
  padding:12px;
  display:flex;
  flex-wrap:wrap;
  gap:7px;
}

iframe{
  border:0;
  width:100%;
  height:65dvh;
  background:white;
}

#editor{
  background:#080b09;
  color:#9fffc3;
  font:13px monospace;
  min-height:450px;
  padding:16px;
}

#answer{
  white-space:pre-wrap;
  padding:20px;
  line-height:1.7;
  overflow-wrap:anywhere;
}

#media img,#media video{
  display:block;
  width:100%;
  max-height:75dvh;
  object-fit:contain;
}

#status{
  font-size:12px;
  color:var(--green);
  line-height:1.6;
  overflow-wrap:anywhere;
  padding:4px;
  text-align:center;
}

a{
  color:var(--green);
  text-decoration:none;
}

[hidden]{display:none!important}

@media(min-width:740px){
  .grid{grid-template-columns:repeat(4,minmax(0,1fr))}
  .hero{padding-top:55px}
  .modes{justify-content:center}
  dialog{margin:auto;border-radius:28px}
}

@media(prefers-reduced-motion:reduce){
  *{animation:none!important;transition:none!important}
}
</style>
</head>

<body>

<header>
  <div class="row">
    <button class="circle" onclick="openPanel('settings')"
    aria-label="Configurações">☰</button>
    <div class="brand">NCS<small> / AI</small></div>
  </div>

  <div class="row">
    <button class="credit" onclick="openPanel('plans')">
      ◇ 875M · Demo
    </button>
  </div>
</header>

<main>

<section class="hero">

  <div class="orbit">
    <i></i><i></i><i></i>
    <b>NCS</b>
  </div>

  <div class="eyebrow">Neural Command System</div>

  <h1>O que vamos<br><em>criar hoje?</em></h1>

  <div class="sub">
    Um estúdio inteiro. Uma ideia de cada vez.
  </div>

</section>

<div class="modes" id="modes">
  <button data-mode="chat" onclick="setMode('chat')">
    Chat
  </button>
  <button data-mode="site" onclick="setMode('site')">
    Sites
  </button>
  <button data-mode="game" onclick="setMode('game')">
    Jogos
  </button>
  <button data-mode="image" onclick="setMode('image')">
    Imagens
  </button>
  <button data-mode="video" onclick="setMode('video')">
    Vídeos
  </button>
</div>

<section class="composer">
  <textarea id="prompt"
  placeholder="Descreva sua próxima criação..."></textarea>

  <div class="tools">

    <button class="pill" onclick="openModels()">
      <span class="dot" id="dot"></span>
      <span id="modelName">Gemini Flash</span>
      <span>⌄</span>
    </button>

    <button class="circle"
    aria-label="Configurar API"
    onclick="openPanel('settings')">⚙</button>

    <button class="send" id="send"
    aria-label="Criar" onclick="generate()">↑</button>

  </div>
</section>

<p class="hint" id="hint">
  Conecte sua API para começar.
</p>

<div id="status"></div>

<section id="result">

  <div id="resultTools">
    <button class="outline" id="previewButton"
    onclick="showPreview()">Preview</button>

    <button class="outline" id="codeButton"
    onclick="showCode()">Código</button>

    <button class="outline" id="updateButton"
    onclick="updateCode()">Atualizar</button>

    <button class="outline" id="downloadButton"
    onclick="download()">Baixar</button>

    <button class="outline" id="modifyButton"
    onclick="modify()">Modificar com IA</button>
  </div>

  <iframe id="preview" title="Prévia do projeto"
    sandbox="allow-scripts"></iframe>

  <textarea hidden id="editor"
  spellcheck="false"></textarea>

  <div hidden id="answer"></div>
  <div id="media"></div>

</section>

<div class="sectionTitle">
  <h2>Estúdios criativos</h2>
  <button class="outline" onclick="openModels()">
    Explorar IAs ↗
  </button>
</div>

<section class="grid">

  <button class="studio" onclick="chooseStudio('site')">
    <small>01 / WEB</small>
    <strong>Web Studio</strong>
    <span>Sites e aplicações ↗</span>
  </button>

  <button class="studio" onclick="chooseStudio('game')">
    <small>02 / PLAY</small>
    <strong>Game Studio</strong>
    <span>Jogos interativos ↗</span>
  </button>

  <button class="studio" onclick="chooseStudio('image')">
    <small>03 / VISION</small>
    <strong>Vision Studio</strong>
    <span>Imagens por IA ↗</span>
  </button>

  <button class="studio" onclick="chooseStudio('video')">
    <small>04 / MOTION</small>
    <strong>Motion Studio</strong>
    <span>Vídeos por IA ↗</span>
  </button>

</section>

<div class="sectionTitle">
  <h2>Projetos recentes</h2>
  <button class="outline" onclick="showHistory()">
    Ver todos
  </button>
</div>

<div id="recent"></div>

<p class="hint">
  NCS / Premium Creative Intelligence<br>
  Versão 2.0 · Modo visitante
</p>

</main>

<nav>
  <button onclick="home()">
    <b>⌂</b>Início
  </button>

  <button onclick="openModels()">
    <b>⊞</b>Modelos
  </button>

  <button class="new" onclick="newProject()">+</button>

  <button onclick="showHistory()">
    <b>▤</b>Projetos
  </button>

  <button onclick="openPanel('settings')">
    <b>⚙</b>Ajustes
  </button>
</nav>

<dialog id="models">
  <div class="dialogHead">
    <h2>Escolher inteligência</h2>
    <button class="circle" onclick="closePanel('models')">×</button>
  </div>

  <div class="sub" id="modelCount"></div>

  <input id="search" placeholder="Buscar modelos..."
    oninput="renderModels()">

  <select id="filter" onchange="renderModels()">
    <option value="all">Todos os provedores</option>
    <option value="free">Preço zero no catálogo</option>
    <option value="gemini">Google Gemini</option>
    <option value="openai">OpenAI</option>
    <option value="openrouter">OpenRouter</option>
    <option value="groq">Groq</option>
    <option value="replicate">Replicate</option>
  </select>

  <div id="modelList" class="modelGrid"></div>
</dialog>

<dialog id="settings">
  <div class="dialogHead">
    <h2>NCS · Configurações</h2>
    <button class="circle" onclick="closePanel('settings')">×</button>
  </div>

  <p class="sub">
    Você está no modo visitante. Não precisa configurar
    o login do Google para utilizar sua própria API.
  </p>

  <label>Google Gemini</label>
  <input id="keyGemini" type="password"
    autocomplete="off" placeholder="Chave do Gemini">

  <label>OpenRouter</label>
  <input id="keyRouter" type="password"
    autocomplete="off" placeholder="Chave do OpenRouter">

  <label>OpenAI</label>
  <input id="keyOpenai" type="password"
    autocomplete="off" placeholder="Chave da OpenAI">

  <label>Groq</label>
  <input id="keyGroq" type="password"
    autocomplete="off" placeholder="Chave da Groq">

  <label>Replicate · Imagens e vídeos</label>
  <input id="keyReplicate" type="password"
    autocomplete="off" placeholder="Chave do Replicate">

  <div class="row">
    <button class="action" onclick="saveKeys()">
      Conectar APIs
    </button>

    <button class="outline" onclick="clearKeys()">
      Limpar
    </button>
  </div>

  <p class="sub">
    As chaves ficam na memória desta página e são enviadas
    ao seu servidor para consultar o provedor escolhido.
    Ao atualizar a página, você precisará inseri-las novamente.
  </p>

  <p class="sub">
    Obter chaves:
    <a href="https://aistudio.google.com/apikey"
    target="_blank" rel="noopener">Gemini</a> ·
    <a href="https://openrouter.ai/keys"
    target="_blank" rel="noopener">OpenRouter</a> ·
    <a href="https://replicate.com/account/api-tokens"
    target="_blank" rel="noopener">Replicate</a>
  </p>
</dialog>

<dialog id="plans">
  <div class="dialogHead">
    <h2>Escolha seu plano</h2>
    <button class="circle" onclick="closePanel('plans')">×</button>
  </div>

  <div class="plan">
    <p>NCS Free</p>
    <strong>875 milhões</strong>
    <p class="sub">Plano inicial</p>
  </div>

  <div class="plan">
    <p>NCS Plus</p>
    <strong>975 milhões</strong>
  </div>

  <div class="plan">
    <p>NCS Pro</p>
    <strong>1,5 bilhão</strong>
  </div>

  <div class="plan">
    <p>NCS Ultra</p>
    <strong>2,2 bilhões</strong>
  </div>

  <div class="plan">
    <p>NCS Infinity</p>
    <strong>5 bilhões</strong>
  </div>

  <p class="sub">
    Catálogo demonstrativo. Créditos internos não são
    saldo de APIs. Assinaturas e pagamentos ainda não
    estão habilitados.
  </p>

  <button class="action"
  onclick="closePanel('plans');openPanel('settings')">
    Usar API própria
  </button>
</dialog>

<dialog id="history">
  <div class="dialogHead">
    <h2>Meus projetos</h2>
    <button class="circle" onclick="closePanel('history')">×</button>
  </div>

  <div id="historyList"></div>

  <button class="outline" onclick="clearHistory()">
    Apagar histórico local
  </button>
</dialog>

<script>
const el = id=>document.getElementById(id);

let mode = "site";
let current = null;
let editing = false;
let selected;
let busy = false;
let keys = {};

let projects = [];

try{
  projects = JSON.parse(
    localStorage.getItem("ncs_projects_v2") || "[]"
  );

  if(!Array.isArray(projects)) projects=[];
}catch{}

const baseModels = [
  {
    name:"Gemini 2.5 Flash",
    id:"gemini-2.5-flash",
    provider:"gemini"
  },
  {
    name:"Gemini 2.5 Pro",
    id:"gemini-2.5-pro",
    provider:"gemini"
  },
  {
    name:"GPT-4o Mini",
    id:"gpt-4o-mini",
    provider:"openai"
  },
  {
    name:"GPT-4o",
    id:"gpt-4o",
    provider:"openai"
  },
  {
    name:"Llama 3.3 70B",
    id:"llama-3.3-70b-versatile",
    provider:"groq"
  }
];

const imageModels = [
  {
    name:"FLUX Schnell",
    id:"flux",
    provider:"replicate"
  },
  {
    name:"FLUX Dev",
    id:"fluxdev",
    provider:"replicate"
  }
];

const videoModels = [
  {
    name:"Veo 3 Fast",
    id:"veo",
    provider:"replicate"
  }
];

let allModels = [...baseModels];

const keyFields = {
  gemini:"keyGemini",
  openrouter:"keyRouter",
  openai:"keyOpenai",
  groq:"keyGroq",
  replicate:"keyReplicate"
};

function openPanel(id){
  if(!el(id).open) el(id).showModal();
}

function closePanel(id){
  el(id).close();
}

function status(message){
  el("status").textContent = message;
}

function saveKeys(){
  for(const provider in keyFields){
    keys[provider] = el(keyFields[provider]).value.trim();
  }

  closePanel("settings");
  updateModel();

  status("Configuração salva nesta sessão. Teste uma geração.");
}

function clearKeys(){
  keys={};

  for(const id of Object.values(keyFields)){
    el(id).value="";
  }

  updateModel();
  status("Chaves removidas desta sessão.");
}

function updateModel(){
  el("modelName").textContent = selected.name;

  const hasKey = Boolean(keys[selected.provider]);

  el("dot").style.background = hasKey ?
    "#68ffab":"#e7aa47";

  el("hint").textContent = hasKey ?
    "Chave informada · "+selected.provider+
    " · Tarifas do provedor podem ser aplicadas." :
    "Conecte a API de "+selected.provider+
    " nos ajustes para gerar.";
}

function setMode(next){
  if(busy) return;

  mode = next;
  editing = false;

  document.querySelectorAll("[data-mode]").forEach(b=>{
    b.classList.toggle("active",b.dataset.mode===mode);
  });

  const examples = {
    chat:"Pergunte qualquer coisa ao NCS Core...",
    site:"Crie um site exclusivo para minha marca...",
    game:"Crie um jogo de aventura para celular...",
    image:"Descreva a imagem que deseja criar...",
    video:"Descreva sua cena, câmera e iluminação..."
  };

  el("prompt").placeholder = examples[mode];

  if(mode==="image"){
    selected=imageModels[0];
  }else if(mode==="video"){
    selected=videoModels[0];
  }else if(!selected || selected.provider==="replicate"){
    selected=baseModels[0];
  }

  updateModel();
}

function chooseStudio(next){
  setMode(next);
  el("prompt").scrollIntoView({
    behavior:"smooth",block:"center"
  });
  el("prompt").focus();
}

function availableModels(){
  if(mode==="image") return imageModels;
  if(mode==="video") return videoModels;
  return allModels;
}

async function loadModels(){
  try{
    const response=await fetch("/api/models");
    const data=await response.json();

    if(Array.isArray(data.models)){
      allModels=[...baseModels,...data.models];
    }
  }catch{}

  renderModels();
}

function openModels(){
  if(busy) return;
  el("search").value="";
  el("filter").value="all";
  renderModels();
  openPanel("models");
}

function renderModels(){
  const search=el("search").value.toLowerCase();
  const filter=el("filter").value;

  const list=availableModels().filter(m=>{
    const name=(m.name+" "+m.id+" "+m.provider).toLowerCase();

    const match=filter==="all" ||
      (filter==="free" && m.free) ||
      filter===m.provider;

    return name.includes(search) && match;
  });

  el("modelCount").textContent =
    list.length+" modelos no catálogo · "+
    "Disponibilidade sujeita ao provedor";

  const container=el("modelList");
  container.replaceChildren();

  list.forEach(m=>{
    const card=document.createElement("button");
    card.className="modelCard";

    const icon=document.createElement("div");
    icon.className="modelIcon";
    icon.textContent=m.name.slice(0,2).toUpperCase();

    const title=document.createElement("div");
    title.textContent=m.name;

    const provider=document.createElement("small");
    provider.textContent=m.free ?
      "Preço zero · "+m.provider : m.provider;

    card.append(icon,title,provider);

    card.onclick=()=>{
      selected=m;
      updateModel();
      closePanel("models");
    };

    container.appendChild(card);
  });
}

async function post(url,body){
  const response=await fetch(url,{
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify(body)
  });

  const result=await response.json();

  if(!response.ok){
    throw new Error(result.error || "Erro de conexão.");
  }

  return result;
}

async function waitMedia(task,key){
  for(let i=0;i<120;i++){
    await new Promise(resolve=>setTimeout(resolve,5000));

    const data=await post("/api/task",{task,key});

    if(data.status==="succeeded") return data.output;

    if(data.status==="failed" ||
       data.status==="canceled"){
      throw new Error(
        data.error || "A geração não foi concluída."
      );
    }

    status("Gerando mídia · "+data.status+
      " · "+((i+1)*5)+" segundos");
  }

  throw new Error(
    "A geração ainda não terminou. Consulte sua conta Replicate antes de repetir."
  );
}

async function generate(){
  if(busy) return;

  const prompt=el("prompt").value.trim();

  if(!prompt){
    status("Escreva o que deseja criar.");
    el("prompt").focus();
    return;
  }

  const key=keys[selected.provider];

  if(!key){
    status("Falta conectar a API de "+selected.provider+".");
    openPanel("settings");
    return;
  }

  if((mode==="image" || mode==="video") &&
    !confirm("Esta geração pode consumir saldo da sua conta Replicate. Continuar?")){
    return;
  }

  busy=true;
  el("send").disabled=true;
  el("send").textContent="…";

  const requestMode=mode;
  const requestModel=selected;

  status("Conectando ao modelo "+requestModel.name+"...");

  try{
    const data=await post("/api/create",{
      mode:requestMode,
      model:requestModel.id,
      provider:requestModel.provider,
      key,
      prompt,
      previous:editing && current ?
        el("editor").value:""
    });

    let output=data.text;

    if(requestMode==="image" || requestMode==="video"){
      output=data.output;

      if(data.status!=="succeeded"){
        output=await waitMedia(data.task,key);
      }

      if(Array.isArray(output)) output=output[0];

      if(typeof output!=="string" ||
         !output.startsWith("https://")){
        throw new Error("O provedor não retornou uma mídia válida.");
      }
    }

    const project={
      mode:requestMode,
      prompt,
      output,
      model:requestModel.name,
      date:new Date().toLocaleString("pt-BR")
    };

    editing=false;
    displayProject(project);

    status("Geração concluída.");
    saveProject(project);

  }catch(error){
    status("Não foi possível concluir: "+error.message);
  }finally{
    busy=false;
    el("send").disabled=false;
    el("send").textContent="↑";
  }
}

function safePreview(html){
  const restriction =
    '<meta http-equiv="Content-Security-Policy" '+
    'content="default-src \'none\'; '+
    'script-src \'unsafe-inline\'; '+
    'style-src \'unsafe-inline\'; '+
    'img-src data: blob:; '+
    'media-src data: blob:; '+
    'connect-src \'none\'; form-action \'none\'; '+
    'base-uri \'none\';">';

  el("preview").srcdoc=restriction+html;
}

function displayProject(project){
  current=project;

  el("result").style.display="block";
  el("media").replaceChildren();
  el("answer").hidden=true;
  el("editor").hidden=true;
  el("preview").hidden=true;
  el("preview").srcdoc="";

  const code=["site","game"].includes(project.mode);

  for(const id of [
    "previewButton","codeButton",
    "updateButton","modifyButton"
  ]){
    el(id).hidden=!code;
  }

  if(code){
    el("editor").value=project.output;
    safePreview(project.output);
    showPreview();
  }else if(project.mode==="chat"){
    el("answer").hidden=false;
    el("answer").textContent=project.output;
  }else{
    const media=document.createElement(
      project.mode==="image"?"img":"video"
    );

    const url=new URL(project.output);

    if(url.protocol!=="https:") return;

    media.src=url.href;

    if(project.mode==="video"){
      media.controls=true;
      media.playsInline=true;
    }

    el("media").appendChild(media);
  }

  el("result").scrollIntoView({
    behavior:"smooth",block:"start"
  });
}

function showPreview(){
  el("editor").hidden=true;
  el("preview").hidden=false;
}

function showCode(){
  el("preview").hidden=true;
  el("editor").hidden=false;
}

function updateCode(){
  if(!current) return;

  current.output=el("editor").value;
  safePreview(current.output);
  showPreview();

  saveProject({...current});
  status("Nova versão salva no histórico local.");
}

function modify(){
  if(!current || busy) return;

  setMode(current.mode);
  editing=true;
  el("prompt").value="";
  el("prompt").placeholder="O que você quer alterar neste projeto?";
  el("prompt").focus();

  status("Modo de edição: descreva as alterações desejadas.");
}

function download(){
  if(!current) return;

  if(["image","video"].includes(current.mode)){
    window.open(current.output,"_blank","noopener,noreferrer");
    return;
  }

  const isChat=current.mode==="chat";

  const blob=new Blob([
    isChat?current.output:el("editor").value
  ],{
    type:isChat?"text/plain":"text/html"
  });

  const link=document.createElement("a");
  link.href=URL.createObjectURL(blob);
  link.download=isChat?"NCS.txt":"NCS-projeto.html";
  link.click();

  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}

function saveProject(project){
  projects.unshift(project);
  projects=projects.slice(0,20);

  try{
    localStorage.setItem(
      "ncs_projects_v2",JSON.stringify(projects)
    );
  }catch{
    status("Projeto criado. Armazenamento cheio: faça o download.");
  }

  renderHistory();
}

function renderHistory(){
  for(const id of ["recent","historyList"]){
    const container=el(id);
    container.replaceChildren();

    const list=id==="recent"?projects.slice(0,3):projects;

    if(!list.length){
      const empty=document.createElement("p");
      empty.className="sub";
      empty.textContent="Seus próximos projetos aparecerão aqui.";
      container.appendChild(empty);
    }

    list.forEach(project=>{
      const button=document.createElement("button");
      button.className="project";
      button.textContent=project.prompt.slice(0,85);

      const detail=document.createElement("p");
      detail.className="sub";
      detail.textContent=project.model+" · "+project.date;

      button.appendChild(detail);

      button.onclick=()=>{
        if(busy) return;
        closePanel("history");
        setMode(project.mode);
        displayProject(project);
      };

      container.appendChild(button);
    });
  }
}

function showHistory(){
  renderHistory();
  openPanel("history");
}

function clearHistory(){
  if(!confirm("Apagar seus projetos deste navegador?")) return;

  projects=[];
  localStorage.removeItem("ncs_projects_v2");
  renderHistory();
}

function home(){
  window.scrollTo({top:0,behavior:"smooth"});
}

function newProject(){
  if(busy) return;
  current=null;
  editing=false;

  el("prompt").value="";
  el("editor").value="";
  el("preview").srcdoc="";
  el("result").style.display="none";

  status("");
  home();
}

setMode("site");
renderHistory();
loadModels();

</script>

</body>
</html>`);
});

app.listen(PORT,"0.0.0.0",()=>{
  console.log("NCS Studio 2.0 iniciado na porta "+PORT);
});
