const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { receiptDocument, thermalReceipt, layoutReceipt, kitchenReceipt } = require('../receipt-document');
const { createPrintingService, selectPrinter } = require('../driver-print');

const sample = Buffer.from('\x1b@\x1bt\x03\x1ba\x01\x1b!\x30PEDIDO 123\n\x1b!\0\x1ba\0\x1bE\x012x Pizza\x1bE\0\nTOTAL: R$ 80,00\n\x1dV\x01', 'ascii');
function setup(t, behavior) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-print-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobs = [], raw = [], windows = [], rasters = [];
  let printers = [{ name: 'OneNote (Desktop)', isDefault: true }, { name: 'EPSON TM-T20', isDefault: false }];
  class Window {
    constructor(options) {
      this.options = options; this.destroyed = false; windows.push(this);
      this.webContents = { debugger: {attach(){}, isAttached:()=>true, detach(){}, sendCommand:async cmd=>cmd==='DOM.getDocument'?{root:{nodeId:1}}:cmd==='DOM.querySelector'?{nodeId:2}:{model:{height:320}}}, print: (options, callback) => { jobs.push(options); if (behavior) behavior(callback); else callback(true); } };
    }
    async loadURL(url) { this.webContents.html = this.html = decodeURIComponent(url.split(',').slice(1).join(',')); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const options = { app: { getPath: () => dir }, BrowserWindow: Window, rasterize: async (contents,width,cut,height) => {
    rasters.push({html:contents.html,width,cut,height});
    return Buffer.from([29,118,48,0,1,0,1,0,128]);
  }, rawPrint: async (...args) => raw.push(args), getContents: () => ({ getPrintersAsync: async () => printers }) };
  return { service: createPrintingService(options), options, jobs, raw, windows, rasters, setPrinters: value => { printers = value; } };
}

test('receipt preserves amounts and formatting and escapes HTML', () => {
  const html = receiptDocument(Buffer.concat([sample, Buffer.from('<script>alert(1)</script>\n')]));
  assert.match(html.replace(/<[^>]*>/g,''), /TOTAL: R\$ 80,00/);
  assert.match(html, /font-size:21px/); assert.match(html, /font-size:15px/);
  assert.match(html, /font-weight:700/); assert.match(html, /font-weight:900/);
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>/);
});
test('fiscal raster QR preserves pixels and validates truncated payloads', () => {
  const qr = Buffer.from([29,118,48,0,1,0,2,0,128,1]);
  const html = receiptDocument(Buffer.concat([sample,qr]));
  assert.match(html, /viewBox="0 0 8 2"/); assert.match(html, /M0 0h1v1h-1zM7 1h1v1h-1z/);
  assert.throws(() => receiptDocument(qr.subarray(0,9)), /incomplet[oa]/);
  assert.throws(() => receiptDocument(Buffer.from([29,118,48,0,255,255,255,255])), /inválida/);
});
test('OneNote always uses the installed driver, even with legacy raw preference', async t => {
  const f = setup(t);
  f.setPrinters([{name:'OneNote (Desktop)',isDefault:true}]);
  const result = await f.service.print(sample);
  assert.equal(result.ok, true); assert.equal(result.via, 'driver');
  assert.equal(f.jobs[0].deviceName, 'OneNote (Desktop)'); assert.equal(f.jobs[0].silent, true);
  assert.equal(f.raw.length, 0); assert.equal(f.windows[0].destroyed, true);
  assert.equal(f.windows[0].options.webPreferences.javascript, false);
});
test('unconfigured thermal printer uses the readable document layout', async t => {
  const f = setup(t);
  f.setPrinters([{name:'MTP-II Bluetooth',isDefault:true}]);
  const result = await f.service.print(sample);
  assert.equal(f.service.settings().mode,'auto');
  assert.equal(result.via,'driver'); assert.equal(f.raw.length,0); assert.equal(f.jobs.length,1);
  assert.match(f.windows[0].html, /font-family:Arial/);
});
test('automatic mode persists and preserves each physical/virtual destination', async t => {
  const f = setup(t);
  await f.service.save({printerName:'EPSON TM-T20',width:58,mode:'auto',kitchen:{printerName:'OneNote (Desktop)',width:80,mode:'auto'}});
  await createPrintingService(f.options).print(sample);
  assert.equal(f.raw.length,0);
  assert.deepEqual(f.jobs.map(job=>job.deviceName),['EPSON TM-T20','OneNote (Desktop)']);
});
test('automatic receipts for delivery, table and counter keep the readable layout', async t => {
  const f = setup(t);
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'auto'});
  for (const label of ['DELIVERY','MESA 8','PEDIDO BALCAO']) {
    const receipt = Buffer.from('\x1b@\x1ba\x01' + label + '\nPedido 12345\n\x1ba\0Itens\n(1) Acai 1L       R$ 36,00\n  + Leite em po\nTotal: R$ 36,00\n');
    await f.service.print(receipt);
  }
  assert.equal(f.raw.length,0);
  assert.equal(f.jobs.length,3);
  for (const [index,label] of ['DELIVERY','MESA 8','PEDIDO BALCAO'].entries()) {
    const html = f.windows[index].html;
    assert.ok(html.includes(label));
    assert.ok(html.includes('Acai 1L'));
    assert.match(html,/font-family:Arial/);
    assert.match(html,/font-size:16(?:\.00)?px/);
    assert.match(html,/Total:/);
  }
});
test('ordinary orders use the installed roll for short and long tickets on every destination', async t => {
  const f = setup(t);
  f.setPrinters([{name:'Caixa',isDefault:true},{name:'Cozinha'}]);
  await f.service.save({printerName:'Caixa',width:80,mode:'auto',kitchen:{printerName:'Cozinha',width:58,mode:'driver'}});
  for (const count of [1, 30]) {
    const receipt = Buffer.from('DELIVERY\nSuper pastel\nPedido 21316\nItens\n' + '(1) Pastel R$ 8,00\n'.repeat(count) + 'Total: R$ ' + count*8 + ',00\n');
    await f.service.print(receipt, null, {restaurantSlug:'super-pastel', orderId:21316});
  }
  assert.deepEqual(f.jobs.map(j => j.deviceName), ['Caixa','Cozinha','Caixa','Cozinha']);
  for (const job of f.jobs) {
    assert.equal(job.pageSize, undefined);
    assert.equal(job.pageRanges, undefined);
    assert.deepEqual(job.margins, {marginType:'none'});
  }
});
test('strong thermal text preserves complete fiscal image data and does not double character width', () => {
  const raster=Buffer.from([29,118,48,0,1,0,6,0,27,69,0,27,33,0]);
  const result=thermalReceipt(Buffer.concat([sample,raster]));
  assert.notEqual(result.indexOf(raster),-1);
  assert.notEqual(result.indexOf(Buffer.from([27,69,1,27,71,1])), -1);
  assert.notEqual(result.indexOf(Buffer.from([27,33,8])), -1);
  assert.throws(()=>thermalReceipt(raster.subarray(0,10)),/incompleta/);
});
test('selection persists across restart; removed printer does not silently reroute', async t => {
  const f = setup(t);
  await f.service.save({ printerName: 'EPSON TM-T20', width: 58, mode: 'driver' });
  const restarted = createPrintingService(f.options);
  await restarted.print(sample);
  assert.equal(f.jobs[0].deviceName, 'EPSON TM-T20'); assert.match(f.windows[0].html, /data-paper-width="58"/);
  f.setPrinters([{ name:'OneNote (Desktop)', isDefault:true }]);
  await assert.rejects(restarted.print(sample), /não está instalada/);
  assert.equal(f.jobs.length,1);
});
test('raw remains available for compatible physical printers only', async t => {
  const f = setup(t);
  await assert.rejects(f.service.save({ printerName:'OneNote (Desktop)', width:80, mode:'raw' }), /driver/);
  await f.service.save({ printerName:'EPSON TM-T20', width:80, mode:'raw' });
  await f.service.print(sample);
  assert.equal(f.raw.length,1); assert.equal(f.raw[0][1],'EPSON TM-T20'); assert.equal(f.jobs.length,0);
});
test('driver failure closes the window without sending a second raw copy', async t => {
  const f = setup(t, callback => callback(false, 'Print job failed'));
  await assert.rejects(f.service.print(sample, 'OneNote (Desktop)'), /Abra o OneNote/);
  assert.equal(f.jobs.length,1); assert.equal(f.raw.length,0); assert.equal(f.windows[0].destroyed,true);
});
test('concurrent receipts wait for each driver callback', async t => {
  const callbacks = [], f = setup(t, callback => callbacks.push(callback));
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'driver'});
  const a = f.service.print(sample), b = f.service.print(sample);
  await new Promise(setImmediate); assert.equal(f.jobs.length,1);
  callbacks[0](true); await a; await new Promise(setImmediate); assert.equal(f.jobs.length,2);
  callbacks[1](true); await b; assert.ok(f.windows.every(w=>w.destroyed));
});
test('without a default, never picks an arbitrary virtual printer', () => {
  assert.throws(()=>selectPrinter([{name:'Microsoft Print to PDF'}]), /Escolha uma impressora/);
  assert.equal(selectPrinter([{name:'OneNote'}, {name:'Thermal'}]).name,'Thermal');
  assert.equal(selectPrinter([{name:'OneNote',isDefault:true}, {name:'EPSON TM-T20'}]).name,'EPSON TM-T20');
  assert.equal(selectPrinter([{name:'OneNote',isDefault:true}, {name:'EPSON TM-T20'}], 'OneNote').name,'OneNote');
});
test('receipt emitted by the live web builder retains items, total and fiscal QR', () => {
  const html = receiptDocument(require('./fixtures/receipt.json'));
  for (const text of ['Pizza Calabresa', 'Sem cebola', 'Borda de catupiry', '88,00', 'PIX', 'DANFE NFC-e', 'HOMOLOGACAO']) assert.ok(html.includes(text), text);
  assert.match(html, /aria-label="QR Code da nota fiscal"/);
});

