export const APP_FRONTEND_VERSION = '2.0.0';

export type Categoria = {
  id: string;
  nome: string;
  cor: string;
  ordem: number;
  ativo: boolean;
  created_at: string;
};

export type Produto = {
  id: string;
  nome: string;
  descricao: string;
  preco: number;
  imagem_url: string;
  categoria_id: string;
  ativo: boolean;
  created_at: string;
};

export type EstoqueDia = {
  id: string;
  produto_id: string;
  data: string;
  quantidade_inicial: number;
  quantidade_atual: number;
  versao?: number;
  updated_at?: string;
  created_at: string;
  produtos?: Produto;
};

export type DevolucaoFinanceiraStatus = 'nao_aplicavel' | 'pendente' | 'devolvido';
export type TipoCancelamento =
  | 'devolucao_estoque'
  | 'perda'
  | 'misto'
  | 'sem_baixa_legado';
export type OrigemEstoquePedido = 'legado' | 'rpc_transacional';
export type ConfirmacaoBaixaLegado =
  | 'nao_devolver_sem_baixa'
  | 'confirmar_baixa_verificada';

export type Pedido = {
  id: string;
  numero_pedido?: number;
  client_order_id?: string | null;
  payload_hash?: string | null;
  cliente_nome: string;
  total: number;
  status: 'aberto' | 'finalizado' | 'cancelado';
  data: string;
  data_operacional?: string;
  origem_estoque?: OrigemEstoquePedido;
  baixa_estoque_confirmada?: boolean;
  forma_pagamento: string;
  observacao: string | null;
  motivo_cancelamento?: string | null;
  tipo_cancelamento?: TipoCancelamento | null;
  cancelado_em?: string | null;
  cancelado_por?: string | null;
  devolucao_financeira_pendente?: boolean;
  devolucao_financeira_status?: DevolucaoFinanceiraStatus;
  devolucao_financeira_obs?: string | null;
  versao?: number;
  criado_por?: string | null;
  atualizado_em?: string | null;
  atualizado_por?: string | null;
  created_at: string;
};

export type PedidoItem = {
  id: string;
  pedido_id: string;
  produto_id: string;
  produto_nome: string;
  quantidade: number;
  preco_unitario: number;
  subtotal: number;
  created_at: string;
};

export type VendaDiaria = {
  id: string;
  data: string;
  total_pedidos: number;
  faturamento_total: number;
  ticket_medio: number;
  formas_pagamento?: Record<string, number>;
  top_produtos?: Array<{ nome: string; quantidade: number; receita: number }>;
  fechado_em?: string | null;
  fechado_por?: string | null;
  created_at: string;
};

export type FinanceiroAjustePosFechamento = {
  id: string;
  data_caixa_original: string;
  data_registro: string;
  pedido_id: string;
  pedido_numero: number | null;
  tipo: 'cancelamento_pos_fechamento' | 'edicao_pos_fechamento';
  valor_anterior: number;
  valor_novo: number;
  diferenca_financeira: number;
  forma_pagamento: string | null;
  motivo: string;
  usuario_responsavel: string;
};

export type SistemaStatus = {
  schema_versao: number;
  min_frontend_versao: string;
  manutencao_ativa: boolean;
  mensagem: string | null;
  hoje_sao_paulo: string;
};

export type TipoMovimentacaoEstoque =
  | 'estoque_inicial'
  | 'entrada'
  | 'venda'
  | 'cancelamento'
  | 'devolucao'
  | 'edicao'
  | 'perda'
  | 'ajuste_manual';

export type EstoqueMovimentacao = {
  id: string;
  data_hora: string;
  data_operacional: string;
  produto_id: string;
  produto_nome: string;
  tipo: TipoMovimentacaoEstoque;
  saldo_anterior: number;
  quantidade_movimentada: number;
  saldo_posterior: number;
  pedido_id: string | null;
  pedido_numero: number | null;
  usuario_responsavel: string;
  motivo: string;
  metadata?: Record<string, unknown>;
};

export type ConferenciaEstoqueItem = {
  produto_id: string;
  produto_nome: string;
  categoria_nome: string;
  estoque_inicial: number;
  entradas: number;
  vendas: number;
  devolucoes: number;
  perdas: number;
  ajustes: number;
  estoque_calculado: number;
  estoque_atual_sistema: number;
  estoque_versao?: number;
  saldo_referencia_migracao?: number | null;
};

export type PendingOrderItem = {
  produto_id: string;
  nome: string;
  quantidade: number;
  preco: number;
  subtotal: number;
  imagem_url?: string;
};

export type PendingOrderStatus = 'pendente' | 'enviando' | 'erro_estoque' | 'erro_conflito';

export type PendingOrderRecord = {
  client_order_id: string;
  user_id: string;
  usuario_label: string;
  cliente_nome: string;
  forma_pagamento: string;
  observacao?: string;
  data_operacional: string;
  itens: PendingOrderItem[];
  total: number;
  status: PendingOrderStatus;
  tentativas: number;
  ultimo_erro?: string | null;
  created_at: string;
  updated_at: string;
};

export type CartDraftRecord = {
  user_id: string;
  client_order_id: string;
  cliente_nome: string;
  forma_pagamento: string;
  observacao?: string;
  itens: PendingOrderItem[];
  updated_at: string;
};
