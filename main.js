// MyDelivery Desktop — processo principal (Electron)
// Abre o painel web (mydeliveryfood.com.br) numa janela de app e expõe uma
// ponte de impressão nativa. NÃO altera nada do sistema web: só carrega a URL.

const { app, BrowserWindow, ipcMain, shell, Menu, dialog } = require('electron');
const path = require('path');
const printModule = require('./print');
const https = require('https');
const { attachWindowRecovery, revealWindow } = require('./window-recovery');
const { createPrintingService, selectPrinter } = require('./driver-print');

// URL do painel do dono. Trocar aqui se um dia mudar o domínio.
const APP_URL = 'https://mydeliveryfood.com.br/login.html';

// Garante instância única — abrir o atalho de novo foca a janela existente
// em vez de abrir duas (evita dois apps imprimindo o mesmo pedido).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

let win = null;
let printingWindow = null;
const printing = createPrintingService({ app, BrowserWindow, rawPrint: printModule.imprimirRaw, getContents: () => {
  const active = [win, printingWindow].find(window => window && !window.isDestroyed());
  return active?.webContents;
} });

function abrirConfiguracaoImpressora() {
  if (printingWindow && !printingWindow.isDestroyed()) { printingWindow.show(); printingWindow.focus(); return; }
  printingWindow = new BrowserWindow({ width: 660, height: 820, minWidth: 500, minHeight: 580, resizable: true, parent: win, title: 'Configurar impressora — MyDelivery', backgroundColor: '#f7f7f5', webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  printingWindow.setMenu(null);
  printingWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  printingWindow.webContents.on('will-navigate', event => event.preventDefault());
  printingWindow.on('closed', () => { printingWindow = null; });
  printingWindow.loadFile(path.join(__dirname, 'print-settings.html')).catch(() => {});
}

function criarJanela() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0a0a0b',
    title: 'MyDelivery',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Pedidos continuam chegando e tocando com a janela minimizada.
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      zoomFactor: 0.75   // zoom inicial do frame = 75% (reforçado no preload)
    }
  });

  const currentWindow = win;
  currentWindow.on('closed', () => {
    if (win === currentWindow) win = null;
  });
  attachWindowRecovery(currentWindow, { appUrl: APP_URL, shell, dialog });
  // loadURL rejects on connection failures; did-fail-load shows recovery.
  currentWindow.loadURL(APP_URL).catch(() => {});

  // Zoom padrão menor (~75%, igual "75%" no navegador) — sem isso os blocos
  // ficam gigantes na janela do app. Reaplica a cada página carregada.
  win.webContents.on('did-finish-load', () => {
    try { win.webContents.setZoomFactor(0.75); } catch (_) {}
  });

  // Popups de impressão (window.open sem URL / blob / data) precisam abrir
  // DENTRO do app pra o window.print funcionar. Só links externos http(s)
  // (WhatsApp, etc.) é que vão pro navegador padrão.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url || url === 'about:blank' || url.startsWith('about:blank') ||
        url.startsWith('data:') || url.startsWith('blob:') ||
        url.startsWith('https://mydeliveryfood.com.br')) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Menu enxuto (recarregar / sair / devtools). Sem menu bagunçado de Electron.
  const menu = Menu.buildFromTemplate([
    {
      label: 'MyDelivery',
      submenu: [
        { label: 'Recarregar', accelerator: 'CmdOrCtrl+R', click: () => win.reload() },
        { label: 'Configurar impressora', click: abrirConfiguracaoImpressora },
        { label: 'Tela cheia', accelerator: 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
        { type: 'separator' },
        { label: 'Aumentar zoom', accelerator: 'CmdOrCtrl+Plus', click: () => win.webContents.setZoomFactor(Math.min(2, win.webContents.getZoomFactor() + 0.1)) },
        { label: 'Diminuir zoom', accelerator: 'CmdOrCtrl+-', click: () => win.webContents.setZoomFactor(Math.max(0.4, win.webContents.getZoomFactor() - 0.1)) },
        { label: 'Zoom padrão (75%)', accelerator: 'CmdOrCtrl+0', click: () => win.webContents.setZoomFactor(0.75) },
        { type: 'separator' },
        { label: 'Verificar atualizações', click: () => checarAtualizacoes(true) },
        { type: 'separator' },
        { label: 'Ferramentas (debug)', accelerator: 'CmdOrCtrl+Shift+I', click: () => win.webContents.toggleDevTools() },
        { type: 'separator' },
        { role: 'quit', label: 'Sair' }
      ]
    },
    { label: 'Editar', submenu: [ { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' } ] }
  ]);
  Menu.setApplicationMenu(menu);
}

// ── Auto-atualização ────────────────────────────────────────────────────
// A maior parte das novidades já entra sozinha (o app abre o site — recarregou,
// apareceu). Isto aqui cuida só das mudanças do MOTOR do app (impressão, zoom).
//   • Windows: electron-updater baixa e instala sozinho (sem custo, sem assinar).
//   • macOS: update silencioso exige assinatura Apple (paga). Sem ela, a gente
//     só AVISA "tem versão nova" e abre o download — 1 clique.
function semverMaior(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

function avisarAtualizacaoMac(manual) {
  const req = https.request({
    host: 'api.github.com',
    path: '/repos/gabrielsozza/mydelivery-desktop/releases/latest',
    headers: { 'User-Agent': 'MyDelivery-Desktop', 'Accept': 'application/vnd.github+json' }
  }, (res) => {
    let data = '';
    res.on('data', (c) => data += c);
    res.on('end', () => {
      try {
        const j = JSON.parse(data);
        const nova = String(j.tag_name || '').replace(/^v/, '');
        if (nova && semverMaior(nova, app.getVersion())) {
          dialog.showMessageBox(win, {
            type: 'info',
            title: 'Nova versão disponível',
            message: 'Tem uma versão nova do MyDelivery (' + nova + ').',
            detail: 'Baixe pra pegar as novidades — leva menos de 1 minuto.',
            buttons: ['Baixar agora', 'Depois'], defaultId: 0, cancelId: 1
          }).then((r) => {
            if (r.response === 0) {
              // Manda pro site (seção #app), onde o cliente baixa a versão nova —
              // sem levar pro GitHub (que confundia). O site cuida de mostrar o
              // download certo pro Mac.
              shell.openExternal('https://mydeliveryfood.com.br/#app');
            }
          });
        } else if (manual) {
          dialog.showMessageBox(win, { type: 'info', title: 'Tudo em dia', message: 'Você já está na versão mais recente.', buttons: ['Ok'] });
        }
      } catch (_) {}
    });
  });
  req.on('error', () => {});
  req.end();
}

function checarAtualizacoes(manual) {
  if (process.platform === 'darwin') { avisarAtualizacaoMac(manual); return; }
  // Windows (e Linux): electron-updater — baixa e instala sozinho.
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.removeAllListeners();
    autoUpdater.on('update-downloaded', () => {
      dialog.showMessageBox(win, {
        type: 'info', title: 'Atualização pronta',
        message: 'Uma nova versão do MyDelivery foi baixada.',
        detail: 'O app vai reiniciar rapidinho pra aplicar.',
        buttons: ['Reiniciar agora', 'Depois'], defaultId: 0, cancelId: 1
      }).then((r) => { if (r.response === 0) autoUpdater.quitAndInstall(); });
    });
    if (manual) {
      autoUpdater.on('update-not-available', () => {
        dialog.showMessageBox(win, { type: 'info', title: 'Tudo em dia', message: 'Você já está na versão mais recente.', buttons: ['Ok'] });
      });
    }
    autoUpdater.on('error', () => {});
    autoUpdater.checkForUpdates().catch(() => {});
  } catch (_) {}
}

// ── Ponte de impressão ──────────────────────────────────────────────────
// Accept the existing web receipt format, but use the installed Windows
// driver by default. Virtual printers must never receive thermal commands.
function trustedPrintSender(event) {
  try {
    return event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === 'https://mydeliveryfood.com.br';
  } catch (_) { return false; }
}
ipcMain.handle('md:imprimir', async (event, payload) => {
  try {
    if (!trustedPrintSender(event)) throw new Error('Origem de impressão não autorizada.');
    const bytes = Array.isArray(payload && payload.bytes) ? payload.bytes : [];
    const printerName = (payload && payload.printerName) || null;
    if (!bytes.length || bytes.length > 2 * 1024 * 1024 || bytes.some(b => !Number.isInteger(b) || b < 0 || b > 255)) throw new Error('Cupom inválido.');
    if (printerName !== null && typeof printerName !== 'string') throw new Error('Impressora inválida.');
    const restaurantSlug = payload && payload.restaurantSlug;
    if (restaurantSlug != null && (typeof restaurantSlug !== 'string' || restaurantSlug.length > 200)) throw new Error('Loja inválida.');
    const target = payload && payload.target || 'all';
    if (!['all', 'kitchen', 'cashier'].includes(target)) throw new Error('Destino de impressão inválido.');
    const forceKitchenCompact = payload && payload.forceKitchenCompact === true;
    return await printing.print(bytes, printerName, { printerSource: event.sender, restaurantSlug, target, forceKitchenCompact, orderChannel:payload.orderChannel, itemSpans:payload.itemSpans,orderId:payload.orderId,report:payload.report===true });
  } catch (e) {
    return { ok: false, motivo: e && e.message ? e.message : String(e) };
  }
});

// Lista as impressoras disponíveis (pra o dono escolher a térmica no painel).
ipcMain.handle('md:listar-impressoras', async event => {
  try { if (!trustedPrintSender(event)) return []; return await printing.list(event.sender); }
  catch (e) { return []; }
});

let fiscalStatus = '';
function fiscalSender(event) {
  return trustedPrintSender(event) && win && event.sender===win.webContents;
}
ipcMain.handle('md:fiscal-estado', event => fiscalSender(event) ? printing.settings().fiscal?.since || 0 : 0);
ipcMain.handle('md:fiscal-aviso', (event,message) => {
  if (fiscalSender(event) && typeof message==='string') fiscalStatus=message.slice(0,280);
});
ipcMain.handle('md:fiscal-imprimir', async (event, payload) => {
  try {
    if (!fiscalSender(event) || !payload || !Number.isSafeInteger(payload.id) || payload.id<1)
      throw Error('Solicitação de impressão inválida.');
    const {id,token,note,manual}=payload;
    if (!manual && note.environment!=='1') throw Error('Somente notas de produção têm impressão automática.');
    const reserve = async () => {
      const response=await fetch('https://api.mydeliveryfood.com.br/api/restaurante/fiscal/notas/'+id+'/reservar-impressao',{
        method:'POST',headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(15000)
      });
      if (!response.ok) throw Error('Não foi possível reservar a NFC-e para impressão.');
      return (await response.json()).reservada===true;
    };
    const result=await printing.invoice(note,manual===true ? async () => { await reserve(); return true; } : reserve);
    if (!result.ignorado) fiscalStatus='NFC-e '+note.number+' enviada para '+result.printerName+'.';
    return result;
  } catch (error) {
    fiscalStatus=error.message+' Confira a fila da impressora. A reimpressão está disponível na área fiscal.';
    return {ok:false,motivo:fiscalStatus};
  }
});

async function panelSession() {
  const contents=win?.webContents;
  if (!contents || contents.isDestroyed() || new URL(contents.getURL()).origin!=='https://mydeliveryfood.com.br') throw Error('Entre no painel da loja para carregar o cardápio.');
  const session=await contents.executeJavaScript('({slug:localStorage.getItem("slug"),token:localStorage.getItem("token")})');
  if (!session?.token || !/^[a-z0-9_-]{1,200}$/i.test(session.slug || '')) throw Error('Entre no painel da loja para carregar o cardápio.');
  return session;
}
let stationCatalog;
async function readStationCatalog() {
  const {slug,token}=await panelSession();
  const response=await fetch('https://api.mydeliveryfood.com.br/api/restaurante/'+encodeURIComponent(slug)+'/catalogo-impressao',{
    headers:{Authorization:'Bearer '+token},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)
  });
  if (!response.ok) throw Error('Não foi possível carregar o cardápio da loja. Use Atualizar lista para tentar novamente.');
  const catalog=await response.json();
  if (catalog.slug!==slug || (await panelSession()).token!==token) throw Error('A loja conectada mudou. Atualize a lista.');
  stationCatalog=catalog;
  return catalog;
}

function settingsSender(event) {
  return printingWindow && !printingWindow.isDestroyed() && event.sender === printingWindow.webContents && event.senderFrame === event.sender.mainFrame;
}
ipcMain.handle('md:abrir-config-impressora', event => {
  if (!trustedPrintSender(event)) return { ok: false };
  abrirConfiguracaoImpressora();
  return { ok: true };
});
ipcMain.handle('md:config-impressora', async (event, action, value) => {
  try {
    if (action === 'test' && (settingsSender(event) || trustedPrintSender(event))) {
      if (settingsSender(event) && value?.name) return await printing.test(value.name,value.direct===true);
      if (trustedPrintSender(event)) {
        const cfg=printing.settings();
        return await printing.test(cfg.printerName || selectPrinter(await printing.list(event.sender)).name,false,event.sender);
      }
      return await printing.test();
    }
    if (!settingsSender(event)) throw new Error('Abra a configuração pelo menu MyDelivery.');
    if (action === 'load') {
      const printers = await printing.list();
      let automaticPrinter = '';
      try { automaticPrinter = selectPrinter(printers).name; } catch (_) {}
      return { ok: true, settings: printing.settings(), printers, automaticPrinter, fiscalStatus };
    }
    if (action === 'catalog') return {ok:true,catalog:await readStationCatalog()};
    if (action === 'save') {
      if (value.routingUpdate) {
        const {slug,rules}=value.routingUpdate;
        if ((await panelSession()).slug!==slug || stationCatalog?.slug!==slug) throw Error('A loja mudou. Atualize a lista antes de salvar.');
        if (rules) rules.byName=require('./station-routing').namedProducts(stationCatalog.produtos);
      }
      return {ok:true,settings:await printing.save(value)};
    }
    throw new Error('Ação inválida.');
  } catch (error) { return { ok: false, motivo: error.message }; }
});

if (gotLock) app.whenReady().then(() => {
  // Logo MyDelivery no dock do Mac (também no modo dev). No app empacotado o
  // ícone vem do build/icon.icns (Mac) e build/icon.ico (Windows) via builder.
  try {
    if (process.platform === 'darwin' && app.dock) {
      app.dock.setIcon(path.join(__dirname, 'build', 'icon.png'));
    }
  } catch (_) {}

  criarJanela();

  // Iniciar junto com o sistema (dono liga o PC e o app já sobe).
  try {
    app.setLoginItemSettings({ openAtLogin: true, openAsHidden: false });
  } catch (_) {}

  // Checa atualização 8s depois de abrir (não atrapalha o boot) e a cada 6h.
  setTimeout(() => checarAtualizacoes(false), 8000);
  setInterval(() => checarAtualizacoes(false), 6 * 60 * 60 * 1000);

  app.on('activate', abrirOuRestaurarJanela);
});

function abrirOuRestaurarJanela() {
  if (!gotLock || !app.isReady()) return;
  if (!win || win.isDestroyed()) criarJanela();
  revealWindow(win);
}

app.on('second-instance', abrirOuRestaurarJanela);

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