test('kitchen removes customer and payment sections from the live receipt, preserving items and fiscal raster', () => {
  const original = Buffer.from(require('./fixtures/receipt.json'));
  const kitchen = kitchenReceipt(original);
  for (const width of [58,80]) {
    for (const rendered of [receiptDocument(kitchen,width),thermalReceipt(kitchen,width).toString('ascii')]) {
      for (const value of ['DELIVERY','Pedido 123','Pizza Calabresa','Sem cebola','Borda de catupiry','DANFE NFC-e']) assert.ok(rendered.includes(value),value);
      for (const value of ['Cliente de teste','(00) 00000-0000','Rua de teste','Pagamento','PIX','R$','Subtotal:','Taxa de entrega:','Total:']) assert.ok(!rendered.includes(value),value);
    }
  }
  assert.deepEqual(kitchenReceipt(kitchen),kitchen);
  assert.ok(original.includes(Buffer.from('Cliente de teste')), 'original cashier bytes remain unchanged');
  assert.match(receiptDocument(kitchen),/aria-label="QR Code da nota fiscal"/);
});

function kitchenOrder({type='DELIVERY',opa=false}={}) {
  const sep='--------------------------------\n';
  const items='Itens\n(2) X Burger R$ 40,00\n  + Queijo (R$ 2,00)\n  + Sem cebola\n'+sep;
  const customer='Cliente\nNome: Nome privado\nSobrenome privado\nTelefone: 11999999999\nEntrega: Rua privada\nComplemento privado\n'+(type==='MESA'?'Mesa: 12\n':type==='RETIRADA'?'Entrega: Retirada no local\n':type==='BALCAO'?'Tipo: Pedido balcao\n':'')+sep;
  return Buffer.from('\x1b@*** ADICIONAL ***\n'+type+'\nLoja\nPedido 123\nEntrega prevista: 18:00 - 18:30\n'+sep+(opa?items+customer:customer+items)+
    'Pagamento\nDividida entre 2 pessoas\nPessoa 1 - PIX R$ 20,00\nPessoa 2 - DINHEIRO R$ 20,00\n* PAGO ONLINE *\n'+sep+
    'Subtotal: R$ 40,00\nTaxa de entrega: Gratis\nDesconto: - R$ 1,00\nServico (10%): R$ 4,00\nTotal: R$ 43,00\nTroco para: R$ 50,00\nTroco: R$ 7,00\n'+sep+
    '* Separar molhos\nCuidado com alergia *\n'+sep+'Powered By: MyDelivery\n\n\x1dV\x01','ascii');
}
test('all service modes and both section orders retain preparation notes, ETA, table and paper cut', () => {
  for (const type of ['DELIVERY','RETIRADA','BALCAO','MESA']) for (const opa of [false,true]) {
    const original=kitchenOrder({type,opa}), result=kitchenReceipt(original).toString('ascii');
    for (const value of [type,'*** ADICIONAL ***','Pedido 123','Entrega prevista: 18:00 - 18:30','(2) X Burger','Queijo','Sem cebola','Separar molhos','Cuidado com alergia','\x1dV\x01']) assert.ok(result.includes(value),value);
    for (const value of ['privado','privada','11999999999','Pagamento','Pessoa 1','Pessoa 2','PAGO ONLINE','R$','Total:','Subtotal:','Taxa de entrega:','Servico (10%):','Troco','Desconto:']) assert.ok(!result.includes(value),value);
    if(type==='MESA') assert.ok(result.includes('Mesa: 12'));
    if(type==='RETIRADA') assert.ok(result.includes('Retirada no local'));
  }
});
test('kitchen never interprets raster bytes as customer or payment section headings', () => {
  const pixels=Buffer.from('\nCliente\nPagamento\n');
  const raster=Buffer.concat([Buffer.from([29,118,48,0,1,0,pixels.length,0]),pixels]);
  assert.deepEqual(kitchenReceipt(raster),raster);
});
for(const mode of ['driver','raw']) test('only the kitchen copy is filtered with '+mode, async t => {
  const f=setup(t); f.setPrinters([{name:'Caixa'},{name:'Cozinha 2'}]);
  await f.service.save({printerName:'Caixa',width:80,mode,kitchen:{printerName:'Cozinha 2',width:58,mode}});
  const original=kitchenOrder();
  await f.service.print(original);
  const content=mode==='raw'?f.raw.map(job=>job[0].toString('ascii')):f.windows.map(w=>w.html);
  assert.equal(content.length,2);
  assert.ok(content[0].includes('Nome privado')); assert.ok(content[0].includes('PIX'));
  assert.ok(!content[1].includes('Nome privado')); assert.ok(!content[1].includes('PIX'));
  assert.ok(content.every(text=>text.includes('X Burger') && text.includes('Cuidado com alergia')));
  await f.service.print(original,'Cozinha 2');
  const direct=mode==='raw'?f.raw.at(-1)[0].toString('ascii'):f.windows.at(-1).html;
  assert.ok(!direct.includes('Nome privado')); assert.ok(direct.includes('X Burger'));
});
for(const mode of ['driver','raw']) test('table and counter kitchen-only jobs never print at the cashier with '+mode, async t => {
  const f=setup(t); f.setPrinters([{name:'Caixa'},{name:'Cozinha 2'}]);
  await f.service.save({printerName:'Caixa',width:80,mode,kitchen:{printerName:'Cozinha 2',width:58,mode}});
  await f.service.print(kitchenOrder({type:'MESA'}),null,{
    target:'kitchen', forceKitchenCompact:true, restaurantSlug:'talentos-pizzas'
  });
  assert.equal(mode==='raw'?f.raw.length:f.jobs.length,1);
  const destination=mode==='raw'?f.raw[0][1]:f.jobs[0].deviceName;
  const content=mode==='raw'?f.raw[0][0].toString('ascii'):f.windows[0].html;
  assert.equal(destination,'Cozinha 2');
  assert.match(content,/Pedido 123/); assert.match(content,/X Burger/);
  for(const privateValue of ['Nome privado','11999999999','Pagamento','PIX','Subtotal:','Total:','R$'])
    assert.doesNotMatch(content,new RegExp(privateValue.replace('$','\\$')));
});
test('kitchen-only jobs require a distinct configured kitchen printer', async t => {
  const f=setup(t); f.setPrinters([{name:'Caixa'}]);
  await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:null});
  await assert.rejects(f.service.print(kitchenOrder(),null,{target:'kitchen'}),/segunda impressora/);
  await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:{printerName:'Caixa',width:58,mode:'raw'}});
  await assert.rejects(f.service.print(kitchenOrder(),null,{target:'kitchen'}),/diferente/);
  assert.equal(f.raw.length,0);
});
test('a shared cashier/kitchen printer retains its single complete cashier copy', async t => {
  const f=setup(t); f.setPrinters([{name:'Caixa'}]);
  await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:{printerName:'Caixa',width:58,mode:'raw'}});
  await f.service.print(kitchenOrder());
  assert.equal(f.raw.length,1); assert.ok(f.raw[0][0].includes(Buffer.from('Nome privado')));
});

