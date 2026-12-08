import { Outlet } from 'react-router-dom';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import Sidebar from './Sidebar';
import ConnectionIndicator from './ConnectionIndicator';
import { useConnection } from '../contexts/ConnectionContext';

export default function Layout() {
  const { sistemaStatus, frontendDesatualizado } = useConnection();
  const emManutencao = Boolean(sistemaStatus?.manutencao_ativa);

  return (
    <div className="flex h-screen overflow-hidden bg-gray-950 text-gray-100">
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <header className="h-12 px-8 border-b border-gray-900 bg-gray-950/90 backdrop-blur-sm flex items-center justify-between flex-shrink-0">
          <div className="text-xs text-gray-500 font-medium tracking-wide">
            Trailer Sushi Japa
          </div>
          <ConnectionIndicator />
        </header>

        {(emManutencao || frontendDesatualizado) && (
          <div className="bg-red-950/80 border-b border-red-500/40 px-8 py-2.5 flex items-center justify-between gap-4 text-xs text-red-200 flex-shrink-0">
            <div className="flex items-center gap-2">
              <AlertTriangle size={16} className="text-red-400 flex-shrink-0" />
              <span>
                {frontendDesatualizado
                  ? 'Nova versão do sistema Sushi Japa disponível no banco de dados. Atualize esta aba para continuar operando com segurança.'
                  : sistemaStatus?.mensagem ||
                    'Sistema em pausa temporária para manutenção. Aguarde a liberação antes de registrar novas vendas.'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold flex items-center gap-1.5 flex-shrink-0 cursor-pointer"
            >
              <RefreshCw size={13} />
              Atualizar Página
            </button>
          </div>
        )}

        <main className="flex-1 overflow-y-auto">
          <div className="p-8 max-w-7xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
