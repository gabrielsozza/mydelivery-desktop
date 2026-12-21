'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { orderWithoutInvoice, receiptDocument, thermalReceipt, kitchenReceipt, stationReceipt } = require('./receipt-document');

const { routeItems, validateRoutes } = require('./station-routing');
const { receiptRaster } = require('./receipt-raster');
const { fiscalDocument } = require('./fiscal-document');

// Full routed cashier copy only. Leave 8 mm of paper below the last line.
const cashierTailMm = 8;
const orderChannels = ['ifood', 'delivery', 'mesa', 'balcao', 'retirada', 'food99'];
function fiscalChannels(value) {
  return orderChannels.filter(channel => Array.isArray(value) && value.includes(channel));
}
const isVirtual = name => /onenote|print to pdf|xps|fax/i.test(name || '');
function selectPrinter(printers, name) {
  if (name) {
    const selected = printers.find(p => p.name === name);
    if (!selected) throw new Error('A impressora salva não está instalada. Abra MyDelivery > Configurar impressora.');
    return selected;
  }
  // Preserve the previous automatic preference for a thermal printer. A
  // Windows update often makes OneNote the default despite a working POS.
  const thermal = p => !isVirtual(p.name) && /POS|thermal|t[eé]rmic|receipt|cupom|EPSON TM|TM-|T20|T88|58|80mm|Generic.*Text/i.test(p.name);
  const selected = printers.find(p => p.isDefault && thermal(p)) || printers.find(thermal) || printers.find(p => p.isDefault) || printers.find(p => !isVirtual(p.name));
  if (!selected) throw new Error('Escolha uma impressora em MyDelivery > Configurar impressora.');
  return selected;
}

// Query Chromium's layout tree without enabling scripts inside receipt windows.
async function measuredBox(contents, selector) {
  const inspector=contents.debugger;
  inspector.attach('1.3');
  try {
    const {root}=await inspector.sendCommand('DOM.getDocument');
    const {nodeId}=await inspector.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector});
    const {model}=await inspector.sendCommand('DOM.getBoxModel',{nodeId});
    if (!Number.isFinite(model.height) || model.height<=0) throw Error('Não foi possível medir o cupom.');
    return model;
  } finally { if (inspector.isAttached()) inspector.detach(); }
}

