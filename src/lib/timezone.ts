export const TIMEZONE_OFICIAL = 'America/Sao_Paulo';

/**
 * Retorna a data operacional atual (YYYY-MM-DD) sempre no fuso America/Sao_Paulo.
 */
export function getHojeSaoPaulo(referenceDate: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE_OFICIAL,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(referenceDate);
}

/**
 * Converte uma data YYYY-MM-DD em intervalo UTC ISO correspondente a
 * 00:00:00.000 e 23:59:59.999 no fuso America/Sao_Paulo (UTC-3 fixo no Brasil desde 2019).
 * Utiliza offset explícito -03:00 para nunca depender do fuso do navegador do dispositivo.
 */
export function getSaoPauloDayBoundsISO(dateStr: string): { startISO: string; endISO: string } {
  const startISO = new Date(`${dateStr}T00:00:00.000-03:00`).toISOString();
  const endISO = new Date(`${dateStr}T23:59:59.999-03:00`).toISOString();
  return { startISO, endISO };
}

/**
 * Retorna o intervalo UTC ISO entre dataInicio e dataFim (ambas YYYY-MM-DD em America/Sao_Paulo).
 */
export function getSaoPauloRangeBoundsISO(
  dataInicio: string,
  dataFim: string
): { startISO: string; endISO: string } {
  const startISO = new Date(`${dataInicio}T00:00:00.000-03:00`).toISOString();
  const endISO = new Date(`${dataFim}T23:59:59.999-03:00`).toISOString();
  return { startISO, endISO };
}

/**
 * Retorna um array com os últimos N dias (YYYY-MM-DD) no fuso America/Sao_Paulo, do mais antigo ao mais recente.
 */
export function getLastDaysSaoPaulo(days: number, referenceDate: Date = new Date()): string[] {
  const hojeStr = getHojeSaoPaulo(referenceDate);
  const baseNoon = new Date(`${hojeStr}T12:00:00.000-03:00`);
  const result: string[] = [];

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(baseNoon.getTime() - i * 24 * 60 * 60 * 1000);
    result.push(getHojeSaoPaulo(d));
  }

  return result;
}

/**
 * Extrai a data operacional YYYY-MM-DD em America/Sao_Paulo a partir de um timestamp ISO.
 */
export function getDataOperacionalFromISO(isoString: string): string {
  return getHojeSaoPaulo(new Date(isoString));
}

export function formatTimeSaoPaulo(isoString: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: TIMEZONE_OFICIAL,
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(isoString));
}

export function formatDateTimeSaoPaulo(isoString: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: TIMEZONE_OFICIAL,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(isoString));
}

export function formatDateShortSaoPaulo(dateStr: string): string {
  const [, month, day] = dateStr.split('-');
  if (!month || !day) return dateStr;
  return `${day}/${month}`;
}

export function formatDateBRSaoPaulo(dateStr: string): string {
  const [year, month, day] = dateStr.split('-');
  if (!year || !month || !day) return dateStr;
  return `${day}/${month}/${year}`;
}
