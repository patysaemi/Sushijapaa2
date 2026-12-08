/**
 * Script de Auditoria Somente Leitura — Trailer Sushi Japa
 *
 * IMPORTANTE:
 * - Executa APENAS consultas SELECT (nunca INSERT, UPDATE, DELETE ou DDL).
 * - Compatível com RLS estrito (autenticação via SUPABASE_EMAIL + SUPABASE_PASSWORD
 *   ou chave SUPABASE_SERVICE_ROLE_KEY em variável de ambiente).
 * - Não altera nem exclui nenhum registro histórico.
 *
 * Uso (após aplicar RLS estrito, informe credenciais via variáveis de ambiente):
 *   $env:SUPABASE_EMAIL="seu@email.com"; $env:SUPABASE_PASSWORD="sua-senha"; npm run audit:db
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function loadSupabaseConfig() {
  if (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)) {
    return {
      url: process.env.SUPABASE_URL,
      key: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY,
    };
  }

  const supabaseTsPath = path.resolve(process.cwd(), 'src/lib/supabase.ts');
  const content = fs.readFileSync(supabaseTsPath, 'utf8');
  const urlMatch = content.match(/supabaseUrl\s*=\s*['"]([^'"]+)['"]/);
  const keyMatch = content.match(/supabaseKey\s*=\s*['"]([^'"]+)['"]/);

  if (!urlMatch || !keyMatch) {
    throw new Error('Não foi possível localizar a configuração pública do Supabase.');
  }

  return {
    url: urlMatch[1],
    key: process.env.SUPABASE_SERVICE_ROLE_KEY || keyMatch[1],
  };
}

function toSaoPauloDate(isoStr) {
  const date = new Date(isoStr);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function toUtcDate(isoStr) {
  return new Date(isoStr).toISOString().slice(0, 10);
}

async function fetchAll(supabase, table, orderCol = 'created_at') {
  const pageSize = 1000;
  let from = 0;
  const rows = [];

  while (true) {
    const query = supabase
      .from(table)
      .select('*')
      .order(orderCol, { ascending: true })
      .range(from, from + pageSize - 1);

    const { data, error } = await query;
    if (error) {
      throw new Error(`Erro ao ler ${table}: ${error.message}`);
    }
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return rows;
}

async function main() {
  const { url, key } = loadSupabaseConfig();
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (process.env.SUPABASE_EMAIL && process.env.SUPABASE_PASSWORD) {
    const { error: authErr } = await supabase.auth.signInWithPassword({
      email: process.env.SUPABASE_EMAIL,
      password: process.env.SUPABASE_PASSWORD,
    });
    if (authErr) {
      throw new Error(`Falha de autenticação na auditoria: ${authErr.message}`);
    }
  }

  console.log('=== AUDITORIA SOMENTE LEITURA — SUSHI JAPA ===');
  console.log(
    `Data da execução (America/Sao_Paulo): ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}\n`
  );

  const [produtos, estoqueDia, pedidos, pedidoItens, vendasDiarias] = await Promise.all([
    fetchAll(supabase, 'produtos', 'nome'),
    fetchAll(supabase, 'estoque_dia', 'data'),
    fetchAll(supabase, 'pedidos', 'data'),
    fetchAll(supabase, 'pedido_itens', 'created_at'),
    fetchAll(supabase, 'vendas_diarias', 'data'),
  ]);

  const produtosMap = new Map(produtos.map((p) => [p.id, p]));
  const itensPorPedido = new Map();
  for (const item of pedidoItens) {
    const list = itensPorPedido.get(item.pedido_id) || [];
    list.push(item);
    itensPorPedido.set(item.pedido_id, list);
  }

  // Duplicados em estoque_dia (produto_id, data)
  const estoqueChaves = new Map();
  for (const e of estoqueDia) {
    const k = `${e.data}|${e.produto_id}`;
    estoqueChaves.set(k, (estoqueChaves.get(k) || 0) + 1);
  }
  const duplicadosEstoqueDia = Array.from(estoqueChaves.entries())
    .filter(([, count]) => count > 1)
    .map(([k, count]) => ({ chave: k, quantidade: count }));

  const pedidosSemItens = pedidos.filter((p) => (itensPorPedido.get(p.id) || []).length === 0);

  const pedidosDivergenciaTotal = [];
  for (const p of pedidos) {
    const itens = itensPorPedido.get(p.id) || [];
    const soma = Number(itens.reduce((acc, i) => acc + Number(i.subtotal || 0), 0).toFixed(2));
    const total = Number(Number(p.total || 0).toFixed(2));
    if (Math.abs(soma - total) > 0.01) {
      pedidosDivergenciaTotal.push({
        id: p.id,
        cliente: p.cliente_nome,
        status: p.status,
        dataBrt: toSaoPauloDate(p.data),
        totalPedido: total,
        somaItens: soma,
        diferenca: Number((total - soma).toFixed(2)),
      });
    }
  }

  const suspeitasDuplicidade = [];
  const assinaturaPedido = (pedidoId) => {
    const itens = itensPorPedido.get(pedidoId) || [];
    return itens
      .map((i) => `${i.produto_id}:${i.quantidade}`)
      .sort()
      .join(',');
  };

  for (let i = 0; i < pedidos.length; i++) {
    for (let j = i + 1; j < pedidos.length; j++) {
      const p1 = pedidos[i];
      const p2 = pedidos[j];
      const diffSec = Math.abs((new Date(p2.data).getTime() - new Date(p1.data).getTime()) / 1000);
      if (diffSec > 120) continue;
      if ((p1.cliente_nome || '').trim().toLowerCase() !== (p2.cliente_nome || '').trim().toLowerCase()) continue;
      if (Number(p1.total) !== Number(p2.total)) continue;
      if ((p1.forma_pagamento || '') !== (p2.forma_pagamento || '')) continue;
      if (assinaturaPedido(p1.id) !== assinaturaPedido(p2.id)) continue;

      suspeitasDuplicidade.push({
        pedido1: p1.id,
        pedido2: p2.id,
        cliente: p1.cliente_nome,
        total: Number(p1.total),
        formaPagamento: p1.forma_pagamento,
        diffSegundos: Number(diffSec.toFixed(1)),
        dataBrt: toSaoPauloDate(p1.data),
      });
    }
  }

  const estoqueNegativo = estoqueDia
    .filter((e) => Number(e.quantidade_atual) < 0)
    .map((e) => ({
      data: e.data,
      produto: produtosMap.get(e.produto_id)?.nome || e.produto_id,
      inicial: e.quantidade_inicial,
      atual: e.quantidade_atual,
    }));

  const pedidosPos21h = pedidos.filter((p) => toSaoPauloDate(p.data) !== toUtcDate(p.data));

  const vendidoPorDiaProduto = new Map();
  for (const p of pedidos) {
    if (p.status !== 'finalizado') continue;
    const dataBrt = toSaoPauloDate(p.data);
    for (const item of itensPorPedido.get(p.id) || []) {
      const key = `${dataBrt}|${item.produto_id}`;
      vendidoPorDiaProduto.set(key, (vendidoPorDiaProduto.get(key) || 0) + Number(item.quantidade));
    }
  }

  const divergenciasEstoque = [];
  for (const e of estoqueDia) {
    const key = `${e.data}|${e.produto_id}`;
    const vendido = vendidoPorDiaProduto.get(key) || 0;
    const esperado = Number(e.quantidade_inicial) - vendido;
    const atual = Number(e.quantidade_atual);
    if (atual !== esperado) {
      divergenciasEstoque.push({
        data: e.data,
        produto: produtosMap.get(e.produto_id)?.nome || e.produto_id,
        inicial: e.quantidade_inicial,
        vendido,
        esperado,
        atual,
        divergencia: atual - esperado,
      });
    }
  }

  const resumoRealPorDia = new Map();
  for (const p of pedidos) {
    const dataBrt = toSaoPauloDate(p.data);
    const cur = resumoRealPorDia.get(dataBrt) || { finalizados: 0, faturamento: 0, abertos: 0, cancelados: 0 };
    if (p.status === 'finalizado') {
      cur.finalizados += 1;
      cur.faturamento += Number(p.total || 0);
    } else if (p.status === 'aberto') {
      cur.abertos += 1;
    } else if (p.status === 'cancelado') {
      cur.cancelados += 1;
    }
    resumoRealPorDia.set(dataBrt, cur);
  }

  const divergenciasFinanceiras = [];
  for (const vd of vendasDiarias) {
    const real = resumoRealPorDia.get(vd.data) || { finalizados: 0, faturamento: 0, abertos: 0, cancelados: 0 };
    const diffValor = Number((Number(vd.faturamento_total || 0) - real.faturamento).toFixed(2));
    if (Number(vd.total_pedidos || 0) !== real.finalizados || Math.abs(diffValor) > 0.01) {
      divergenciasFinanceiras.push({
        data: vd.data,
        caixaPedidos: vd.total_pedidos,
        realFinalizados: real.finalizados,
        realAbertos: real.abertos,
        realCancelados: real.cancelados,
        caixaFaturamento: Number(vd.faturamento_total || 0),
        realFaturamento: Number(real.faturamento.toFixed(2)),
        divergenciaValor: diffValor,
      });
    }
  }

  const report = {
    resumo: {
      totalProdutos: produtos.length,
      totalEstoqueDia: estoqueDia.length,
      duplicadosEstoqueDia: duplicadosEstoqueDia.length,
      totalPedidos: pedidos.length,
      pedidosFinalizados: pedidos.filter((p) => p.status === 'finalizado').length,
      pedidosCancelados: pedidos.filter((p) => p.status === 'cancelado').length,
      pedidosAbertos: pedidos.filter((p) => p.status === 'aberto').length,
      pedidosSemItens: pedidosSemItens.length,
      pedidosDivergenciaTotal: pedidosDivergenciaTotal.length,
      suspeitasDuplicidadeRevisaoHumana: suspeitasDuplicidade.length,
      registrosEstoqueNegativo: estoqueNegativo.length,
      pedidosApos21hBrt: pedidosPos21h.length,
      divergenciasReconciliacaoEstoque: divergenciasEstoque.length,
      divergenciasFinanceirasFechamento: divergenciasFinanceiras.length,
    },
    detalhes: {
      duplicadosEstoqueDia: duplicadosEstoqueDia.slice(0, 30),
      pedidosSemItens: pedidosSemItens.slice(0, 30),
      pedidosDivergenciaTotal: pedidosDivergenciaTotal.slice(0, 30),
      suspeitasDuplicidade: suspeitasDuplicidade.slice(0, 30),
      estoqueNegativo: estoqueNegativo.slice(0, 30),
      divergenciasEstoque: divergenciasEstoque.slice(0, 50),
      divergenciasFinanceiras: divergenciasFinanceiras.slice(0, 30),
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('Falha ao executar auditoria somente leitura:', err.message);
  process.exit(1);
});
