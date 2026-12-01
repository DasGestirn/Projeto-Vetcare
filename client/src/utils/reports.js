import { formatDate } from './format.js';

// REQ 17 — Gerar Relatórios Gerenciais.
// Funções puras que montam as linhas de cada relatório a partir dos registros já carregados; a página
// só busca os dados (respeitando as regras de acesso de cada perfil) e baixa o CSV.
// Períodos usam datas YYYY-MM-DD com início e fim inclusivos.

// Célula CSV entre aspas. Valores que começam com =, +, -, @, tabulação ou retorno de carro ganham um
// apóstrofo para que planilhas não os executem como fórmula (CSV injection).
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

// Separador ";" e quebra CRLF, como o Excel em português espera.
export const toCsv = (rows) => rows.map((row) => row.map(csvCell).join(';')).join('\r\n');

export function downloadCsv(filename, rows) {
  const url = URL.createObjectURL(new Blob(['﻿', toCsv(rows)], { type: 'text/csv;charset=utf-8;' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const inPeriod = (value, start, end) => Boolean(value) && value.slice(0, 10) >= start && value.slice(0, 10) <= end;
const byDate = (a, b) => `${a.date}${a.time || ''}`.localeCompare(`${b.date}${b.time || ''}`);
const money = (cents) => (cents / 100).toFixed(2).replace('.', ',');
const sum = (items) => items.reduce((total, item) => total + (item.amountCents || 0), 0);
const header = (title, start, end) => [[title], ['Período', `${formatDate(start)} a ${formatDate(end)}`], []];
const fileName = (key, start, end) => `relatorio-${key}-${start}-a-${end}.csv`;

// Conta itens por chave, do maior para o menor (empates em ordem alfabética).
function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    const name = key(item) || 'Não informado';
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'));
}

const vetName = (record) => record.expand?.veterinarian?.name || '';
const animalName = (record) => record.expand?.animal?.name || '';
const tutorOf = (record) => record.expand?.tutor?.name || record.expand?.animal?.expand?.tutor?.name || '';

export function buildFinancialReport({ start, end, payments = [], visits = [] }) {
  const list = payments.filter((payment) => inPeriod(payment.date, start, end)).sort(byDate);
  const received = sum(list.filter((payment) => payment.status === 'Pago'));
  const pending = sum(list.filter((payment) => payment.status === 'Pendente'));
  const visitCount = visits.filter((visit) => inPeriod(visit.date, start, end)).length;
  return {
    filename: fileName('financeiro', start, end),
    summary: { received, pending, visits: visitCount, payments: list.length },
    rows: [
      ...header('Relatório financeiro', start, end),
      ['Receita recebida (R$)', money(received)],
      ['Pagamentos pendentes (R$)', money(pending)],
      ['Atendimentos realizados', visitCount],
      ['Pagamentos no período', list.length],
      [],
      ['Data', 'Tutor', 'Valor (R$)', 'Status'],
      ...list.map((payment) => [formatDate(payment.date), tutorOf(payment), money(payment.amountCents), payment.status]),
    ],
  };
}

export function buildOperationalReport({ start, end, appointments = [] }) {
  const list = appointments.filter((appointment) => inPeriod(appointment.date, start, end)).sort(byDate);
  const scheduled = list.filter((appointment) => appointment.status === 'Agendada');
  const canceled = list.filter((appointment) => appointment.status === 'Cancelada');
  const vets = countBy(list, vetName).map(([name]) => name);
  return {
    filename: fileName('operacional', start, end),
    summary: { scheduled: scheduled.length, canceled: canceled.length, total: list.length },
    rows: [
      ...header('Relatório operacional', start, end),
      ['Consultas agendadas', scheduled.length],
      ['Consultas canceladas', canceled.length],
      ['Total de consultas', list.length],
      [],
      ['Veterinário', 'Agendadas', 'Canceladas'],
      ...vets.map((name) => [name,
        scheduled.filter((appointment) => (vetName(appointment) || 'Não informado') === name).length,
        canceled.filter((appointment) => (vetName(appointment) || 'Não informado') === name).length]),
      [],
      ['Tipo de atendimento', 'Consultas agendadas'],
      ...countBy(scheduled, (appointment) => appointment.type),
      [],
      ['Data', 'Horário', 'Veterinário', 'Animal', 'Tutor', 'Tipo', 'Situação'],
      ...list.map((appointment) => [formatDate(appointment.date), appointment.time, vetName(appointment), animalName(appointment),
        tutorOf(appointment), appointment.type, appointment.status]),
    ],
  };
}

function animalStats(animals, start, end) {
  return {
    total: animals.length,
    active: animals.filter((animal) => animal.active).length,
    created: animals.filter((animal) => inPeriod(animal.created, start, end)).length,
  };
}

export function buildClinicalReport({ start, end, records = [], vaccinations = [], animals = [] }) {
  const visits = records.filter((record) => inPeriod(record.date, start, end)).sort(byDate);
  const vaccines = vaccinations.filter((record) => inPeriod(record.date, start, end)).sort(byDate);
  const stats = animalStats(animals, start, end);
  return {
    filename: fileName('clinico', start, end),
    summary: { visits: visits.length, vaccines: vaccines.length, animals: stats.total },
    rows: [
      ...header('Relatório clínico', start, end),
      ['Atendimentos registrados', visits.length],
      ['Vacinas aplicadas', vaccines.length],
      ['Animais cadastrados', stats.total],
      ['Animais ativos', stats.active],
      ['Animais cadastrados no período', stats.created],
      [],
      ['Espécie', 'Animais cadastrados'],
      ...countBy(animals, (animal) => animal.species),
      [],
      ['Atendimentos'],
      ['Data', 'Animal', 'Tutor', 'Veterinário', 'Título', 'Observações'],
      ...visits.map((record) => [formatDate(record.date), animalName(record), tutorOf(record), vetName(record), record.title, record.notes]),
      [],
      ['Vacinas aplicadas'],
      ['Data', 'Animal', 'Vacina', 'Próxima dose', 'Veterinário'],
      ...vaccines.map((record) => [formatDate(record.date), animalName(record), record.name,
        record.nextDate ? formatDate(record.nextDate) : '', vetName(record)]),
    ],
  };
}

export function buildGeneralReport({ start, end, tutors = [], animals = [], appointments = [], records = [], vaccinations = [], payments = [] }) {
  const stats = animalStats(animals, start, end);
  const operational = buildOperationalReport({ start, end, appointments }).summary;
  const visits = records.filter((record) => inPeriod(record.date, start, end));
  const financial = buildFinancialReport({ start, end, payments, visits }).summary;
  const vaccineCount = vaccinations.filter((record) => inPeriod(record.date, start, end)).length;
  const vets = [...new Set([...appointments, ...visits].map(vetName).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const scheduled = appointments.filter((appointment) => appointment.status === 'Agendada' && inPeriod(appointment.date, start, end));
  return {
    filename: fileName('geral', start, end),
    summary: { ...operational, visits: visits.length, vaccines: vaccineCount, received: financial.received, pending: financial.pending },
    rows: [
      ...header('Relatório geral', start, end),
      ['Tutores cadastrados', tutors.length],
      ['Animais cadastrados', stats.total],
      ['Animais ativos', stats.active],
      ['Animais cadastrados no período', stats.created],
      ['Consultas agendadas', operational.scheduled],
      ['Consultas canceladas', operational.canceled],
      ['Atendimentos realizados', visits.length],
      ['Vacinas aplicadas', vaccineCount],
      ['Receita recebida (R$)', money(financial.received)],
      ['Pagamentos pendentes (R$)', money(financial.pending)],
      [],
      ['Veterinário', 'Consultas agendadas', 'Atendimentos realizados'],
      ...vets.map((name) => [name, scheduled.filter((appointment) => vetName(appointment) === name).length,
        visits.filter((record) => vetName(record) === name).length]),
    ],
  };
}