test('cashier and kitchen each receive one copy with independent paper settings', async t => {
  const f = setup(t);
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'driver',kitchen:{printerName:'OneNote (Desktop)',width:58,mode:'driver'}});
  const restarted = createPrintingService(f.options);
  const result = await restarted.print(sample);
  assert.equal(result.ok,true);
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['EPSON TM-T20','OneNote (Desktop)']);
  assert.match(f.windows[0].html,/data-paper-width="80"/); assert.match(f.windows[1].html,/data-paper-width="58"/);
});
for (const mode of ['driver','raw']) test('cash closing reaches only the cashier with '+mode, async t => {
  const f=setup(t);
  f.setPrinters([{name:'Caixa'},{name:'Cozinha'},{name:'Bar'}]);
  await f.service.save({printerName:'Caixa',width:80,mode,kitchen:{printerName:'Cozinha',width:80,mode},extras:[{printerName:'Bar',width:80,mode,receipt:'kitchen'}]});
  const receipt=Buffer.from('\x1b@FECHAMENTO DE CAIXA\nTotal de vendas R$ 100,00\n');
  await f.service.print(receipt,null,{target:'cashier'});
  assert.deepEqual(mode==='raw'?f.raw.map(job=>job[1]):f.jobs.map(job=>job.deviceName),['Caixa']);
  const printed=mode==='raw'?f.raw[0][0].toString('ascii'):f.windows[0].html;
  assert.match(printed,/FECHAMENTO DE CAIXA/);
  assert.match(printed,/R\$ 100,00/);
  await f.service.print(kitchenOrder());
  assert.deepEqual(mode==='raw'?f.raw.map(job=>job[1]):f.jobs.map(job=>job.deviceName),['Caixa','Caixa','Cozinha','Bar']);
});
test('same printer in cashier and kitchen receives only one copy', async t => {
  const f = setup(t);
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'driver',kitchen:{printerName:'EPSON TM-T20',width:58,mode:'driver'}});
  await f.service.print(sample);
  assert.equal(f.jobs.length,1);
});
test('partial retry after app restart sends only the missing copy, despite updated timestamp', async t => {
  let attempt = 0;
  const f = setup(t, cb => cb(++attempt !== 2, 'Offline'));
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'driver',kitchen:{printerName:'OneNote (Desktop)',width:80,mode:'driver'}});
  const first = Buffer.concat([sample,Buffer.from('14/10/2026, 14:00:00\n')]);
  const retry = Buffer.concat([sample,Buffer.from('14/10/2026, 14:02:00\n')]);
  await assert.rejects(f.service.print(first),/Cozinha.*Offline/);
  await createPrintingService(f.options).print(retry);
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['EPSON TM-T20','OneNote (Desktop)','OneNote (Desktop)']);
  // Once complete, a deliberate reprint can print both copies again.
  await f.service.print(retry);
  assert.equal(f.jobs.length,5);
});
test('cashier failure does not prevent kitchen copy; retry skips accepted kitchen', async t => {
  let attempt = 0;
  const f = setup(t, cb => cb(++attempt !== 1, 'Offline'));
  await f.service.save({printerName:'EPSON TM-T20',width:80,mode:'driver',kitchen:{printerName:'OneNote (Desktop)',width:80,mode:'driver'}});
  await assert.rejects(f.service.print(sample),/Caixa.*Offline/);
  await f.service.print(sample);
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['EPSON TM-T20','OneNote (Desktop)','EPSON TM-T20']);
});
test('disabled kitchen restores single-printer behavior; missing destination never reroutes', async t => {
  const f = setup(t);
  const config = {printerName:'EPSON TM-T20',width:80,mode:'driver',kitchen:{printerName:'OneNote (Desktop)',width:80,mode:'driver'}};
  await f.service.save(config);
  f.setPrinters([{name:'EPSON TM-T20',isDefault:true}]);
  await assert.rejects(f.service.print(sample), /não está instalada/);
  assert.equal(f.jobs.length,0);
  await f.service.save({...config,kitchen:null});
  await f.service.print(sample); assert.equal(f.jobs.length,1);
});

const manaReceipt = Buffer.from('\x1b@\x1ba\0\x1bE\x01(1) Pizza Tradicional Pequena\x1bE\0\n\x1ba\0\x1bE\x01                       R$ 30,00\x1bE\0\n\x1ba\0  + Frango com Catupiry (R$ 30,00)\n\x1ba\0\x1bE\x01(1) Refrigerante 1 L     R$ 10,00\x1bE\0\n\x1ba\0  + Coca-Cola Original\n','ascii');
function visibleRows(bytes) {
  return bytes.toString('ascii').replace(/\x1d[LW][\s\S]{2}|\x1b@|\x1b[!aEtG][\s\S]/g,'').split('\n').filter(Boolean);
}
test('Mana photo: quantity, full pizza name and amount share one line on 58 and 80 mm', () => {
  for (const width of [58,80]) {
    const result = layoutReceipt(manaReceipt,width), rows = visibleRows(result);
    assert.equal(rows.length,4);
    assert.match(rows[0],/^\(1\) Pizza Tradicional Pequena\s+R\$ 30,00$/);
    assert.match(rows[1],/^  \+ Frango com Catupiry\s+\(R\$ 30,00\)$/);
    assert.match(rows[2],/^\(1\) Refrigerante 1 L\s+R\$ 10,00$/);
    assert.ok(rows.every(r=>r.length <= (width === 58 ? 40 : 44)));
    assert.equal(result.includes(Buffer.from([27,33,1])),width === 58);
    assert.deepEqual(layoutReceipt(result,width), result, 'layout is stable when printed again');
  }
});
test('layout never interprets line breaks or fake item text inside raster pixels', () => {
  const pixels=Buffer.from('\n(1) Pizza\n R$ 20,00\n','ascii');
  const raster=Buffer.concat([Buffer.from([29,118,48,0,1,0,pixels.length,0]),pixels]);
  assert.deepEqual(layoutReceipt(raster,58),raster);
});
test('cashier 80 mm retains amounts and kitchen 58 mm retains only preparation items', async t => {
  const f=setup(t); f.setPrinters([{name:'Caixa'},{name:'Cozinha'}]);
  await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:{printerName:'Cozinha',width:58,mode:'raw'}});
  await f.service.print(manaReceipt);
  assert.equal(f.raw.length,2);
  assert.match(visibleRows(f.raw[0][0])[0],/Pizza Tradicional Pequena\s+R\$ 30,00/);
  assert.equal(visibleRows(f.raw[1][0])[0],'(1) Pizza Tradicional Pequena');
  assert.doesNotMatch(f.raw[1][0].toString('ascii'),/R\$/);
  assert.equal(visibleRows(f.raw[0][0])[0].length,38);
  assert.ok(visibleRows(f.raw[1][0]).every(row=>row.length<=40));
});

