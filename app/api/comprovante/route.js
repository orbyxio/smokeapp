import { createClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 30;

const NOME = 'BEATRIZ'; // nome que precisa aparecer como recebedor
const TZ = 'America/Sao_Paulo';
const MAX = 4 * 1024 * 1024;

const digits = (t) => String(t || '').replace(/\D/g, '');
const limpa = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const diaBR = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ }); // AAAA-MM-DD
const horaBR = (d) => new Date(d).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }); // HH:MM
const brl = (n) => 'R$ ' + Number(n || 0).toFixed(2).replace('.', ',');

const PROMPT = `Você vai ler a imagem de um comprovante de Pix de um banco brasileiro.
Responda SOMENTE com um JSON, sem texto antes ou depois, neste formato:
{"e_comprovante_pix": true, "valor": 99.93, "data": "2026-12-10", "hora": "14:32", "recebedor": "NOME DE QUEM RECEBEU", "agendado": false, "id_transacao": "E1234..."}
Regras:
- "valor": o valor transferido, em reais, com ponto decimal.
- "data" e "hora": quando o Pix foi feito, como aparecem no comprovante (horário de Brasília).
- "recebedor": o nome de quem RECEBEU o Pix (destino), não de quem pagou.
- "agendado": true se o comprovante for de um Pix agendado ou ainda não concluído.
- "id_transacao": o ID/código da transação (normalmente começa com E e tem 32 caracteres). Se não aparecer, use null.
- Se a imagem não for um comprovante de Pix, responda {"e_comprovante_pix": false}.
- Se algum campo não estiver legível, use null nele.`;

async function lerComprovante(buf, type) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 400,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: type, data: buf.toString('base64') } },
          { type: 'text', text: PROMPT },
        ],
      }],
    }),
  });
  if (!r.ok) throw new Error('IA ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  const txt = (j.content || []).map((c) => c.text || '').join('');
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('IA sem JSON');
  return JSON.parse(m[0]);
}

function conferir(o, d) {
  const erros = [];
  if (!d || d.e_comprovante_pix === false) return ['a imagem não parece um comprovante de Pix'];
  if (d.agendado) erros.push('Pix agendado');
  const valor = Number(d.valor);
  if (!(Math.abs(valor - Number(o.total)) < 0.005)) erros.push(`valor ${isNaN(valor) ? 'não lido' : brl(valor)} (esperado ${brl(o.total)})`);
  if (!d.data || d.data !== diaBR(Date.now())) erros.push(`data ${d.data || 'não lida'}`);
  else if (d.hora) {
    // precisa ser depois do pedido (com 10 min de folga) e não no futuro
    const feito = d.hora.slice(0, 5);
    const pedido = horaBR(new Date(new Date(o.created_at).getTime() - 10 * 60000));
    const agora = horaBR(Date.now() + 10 * 60000);
    if (feito < pedido || feito > agora) erros.push(`horário ${feito}`);
  } else erros.push('horário não lido');
  if (!limpa(d.recebedor).includes(NOME)) erros.push(`recebedor ${d.recebedor || 'não lido'}`);
  return erros;
}

export async function POST(request) {
  let form;
  try { form = await request.formData(); } catch { return Response.json({ erro: 'Envio inválido' }, { status: 400 }); }
  const id = Number(form.get('order_id'));
  const phone = digits(form.get('phone'));
  const file = form.get('file');
  if (!id || !phone || !file || typeof file === 'string') return Response.json({ erro: 'Envio inválido' }, { status: 400 });
  if (file.size > MAX) return Response.json({ erro: 'Imagem muito grande' }, { status: 400 });
  const type = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type) ? file.type : null;
  if (!type) return Response.json({ erro: 'Envie uma foto ou print do comprovante (JPG ou PNG)' }, { status: 400 });

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data: o } = await db.from('orders')
    .select('id,total,payment_method,payment_status,status,customer_phone,created_at,receipt_status')
    .eq('id', id).single();
  if (!o || o.payment_method !== 'pix' || digits(o.customer_phone) !== phone) return Response.json({ erro: 'Pedido não encontrado' }, { status: 404 });
  if (o.status === 'cancelado') return Response.json({ erro: 'Esse pedido foi cancelado' }, { status: 400 });
  if (o.payment_status !== 'pendente') return Response.json({ status: 'ok' });

  const buf = Buffer.from(await file.arrayBuffer());
  const ext = type.split('/')[1].replace('jpeg', 'jpg');
  const path = `${id}/${Date.now()}.${ext}`;
  const up = await db.storage.from('comprovantes').upload(path, buf, { contentType: type });
  if (up.error) return Response.json({ erro: 'Não consegui salvar o comprovante. Tente de novo.' }, { status: 500 });

  let erros;
  let txid = null;
  if (!process.env.ANTHROPIC_API_KEY) {
    erros = ['leitura automática desligada'];
  } else {
    try {
      const d = await lerComprovante(buf, type);
      erros = conferir(o, d);
      txid = d && d.id_transacao ? String(d.id_transacao).replace(/\s/g, '').slice(0, 64) : null;
      if (!erros.length && txid) {
        const { data: usado } = await db.from('orders').select('id').eq('receipt_txid', txid).neq('id', id).maybeSingle();
        if (usado) erros.push(`comprovante já usado no pedido #${usado.id}`);
      }
    } catch (e) {
      erros = ['não consegui ler a imagem'];
      console.error('comprovante', id, e && e.message);
    }
  }

  if (!erros.length) {
    const { data: pago } = await db.from('orders')
      .update({ payment_status: 'pago', receipt_path: path, receipt_status: 'ok', receipt_note: 'Conferido automaticamente', receipt_txid: txid })
      .eq('id', id).eq('payment_status', 'pendente').select('id');
    if (pago && pago.length) {
      await db.from('cash_entries').update({ status: 'recebido' }).eq('order_id', id).eq('status', 'a_receber');
      return Response.json({ status: 'ok' });
    }
  }
  await db.from('orders').update({ receipt_path: path, receipt_status: 'conferir', receipt_note: erros.join('; ').slice(0, 300) }).eq('id', id);
  return Response.json({ status: 'conferir' });
}