function createPrintingService({ app, BrowserWindow, rawPrint, getContents, rasterize = receiptRaster }) {
  let queue = Promise.resolve();
  let pendingTest;
  const testHeightMm = 40;
  const testBytes = Buffer.from('\x1b@\x1ba\x01MyDelivery\nTeste de impressao\n\n\n\x1dV\x01', 'ascii');
  function settings() {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'printing.json'), 'utf8')); } catch (_) {}
    const fiscal = saved.fiscal && typeof saved.fiscal.printerName === 'string' && saved.fiscal.printerName && Number.isFinite(saved.fiscal.since)
      ? { printerName: saved.fiscal.printerName, width: saved.fiscal.width === 58 ? 58 : 80, since: saved.fiscal.since, ...(saved.fiscal.channels?.length ? {channels:fiscalChannels(saved.fiscal.channels)} : {}) } : null;
    const routes = saved.routes || {};
    const maria = routes['maria-massas'];
    if (maria && maria.cashierPrinter === undefined) {
      maria.cashierPrinter = fiscal?.printerName?.trim().toUpperCase() === 'CAIXA' ? fiscal.printerName : 'CAIXA';
    }
    if (maria && !Array.isArray(maria.cashierChannels)) {
      maria.cashierChannels = fiscalChannels([...(fiscal?.channels || []), 'ifood', 'delivery']);
    }
    if (maria && !maria.receipts) {
      const targets = [maria.fallback, ...Object.values(maria.categories), ...Object.values(maria.products), ...Object.values(maria.external)];
      maria.receipts = Object.fromEntries(targets.filter(name => name?.trim().toUpperCase() === 'COZINHA').map(name => [name, 'full']));
    }
    if (maria && !maria.channelReceipts) {
      const destinations = [maria.fallback,...Object.values(maria.products),...Object.values(maria.categories),...Object.values(maria.external)];
      const kitchen = destinations.find(name => name?.trim().toUpperCase() === 'COZINHA');
      if (kitchen) maria.channelReceipts = {ifood:{[kitchen]:'sector'}, delivery:{[kitchen]:'sector'}};
    }
    return { routes, fiscal, mainReceipt: saved.mainReceipt === 'kitchen' ? 'kitchen' : 'full', printerName: typeof saved.printerName === 'string' ? saved.printerName : '', width: saved.width === 58 ? 58 : 80, mode: ['auto', 'driver', 'raw'].includes(saved.mode) ? saved.mode : 'auto', extras: Array.isArray(saved.extras)?saved.extras.filter(x=>x&&typeof x.printerName==='string'&&x.printerName).map(x=>({printerName:x.printerName,width:x.width===58?58:80,mode:['auto','driver','raw'].includes(x.mode)?x.mode:'auto',receipt:x.receipt==='full'?'full':'kitchen'})):[], kitchen: saved.kitchen && typeof saved.kitchen.printerName === 'string' && saved.kitchen.printerName ? { ...(saved.kitchen.receipt ? {receipt:saved.kitchen.receipt} : {}), printerName: saved.kitchen.printerName, width: saved.kitchen.width === 58 ? 58 : 80, mode: ['auto', 'driver', 'raw'].includes(saved.kitchen.mode) ? saved.kitchen.mode : 'auto' } : null };
  }
  async function list(source) {
    const contents = source && !source.isDestroyed() ? source : getContents();
    if (!contents || contents.isDestroyed?.()) throw Error('Abra o painel do MyDelivery para acessar a impressora.');
    return contents.getPrintersAsync();
  }
  async function save(value) {
    if (!value || typeof value.printerName !== 'string' || ![58, 80].includes(value.width) || !['auto', 'driver', 'raw'].includes(value.mode)) throw new Error('Configuração de impressão inválida.');
    if (value.mainReceipt && !['full','kitchen'].includes(value.mainReceipt)) throw Error('Escolha o conteúdo da comanda principal.');
    const printer = selectPrinter(await list(), value.printerName);
    if (value.mode === 'raw' && isVirtual(printer.name)) throw new Error('Para OneNote, PDF ou outra impressora virtual, selecione “Pelo driver do sistema”.');
    let kitchen = null;
    if (value.kitchen != null) {
      const k = value.kitchen;
      if (typeof k.printerName !== 'string' || !k.printerName || ![58, 80].includes(k.width) || !['auto', 'driver', 'raw'].includes(k.mode)) throw new Error('Configuração da cozinha inválida.');
      const destination = selectPrinter(await list(), k.printerName);
      if (k.mode === 'raw' && isVirtual(destination.name)) throw new Error('Na cozinha, selecione o driver do sistema para impressoras virtuais.');
      if (k.receipt && !['full','kitchen','auto'].includes(k.receipt)) throw Error('Escolha o conteúdo da comanda da cozinha.');
      kitchen = { ...(['full','kitchen'].includes(k.receipt) ? {receipt:k.receipt} : {}), printerName: k.printerName, width: k.width, mode: k.mode };
    }
    const extras = value.extras === undefined ? settings().extras : value.extras;
    if (!Array.isArray(extras)) throw Error('Confira as impressoras adicionais.');
    if (new Set(extras.map(p=>p?.printerName)).size !== extras.length) throw Error('Cada impressora adicional deve aparecer uma única vez.');
    for(const extra of extras){
      if(!extra||typeof extra.printerName!=='string'||!extra.printerName||![58,80].includes(extra.width)||!['auto','raw','driver'].includes(extra.mode)||!['full','kitchen'].includes(extra.receipt))throw new Error('Confira as opções das impressoras adicionais.');
      const target=selectPrinter(await list(),extra.printerName);
      if(extra.mode==='raw'&&isVirtual(target.name))throw new Error('Escolha o driver para impressoras virtuais.');
    }
    const routes = {...settings().routes};
    if (value.routingUpdate) {
      const {slug, rules} = value.routingUpdate;
      if (!/^[a-z0-9_-]{1,200}$/i.test(slug)) throw Error('Loja inválida.');
      if (rules) {
        if (rules.cashierPrinter) selectPrinter(await list(), rules.cashierPrinter);
        if (rules.cashierChannels) rules.cashierChannels = fiscalChannels(rules.cashierChannels);
        routes[slug] = rules;
      }
      else delete routes[slug];
    }
    const previous = settings().fiscal;
    const requested = value.fiscal === undefined ? previous : value.fiscal;
    let fiscal = null;
    if (requested) {
      if (typeof requested.printerName !== 'string' || !requested.printerName || ![58,80].includes(requested.width)) throw Error('Escolha a impressora e o papel da NFC-e.');
      const selected = selectPrinter(await list(), requested.printerName);
      if (isVirtual(selected.name)) throw Error('Escolha uma impressora física para a NFC-e automática.');
      const channels = fiscalChannels(requested.channels);
      if (!channels.length && printer.name === selected.name && !Object.keys(routes).length && ![kitchen,...extras].some(t => t && t.printerName !== selected.name))
        throw Error('Selecione outra impressora para os pedidos antes de reservar esta para NFC-e.');
      fiscal = { printerName: selected.name, width: requested.width, since: previous ? previous.since : Date.now(), ...(channels.length ? {channels} : {}) };
    }
    const installed = await list();
    for (const rules of Object.values(routes)) {
      if (rules === value.routingUpdate?.rules) validateRoutes(rules, installed, fiscal);
      else if (fiscal && [rules.fallback,...Object.values(rules.categories),...Object.values(rules.products),...Object.values(rules.external)].includes(fiscal.printerName))
        throw Error('A impressora fiscal também está selecionada em uma distribuição por setor.');
    }
    const file = path.join(app.getPath('userData'), 'printing.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify({ mainReceipt: value.mainReceipt ?? settings().mainReceipt, printerName: value.printerName, width: value.width, mode: value.mode, kitchen, extras, fiscal, routes }));
    fs.renameSync(file + '.tmp', file);
    return settings();
  }
  async function sendOne(bytes, config, printer, context) {
    // Talentos pizzas explicitly requested the complete cashier copy in its kitchen.
    const fullKitchen = context && context.restaurantSlug === 'talentos-pizzas'
      && context.forceKitchenCompact !== true;
    const testReceipt = context && context.testReceipt === true;
    if (config.station) bytes = stationReceipt(bytes, printer.name, config.receipt === 'full');
    else if (!testReceipt && !context?.report && (config.receipt === 'kitchen' || (!config.receipt && config.label === 'Cozinha' && !fullKitchen))) bytes = kitchenReceipt(bytes);
    const direct = !isVirtual(printer.name) && (config.mode === 'raw' || (config.station && config.mode === 'auto'));
    if (direct && !config.routedOrder) {
      await rawPrint(testReceipt ? testBytes : thermalReceipt(bytes, config.width), printer.name);
      return { ok: true, printerName: printer.name, via: 'raw' };
    }
    // OneNote uses the regular driver path, never the thermal RAW spooler.
    const html = testReceipt
      ? `<!doctype html><meta charset="utf-8"><title>Teste MyDelivery</title><style>@page{size:${config.width}mm ${testHeightMm}mm;margin:0}body{margin:4mm;text-align:center;font:12pt/1.4 Arial,sans-serif}</style><b>MyDelivery</b><br>Teste de impressão`
      : receiptDocument(bytes, config.width, config.station, config.fitCashierPage);
    const testOptions = testReceipt ? {
      pageSize: { width: config.width * 1000, height: testHeightMm * 1000 },
      pageRanges: [{ from: 0, to: 0 }]
    } : {};
    const printWindow = new BrowserWindow({ show: false, width: direct ? 720 : 480, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, backgroundThrottling: false } });
    try {
      try { await printWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)); }
      catch (_) { throw new Error('Não foi possível preparar o cupom para impressão.'); }
      if (direct) {
        // Keep one spool job and the configured cutter behavior for the entire receipt.
        const cut = [Buffer.from([29,86,1]), Buffer.from([29,86,0]), Buffer.from([29,86,66,0])].some(tail => bytes.subarray(-tail.length).equals(tail));
        const contents = printWindow.webContents;
        const artwork = measuredBox(contents,'body').then(({height}) => {
          const tailPx = config.fitCashierPage ? Math.ceil(cashierTailMm * 96 / 25.4) : 0;
          return rasterize(contents,config.width,cut,height + tailPx,html);
        });
        let timer;
        const timeout = new Promise((_,reject) => {
          timer = setTimeout(() => reject(Error('A comanda demorou para ficar pronta nesta impressora.')),45000);
        });
        const raster = await Promise.race([artwork,timeout]).finally(() => clearTimeout(timer));
        await rawPrint(raster, printer.name);
        return { ok: true, printerName: printer.name, via: 'raw' };
      }
      // A custom form can be centered on a larger sheet by Windows POS drivers.
      // Only opt in on the designated targets. The full cashier copy must
      // keep prices, contact and footer, so it cannot use stationReceipt().
      if ((config.station || config.fitCashierPage) && !testReceipt) {
        const height = (await measuredBox(printWindow.webContents,'body')).height;
        if (!Number.isFinite(height) || height <= 0) throw Error('Não foi possível medir o cupom.');
        const contentMicrons = Math.ceil(height * 25400 / 96);
        // Allow for driver rounding and the cutter, including on long orders.
        testOptions.pageSize = {
          width: config.width * 1000,
          height: config.fitCashierPage ? Math.max(40000, contentMicrons + cashierTailMm * 1000)
            : Math.min(500000, contentMicrons + 1000)
        };
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('O driver não confirmou o envio. Confira a fila da impressora antes de tentar novamente.')), 45000);
        try {
          printWindow.webContents.print({ silent: true, deviceName: printer.name, ...testOptions, printBackground: true, color: false, margins: { marginType: 'none' }, copies: 1 }, (success, reason) => {
            clearTimeout(timer);
            if (success) resolve();
            else reject(new Error((reason || 'Falha no driver de impressão.') + (/onenote/i.test(printer.name) ? ' Abra o OneNote uma vez, conclua a configuração inicial e teste novamente.' : ' Confira a conexão e o driver da impressora.')));
          });
        } catch (error) { clearTimeout(timer); reject(error); }
      });
      return { ok: true, printerName: printer.name, via: 'driver' };
    } finally { if (!printWindow.isDestroyed()) printWindow.destroy(); }
  }
  // Only hashes, printer names and timestamps are persisted, never receipt or
  // customer data. Resume a partial two-printer job after reload/restart.
  const progressFile = () => path.join(app.getPath('userData'), 'printing-pending.json');
  function readProgress() {
    try { return JSON.parse(fs.readFileSync(progressFile(), 'utf8')); } catch (_) { return {}; }
  }
  function writeProgress(progress) {
    fs.mkdirSync(path.dirname(progressFile()), { recursive: true });
    fs.writeFileSync(progressFile() + '.tmp', JSON.stringify(progress));
    fs.renameSync(progressFile() + '.tmp', progressFile());
  }
  async function send(bytes, explicitName, context) {
    const config = settings(), printers = await list(context?.printerSource);
    const rules = Object.hasOwn(config.routes,context?.restaurantSlug) && config.routes[context.restaurantSlug];
    // Maria Massas uses the primary printer for production. Reports go once
    // to the configured cashier, independently of order channels and NFC-e.
    if (rules && context?.restaurantSlug === 'maria-massas' && context.report === true &&
        ['cashier', 'all'].includes(context.target || 'all')) {
      const requested = rules.cashierPrinter || 'CAIXA';
      const matches = printers.filter(p => p.name.trim().toUpperCase() === requested.trim().toUpperCase());
      const name = matches.length === 1 ? matches[0].name : requested;
      const stations = [rules.fallback, ...Object.values(rules.categories), ...Object.values(rules.products), ...Object.values(rules.external)];
      if (stations.includes(name) && name.trim().toUpperCase() !== 'CAIXA')
        throw Error('Selecione uma impressora do caixa separada dos setores de produção.');
      const printer = printers.find(p => p.name === name);
      if (!printer) throw Error('Impressora do caixa não encontrada. Confira o destino em Configurar impressora.');
      const device = [config, config.kitchen, ...config.extras].find(p => p?.printerName === name);
      return sendOne(config.fiscal ? orderWithoutInvoice(bytes) : bytes, {
        label: 'Caixa', printerName: name, receipt: 'full', fitCashierPage: true,
        width: name === config.fiscal?.printerName ? config.fiscal.width : device?.width || 80,
        mode: device?.mode || 'auto'
      }, printer, context);
    }
    if (rules && (context?.report || context?.target === 'cashier')) {
      const mainName=selectPrinter(printers,config.printerName).name;
      const stations=[rules.fallback,...Object.values(rules.categories),...Object.values(rules.products),...Object.values(rules.external)];
      if (mainName===config.fiscal?.printerName || stations.includes(mainName))
        throw Error('A impressora principal está reservada. Escolha uma impressora de relatórios no campo principal para imprimir o fechamento.');
      context={...context,target:'cashier'};
    }
    const targetMode = context?.target || 'all';
    const fiscalName = config.fiscal?.printerName;
    const channels = rules?.cashierChannels ?? config.fiscal?.channels;
    const cashierName = rules?.cashierPrinter ?? fiscalName;
    const channel = context?.orderChannel;
    const pickup = channel === 'retirada';
    const cashierEnabled = pickup && typeof rules?.pickupCashier === 'boolean'
      ? rules.pickupCashier : channels?.includes(channel) || (pickup && channels?.includes('delivery'));
    const cashierCopy = cashierName && targetMode === 'all' && !context?.testReceipt && !context?.report && cashierEnabled;
    const byChannel = rules?.channelReceipts;
    let choices = targetMode === 'all' && channel && Object.hasOwn(byChannel || {},channel) ? byChannel[channel] : null;
    if (pickup && targetMode === 'all' && byChannel?.delivery) {
      choices = {...byChannel.delivery,...choices};
    }
    const independentCopies = !!(rules && (cashierCopy || choices));
    const failures = [];
    let routed;
    if (rules && !context?.testReceipt && targetMode !== 'cashier' && !context?.report) {
      const assigned = [rules.fallback,...Object.values(rules.products),...Object.values(rules.categories),...Object.values(rules.external)].filter(Boolean);
      const needsItems = !choices || assigned.some(name => !Object.hasOwn(choices,name) || choices[name] === 'sector');
      try { routed = needsItems ? routeItems(bytes, context?.itemSpans, rules) : new Map(); }
      catch (error) {
        if (!independentCopies) throw error;
        failures.push(error.message);
        routed = new Map();
      }
    }
    if (!routed && config.fiscal && !context?.testReceipt) bytes = orderWithoutInvoice(bytes);
    let targets;
    if (routed) {
      const configs = [config, config.kitchen, ...config.extras].filter(Boolean);
      for (const [name, choice] of Object.entries(choices || {})) {
        if (choice === 'off') routed.delete(name);
        if (choice === 'whole' || choice === 'preparation') routed.set(name,bytes);
      }
      targets = Array.from(routed, ([printerName, ticket]) => {
        const choice = choices && Object.hasOwn(choices,printerName) ? choices[printerName] : null;
        const full = choice ? choice === 'whole' : rules.receipts?.[printerName] === 'full';
        const device = configs.find(c => c.printerName === printerName);
        return {printerName, width:device?.width || 80, mode:device?.mode || 'auto',
          label:printerName, routedOrder:true, receipt:full ? 'full' : 'kitchen', station:context.restaurantSlug === 'maria-massas', ticket:orderWithoutInvoice(ticket)};
      });
      context={...context,forceKitchenCompact:true};
    } else if (targetMode === 'kitchen') {
      if (!config.kitchen) throw new Error('Configure a segunda impressora da cozinha no aplicativo MyDelivery.');
      if (config.kitchen.printerName === config.printerName) throw new Error('A impressora da cozinha precisa ser diferente da impressora do caixa.');
      targets = [{ ...config.kitchen, label: 'Cozinha' }];
    } else if (targetMode === 'cashier') {
      // Financial reports belong only at the cashier, even when kitchen and
      // additional printers are configured for normal order receipts.
      targets = [{ ...config, label: 'Caixa' }];
    } else {
      const explicitKitchen = explicitName && config.kitchen && explicitName === config.kitchen.printerName && explicitName !== config.printerName;
      targets = [{ ...(explicitKitchen ? config.kitchen : {...config,receipt:config.mainReceipt}), printerName: explicitName || config.printerName, label: explicitKitchen ? 'Cozinha' : 'Caixa' }];
      if (!explicitName && config.kitchen) targets.push({ ...config.kitchen, label: 'Cozinha' });
      if(!explicitName)config.extras.forEach((extra,index)=>targets.push({...extra,label:'Impressora '+(index+3)}));
      if(explicitName){const extra=config.extras.find(x=>x.printerName===explicitName);if(extra)targets[0]={...extra,label:'Impressora adicional'};}
    }
    // Resolve all destinations before sending any copy. Never substitute a
    // missing configured printer with the system default.
    if (config.fiscal && explicitName === config.fiscal.printerName && targetMode === 'all') {
      return send(bytes, null, context);
    }
    const orderTargets = [];
    function addTarget(target, isCashierCopy = false) {
      try {
        if (!isCashierCopy && target.printerName && target.printerName === fiscalName) return;
        const printer = selectPrinter(printers,target.printerName);
        if (!isCashierCopy && (printer.name === fiscalName || (cashierCopy && printer.name === cashierName))) return;
        orderTargets.push({...target,printer});
      }
      catch (error) {
        if (!independentCopies) throw error;
        failures.push(target.printerName + ': ' + error.message);
      }
    }
    for (const target of targets) addTarget(target);
    if (cashierCopy) {
      const device = [config,config.kitchen,...config.extras].find(p=>p?.printerName===cashierName);
      const fitCashierPage = context?.restaurantSlug === 'maria-massas'
        && (channel === 'ifood' || channel === 'delivery');
      addTarget({printerName:cashierName,label:'Caixa',receipt:'full',routedOrder:!!rules,fitCashierPage,
        width:cashierName === fiscalName ? config.fiscal.width : device?.width || 80,mode:device?.mode || 'auto',ticket:orderWithoutInvoice(bytes)}, true);
    }
    if (!orderTargets.length && failures.length) throw Error(failures.join(' '));
    if (!orderTargets.length && (channels?.length || choices) && targetMode === 'all' && !context?.report)
      return {ok:true,ignorado:true};

    if (!orderTargets.length) throw Error('Esta impressora está reservada para NFC-e. Confira o destino dos pedidos em Configurar impressora.');
    const unique = orderTargets.filter((target, i) => orderTargets.findIndex(t => t.printer.name === target.printer.name) === i);
    if (unique.length === 1 && !independentCopies) return sendOne(unique[0].ticket || bytes, unique[0], unique[0].printer, context);
    // Rendering timestamps change on automatic retries. Normalize only exact
    // generated timestamp/ETA spans, leaving all order and fiscal content intact.
    const stable = receiptDocument(bytes).replace(/>(\d{2}\/\d{2}\/\d{4}),? \d{2}:\d{2}(?::\d{2})?<\/span>/g, '>$1 TIMESTAMP</span>')
      .replace(/>Entrega prevista: \d{2}:\d{2} - \d{2}:\d{2}<\/span>/g, '>ETA</span>');
    const key = createHash('sha256').update(stable)
      .update(context && context.restaurantSlug === 'talentos-pizzas' && context.forceKitchenCompact !== true ? 'talentos-pizzas:full-kitchen' : '')
      .update(context?.restaurantSlug || '').update(String(context?.orderId || '')).update(routed && !independentCopies ? JSON.stringify([rules.fallback,rules.categories,rules.products,rules.external]) : '')
      .update(targetMode).update(independentCopies ? 'caixa:' + cashierName : JSON.stringify(unique.map(t => t.printer.name).sort())).digest('hex');
    const now = Date.now(), progress = readProgress();
    for (const [id, entry] of Object.entries(progress)) if (!entry || now - entry.at > 7 * 86400000) delete progress[id];
    const entry = progress[key] || { at: now, sent: [] };
    // Check persistence before any physical side effect.
    writeProgress(progress);
    for (const target of unique) {
      if (entry.sent.includes(target.printer.name)) continue;
      try { await sendOne(target.ticket || bytes, target, target.printer, context); }
      catch (error) { failures.push(target.label + ' (' + target.printer.name + '): ' + error.message); continue; }
      entry.sent.push(target.printer.name); entry.at = Date.now(); progress[key] = entry;
      // Persist each accepted destination before sending the next one.
      writeProgress(progress);
    }
    if (failures.length) {
      throw new Error(failures.join(' ') + (entry.sent.length ? ' A cópia já enviada será preservada na próxima tentativa.' : ''));
    }
    delete progress[key]; writeProgress(progress);
    return { ok: true, printerName: unique.map(t => t.printer.name).join(' e '), printers: unique.map(t => t.printer.name), via: 'multiple' };
  }
  function print(bytes, name, context) {
    // Do not retry through another printer: a driver error may occur after the
    // spooler accepted a job. The caller retains its existing retry/dedup logic.
    const job = queue.then(() => send(bytes, name, context));
    queue = job.catch(() => {});
    return job;
  }
  function test(name, direct, source) {
    if (name) {
      if (!pendingTest) {
        const job = queue.then(async () => {
          const printer=selectPrinter(await list(source),name);
          const cfg=settings();
          const match=[cfg.fiscal,cfg,cfg.kitchen,...cfg.extras].find(p=>p?.printerName===name);
          return sendOne(testBytes,{width:match?.width || 80,mode:direct?'raw':'driver'},printer,{testReceipt:true});
        });
        queue=job.catch(()=>{});
        pendingTest=job.finally(()=>{pendingTest=undefined;});
      }
      return pendingTest;
    }
    if (!pendingTest) {
      pendingTest = print(testBytes, null, { testReceipt: true }).finally(() => { pendingTest = undefined; });
    }
    return pendingTest;
  }
  function invoice(note, reserve) {
    const job = queue.then(async () => {
      const fiscal = settings().fiscal;
      if (!fiscal) throw Error('Escolha a impressora exclusiva da NFC-e.');
      const printer = selectPrinter(await list(), fiscal.printerName);
      const html = fiscalDocument(note, fiscal.width);
      const paper = new BrowserWindow({show:false, width:480, webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}});
      try {
        await paper.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        const height = (await measuredBox(paper.webContents,'main')).height;
        if (!Number.isFinite(height) || height <= 0) throw Error('Não foi possível medir a NFC-e.');
        if (reserve && !(await reserve())) return {ok:true, ignorado:true};
        await new Promise((resolve,reject) => {
          const timer = setTimeout(() => reject(Error('O driver não confirmou a NFC-e. Confira a fila antes de reimprimir.')),45000);
          paper.webContents.print({silent:true, deviceName:printer.name, copies:1, color:false, printBackground:true, margins:{marginType:'none'},
            pageSize:{width:fiscal.width*1000,height:Math.min(500000,Math.max(40000,Math.ceil(height*25400/96)+3500))}},
            (ok,reason)=>{clearTimeout(timer);if(ok)resolve();else reject(Error(reason || 'Falha ao imprimir a NFC-e.'));});
        });
        return {ok:true, printerName:printer.name};
      } finally { if (!paper.isDestroyed()) paper.destroy(); }
    });
    queue=job.catch(()=>{});
    return job;
  }
  return { settings, save, list, print, test, invoice };
}
module.exports = { measuredBox, createPrintingService, selectPrinter, isVirtual };