test('addresses use legible 80 mm and compact 58 mm sizes without enlarging pickup labels', () => {
  const text = 'Entrega: Avenida Governador Carlos Lindenberg, 1234, Bloco B, Parque Vitoria, Sao Luis - MA, CEP 65000-000';
  const bytes = Buffer.from('\x1b@' + text + '\nTotal: R$ 50,00\n');
  const wide = receiptDocument(bytes,80), narrow = receiptDocument(bytes,58);
  assert.match(wide, /class="line address"/);
  assert.match(wide, /font-size:15px[^>]*>Entrega:/);
  assert.ok(wide.includes(text));
  assert.match(narrow, /font-size:12.5px[^>]*>Entrega:/);
  assert.doesNotMatch(receiptDocument(Buffer.from('Entrega: Retirada no local\n'),80), /class="line address"/);
  for (const width of [58,80]) {
    const raw = thermalReceipt(bytes,width);
    assert.ok(!raw.includes(Buffer.from([29,118,48])), 'address must never become a clipped raster');
    const rows = visibleRows(raw);
    assert.equal(rows.slice(0,-1).join(' '),text);
    assert.ok(rows.slice(0,-1).every(row=>row.length <= (width === 58 ? 30 : 44)));
    assert.match(rows.at(-1),/^Total:\s+R\$ 50,00$/);
    assert.ok(raw.includes(Buffer.from([27,33,8])), 'normal size, bold body font');
    assert.ok(!raw.includes(Buffer.from([27,33,24])), 'no enlarged address');
  }
});

test('80 mm headings grow vertically and reset before body text; 58 mm retains native height', () => {
  const bytes = Buffer.from('\x1b@\x1ba\0\x1bE\x01Cliente\x1bE\0\nNome: Cliente Teste\nItens\nPagamento\n');
  const wide = thermalReceipt(bytes,80), narrow = thermalReceipt(bytes,58);
  assert.equal(wide.toString('ascii').split('\x1b!\x18').length - 1,3);
  assert.match(wide.toString('ascii'), /\x1b!\x08(?:\x1b[EG][\s\S])*Nome: Cliente Teste/);
  assert.ok(!narrow.includes(Buffer.from([27,33,24])));
  assert.match(receiptDocument(bytes,80), /class="line heading"[^>]*><span style="font-weight:900;font-size:18px/);
  assert.doesNotMatch(receiptDocument(bytes,58), /class="line heading"/);
});

 test('long customer names and right-aligned amounts stay inside safe native columns', () => {
  const name = 'Nome: Cliente Teste Com Sobrenome Muito Longo Para Conferencia';
  const bytes = Buffer.from('\x1b@' + name + '\n(1) Media                   R$ 37,00\nSubtotal: R$ 37,00\nTaxa de entrega: R$ 5,00\nTotal: R$ 42,00\n');
  for (const width of [58,80]) {
    const rows = visibleRows(thermalReceipt(bytes,width));
    assert.ok(rows.every(row=>row.length <= (width === 58 ? 30 : 44)));
    const firstItem = rows.findIndex(row=>row.startsWith('(1)'));
    assert.equal(rows.slice(0,firstItem).join(' '),name);
    assert.match(rows.at(-1),/Total:\s+R\$ 42,00$/);
    assert.equal(rows.filter(row=>/R\$/.test(row)).length,4);
  }
});

test('Talentos: item, flavor and total cents retain a dedicated right gutter', () => {
  const receipt = Buffer.from('(1) Media                   R$ 37,00\n  + Frango Com Catupiry (R$ 18,50)\n  + Calabresa (R$ 18,50)\nSubtotal: R$ 37,00\nTaxa de entrega: R$ 10,00\nTotal: R$ 47,00\n');
  for (const width of [58,80]) {
    const rows = visibleRows(thermalReceipt(receipt,width));
    assert.equal(rows.length,6);
    assert.deepEqual(rows.map(r=>r.match(/R\$ [\d.,]+/)[0]), ['R$ 37,00','R$ 18,50','R$ 18,50','R$ 37,00','R$ 10,00','R$ 47,00']);
    for (const r of rows) assert.ok(r.length <= (width === 58 && r.includes('Frango') ? 38 : width === 58 ? 28 : 38), r);
  }
});

test('JR photo: long preparation items wrap in readable type instead of shrinking',()=>{
  const name='(1) Smash Salada + R$ 18,99 Leve Outro Item';
  const bytes=Buffer.from('Itens\n'+name+'\n  + Sem cebola, com molho separado\n-------------------------------\nPagamento\n');
  for(const width of [58,80]){
    const html=receiptDocument(bytes,width);
    const rows=[...html.matchAll(/<div class="line[^\"]* preparation"[^>]*>(.*?)<\/div>/g)].map(m=>m[1]);
    assert.ok(rows.length>=2);
    assert.ok(html.includes(name),'currency inside a product name remains part of its name');
    assert.doesNotMatch(html,/class="line amount-row preparation"/);
    for(const row of rows){
      const font=width===58?12.5:row.includes(name)?16:15;
      for(const size of row.matchAll(/font-size:([\d.]+)px/g)) assert.equal(Number(size[1]),font);
    }
    assert.match(html,/\.preparation\{white-space:normal;overflow-wrap:break-word/);
    const raw=thermalReceipt(Buffer.from(name+'\n'),width);
    const lines=visibleRows(raw);assert.equal(lines.join(' '),name);assert.ok(lines.every(r=>r.length<=(width===58?30:44)));
    assert.ok(!raw.includes(Buffer.from([27,33,9])),'kitchen name must use normal native font');
  }
});

for(const mode of ['driver','raw']) test('only Talentos pizzas receives a complete kitchen copy with '+mode,async t=>{
  const f=setup(t);f.setPrinters([{name:'Caixa'},{name:'Cozinha'}]);
  await f.service.save({printerName:'Caixa',width:80,mode,kitchen:{printerName:'Cozinha',width:80,mode}});
  const receipt=kitchenOrder();
  await f.service.print(receipt,null,{restaurantSlug:'talentos-pizzas'});
  if(mode==='raw')assert.deepEqual(f.raw[0][0],f.raw[1][0]);else assert.equal(f.windows[0].html,f.windows[1].html);
  for(const slug of [undefined,'outra-loja','talentos-pizzas-2']){
    await f.service.print(receipt,'Cozinha',{restaurantSlug:slug});
    const copy=mode==='raw'?f.raw.at(-1)[0].toString('ascii'):f.windows.at(-1).html;
    assert.doesNotMatch(copy,/Nome:|Forma de Pagamento:|Subtotal:/);
  }
  await f.service.print(receipt,'Cozinha',{restaurantSlug:'talentos-pizzas'});
  const complete=mode==='raw'?f.raw.at(-1)[0].toString('ascii'):f.windows.at(-1).html;
  assert.match(complete,/Nome:/);assert.match(complete,/Subtotal:/);
});

 test('driver keeps item names together instead of applying native column wrapping',()=>{
 const bytes=Buffer.from('Itens\n(1) Pizza Media\n                       R$ 37,00\n  1/2 Calabresa\n  1/2 Portuguesa\n(1) Refrigerante 1 L     R$ 12,00\n  + Coca-Cola (R$ 12,00)\n-------------------------------\n');
 for(const width of [58,80]) { const html=receiptDocument(bytes,width); assert.match(html,/>\(1\) Pizza Media<\/span>/); assert.match(html,/>\(1\) Refrigerante 1 L<\/span>/); assert.match(html,/1\/2 Calabresa/); assert.match(html,/1\/2 Portuguesa/); assert.match(html,/R\$ 37,00/); assert.match(html,/R\$ 12,00/); }
 });

test('four destinations preserve existing settings and resume only failed copies',async t=>{
 const f=setup(t);f.setPrinters(['Caixa','Cozinha','Bar','Expedição'].map(name=>({name})));
 const extra=(printerName,receipt)=>({printerName,width:58,mode:'raw',receipt});
 await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:{printerName:'Cozinha',width:80,mode:'raw'},extras:[extra('Bar','kitchen'),extra('Expedição','full')]});
 let fail=true;const sent=[];f.options.rawPrint=async(bytes,name)=>{if(name==='Bar'&&fail)throw Error('Sem conexão');sent.push(name);};
 const service=createPrintingService(f.options);await assert.rejects(service.print(kitchenOrder()),/Sem conexão/);assert.deepEqual(sent,['Caixa','Cozinha','Expedição']);
 fail=false;await service.print(kitchenOrder());assert.deepEqual(sent,['Caixa','Cozinha','Expedição','Bar']);assert.equal(service.settings().extras.length,2);
 await assert.rejects(service.save({...service.settings(),extras:[extra('Bar','full'),extra('Bar','full'),extra('Bar','full')]}),/única vez/);
});
test('duplicate extra destination sends a single copy',async t=>{
 const f=setup(t);f.setPrinters([{name:'Caixa'}]);await f.service.save({printerName:'Caixa',width:80,mode:'raw',kitchen:null,extras:[{printerName:'Caixa',width:58,mode:'raw',receipt:'kitchen'}]});await f.service.print(kitchenOrder());assert.equal(f.raw.length,1);assert.match(f.raw[0][0].toString('ascii'),/Cliente/);
});

