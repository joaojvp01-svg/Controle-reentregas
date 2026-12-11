// API única do Controle de Reentregas (Vercel Serverless + Upstash Redis)
// Todas as rotas: /api/<acao>  (ex.: /api/login, /api/list?m=2026-11)
const crypto = require('crypto');
const { getRedis } = require('../lib/redis');
const { storeImage, readImage } = require('../lib/blob');
const ITENS_PADRAO = require('../lib/itens-padrao.json');

const SECRET = () => process.env.AUTH_SECRET || process.env.ADMIN_PASSWORD || 'troque-este-segredo';
const TTL_HORAS = 14;

// ---------- utilitários ----------
function sign(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const h = crypto.createHmac('sha256', SECRET()).update(b).digest('base64url');
  return b + '.' + h;
}
function verify(tok) {
  if (!tok || !tok.includes('.')) return null;
  const [b, h] = tok.split('.');
  const hh = crypto.createHmac('sha256', SECRET()).update(b).digest('base64url');
  if (h.length !== hh.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hh))) return null;
  try { const p = JSON.parse(Buffer.from(b, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
const P = (v) => { if (v == null) return null; if (typeof v === 'string') { try { return JSON.parse(v); } catch { return v; } } return v; };
const S = (v) => JSON.stringify(v);
const newId = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const monthOf = (d) => (d || '').slice(0, 7);
const nowISO = () => new Date().toISOString();

async function hm(r, key, fields) {
  if (!fields.length) return [];
  const out = [];
  for (let i = 0; i < fields.length; i += 1000) {
    const part = fields.slice(i, i + 1000);
    const res = await r.hmget(key, ...part);
    if (Array.isArray(res)) out.push(...res);
    else if (res && typeof res === 'object') out.push(...part.map((f) => (f in res ? res[f] : null)));
    else out.push(...part.map(() => null));
  }
  return out;
}

const DEFAULT_CFG = {
  motivosReentrega: [
    'FALTA DE TEMPO HÁBIL', 'LOCAL FECHADO', 'CLIENTE AUSENTE', 'FORA DE ROTA', 'DESACORDO COMERCIAL',
    'PEDIDO NÃO REALIZADO', 'CLIENTE RECUSOU O PEDIDO', 'DIVERGÊNCIA NO PEDIDO', 'RESTRIÇÃO DE VEÍCULO',
    'SEM ESPAÇO PARA RECEBIMENTO', 'SEM LOCAL PARA ESTACIONAR', 'SEM AGENDAMENTO', 'ENDEREÇO INCORRETO',
    'FALTA DE MERCADORIA', 'MERCADORIA AVARIADA', 'NÃO COUBE NO VEÍCULO', 'VEÍCULO QUEBROU', 'NÃO SAIU DO CD',
    'CLIMA', 'MOTORISTA NÃO QUIS AGUARDAR', 'DUPLICADO', 'OUTROS'
  ],
  motivosNFD: ['AVARIA', 'FALTA', 'AVARIA/FALTA', 'DEVOLUÇÃO', 'OUTROS'],
  motivosOcorrencia: ['AVARIA', 'FALTA', 'AVARIA/FALTA', 'SOBRA', 'DEVOLUÇÃO', 'DESCONTO', 'VALIDADE', 'OUTROS'],
  transportadoras: ['DESCALVADO', 'FULL FLEX', 'PET SUPPLIES', 'FRETESAVING', '3ZX', 'ENZO', 'EZX', 'ICE BOYS'],
  conferentes: [],
  turnos: ['1°', '2°', '3°'],
  // Faixas de horário para sugerir o turno automaticamente (HH:MM)
  turnoHoras: { '1°': ['06:00', '14:20'], '2°': ['14:20', '22:00'], '3°': ['22:00', '06:00'] },
  metaReentrega: 3, // % máximo de reentrega por motorista
  minEntregasMeta: 10 // nº mínimo de NFs entregues para o motorista entrar no ranking
};

async function getCfg(r) {
  const c = P(await r.get('cfg')) || {};
  return { ...DEFAULT_CFG, ...c };
}

// Snapshot dos dados do consolidado dentro do registro
// layout do array fat: [canal, transp, razao, fantasia, pedido, dtFat, pesoBruto, valor, rep, cidade, bairro]
function applyFat(rec, f, forceCanal) {
  if (!f) { rec.cruzado = false; return rec; }
  rec.cruzado = true;
  rec.canalFat = f[0];
  if (!rec.canal || forceCanal || rec.canalAuto !== false) rec.canal = f[0];
  rec.transpFat = f[1];
  rec.cliente = f[2] || f[3] || rec.cliente;
  rec.pedido = f[4] || rec.pedido;
  rec.dtFat = f[5] || rec.dtFat;
  rec.pesoNF = f[6];
  rec.valorNF = f[7];
  rec.rep = f[8] || rec.rep;
  rec.cidade = f[9] || rec.cidade;
  rec.bairro = f[10] || rec.bairro;
  if (rec.valor == null || rec.valor === '') rec.valor = f[7];
  if (rec.peso == null || rec.peso === '') rec.peso = f[6];
  if (!rec.transportadora) rec.transportadora = f[1];
  return rec;
}

async function indexAdd(r, items) {
  // items: [{nf, ref}] ref = "m|id"
  const nfs = [...new Set(items.map((i) => String(i.nf)))];
  const cur = await hm(r, 'nfidx', nfs);
  const map = {};
  nfs.forEach((nf, i) => { map[nf] = P(cur[i]) || []; });
  items.forEach((i) => { const a = map[String(i.nf)]; if (!a.includes(i.ref)) a.push(i.ref); });
  const upd = {}; nfs.forEach((nf) => { upd[nf] = S(map[nf]); });
  await hsetChunk(r, 'nfidx', upd);
}
async function indexRemove(r, nf, ref) {
  const a = P(await r.hget('nfidx', String(nf))) || [];
  const b = a.filter((x) => x !== ref);
  if (b.length) await r.hset('nfidx', { [String(nf)]: S(b) }); else await r.hdel('nfidx', String(nf));
}
async function hsetChunk(r, key, obj) {
  const ks = Object.keys(obj);
  for (let i = 0; i < ks.length; i += 1000) {
    const part = {}; ks.slice(i, i + 1000).forEach((k) => { part[k] = obj[k]; });
    await r.hset(key, part);
  }
}

async function saveRecords(r, recs) {
  // grava em lote, agrupando por mês; atualiza meses, índice e pendências
  const byM = {};
  for (const rec of recs) { const m = monthOf(rec.data); (byM[m] = byM[m] || {})[rec.id] = S(rec); }
  for (const m of Object.keys(byM)) await hsetChunk(r, 'reg:' + m, byM[m]);
  const ms = Object.keys(byM); if (ms.length) await r.sadd('months', ...ms);
  await indexAdd(r, recs.map((x) => ({ nf: x.nf, ref: monthOf(x.data) + '|' + x.id })));
  const pend = {}; const notPend = [];
  for (const x of recs) { if (x.status === 'PENDENTE') pend[x.id] = monthOf(x.data); else notPend.push(x.id); }
  if (Object.keys(pend).length) await hsetChunk(r, 'pend', pend);
  for (let i = 0; i < notPend.length; i += 500) await r.hdel('pend', ...notPend.slice(i, i + 500));
  // em revisão (devolvidos à operação)
  const rev = {}; const notRev = [];
  for (const x of recs) { if (x.status === 'REVISAO') rev[x.id] = monthOf(x.data); else notRev.push(x.id); }
  if (Object.keys(rev).length) await hsetChunk(r, 'rev', rev);
  for (let i = 0; i < notRev.length; i += 500) await r.hdel('rev', ...notRev.slice(i, i + 500));
}

async function getRefs(r, refs) {
  // refs "m|id" -> registros
  const byM = {};
  refs.forEach((ref) => { const [m, id] = ref.split('|'); (byM[m] = byM[m] || []).push(id); });
  const out = [];
  for (const m of Object.keys(byM)) {
    const vals = await hm(r, 'reg:' + m, byM[m]);
    vals.forEach((v) => { const o = P(v); if (o) out.push(o); });
  }
  return out;
}

function clean(rec) {
  const allowed = ['id', 'tipo', 'canal', 'canalAuto', 'nf', 'data', 'hora', 'motivo', 'valor', 'peso', 'motorista', 'placa',
    'transportadora', 'conferente', 'turno', 'status', 'obs', 'nfd', 'dataEmissao', 'dataEntrega', 'orEntrada',
    'dataRetornoEstoque', 'canalReentrega', 'transpReentrega', 'respostaRevisao', 'descontoMotorista', 'fotoDoc', 'fotosAvaria', 'itens', 'cliente', 'rep', 'pedido', 'dtFat', 'cidade', 'bairro', 'origem', 'dataLanc', 'abaOrigem'];
  const o = {};
  for (const k of allowed) if (rec[k] !== undefined && rec[k] !== null && rec[k] !== '') o[k] = rec[k];
  if (o.nf != null) o.nf = String(o.nf).replace(/\D/g, '').replace(/^0+/, '');
  ['valor', 'peso'].forEach((k) => { if (o[k] != null) { const n = Number(o[k]); o[k] = isFinite(n) ? n : undefined; } });
  if (o.descontoMotorista && !['TOTAL', 'PARCIAL', 'SEM DESCONTO'].includes(o.descontoMotorista)) delete o.descontoMotorista;
  if (o.canalReentrega && !['VD', 'VET'].includes(o.canalReentrega)) delete o.canalReentrega;
  if (o.transpReentrega != null) o.transpReentrega = String(o.transpReentrega).trim().toUpperCase().slice(0, 60);
  if (o.fotoDoc && typeof o.fotoDoc !== 'string') delete o.fotoDoc;
  if (o.itens) {
    o.itens = (Array.isArray(o.itens) ? o.itens : []).filter((x) => x && x.cod).slice(0, 60).map((x) => ({
      cod: String(x.cod).slice(0, 40), desc: String(x.desc || '').slice(0, 200), qtd: Math.max(0, Number(x.qtd) || 0),
      peso: x.peso == null ? null : Number(x.peso) || null, fotos: (Array.isArray(x.fotos) ? x.fotos : []).filter((u) => typeof u === 'string').slice(0, 10)
    }));
    if (!o.itens.length) delete o.itens;
  }
  if (o.fotosAvaria) { o.fotosAvaria = (Array.isArray(o.fotosAvaria) ? o.fotosAvaria : []).filter((f) => f && typeof f.url === 'string').slice(0, 20).map((f) => ({ url: f.url, desc: String(f.desc || '').slice(0, 300) })); if (!o.fotosAvaria.length) delete o.fotosAvaria; }
  return o;
}

// ---------- handler ----------
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const url = new URL(req.url, 'http://x');
  const action = (url.pathname.replace(/^\/api\/?/, '').split('/')[0]) || url.searchParams.get('a') || '';
  const q = Object.fromEntries(url.searchParams.entries());
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); };

  let r;
  try { r = getRedis(); } catch (e) { return send(500, { error: 'Banco não configurado: ' + e.message }); }

  try {
    // ---- login (público) ----
    if (action === 'login') {
      const { perfil, usuario, senha } = body;
      if (perfil === 'adm') {
        if (!process.env.ADMIN_USER || !process.env.ADMIN_PASSWORD) return send(500, { error: 'ADMIN_USER/ADMIN_PASSWORD não configurados na Vercel' });
        if (String(usuario || '').trim().toLowerCase() !== process.env.ADMIN_USER.toLowerCase() || senha !== process.env.ADMIN_PASSWORD) return send(401, { error: 'Usuário ou senha inválidos' });
        const nome = String(body.nome || usuario).trim().toUpperCase();
        return send(200, { token: sign({ r: 'adm', n: nome, exp: Date.now() + TTL_HORAS * 3600e3 }), perfil: 'adm', nome });
      }
      const nome = String(usuario || '').trim().toUpperCase();
      if (!nome) return send(400, { error: 'Informe seu nome' });
      if (process.env.OPER_PASSWORD && senha !== process.env.OPER_PASSWORD) return send(401, { error: 'Senha da operação inválida' });
      return send(200, { token: sign({ r: 'op', n: nome, exp: Date.now() + TTL_HORAS * 3600e3 }), perfil: 'op', nome });
    }

    // ---- foto (Blob privado): <img src="/api/foto?p=...&t=TOKEN"> ----
    if (action === 'foto') {
      if (!verify(q.t || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''))) { res.statusCode = 401; return res.end('Sem acesso'); }
      const p = String(q.p || '');
      if (!/^reentregas\/[\w./-]+$/.test(p)) { res.statusCode = 400; return res.end('Foto inválida'); }
      const result = await readImage(p, req.headers['if-none-match'] || undefined);
      if (!result) { res.statusCode = 404; return res.end('Foto não encontrada'); }
      res.setHeader('Cache-Control', 'private, max-age=86400');
      if (result.blob && result.blob.etag) res.setHeader('ETag', result.blob.etag);
      if (result.statusCode === 304) { res.statusCode = 304; return res.end(); }
      if (result.statusCode !== 200) { res.statusCode = 404; return res.end('Foto não encontrada'); }
      res.setHeader('Content-Type', result.blob.contentType || 'image/jpeg');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const buf = Buffer.from(await new Response(result.stream).arrayBuffer());
      res.statusCode = 200; return res.end(buf);
    }

    const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = verify(tok);
    if (!user) return send(401, { error: 'Sessão expirada. Entre novamente.' });
    const isAdm = user.r === 'adm';
    const needAdm = () => { if (!isAdm) { send(403, { error: 'Apenas ADM' }); return true; } return false; };

    switch (action) {
      case 'bootstrap': {
        const lite = q.lite === '1';
        const [cfg, mot, meta, months, pendN, motMeta, itens, itensMeta, rotMeta, revN] = await Promise.all([
          getCfg(r), lite ? null : r.get('mot'), r.get('fatmeta'), r.smembers('months'), r.hlen('pend'), r.get('motmeta'), lite ? null : r.get('itens'), r.get('itensmeta'), r.get('rotmeta'), r.hlen('rev')
        ]);
        return send(200, { cfg, motoristas: lite ? undefined : P(mot) || [], motMeta: P(motMeta), itens: lite ? undefined : P(itens) || ITENS_PADRAO, itensMeta: P(itensMeta), rotMeta: P(rotMeta), fatMeta: P(meta), months: (months || []).sort(), pendentes: pendN || 0, revisao: revN || 0, user: { perfil: user.r, nome: user.n } });
      }
      case 'cfg': {
        if (needAdm()) return;
        const cfg = { ...(await getCfg(r)), ...body.cfg };
        await r.set('cfg', S(cfg));
        return send(200, { cfg });
      }
      case 'motoristas': {
        if (needAdm()) return;
        const lista = (body.motoristas || []).filter((m) => m && m.nome).slice(0, 5000);
        await r.set('mot', S(lista));
        const meta = { total: lista.length, ativos: lista.filter((m) => m.ativo !== false).length, arquivo: body.arquivo || '', atualizadoEm: nowISO(), por: user.n };
        await r.set('motmeta', S(meta));
        return send(200, { ok: true, n: lista.length, meta });
      }
      case 'itens': {
        if (needAdm()) return;
        const lista = (body.itens || []).filter((x) => Array.isArray(x) && x[0]).slice(0, 10000).map((x) => [String(x[0]).trim(), String(x[1] || '').trim(), x[2] == null || x[2] === '' ? null : Number(x[2])]);
        await r.set('itens', S(lista));
        const meta = { total: lista.length, arquivo: body.arquivo || '', atualizadoEm: nowISO(), por: user.n };
        await r.set('itensmeta', S(meta));
        return send(200, { meta });
      }
      case 'rot-upload': {
        // rows: [[nf, motorista, placa, transp, data]] ; stats: { 'AAAA-MM-DD': { MOTORISTA: { n, t } } }
        if (needAdm()) return;
        const obj = {};
        for (const row of body.rows || []) obj[String(row[0])] = S(row.slice(1));
        await hsetChunk(r, 'nfmot', obj);
        const st = body.stats || {}; const upd = {};
        Object.keys(st).forEach((d) => { if (/^\d{4}-\d{2}-\d{2}$/.test(d)) upd[d] = S(st[d]); });
        if (Object.keys(upd).length) await r.hset('rotstats', upd);
        if (body.fim) {
          const prev = P(await r.get('rotmeta')) || {};
          const dias = Object.keys(upd).sort();
          const meta = { de: [prev.de, dias[0]].filter(Boolean).sort()[0], ate: [prev.ate, dias[dias.length - 1]].filter(Boolean).sort().pop(), arquivo: body.arquivo, nfs: await r.hlen('nfmot'), atualizadoEm: nowISO(), por: user.n };
          await r.set('rotmeta', S(meta));
          return send(200, { meta });
        }
        return send(200, { n: Object.keys(obj).length });
      }
      case 'rot-stats': {
        const de = String(q.de || ''), ate = String(q.ate || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) return send(400, { error: 'Período inválido' });
        const dias = []; for (let d = new Date(de + 'T12:00:00Z'); d.toISOString().slice(0, 10) <= ate && dias.length < 800; d.setUTCDate(d.getUTCDate() + 1)) dias.push(d.toISOString().slice(0, 10));
        const vals = await hm(r, 'rotstats', dias); const out = {};
        dias.forEach((d, i) => { const v = P(vals[i]); if (v) out[d] = v; });
        return send(200, { stats: out, meta: P(await r.get('rotmeta')) });
      }
      case 'list': {
        const ms = String(q.m || '').split(',').filter(Boolean).slice(0, 36);
        const out = [];
        await Promise.all(ms.map(async (m) => {
          const h = await r.hgetall('reg:' + m);
          if (h) for (const v of Object.values(h)) { const o = P(v); if (o) out.push(o); }
        }));
        return send(200, { recs: out });
      }
      case 'revisao': {
        const h = (await r.hgetall('rev')) || {};
        const recs = await getRefs(r, Object.entries(h).map(([id, m]) => m + '|' + id));
        return send(200, { recs });
      }
      case 'pendentes': {
        const h = (await r.hgetall('pend')) || {};
        const refs = Object.entries(h).map(([id, m]) => m + '|' + id);
        const recs = await getRefs(r, refs);
        return send(200, { recs });
      }
      case 'upload': {
        const data = String(body.data || '');
        const m = data.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
        if (!m) return send(400, { error: 'Imagem inválida' });
        if (data.length > 4.2e6) return send(413, { error: 'Foto muito grande' });
        const url = await storeImage(data, m[1], m[2], `reentregas/${new Date().toISOString().slice(0, 7)}/${newId()}.jpg`);
        return send(200, { url });
      }
      case 'lookup': {
        const nf = String(q.nf || '').replace(/\D/g, '').replace(/^0+/, '');
        if (!nf) return send(400, { error: 'NF inválida' });
        const [f, idx, rot] = await Promise.all([r.hget('fat', nf), r.hget('nfidx', nf), r.hget('nfmot', nf)]);
        const hist = await getRefs(r, P(idx) || []);
        hist.sort((a, b) => (a.data + (a.hora || '')).localeCompare(b.data + (b.hora || '')));
        const meta = P(await r.get('fatmeta'));
        return send(200, { nf, fat: P(f), hist, rota: P(rot), base: meta ? { total: meta.total, de: meta.de, ate: meta.ate } : null });
      }
      case 'save': {
        let rec = clean(body.rec || {});
        if (!rec.nf || !rec.data || !rec.tipo) return send(400, { error: 'NF, data e tipo são obrigatórios' });
        const isNew = !rec.id;
        let old = null;
        if (!isNew) {
          old = P(await r.hget('reg:' + body.oldMonth, rec.id));
          if (!old) return send(404, { error: 'Registro não encontrado' });
          if (!isAdm && old.status !== 'REVISAO') return send(403, { error: 'Só o ADM edita lançamentos que não estão em revisão' });
          const novo = rec;
          rec = { ...old, ...novo };
          rec.editadoPor = user.n; rec.editadoEm = nowISO();
          if (body.reenviar) {
            // correção completa: fotos/itens/desconto valem como vieram do formulário
            ['fotoDoc', 'fotosAvaria', 'itens', 'descontoMotorista', 'obs', 'placa'].forEach((k) => { if (!(k in novo)) delete rec[k]; });
            rec.status = 'PENDENTE';
            if (rec.revisao) { rec.revisoes = [...(rec.revisoes || []).slice(-9), { ...rec.revisao, corrigidoPor: user.n, corrigidoEm: nowISO(), resposta: novo.respostaRevisao || '' }]; delete rec.revisao; }
            rec.corrigidoPor = user.n; rec.corrigidoEm = nowISO();
          } else if (!isAdm) rec.status = 'REVISAO';
          if (isAdm && !body.reenviar && rec.status !== old.status && rec.status !== 'PENDENTE' && rec.status !== 'REVISAO') { rec.aprovadoPor = user.n; rec.aprovadoEm = nowISO(); }
          if (old.nf !== rec.nf || monthOf(old.data) !== monthOf(rec.data)) {
            await r.hdel('reg:' + monthOf(old.data), old.id);
            await indexRemove(r, old.nf, monthOf(old.data) + '|' + old.id);
          }
        } else {
          rec.id = newId();
          rec.criadoPor = user.n; rec.criadoEm = nowISO();
          rec.origem = 'app';
          // entram como PENDENTE (ADM pode lançar já aprovado)
          if (!isAdm || !rec.status) rec.status = 'PENDENTE';
          if (rec.status === 'APROVADO') { rec.aprovadoPor = user.n; rec.aprovadoEm = nowISO(); }
        }
        const f = P(await r.hget('fat', rec.nf));
        applyFat(rec, f);
        if (!rec.canal) rec.canal = 'N/D';
        // por onde a reentrega segue: começa pelo canal da nota (promocional/sem canal: o ADM escolhe)
        if (isNew && rec.tipo === 'REENTREGA' && !rec.canalReentrega && (rec.canal === 'VD' || rec.canal === 'VET')) rec.canalReentrega = rec.canal;
        await saveRecords(r, [rec]);
        return send(200, { rec });
      }
      case 'status': {
        if (needAdm()) return;
        const { refs = [], status } = body; // refs "m|id"
        const motivo = String(body.motivo || body.motivoRecusa || '').slice(0, 120);
        const comentario = String(body.comentario || '').slice(0, 1000);
        if (!['APROVADO', 'RECUSADO', 'PENDENTE', 'REVISAO'].includes(status)) return send(400, { error: 'Status inválido' });
        if (status === 'REVISAO' && !motivo) return send(400, { error: 'Informe o motivo da devolução' });
        const recs = await getRefs(r, refs);
        recs.forEach((x) => {
          x.status = status;
          if (status === 'APROVADO') { x.aprovadoPor = user.n; x.aprovadoEm = nowISO(); delete x.motivoRecusa; delete x.comentarioRecusa; delete x.revisao; }
          if (status === 'RECUSADO') { x.aprovadoPor = user.n; x.aprovadoEm = nowISO(); x.motivoRecusa = motivo || 'NÃO INFORMADO'; if (comentario) x.comentarioRecusa = comentario; else delete x.comentarioRecusa; delete x.revisao; }
          if (status === 'REVISAO') { x.revisao = { motivo, comentario, por: user.n, em: nowISO() }; }
        });
        await saveRecords(r, recs);
        return send(200, { n: recs.length });
      }
      case 'transp-reent': {
        // transportadora que vai levar a reentrega (a mesma que gerou, por padrão)
        if (needAdm()) return;
        const itens = body.itens || []; // [{ref, transp}]
        const porRef = {}; itens.forEach((x) => { if (x && x.ref && x.transp) porRef[x.ref] = String(x.transp).trim().toUpperCase().slice(0, 60); });
        const recs = (await getRefs(r, Object.keys(porRef))).filter((x) => x.tipo === 'REENTREGA');
        recs.forEach((x) => { x.transpReentrega = porRef[monthOf(x.data) + '|' + x.id]; x.transpReentPor = user.n; });
        if (recs.length) await saveRecords(r, recs);
        return send(200, { n: recs.length });
      }
      case 'seguir': {
        // define por qual canal (VD/VET) a reentrega vai seguir
        if (needAdm()) return;
        const { refs = [], canal } = body;
        if (!['VD', 'VET'].includes(canal)) return send(400, { error: 'Canal inválido' });
        const recs = (await getRefs(r, refs)).filter((x) => x.tipo === 'REENTREGA');
        recs.forEach((x) => { x.canalReentrega = canal; x.seguirPor = user.n; x.seguirEm = nowISO(); });
        if (recs.length) await saveRecords(r, recs);
        return send(200, { n: recs.length, recs });
      }
      case 'delete': {
        if (needAdm()) return;
        const { id, m } = body;
        const old = P(await r.hget('reg:' + m, id));
        if (!old) return send(404, { error: 'Não encontrado' });
        await r.hdel('reg:' + m, id);
        await r.hdel('pend', id);
        await r.hdel('rev', id);
        await indexRemove(r, old.nf, m + '|' + id);
        return send(200, { ok: true });
      }
      case 'fat-upload': {
        if (needAdm()) return;
        // rows: [[nf, canal, transp, razao, fantasia, pedido, dtFat, pesoBruto, valor, rep, cidade, bairro], ...]
        const obj = {};
        for (const row of body.rows || []) { const nf = String(row[0]); obj[nf] = S(row.slice(1)); }
        await hsetChunk(r, 'fat', obj);
        return send(200, { n: Object.keys(obj).length });
      }
      case 'fat-finish': {
        if (needAdm()) return;
        // stats: { "2026-07": { "VD|DESCALVADO": {n, v, p}, ... } }
        const st = body.stats || {};
        const upd = {}; Object.keys(st).forEach((m) => { upd[m] = S(st[m]); });
        if (Object.keys(upd).length) await r.hset('fatstats', upd);
        const total = await r.hlen('fat');
        const prev = P(await r.get('fatmeta')) || {};
        const de = [prev.de, body.de].filter(Boolean).sort()[0];
        const ate = [prev.ate, body.ate].filter(Boolean).sort().pop();
        const meta = { total, de, ate, ultimoArquivo: body.arquivo, linhasArquivo: body.linhas, atualizadoEm: nowISO(), por: user.n };
        await r.set('fatmeta', S(meta));
        return send(200, { meta });
      }
      case 'fat-stats': {
        const h = (await r.hgetall('fatstats')) || {};
        const out = {}; Object.entries(h).forEach(([m, v]) => { out[m] = P(v); });
        return send(200, { stats: out });
      }
      case 'import': {
        if (needAdm()) return;
        const recs = (body.recs || []).map((x) => {
          const c = clean(x); c.id = c.id || newId(); c.origem = 'import'; c.criadoPor = user.n; c.criadoEm = nowISO();
          c.status = x.status || 'APROVADO';
          if (x.dataRecebimento) c.dataRecebimento = x.dataRecebimento;
          return c;
        }).filter((x) => x.nf && x.data && x.tipo);
        const fats = await hm(r, 'fat', recs.map((x) => x.nf));
        recs.forEach((x, i) => { applyFat(x, P(fats[i])); if (!x.canal) x.canal = 'N/D'; });
        await saveRecords(r, recs);
        return send(200, { n: recs.length, cruzados: recs.filter((x) => x.cruzado).length });
      }
      case 'recross': {
        // refaz o cruzamento com o consolidado para TODOS os registros do mês:
        // atualiza quem ainda não cruzou e quem mudou de canal/cliente/transportadora no consolidado novo
        if (needAdm()) return;
        const m = q.m || body.m;
        const h = (await r.hgetall('reg:' + m)) || {};
        const recs = Object.values(h).map(P).filter((x) => x && x.nf);
        const fats = await hm(r, 'fat', recs.map((x) => x.nf));
        const upd = []; let novos = 0, mudouCanal = 0;
        recs.forEach((x, i) => {
          const f = P(fats[i]); if (!f) return;
          const antes = JSON.stringify([x.cruzado, x.canal, x.canalFat, x.transpFat, x.cliente, x.dtFat, x.valorNF, x.pesoNF, x.rep, x.cidade]);
          const eraCruzado = !!x.cruzado, canalAntes = x.canal;
          applyFat(x, f);
          // "segue por" automático acompanha o canal novo; escolha manual do ADM é mantida
          if (x.tipo === 'REENTREGA' && !x.seguirPor) {
            if (x.canal === 'VD' || x.canal === 'VET') x.canalReentrega = x.canal; else delete x.canalReentrega;
          }
          if (JSON.stringify([x.cruzado, x.canal, x.canalFat, x.transpFat, x.cliente, x.dtFat, x.valorNF, x.pesoNF, x.rep, x.cidade]) !== antes) {
            upd.push(x); if (!eraCruzado) novos++; if (canalAntes !== x.canal) mudouCanal++;
          }
        });
        if (upd.length) await saveRecords(r, upd);
        const semFat = recs.filter((x, i) => !fats[i]).length;
        return send(200, { verificados: recs.length, atualizados: upd.length, cruzados: novos, mudouCanal, semFat });
      }
      case 'wipe': {
        if (needAdm()) return;
        if (body.confirm !== 'APAGAR') return send(400, { error: 'Confirmação ausente' });
        const months = (await r.smembers('months')) || [];
        const keys = ['nfidx', 'pend', 'rev', 'months', ...months.map((m) => 'reg:' + m)];
        if (body.fat) keys.push('fat', 'fatstats', 'fatmeta');
        await r.del(...keys);
        return send(200, { ok: true });
      }
      default:
        return send(404, { error: 'Ação desconhecida: ' + action });
    }
  } catch (e) {
    console.error(e);
    return send(500, { error: e.message || String(e) });
  }
};
