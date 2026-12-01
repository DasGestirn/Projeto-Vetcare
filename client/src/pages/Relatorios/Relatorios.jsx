import { useState } from 'react';
import { Alert, Button, Group, Paper, SimpleGrid, Stack, Text, TextInput, Title } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';
import { PageHeader } from '../../components/PageHeader/PageHeader';
import { useAuth } from '../../context/AuthContext';
import { clinicService } from '../../services/clinicService.js';
import { formatDate, monthBounds, shiftDate } from '../../utils/format.js';
import { getErrorMessage } from '../../utils/pocketbaseErrors.js';
import {
  buildClinicalReport, buildFinancialReport, buildGeneralReport, buildOperationalReport, downloadCsv,
} from '../../utils/reports.js';

// REQ 17 — Gerar Relatórios Gerenciais. Cada relatório aparece só para os perfis da matriz
// docs/RBAC.md; as regras de acesso das coleções continuam valendo no servidor.
const REPORTS = [
  {
    key: 'geral', title: 'Relatório geral', roles: ['administracao'],
    description: 'Resumo do período: tutores, animais, consultas, atendimentos, vacinas e valores recebidos e pendentes.',
    generate: async (start, end) => {
      const [tutors, animals, appointments, records, vaccinations, payments] = await Promise.all([
        clinicService.tutors(), clinicService.animals(), clinicService.appointments(start, end),
        clinicService.medicalRecordsByPeriod(start, end), clinicService.vaccinationsByPeriod(start, end),
        clinicService.paymentsByPeriod(start, end),
      ]);
      return buildGeneralReport({ start, end, tutors, animals, appointments, records, vaccinations, payments });
    },
  },
  {
    key: 'financeiro', title: 'Relatório financeiro', roles: ['administracao'],
    description: 'Receita recebida, pagamentos pendentes, atendimentos realizados e a lista de pagamentos.',
    generate: async (start, end) => {
      const [payments, visits] = await Promise.all([
        clinicService.paymentsByPeriod(start, end), clinicService.medicalRecordsByPeriod(start, end, { fields: 'id,date' }),
      ]);
      return buildFinancialReport({ start, end, payments, visits });
    },
  },
  {
    key: 'operacional', title: 'Relatório operacional', roles: ['administracao', 'recepcao'],
    description: 'Consultas agendadas e canceladas, por veterinário e por tipo, com a lista do período.',
    generate: async (start, end) => buildOperationalReport({ start, end, appointments: await clinicService.appointments(start, end) }),
  },
  {
    key: 'clinico', title: 'Relatório clínico', roles: ['administracao', 'veterinario'],
    description: 'Atendimentos registrados, vacinas aplicadas e animais cadastrados por espécie.',
    generate: async (start, end) => {
      const [records, vaccinations, animals] = await Promise.all([
        clinicService.medicalRecordsByPeriod(start, end), clinicService.vaccinationsByPeriod(start, end), clinicService.animals(),
      ]);
      return buildClinicalReport({ start, end, records, vaccinations, animals });
    },
  },
];

function currentMonth() {
  const { start, end } = monthBounds(new Date());
  return { start, end: shiftDate(-1, new Date(`${end}T12:00:00`)) };
}

export function Relatorios() {
  const { user } = useAuth();
  const [period, setPeriod] = useState(currentMonth);
  const [running, setRunning] = useState(null);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);
  const reports = REPORTS.filter((report) => report.roles.includes(user?.role));
  const invalid = !period.start || !period.end || period.start > period.end;

  const generate = async (report) => {
    if (running || invalid) return;
    setRunning(report.key);
    setNotice(null);
    setError(null);
    try {
      const { filename, rows } = await report.generate(period.start, period.end);
      downloadCsv(filename, rows);
      setNotice(`${report.title} de ${formatDate(period.start)} a ${formatDate(period.end)} gerado (${filename}).`);
    } catch (failure) {
      setError(getErrorMessage(failure, 'Não foi possível gerar o relatório.'));
    } finally {
      setRunning(null);
    }
  };

  return (
    <>
      <PageHeader title="Relatórios" />
      <Paper withBorder p="lg" mb="lg">
        <Group align="flex-end" wrap="wrap">
          <TextInput type="date" label="Início" value={period.start} max={period.end || undefined}
            onChange={(event) => setPeriod((current) => ({ ...current, start: event.currentTarget.value }))} />
          <TextInput type="date" label="Fim" value={period.end} min={period.start || undefined}
            onChange={(event) => setPeriod((current) => ({ ...current, end: event.currentTarget.value }))} />
          <Button variant="default" onClick={() => setPeriod(currentMonth())}>Mês atual</Button>
        </Group>
        {invalid && <Text size="sm" c="red" mt="sm">Informe um período em que o início não seja posterior ao fim.</Text>}
      </Paper>
      {notice && <Alert color="teal" mb="md" withCloseButton onClose={() => setNotice(null)} role="status">{notice}</Alert>}
      {error && <Alert color="red" mb="md" role="alert">{error}</Alert>}
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        {reports.map((report) => (
          <Paper key={report.key} withBorder p="lg">
            <Stack gap="sm" h="100%" justify="space-between">
              <div>
                <Title order={4} mb={4}>{report.title}</Title>
                <Text size="sm" c="dimmed">{report.description}</Text>
              </div>
              <Group justify="flex-end">
                <Button leftSection={<IconDownload size={16} />} loading={running === report.key}
                  disabled={invalid || Boolean(running && running !== report.key)} onClick={() => generate(report)}>
                  Baixar CSV
                </Button>
              </Group>
            </Stack>
          </Paper>
        ))}
      </SimpleGrid>
    </>
  );
}