test('printer test sends one short page per destination, even for overlapping clicks', async t => {
  const f = setup(t);
  f.setPrinters([{ name: 'Caixa' }, { name: 'Cozinha' }]);
  await f.service.save({ printerName: 'Caixa', width: 80, mode: 'auto', kitchen: { printerName: 'Cozinha', width: 58, mode: 'driver' } });
  await Promise.all([f.service.test(), f.service.test()]);
  assert.deepEqual(f.jobs.map(job => job.deviceName), ['Caixa', 'Cozinha']);
  for (const [i, width] of [80, 58].entries()) {
    const job = f.jobs[i];
    assert.deepEqual(job.pageSize, { width: width * 1000, height: 40000 });
    assert.deepEqual(job.pageRanges, [{ from: 0, to: 0 }]);
    assert.equal(job.copies, 1);
    assert.ok(f.windows[i].html.includes('size:' + width + 'mm 40mm'));
  }
  await f.service.print(sample, 'Caixa');
  assert.equal(f.jobs[2].pageRanges, undefined);
});

test('direct printer test sends only a small native ticket and one cut', async t => {
  const f = setup(t);
  await f.service.save({ printerName: 'EPSON TM-T20', width: 58, mode: 'raw' });
  await f.service.test();
  assert.equal(f.jobs.length, 0);
  assert.equal(f.raw.length, 1);
  assert.equal(f.raw[0][0].toString('ascii'), '\x1b@\x1ba\x01MyDelivery\nTeste de impressao\n\n\n\x1dV\x01');
});

test('dedicated fiscal queue receives one authorized document; all order paths exclude it',async t=>{
  const f=setup(t);
  f.setPrinters([{name:'CAIXA',isDefault:true},{name:'PIZZARIA'}]);
  const fiscal={printerName:'CAIXA',width:80};
  const cfg={printerName:'PIZZARIA',width:80,mode:'driver',fiscal};
  assert.equal(f.service.settings().fiscal,null);
  await f.service.save(cfg);
  const since=f.service.settings().fiscal.since;
  assert.ok(since>0);
  const raw=Buffer.from('Pedido #123\nItens\n(1) Pizza\nDANFE NFC-e\nDocumento auxiliar da NFC-e\nPROTOCOLO DE TESTE\nPowered By: MyDelivery\n');
  await f.service.print(raw,'CAIXA');
  await f.service.test();
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['PIZZARIA','PIZZARIA']);
  assert.doesNotMatch(f.windows[0].html,/PROTOCOLO DE TESTE/);
  assert.match(f.windows[0].html,/Pizza/);
  const note={key:'1'.repeat(44),environment:'1',protocol:'123',qr:'https://example.org/?p=abc',issuer:'Teste & Cia',number:'10',total:'20',
    items:[{name:'Pizza',price:'20',total:'20',quantity:'1',unit:'UN'}],payments:[{type:'17',amount:'20'}]};
  await f.service.invoice(note,async()=>true);
  await f.service.invoice(note,async()=>false);
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['PIZZARIA','PIZZARIA','CAIXA']);
  assert.equal(f.jobs[2].copies,1);
  assert.match(f.windows[2].html,/Teste &amp; Cia/);
  assert.match(f.windows[2].html,/<svg/);
  assert.match(f.windows[2].html,/Pix/);
  await f.service.save({...cfg,printerName:'CAIXA',kitchen:{printerName:'PIZZARIA',width:80,mode:'driver'}});
  assert.equal(f.service.settings().fiscal.since,since);
  await f.service.print(raw);
  assert.equal(f.jobs.at(-1).deviceName,'PIZZARIA');
  f.setPrinters([{name:'PIZZARIA'}]);
  await f.service.print(raw);
  let claimed=false;
  await assert.rejects(f.service.invoice(note,async()=>{claimed=true;return true;}),/não está instalada/);
  assert.equal(claimed,false);
  assert.equal(f.jobs.at(-1).deviceName,'PIZZARIA');
  await f.service.save({...cfg,fiscal:null});
  assert.equal(f.service.settings().fiscal,null);
});

test('mixed ticket retains only assigned items and modifiers at each station, with no blank ticket',async t=>{
  const f=setup(t);
  const {namedProducts}=require('../station-routing');
  f.setPrinters(['CAIXA','PIZZARIA','COZINHA','BAR'].map(name=>({name})));
  const rules={categories:{1:'PIZZARIA',2:'COZINHA',3:'BAR'},products:{2:'COZINHA'},external:{'pizza especial':'PIZZARIA'},
    byName:namedProducts([{id:6,categoriaId:3,nome:'Suco'}]),fallback:''};
  await f.service.save({printerName:'PIZZARIA',mode:'auto',width:80,fiscal:{printerName:'CAIXA',width:80},routingUpdate:{slug:'maria-massas',rules}});
  let bytes='CODIGO DE COLETA IFOOD\n1234\nDELIVERY\nPedido 123\nCliente\nEntrega: Rua Um, 12\nNome: Teste\n--------------------------------\nItens\n'; const itemSpans=[];
  function item(name,productId,categoryId,extra){
    const start=bytes.length;bytes+='(1) '+name+' R$ 9,00\n'+(extra?'+ '+extra+'\n':'');
    itemSpans.push({name,productId,categoryId,start,end:bytes.length});
  }
  item('Pizza especial',null,null,'sem cebola');item('Entrada',2,1);item('Prato',3,2);item('Sobremesa',4,2);item('Suco',null,null,'sem gelo');
  const ctx={restaurantSlug:'maria-massas',orderId:123,itemSpans};
  await f.service.print(Buffer.from(bytes+'Pagamento\nTotal: R$ 45,00\n'),null,ctx);
  assert.deepEqual(f.raw.map(job=>job[1]),['PIZZARIA','COZINHA','BAR']);
  const [pizza,kitchen,bar]=f.rasters.map(job=>job.html);
  assert.match(pizza,/SETOR: PIZZARIA/);assert.match(pizza,/DELIVERY/);assert.doesNotMatch(pizza+kitchen+bar,/R\$|9,00|45,00|Pagamento/);
  assert.equal(pizza.split('Pizza especial').length,2);assert.doesNotMatch(pizza,/Nome:|Tipo: Pedido balcao/);
  assert.match(pizza,/sem cebola/);assert.doesNotMatch(pizza,/Prato|Sobremesa|Suco|Entrada|gelo|45,00/);
  assert.match(kitchen,/Entrada/);assert.match(kitchen,/Prato/);assert.match(kitchen,/Sobremesa/);assert.doesNotMatch(kitchen,/Suco|Pizza|gelo/);
  assert.match(kitchen,/Entrega: Rua Um, 12/);assert.doesNotMatch(kitchen,/45,00/);
  assert.doesNotMatch(pizza+bar,/Entrega: Rua Um|Nome: Teste/);
  assert.match(bar,/sem gelo/);assert.doesNotMatch(bar,/Prato|Pizza|Sobremesa|45,00/);
  await f.service.print(Buffer.from(bytes.slice(0,itemSpans[0].end)),null,{...ctx,itemSpans:itemSpans.slice(0,1)});
  assert.equal(f.raw.length,4);assert.equal(f.raw[3][1],'PIZZARIA');
  await assert.rejects(f.service.print(Buffer.from(bytes),null,{...ctx,itemSpans:[{...itemSpans[0],name:'Outro'}]}),/Outro/);
  await f.service.test('CAIXA',true);
  assert.equal(f.raw.length,5);assert.equal(f.raw[4][1],'CAIXA');
  assert.ok(f.raw[4][0].length<48);
  const saved=f.service.settings();
  const updated={...saved.routes['maria-massas'],receipts:{COZINHA:'kitchen',BAR:'full'}};
  await f.service.save({...saved,routingUpdate:{slug:'maria-massas',rules:updated}});
  const reopened=createPrintingService(f.options);
  await reopened.print(Buffer.from(bytes+'Pagamento\nTotal: R$ 45,00\n'),null,ctx);
  const [,,fullBar]=f.rasters.slice(-3).map(job=>job.html);
  assert.match(fullBar,/Entrega: Rua Um, 12/);assert.doesNotMatch(fullBar,/R\$|45,00/);
  assert.doesNotMatch(fullBar,/Pizza especial|Sobremesa/);
  assert.doesNotMatch(f.rasters.at(-2).html,/Entrega: Rua Um|45,00/);
});

test('station tickets feed to the blade once; driver pages omit transport-only whitespace', () => {
  const {stationReceipt}=require('../receipt-document');
  const order=Buffer.from('Pedido 8\nItens\n(1) Pizza R$ 25,00\n  + Manjericao\n');
  const cut=stationReceipt(Buffer.concat([order,Buffer.from('\x1ba\0\n\n\n\n\n\n\x1dV\x01')]),'Pizzaria');
  assert.ok(cut.subarray(-5).equals(Buffer.from('\n\x1dVB\0')));
  assert.doesNotMatch(cut.toString('ascii'),/\n\n/);
  assert.ok(!stationReceipt(order,'Pizzaria').includes(Buffer.from([29,86])));
  const padded=Buffer.concat([Buffer.from('\n\n'),order,Buffer.from('\n\n\n\n\n\n')]);
  assert.equal(receiptDocument(order),receiptDocument(padded));
  assert.match(receiptDocument(Buffer.from('Mesa 1\n\nItens\n')),/<div class="line"><br><\/div>/);
});

test('individual receipt content also applies without station routing', async t => {
  const f = setup(t);
  f.setPrinters([{name:'Principal'},{name:'Cozinha'}]);
  await f.service.save({
    printerName:'Principal', mode:'driver', width:80, mainReceipt:'kitchen',
    kitchen:{printerName:'Cozinha',width:58,mode:'driver',receipt:'full'}
  });
  const reopened = createPrintingService(f.options);
  await reopened.print(kitchenOrder());
  assert.doesNotMatch(f.windows[0].html,/Nome:|Subtotal:/);
  assert.match(f.windows[1].html,/Nome:/);
  assert.match(f.windows[1].html,/Subtotal:/);
  await reopened.print(kitchenOrder(),null,{target:'cashier',report:true});
  assert.match(f.windows[2].html,/Subtotal:/);
});

test('filtered full cashier copy accompanies only selected channels alongside six production printers', async t=>{
  const f=setup(t);
  const sectors=['Pizzaria','Cozinha','Bar','Grelha','Entradas','Doces'];
  f.setPrinters([...sectors,'Caixa'].map(name=>({name})));
  const rules={byName:{},products:{1:'Pizzaria'},categories:{},external:{},fallback:'Cozinha'};
  await f.service.save({printerName:'Pizzaria',width:80,mode:'raw',extras:sectors.slice(1).map(printerName=>({printerName,width:80,mode:'raw',receipt:'kitchen'})),routingUpdate:{slug:'loja',rules},fiscal:{printerName:'Caixa',width:80,channels:['ifood','delivery']}});
  const service=createPrintingService(f.options);
  const bytes=Buffer.from('Cliente\nEntrega: Rua Um\n------------\nItens\n(1) Pizza\n(1) Massa\n');
  const spans=['Pizza','Massa'].map((name,i)=>{const start=bytes.indexOf('(1) '+name);return {name,productId:i+1,start,end:start+name.length+5};});
  for(const channel of ['ifood','delivery','mesa','balcao','retirada','food99',undefined]){
    const before=f.jobs.length;
    await service.print(bytes,null,{restaurantSlug:'loja',orderChannel:channel,itemSpans:spans});
    const match=['ifood','delivery','retirada'].includes(channel);
    assert.equal(f.jobs.length-before,match?1:0);
    if(match){assert.equal(f.jobs.at(-1).deviceName,'Caixa');assert.match(f.windows.at(-1).html,/Rua Um/);assert.match(f.windows.at(-1).html,/Pizza/);assert.match(f.windows.at(-1).html,/Massa/);}
  }
});
test('table name has a centered bold line in both paper formats',()=>{
 for(const width of [58,80]){
   const bytes=Buffer.from('Cliente\nMesa: Mesa 1\n------------\nItens\n');
   const html=receiptDocument(bytes,width,true);
   assert.match(html,/text-align:center[^>]*><span style="font-weight:900[^>]*>Mesa 1/);
   const raw=thermalReceipt(bytes,width,true);
   assert.ok(raw.includes(Buffer.from([29,76,12,0])));
   assert.match(raw.toString('ascii'),/\x1ba\x01[^\n]*Mesa 1/);
 }
});

test('Maria Massas existing station setup sends one full delivery to caixa and the standard receipt layout to preparation',async t=>{
  const f=setup(t);
  f.setPrinters(['PIZZARIA','CAIXA','BAR'].map(name=>({name})));
  const rules={products:{1:'PIZZARIA',2:'BAR'},categories:{},external:{},byName:{},receipts:{}};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'auto',fiscal:{printerName:'CAIXA',width:80},routingUpdate:{slug:'maria-massas',rules}});
  const prefix='DELIVERY\nPedido 100\niFood #5074\nCliente\nNome: Cliente teste\nEntrega: Rua A, 123\n--------------------------------\nItens\n';
  const pizza='(1) Pizza Calabresa grande 35cm (8 fatias)\n                 R$ 69,00\n  + Sem cebola\n';
  const soda='(1) Refrigerante R$ 8,00\n';
  const bytes=Buffer.from(prefix+pizza+soda+'--------------------------------\nPagamento\nForma de Pagamento: PIX\n--------------------------------\nTotal: R$ 77,00\n');
  const itemSpans=[{productId:1,name:'Pizza',start:prefix.length,end:prefix.length+pizza.length},{productId:2,name:'Refrigerante',start:prefix.length+pizza.length,end:prefix.length+pizza.length+soda.length}];
  const context={restaurantSlug:'maria-massas',itemSpans};
  for (const orderChannel of ['delivery','retirada','ifood','mesa','balcao']) {
    const before=f.jobs.length;
    await f.service.print(bytes,null,{...context,orderChannel});
    assert.deepEqual(f.raw.slice(-2).map(job=>job[1]),['PIZZARIA','BAR']);
    const section=f.rasters.at(-2).html;
    assert.match(section, /font-weight:900[^>]*>\(1\) Pizza/);
    assert.doesNotMatch(section,/Rua A|Refrigerante|77,00/);
    assert.match(section,/Sem cebola/);
    assert.doesNotMatch(section+f.rasters.at(-1).html,/R\$|69,00|8,00|77,00/);
    if (['ifood','delivery','retirada'].includes(orderChannel)) {
      assert.equal(f.jobs.length,before+1); assert.equal(f.jobs.at(-1).deviceName,'CAIXA');
      const html=f.windows.at(-1).html;
      for(const value of ['Rua A, 123','Pizza Calabresa','Refrigerante','PIX','69,00','8,00','77,00']) assert.ok(html.includes(value));
    } else assert.equal(f.jobs.length,before);
  }
  await f.service.save({...f.service.settings(),routingUpdate:{slug:'maria-massas',rules:{...rules,cashierChannels:[]}}});
  assert.deepEqual(createPrintingService(f.options).settings().routes['maria-massas'].cashierChannels,[]);
  const before=f.jobs.length;
  await f.service.print(bytes,null,{...context,orderChannel:'delivery'});
  assert.equal(f.jobs.length,before);
  for (const width of [58,80]){
    const bytes=Buffer.from('Itens\n'+pizza);
    assert.equal(receiptDocument(bytes,width,true),receiptDocument(bytes,width));

  }
});

test('cashier prints even with no fiscal printer and a missing iFood item rule; retry only prints preparation',async t=>{
  const f=setup(t);
  f.setPrinters(['PIZZARIA','CAIXA'].map(name=>({name})));
  const rules={categories:{},products:{1:'PIZZARIA'},external:{},byName:{},receipts:{}};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'raw',routingUpdate:{slug:'maria-massas',rules}});
  const prefix='Cliente\nEntrega: Rua A\n--------------------------------\nItens\n';
  const bytes=Buffer.from(prefix+'(1) Pizza nova R$ 69,00\n');
  const context={restaurantSlug:'maria-massas',orderChannel:'ifood',orderId:100,itemSpans:[{name:'Pizza nova',start:prefix.length,end:bytes.length}]};
  await assert.rejects(f.service.print(bytes,null,context),/Pizza nova/);
  assert.deepEqual(f.jobs.map(j=>j.deviceName),['CAIXA']);
  assert.equal(f.service.settings().fiscal,null);
  await f.service.save({...f.service.settings(),routingUpdate:{slug:'maria-massas',rules:{...rules,external:{'pizza nova':'PIZZARIA'}}}});
  await createPrintingService(f.options).print(bytes,null,context);
  assert.deepEqual(f.raw.map(j=>j[1]),['PIZZARIA']);
  assert.equal(f.jobs.length,1);
});

test('channel controls deliver a single cashier copy and the chosen preparation or full content at each station', async t => {
  const f = setup(t);
  f.setPrinters(['CAIXA','COZINHA','PIZZARIA','BAR'].map(name=>({name})));
  const header = 'DELIVERY\nPedido 748\nCliente\nNome: Exemplo\nEntrega: Rua A, 90\n--------------------------------\nItens\n';
  const tail = '--------------------------------\nPagamento\nForma de Pagamento: PIX\n--------------------------------\nTotal: R$ 50,00\n';
  const spans=[];
  let body=header;
  for(const [index,name] of ['Pizza','Massa','Suco'].entries()){
    const start=body.length; body+='(1) '+name+' R$ 10,00\n  + Opcao '+name+'\n';
    spans.push({name,productId:index+1,start,end:body.length});
  }
  const bytes=Buffer.from(body+tail);
  const rules={categories:{},products:{1:'PIZZARIA',2:'COZINHA',3:'BAR'},external:{},byName:{},receipts:{COZINHA:'full'},
    cashierPrinter:'CAIXA',cashierChannels:['ifood','delivery'],
    channelReceipts:{ifood:{COZINHA:'whole',PIZZARIA:'off',BAR:'off'},delivery:{COZINHA:'sector',PIZZARIA:'sector',BAR:'sector'}}};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'raw',fiscal:{printerName:'CAIXA',width:80},routingUpdate:{slug:'maria-massas',rules}});
  const ctx={restaurantSlug:'maria-massas',itemSpans:spans,orderId:748};
  const service=createPrintingService(f.options);
  await service.print(bytes,null,{...ctx,orderChannel:'ifood'});
  assert.deepEqual(f.raw.map(job=>job[1]),['COZINHA']);
  const full=f.rasters[0].html;
  for(const text of ['Pedido 748','Rua A, 90','Pizza','Massa','Suco']) assert.ok(full.includes(text),text);
  assert.doesNotMatch(full,/R\$|PIX|50,00/);
  await service.print(bytes,null,{...ctx,orderChannel:'delivery'});
  assert.deepEqual(f.raw.slice(1).map(job=>job[1]),['PIZZARIA','COZINHA','BAR']);
  for(const [i,name] of ['Pizza','Massa','Suco'].entries()){
    const ticket=f.rasters[i+1].html;
    assert.ok(ticket.includes('Pedido 748') && ticket.includes('Opcao '+name));
    for(const other of ['Pizza','Massa','Suco'].filter(n=>n!==name)) assert.ok(!ticket.includes('Opcao '+other));
    assert.doesNotMatch(ticket,/Rua A|PIX|50,00/);
  }
  rules.channelReceipts.ifood.COZINHA='preparation';
  await service.save({...service.settings(),routingUpdate:{slug:'maria-massas',rules}});
  await service.print(bytes,null,{...ctx,orderChannel:'ifood'});
  const prep=f.rasters.at(-1).html;
  for(const name of ['Pedido 748','Pizza','Massa','Suco']) assert.ok(prep.includes(name));
  assert.doesNotMatch(prep,/Rua A|PIX|50,00/);
  assert.deepEqual(f.jobs.map(job=>job.deviceName),['CAIXA','CAIXA','CAIXA']);
  for(const win of f.windows.filter(w=>!f.rasters.some(r=>r.html===w.html))) for(const text of ['Rua A, 90','Pizza','Massa','Suco','PIX','50,00']) assert.ok(win.html.includes(text));
});

test('saved delivery destinations also receive pickup once, with per-printer pickup overrides', async t=>{
  const f=setup(t);
  f.setPrinters(['CAIXA','PIZZARIA','BAR'].map(name=>({name})));
  const rules={products:{},categories:{},byName:{},external:{},fallback:'BAR',
    cashierPrinter:'CAIXA',cashierChannels:['delivery'],channelReceipts:{delivery:{PIZZARIA:'whole',BAR:'off'}}};
  const config={printerName:'PIZZARIA',width:80,mode:'auto',routingUpdate:{slug:'maria-massas',rules}};
  await f.service.save(config);
  const reopened=createPrintingService(f.options);
  const bytes=Buffer.from('RETIRADA NO LOCAL\nPedido 110\nItens\n(1) Pizza Broto R$ 56,00\n  Opcao incluida: Nova York\n');
  const print=channel=>reopened.print(bytes,null,{restaurantSlug:'maria-massas',orderChannel:channel,orderId:110});
  for (const channel of ['retirada','delivery']) {
    const result=await print(channel);
    assert.deepEqual(result.printers,['PIZZARIA','CAIXA']);
  }
  rules.pickupCashier=false;
  rules.channelReceipts.retirada={PIZZARIA:'off',BAR:'preparation'};
  await f.service.save(config);
  assert.deepEqual((await print('retirada')).printers,['BAR']);
  assert.deepEqual((await print('delivery')).printers,['PIZZARIA','CAIXA']);
});

test('station copies preserve quantities, modifiers, notes and formatting without monetary amounts', () => {
  const {stationReceipt}=require('../receipt-document');
  const input=Buffer.from('Mesa: 04\nPedido 123\nItens\n\x1ba\0\x1bE\x01(1) Pizza 35cm    R$ 47,50\x1bE\0\n  1/2 Calabresa (R$ 23,00) - sem cebola\n  1/2 Portuguesa (R$ 24,50)\n  + Borda (R$ 5,00)\n  + R$ 7,00\n(2) Suco 600ml\n   R$ 12,00\n--------------------------------\nPagamento\nPIX\n--------------------------------\nTotal: R$ 71,50\n--------------------------------\n* Sem gelo *\n');
  const before=Buffer.from(input);
  for(const full of [false,true]) {
    const copy=stationReceipt(input,'Cozinha',full).toString('latin1');
    assert.doesNotMatch(copy,/R\$|PIX|Pagamento|Total|47,50|23,00|24,50|5,00|7,00|12,00|71,50/);
    for(const text of ['Mesa: 04','Pedido 123','\x1bE\x01(1) Pizza 35cm\x1bE\0','1/2 Calabresa - sem cebola','1/2 Portuguesa','+ Borda','(2) Suco 600ml','* Sem gelo *']) assert.ok(copy.includes(text),text);
  }
  assert.deepEqual(input,before);
});

test('only Maria Massas delivery cashier measures the full ticket through the footer', async t => {
  for (const width of [58,80]) {
    const f = setup(t);
    f.setPrinters([{name:'BAR'},{name:'CAIXA'}]);
    const rules = {products:{1:'BAR'},categories:{},external:{},byName:{},receipts:{},
      cashierPrinter:'CAIXA',cashierChannels:['ifood','delivery','retirada']};
    const prefix = 'DELIVERY\nPedido 162\nCliente\nEntrega: Rua A, 5 (802)\nReferencia: Ed. Azul perto da praca\n--------------------------------\nItens\n';
    const item = '(1) Pizza grande R$ 79,00\n';
    const bytes = Buffer.from(prefix + item + '--------------------------------\nPagamento\nPIX\n--------------------------------\nTotal: R$ 79,00\n--------------------------------\n* Localizador iFood: 123 | Telefone: 0800 000 0000 *\nPowered By: MyDelivery\n');
    const itemSpans = [{productId:1,name:'Pizza',start:prefix.length,end:prefix.length+item.length}];
    for (const slug of ['maria-massas','maria-massas-outra']) {
      await f.service.save({printerName:'BAR',width:80,mode:'driver',fiscal:{printerName:'CAIXA',width},routingUpdate:{slug,rules}});
      for (const orderChannel of ['ifood','delivery','retirada']) {
        const start = f.jobs.length;
        await f.service.print(bytes,null,{orderId:start+1,restaurantSlug:slug,orderChannel,itemSpans});
        assert.deepEqual(f.jobs.slice(start).map(j=>j.deviceName),['BAR','CAIXA']);
        const fit = slug === 'maria-massas' && orderChannel !== 'retirada';
        assert.deepEqual(f.jobs.at(-1).pageSize,fit ? {width:width*1000,height:Math.ceil(320*25400/96)+8000} : undefined);
        assert.deepEqual(f.jobs[start].pageSize,slug === 'maria-massas' ? {width:80000,height:Math.ceil(320*25400/96)+1000} : undefined);
        assert.equal(f.jobs.at(-1).pageRanges,undefined);
        assert.doesNotMatch(f.windows[start].html,/Ed\. Azul|Rua A/);
        const html=f.windows.at(-1).html;
        assert.equal(html.includes('123<br>Telefone: 0800'),fit);
        if (fit && width===58) assert.match(html,/font-size:12.5px[^>]*>\* Localizador iFood/);
        for (const part of ['Ed. Azul','802','79,00','Telefone: 0800','Powered By: MyDelivery']) assert.ok(html.includes(part),part);
      }
    }
  }
});

test('Maria Massas iFood raster cashier feeds 8 mm after the whole receipt in one job',async t=>{
  const f=setup(t);
  f.setPrinters([{name:'BAR'},{name:'CAIXA'}]);
  const rules={products:{1:'BAR'},categories:{},external:{},byName:{},receipts:{},
    cashierPrinter:'CAIXA',cashierChannels:['ifood'],channelReceipts:{ifood:{BAR:'off'}}};
  await f.service.save({printerName:'BAR',width:80,mode:'auto',kitchen:{printerName:'CAIXA',width:80,mode:'raw'},
    routingUpdate:{slug:'maria-massas',rules}});
  const bytes=Buffer.from('DELIVERY\nCliente\nEntrega: Rua A\nReferencia: Edificio Azul\nItens\n(1) Massa\nPagamento\nForma de Pagamento: PIX\nTotal: R$ 59,93\nLocalizador iFood: 123 | Telefone: 0800 000 0000\nPowered By: MyDelivery\n\x1dV\x01');
  await f.service.print(bytes,null,{restaurantSlug:'maria-massas',orderChannel:'ifood',orderId:164});
  assert.deepEqual(f.raw.map(r=>r[1]),['CAIXA']);
  assert.equal(f.rasters[0].height,320+Math.ceil(8*96/25.4));
  assert.equal(f.rasters[0].cut,true);
  assert.match(f.rasters[0].html,/Referencia: Edificio Azul[\s\S]*PIX[\s\S]*59,93[\s\S]*Telefone: 0800[\s\S]*Powered By/);
});

test('Maria Massas: one closing and one table report go only to the cashier even if it also prints NFC-e', async t => {
  const f = setup(t);
  f.setPrinters(['PIZZARIA','CAIXA','BAR'].map(name=>({name})));
  const rules = {products:{1:'PIZZARIA',2:'BAR'},categories:{},external:{},byName:{},receipts:{},cashierChannels:[]};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'auto',fiscal:{printerName:'CAIXA',width:58},
    routingUpdate:{slug:'maria-massas',rules}});
  const service = createPrintingService(f.options);
  for (const [target,title] of [['cashier','FECHAMENTO DE CAIXA'],['all','RESUMO DA COMANDA']]) {
    const receipt = Buffer.from(title+'\nTOTAL: R$ 80,00\n');
    const result = await service.print(receipt,null,{restaurantSlug:'maria-massas',report:true,target});
    assert.equal(result.printerName,'CAIXA');
    assert.ok(f.windows.at(-1).html.includes(title));
    assert.match(f.windows.at(-1).html,/80,00/);
    assert.equal(f.jobs.at(-1).pageSize.width,58000);
  }
  assert.deepEqual(f.jobs.map(job=>job.deviceName),['CAIXA','CAIXA']);
  assert.equal(f.raw.length,0);
  assert.equal(service.settings().printerName,'PIZZARIA');
  assert.deepEqual(service.settings().routes['maria-massas'].cashierChannels,[]);
});

test('Maria Massas: honor the named cashier and never fall back to a production station or default', async t => {
  const f = setup(t);
  const devices = ['PIZZARIA','CAIXA','BALCAO 2'].map(name=>({name,isDefault:name==='PIZZARIA'}));
  f.setPrinters(devices);
  const rules={cashierPrinter:'BALCAO 2',products:{},categories:{},external:{},byName:{},fallback:'PIZZARIA'};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'auto',fiscal:{printerName:'CAIXA',width:80},
    routingUpdate:{slug:'maria-massas',rules}});
  const print = () => f.service.print(sample,null,{restaurantSlug:'maria-massas',report:true,target:'cashier'});
  await print();
  f.setPrinters(devices.slice(0,2));
  await assert.rejects(print(),/impressora|caixa/i);
  assert.deepEqual(f.jobs.map(job=>job.deviceName),['BALCAO 2']);
});

test('Other stores still protect station printers from cashier reports', async t => {
  const f = setup(t);
  f.setPrinters(['PIZZARIA','CAIXA'].map(name=>({name})));
  const rules={cashierPrinter:'CAIXA',products:{},categories:{},external:{},byName:{},fallback:'PIZZARIA'};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'auto',routingUpdate:{slug:'outra',rules}});
  await assert.rejects(f.service.print(sample,null,{restaurantSlug:'outra',report:true,target:'cashier'}),/reservada/);
  assert.equal(f.jobs.length+f.raw.length,0);
});

test('Maria Massas: a legacy cashier name can differ in case, never guess a different device', async t => {
  const f = setup(t);
  f.setPrinters([{name:'PIZZARIA',isDefault:true},{name:'Caixa'}]);
  const rules = {products:{},categories:{},external:{},byName:{},fallback:'PIZZARIA',cashierChannels:[]};
  await f.service.save({printerName:'PIZZARIA',width:80,mode:'auto',routingUpdate:{slug:'maria-massas',rules}});
  const report = () => f.service.print(sample,null,{restaurantSlug:'maria-massas',report:true,target:'cashier'});
  await report();
  f.setPrinters([{name:'PIZZARIA',isDefault:true},{name:'Caixa 2'}]);
  await assert.rejects(report(),/caixa não encontrada/);
  assert.deepEqual(f.jobs.map(job=>job.deviceName),['Caixa']);
});
